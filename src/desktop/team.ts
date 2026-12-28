import type { IPty, IPtyForkOptions } from 'node-pty';

import { randomUUID } from 'node:crypto';

import type { OwnedLaunch } from '../launch-phase-model.ts';
import type { LocalEvent } from '../local-room.ts';
import type { OperatorAwayView } from '../operator-away.ts';
import type { SessionTransitionInput } from '../session-history.ts';
import type { RoomNoticeTiming } from '../wake-part.ts';
import type { NotificationPauseView } from './notification-pause.ts';
import type { SessionStop, StopOutcome, StopReason, StopRoot } from './owned-session-stop.ts';
import type { TeamAgent, TeamEvent, TeamSnapshot } from './types.ts';

import { readActivity } from '../agent-activity.ts';
import { bunScript } from '../bun-launch.ts';
import { claudeConfigDirectory } from '../claude-config.ts';
import { claudeDelivery } from '../claude-delivery.ts';
import { isHibernated, setHibernation } from '../hibernation.ts';
import { memberLabel } from '../member-role.ts';
import { resolveRestAfterManualStart } from '../rest.ts';
import { sessionHold, uncheckedSession } from '../session-lock.ts';
import { sessionStorageArguments, sessionStorageEnvironment } from '../storage-launch.ts';
import { loadAgent, slugFor } from '../store.ts';
import {
	codexExitClusters,
	isConsoleInterruptExit,
	reportCodexExitCluster,
} from './codex-exit-clusters.ts';
import {
	canDispatchCodexRecovery,
	type CodexRecoveryRequest,
	recoverCodexExit,
	watchCodexRecoveryHold,
} from './codex-exit-recovery.ts';
import { retainEndedLaunch } from './launch-phase-view.ts';
import { recoverMissedMentionWakes } from './mention-recovery.ts';
import { captureRoot, requireVerified, stopOwnedSession } from './owned-session-stop.ts';
import { inputToOwnedTerminal, resizeOwnedTerminal } from './owned-terminal-input.ts';
import { childEnvironment, killProcessTree } from './pty-process.ts';
import { sessionTransitions } from './session-transitions.ts';
import { publicTeamSnapshot } from './team-public-snapshot.ts';
import { teamSelection } from './team-selection.ts';
import { retainFailedMention } from './team-wake-errors.ts';
import { flushTeamMentionWakes, startRoomTarget, wakeTeamMentions } from './team-wakes.ts';
import {
	stopTerminalReceivers,
	syncTerminalReceivers,
	wakeTerminalReceiver,
} from './terminal-receivers.ts';
import { settleStops } from './window-shutdown.ts';

interface Session extends SessionStop {
	launch: OwnedLaunch;
	pty: TerminalProcess;
	agent: TeamAgent;
	previousActivityNonce: string | undefined;
	terminalNotices: boolean;
	previousLaunchNonce?: string;
	codexRecovered?: boolean;
	cancelCodexRecovery?: boolean;
	codexInterruptAt?: number;
	stopCodexRecoveryHoldAlarm?: () => void;
}
export type TerminalProcess = Pick<IPty, 'pid' | 'onData' | 'onExit' | 'write' | 'resize' | 'kill'>;

