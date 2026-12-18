import { lstat } from 'node:fs/promises';
import { join } from 'node:path';

import type { CodexRecoveryBinding } from '../codex-recovery-binding.ts';
import type { Team } from './team.ts';

import { readActivity } from '../agent-activity.ts';
import { readCodexChildEvidence } from '../codex-child-evidence.ts';
import {
	codexHealthyWindowMs,
	codexLaunchBinding,
	codexRecoveryWindowMs,
} from '../codex-recovery-binding.ts';
import { codexPredecessorInput } from '../codex-recovery-input.ts';
import { isHibernated } from '../hibernation.ts';
import { optionalText } from '../mail-files.ts';
import { runtimePath } from '../mail-session.ts';
import { sendMessage } from '../mailbox.ts';
import { readRest } from '../rest.ts';
import { isAgentRunning } from '../session-lock.ts';
import { latestSession, loadAgent } from '../store.ts';

type Session = NonNullable<ReturnType<Team['sessions']['get']>>;
const interruptWindowMs = 5000;
export interface CodexRecoveryRequest {
	binding: CodexRecoveryBinding;
	previous: Session;
}

/** Expiry escalates uncertain input to the operator without permitting replay. */
export function watchCodexRecoveryHold(
	team: Team,
	slug: string,
	session: Session,
	fromNonce: string,
	delayMs = codexHealthyWindowMs,
): () => void {
	const active = () =>
		!team.closing && team.sessions.get(slug) === session && session.agent.status === 'running';
	const check = async () => {
		if (!active()) return;
		let detail: string;
		try {
			const covered = await codexPredecessorInput(
				slug,
				fromNonce,
				Date.now() + codexRecoveryWindowMs,
			);
			if (await covered()) return;
			detail = covered.describe();
		} catch {
			detail = 'unavailable read evidence';
		}
		if (active())
			team.error(
				`Codex recovery still awaits previous launch read coverage for ${detail}. Use an explicit checkpoint to check pending inputs.`,
				slug,
				'codex.exit.input-hold',
			);
	};
	const timer = setTimeout(() => void check(), delayMs);
	timer.unref();
	return () => clearTimeout(timer);
}

function sameExitedSession(
	team: Pick<Team, 'closing' | 'sessions'>,
	slug: string,
	{ previous, binding }: CodexRecoveryRequest,
): boolean {
	return (
		!team.closing &&
		team.sessions.get(slug) === previous &&
		previous.agent.status === 'exited' &&
		!previous.stopRequested &&
		!previous.cancelCodexRecovery &&
		Date.now() < binding.expiresAt
	);
}

/** These checks are repeated inside the Window's start reservation just before spawn. */
export async function canDispatchCodexRecovery(
	team: Pick<Team, 'closing' | 'sessions'>,
	slug: string,
	request: CodexRecoveryRequest,
): Promise<boolean> {
	const { binding } = request;
	if (!sameExitedSession(team, slug, request)) return false;
	const [activity, record, rest, hibernated, thread, running] = await Promise.all([
		readActivity(slug),
		loadAgent(slug),
		readRest(slug),
		isHibernated(slug),
		codexLaunchBinding(slug, binding.fromNonce),
		isAgentRunning(slug),
	]);
	return (
		sameExitedSession(team, slug, request) &&
		!hibernated &&
		!running &&
		(rest === undefined || rest.mode === 'awake') &&
		record?.provider === 'codex' &&
		activity?.nonce === binding.fromNonce &&
		thread === binding.thread &&
		latestSession(record)?.id === binding.thread
	);
}

async function healthySinceReadiness(slug: string, nonce: string, exitAt: number) {
	const path = join(runtimePath(slug), `${nonce}.ready`);
	try {
		const info = await lstat(path);
		return (
			info.isFile() &&
			info.nlink === 1 &&
			info.size <= 128 &&
			(await optionalText(path)) === nonce &&
			exitAt - info.mtimeMs >= codexHealthyWindowMs
		);
	} catch {
		return false;
	}
}

async function copyFaultToJeb(team: Team, slug: string, nonce: string, text: string) {
	try {
		if (!(await loadAgent('jeb'))) return;
		await sendMessage('jeb', 'jeb', text, {
			id: nonce,
			replaySafe: true,
			system: { purpose: 'codex-exit-fault', episode: nonce },
		});
	} catch {
		team.error('The Codex exit fault could not be copied to Jeb.', slug, 'codex.exit.copy');
	}
}

/** Report whether ambiguity held the seat for review. Wrapper status alone cannot permit relaunch. */
export async function recoverCodexExit(
	team: Team,
	slug: string,
	session: Session,
): Promise<boolean> {
	const nonce = session.launch.nonce;
	const evidence = await readCodexChildEvidence(slug, nonce);
	const exit = evidence?.exit;
	const exitAt = exit ? Date.parse(exit.at) : 0;
	const owned =
		exit &&
		evidence.runnerPid === session.pty.pid &&
		evidence.childPid !== session.pty.pid &&
		Date.parse(evidence.startedAt) >= Date.parse(session.launch.since) &&
		exitAt >= Date.parse(evidence.startedAt) &&
		exitAt <= Date.now();
	const config = owned ? evidence.samples.at(-1)?.metadata : undefined;
	const detail =
		config?.state === 'file' ? String(config.modifiedAtMs) : (config?.state ?? 'unknown');
	const sinceInterrupt = exitAt - (session.codexInterruptAt ?? 0);
	const ambiguous =
		!owned ||
		exit.signal === 'SIGINT' ||
		exit.signal === 2 ||
		exit.code === 130 ||
		(exit.code === 0 && exit.signal === null) ||
		(sinceInterrupt >= 0 && sinceInterrupt <= interruptWindowMs);
	const exhausted =
		owned && session.codexRecovered && !(await healthySinceReadiness(slug, nonce, exitAt));
	let message = owned
		? `Codex child exited (code ${exit.code}; config mtime ms ${detail}; launch ${nonce}).`
		: `Codex terminal exited without a verified child observation (launch ${nonce}).`;
	if (exhausted)
		message += ' The seat is down after a repeat exit before 15 minutes of ready uptime.';
	else if (ambiguous) message += ' The cause is ambiguous. Review the exit before relaunching.';
	team.error(message, slug, 'codex.exit');
	void copyFaultToJeb(team, slug, nonce, message);
	if (!owned || exhausted || ambiguous) return ambiguous;
	const thread = await codexLaunchBinding(slug, nonce);
	if (!thread) return false;
	const request = {
		previous: session,
		binding: { fromNonce: nonce, thread, expiresAt: exitAt + codexRecoveryWindowMs },
	};
	if (await canDispatchCodexRecovery(team, slug, request))
		await team.start(slug, false, 'codex-exit-recovery', request);
	return false;
}