/** Owns only PTYs started by this window. Existing external sessions are never adopted. */
export class Team {
	onRoomNoticeSubmitted?: (timing: RoomNoticeTiming) => void;
	notificationPause?: () => NotificationPauseView;
	operatorAway?: () => OperatorAwayView;
	stopRoot?: StopRoot;
	readonly startedAt = new Date().toISOString();
	readonly sessions = new Map<string, Session>();
	selected = '';
	closing = false;
	private readonly starting = new Map<string, Promise<void>>();
	private readonly stopping = new Map<string, Promise<StopOutcome>>();
	private readonly reported = new Set<string>();
	/** The process each teammate's unchecked lock named when it was last reported. */
	private readonly uncheckedLocks = new Map<string, number>();
	private readonly dimensions = new Map<string, { cols: number; rows: number }>();
	private readonly selectMember = teamSelection(this);
	private snapshotRequest = 0;
	private publishedSnapshot = 0;
	private lastRoster?: TeamSnapshot;
	private startsUnpublished = false;
	private publishingStarts = false;
	private readonly codexClusters = codexExitClusters(
		(cluster) =>
			reportCodexExitCluster(cluster, (message) =>
				this.error(message, undefined, 'codex.exit.cluster'),
			),
		() =>
			this.error(
				'Codex exit cluster reporting could not complete. Check the Window fault history.',
				undefined,
				'codex.exit.cluster.report',
			),
	);
	private readonly history = sessionTransitions(this.startedAt, () =>
		this.error(
			'Session history could not be saved; lifecycle evidence is incomplete.',
			undefined,
			'session-history.persistence',
		),
	);
	private readonly bun: string;
	private readonly cli: string;
	private readonly emit: (event: TeamEvent) => void;
	private readonly terminate: typeof killProcessTree;
	private readonly spawn: (
		file: string,
		args: string[],
		options: IPtyForkOptions,
	) => TerminalProcess;
	constructor(
		bun: string,
		cli: string,
		emit: (event: TeamEvent) => void,
		spawn: (file: string, args: string[], options: IPtyForkOptions) => TerminalProcess,
		terminate = killProcessTree,
	) {
		this.bun = bun;
		this.cli = cli;
		this.emit = emit;
		this.spawn = spawn;
		this.terminate = terminate;
	}

	async snapshot(): Promise<TeamSnapshot> {
		return publicTeamSnapshot(
			{
				sessions: this.sessions,
				reported: this.reported,
				emit: this.emit,
				startedAt: this.startedAt,
				selected: this.selected,
			},
			this.notificationPause?.(),
			this.operatorAway?.(),
		);
	}

	async publish(current?: () => boolean, onlyChanged = false): Promise<void> {
		const request = ++this.snapshotRequest;
		const value = await this.snapshot();
		if (
			request > this.publishedSnapshot &&
			value.selected === this.selected &&
			(current?.() ?? true)
		) {
			this.publishedSnapshot = request;
			if (onlyChanged && JSON.stringify(value) === JSON.stringify(this.lastRoster)) return;
			this.lastRoster = value;
			this.emit({ type: 'snapshot', value });
		}
	}

	/**
	 * Shows automatic starts without making them wait: the team's overview takes longer with every
	 * running teammate. One at a time; starts made meanwhile share the next one.
	 */
	private async publishStarts(): Promise<void> {
		this.startsUnpublished = true;
		if (this.publishingStarts) return;
		this.publishingStarts = true;
		try {
			while (this.startsUnpublished && !this.closing) {
				this.startsUnpublished = false;
				await this.publish(() => !this.closing);
			}
		} catch (error: unknown) {
			this.error(error);
		} finally {
			this.publishingStarts = false;
		}
	}

	async select(name: string): Promise<void> {
		await this.selectMember(name);
	}

	async start(
		name: string,
		select = true,
		reason: SessionTransitionInput['reason'] = 'operator',
		recovery?: CodexRecoveryRequest,
	): Promise<void> {
		if (this.closing) throw new Error('The team is shutting down.');
		const slug = slugFor(name);
		const previous = this.sessions.get(slug);
		let waitForRecoveryReservation = false;
		if (
			!recovery &&
			previous?.agent.provider === 'codex' &&
			previous.agent.status === 'exited'
		) {
			if (reason !== 'operator' && reason !== 'unhibernate') {
				this.error(
					`${slug} was not woken: Codex exited. Start it explicitly in the Window.`,
					slug,
					'codex.exit.start-held',
				);
				return;
			}
			previous.cancelCodexRecovery = true;
			waitForRecoveryReservation = true;
		}
		if (await isHibernated(slug)) {
			// Only somebody who starts it by hand wants to know why nothing happens.
			if (reason === 'operator')
				this.emit({
					type: 'error',
					message: `${slug} was not started: hibernated by the operator.`,
					slug,
				});
			return;
		}
		if (recovery || waitForRecoveryReservation) await this.starting.get(slug);
		if (this.starting.has(slug)) return;
		const reservation = Promise.withResolvers<undefined>();
		this.starting.set(slug, reservation.promise);
		try {
			if (select) await this.selectMember(slug, false);
			else if (!(await loadAgent(slug))) throw new Error('Agent no longer exists.');
			await this.stopping.get(slug);
			this.ensureOpen();
			if (this.sessions.get(slug)?.agent.status === 'running') return;
			const byOperator = reason === 'operator' || reason === 'unhibernate';
			if (await this.heldElsewhere(slug, byOperator)) return;
			const record = await loadAgent(slug);
			if (!record) throw new Error('Agent no longer exists.');
			const env = sessionStorageEnvironment(childEnvironment());
			const launch = { nonce: randomUUID(), since: new Date().toISOString() };
			const args = [
				...bunScript(this.cli),
				'__session',
				slug,
				...sessionStorageArguments(),
				'--launch-nonce',
				launch.nonce,
			];
			const liveClaude = record.provider === 'claude' && (await claudeDelivery()) === 'live';
			if (liveClaude) args.push('--claude-mail-channel');
			else if (record.provider === 'claude') args.push('--claude-checkpoint');
			this.ensureOpen();
			const dimensions = this.dimensions.get(slug) ?? { cols: 100, rows: 30 };
			const terminalNotices =
				['grok', 'kilo'].includes(record.provider) ||
				(record.provider === 'claude' && !liveClaude);
			const previousActivityNonce = (await readActivity(slug))?.nonce;
			if (recovery) {
				if (!(await canDispatchCodexRecovery(this, slug, recovery))) return;
				args.push('--codex-recovery', JSON.stringify(recovery.binding));
			}
			this.ensureOpen();
			this.emit({ type: 'reset', slug });
			const pty = this.spawn(this.bun, args, {
				cwd: record.cwd,
				env,
				...dimensions,
				name: 'xterm-256color',
			});
			const agent: TeamAgent = {
				...(record.provider === 'claude'
					? {
							claudeConfigDir: claudeConfigDirectory(record),
							claudeConfigInherited: record.claudeConfigDir === undefined,
						}
					: {}),
				slug,
				name: memberLabel(record),
				memberType: record.memberType ?? 'teammate',
				provider: record.provider,
				cwd: record.cwd,
				status: 'running',
			};
			const previousLaunchNonce = this.sessions.get(slug)?.launch.nonce;
			const session: Session = {
				pty,
				agent,
				previousActivityNonce,
				terminalNotices,
				launch,
				rootStartedAt: captureRoot(this, pty.pid, slug, launch),
				...(previousLaunchNonce ? { previousLaunchNonce } : {}),
				...(recovery ? { codexRecovered: true } : {}),
			};
			this.sessions.set(slug, session);
			// Earlier projections may still describe the seat before this launch.
			this.publishedSnapshot = this.snapshotRequest;
			if (recovery)
				session.stopCodexRecoveryHoldAlarm = watchCodexRecoveryHold(
					this,
					slug,
					session,
					recovery.binding.fromNonce,
				);
			const recorded = this.history.recordSession(session, 'started', reason);
			pty.onData((data) => this.emit({ type: 'output', slug, data }));
			pty.onExit(({ exitCode }) => {
				this.ended(slug, session, exitCode);
			});
			await recorded;
			if (reason === 'operator' || reason === 'unhibernate')
				await resolveRestAfterManualStart(slug, launch.nonce).catch((error: unknown) =>
					this.error(error, slug),
				);
			if (!select) void this.publishStarts();
		} finally {
			this.starting.delete(slug);
			reservation.resolve(undefined);
			// Publish the current selection even when the launch failed or was already running.
			if (select)
				void this.publish(() => !this.closing).catch((error: unknown) =>
					this.error(error, slug),
				);
		}
	}

	/** A session elsewhere reads the Room itself. One that can't be checked may not exist, so say so. */
	private async heldElsewhere(slug: string, always: boolean): Promise<boolean> {
		const hold = await sessionHold(slug);
		if (hold.state !== 'unchecked') {
			this.uncheckedLocks.delete(slug);
			return hold.state === 'running';
		}
		if (always || this.uncheckedLocks.get(slug) !== hold.pid)
			this.error(uncheckedSession(slug, hold.pid), slug);
		this.uncheckedLocks.set(slug, hold.pid);
		return true;
	}

	async wakeMentions(event: LocalEvent): Promise<void> {
		await wakeTeamMentions(this, event);
	}

	async recoverMissedMentionWakes(
		events: readonly LocalEvent[],
		since: string | null | undefined,
	): Promise<void> {
		await recoverMissedMentionWakes(
			events,
			since,
			(slug) => this.sessions.get(slug)?.agent.status === 'running',
			(slug, event) => startRoomTarget(this, slug, event, 'recovery'),
			(slug, through, error) => retainFailedMention(this, slug, through, error),
		);
		await this.flushPendingMentionWakes();
	}

	async flushPendingMentionWakes(): Promise<void> {
		await flushTeamMentionWakes(this);
	}

	async input(slug: string, data: string, humanInput = true): Promise<void> {
		await inputToOwnedTerminal(
			slug,
			data,
			humanInput,
			() => this.sessions.get(slug),
			wakeTerminalReceiver,
		);
	}

	async hibernate(slug: string, active: boolean): Promise<void> {
		await setHibernation(slug, active);
		await this.syncHibernation();
		if (!active) await this.start(slug, false, 'unhibernate');
		await this.publish();
	}

	async syncHibernation(): Promise<void> {
		await syncTerminalReceivers(this);
	}

	private ensureOpen(): void {
		if (this.closing) throw new Error('The team is shutting down.');
	}

	private ended(slug: string, session: Session, exitCode?: number): void {
		if (this.sessions.get(slug) !== session || session.agent.status !== 'running') return;
		const endedAt = Date.now();
		session.stopCodexRecoveryHoldAlarm?.();
		void this.history.ended(session, exitCode);
		this.emit({
			type: 'output',
			slug,
			data: session.stopRequested
				? '\r\n[Session stopped]\r\n'
				: `\r\n[Session ended: ${exitCode}]\r\n`,
		});
		void this.publish().catch((error: unknown) => this.error(error));
		if (!session.stopRequested)
			void retainEndedLaunch(this, slug, session).catch((error: unknown) =>
				this.error(error, slug, 'launch'),
			);
		if (!session.stopRequested && session.agent.provider === 'codex') {
			const heldForReview = recoverCodexExit(this, slug, session).catch(() => {
				this.error(
					'Codex recovery could not verify dispatch.',
					slug,
					'codex.exit.recovery',
				);
				return false;
			});
			if (!this.closing && isConsoleInterruptExit(exitCode))
				this.codexClusters.observe(slug, endedAt, heldForReview);
		}
	}

	resize(slug: string, cols: number, rows: number): void {
		resizeOwnedTerminal(slug, cols, rows, this.dimensions, this.sessions);
	}

	stop(slug: string, reason: StopReason = 'operator'): Promise<StopOutcome> {
		const session = this.sessions.get(slug);
		if (session?.agent.status === 'exited') session.cancelCodexRecovery = true;
		const previous = this.stopping.get(slug);
		if (previous) return previous;
		const pending = stopOwnedSession(
			this,
			slug,
			reason,
			this.history,
			this.terminate,
			(session) => this.ended(slug, session),
		).finally(() => {
			if (this.stopping.get(slug) === pending) this.stopping.delete(slug);
		});
		this.stopping.set(slug, pending);
		return pending;
	}

	async shutdown(): Promise<void> {
		this.closing = true;
		try {
			await settleStops([
				stopTerminalReceivers(this),
				...[...this.sessions.keys()].map((slug) =>
					requireVerified(this.stop(slug, 'window-close')),
				),
			]);
		} finally {
			await Promise.all([this.history.flush(), this.codexClusters.flush()]);
		}
	}

	error(error: unknown, slug?: string, source?: string): void {
		this.emit({
			type: 'error',
			message: error instanceof Error ? error.message : String(error),
			...(slug === undefined ? {} : { slug }),
			...(source === undefined ? {} : { source }),
		});
	}
}
