import { setTimeout as delay } from 'node:timers/promises';

import type { AgentRecord } from '../store.ts';
import type { LaunchChoiceResult, LaunchChoiceView } from './launch-choice-types.ts';
import type { Team } from './team.ts';

import { addActivityNote } from '../activity-notes.ts';
import { claudeTurn } from '../claude-turn-state.ts';
import { firstAnswerReader } from '../first-answer.ts';
import { restoreLaunchChoice, saveLaunchChoice } from '../launch-choice-store.ts';
import { answerText, choiceText } from '../launch-choice-text.ts';
import {
	checkedLaunchChoice,
	type LaunchChoice,
	launchOptions,
	matchesChoice,
} from '../launch-choice.ts';
import { memberLabel } from '../member-role.ts';
import { providerTurn } from '../provider-turn.ts';
import { slotLeaseStatus } from '../slot-lease.ts';
import { loadAgent } from '../store.ts';
import { readableError } from './ipc-error.ts';
import { terminalDraft } from './terminal-draft.ts';

type Session = NonNullable<ReturnType<Team['sessions']['get']>>;
type Outcome = Omit<LaunchChoiceResult, 'at'>;

const ANSWER_CHECK_MS = 3000;
/** Ten seconds in all for a session that another start has already begun. */
const START_CHECK_MS = 250;
const START_CHECKS = 40;

/** Everything that a stop would destroy, read from the session itself. */
async function blockedReason(name: string, session: Session): Promise<string | undefined> {
	const { slug, provider } = session.agent;
	const { nonce } = session.launch;
	if (session.stopUnverified) return `${name}’s last stop isn’t confirmed yet.`;
	if (terminalDraft(session.pty).draft) return `There is unsent text in ${name}’s terminal.`;
	const held = (await slotLeaseStatus()).find(
		({ lease }) => lease?.owner.seat === slug && lease.owner.nonce === nonce,
	);
	if (held) return `${name} holds slot ${held.slot}.`;
	const turn = await providerTurn(provider, slug, nonce, { missingIsUnknown: true });
	if (turn === 'busy') return `${name} is in the middle of a turn.`;
	const unknown = `Summon can’t tell whether ${name} is in the middle of a turn.`;
	if (turn) return unknown;
	if (provider !== 'claude') return undefined;
	const state = await claudeTurn(slug, nonce).catch(() => undefined);
	if (!state) return unknown;
	return state.compactions > 0 ? `${name} is compacting its conversation.` : undefined;
}

/** The operator's model and effort for one teammate: saved, applied by a restart, then confirmed. */
export function launchChoiceControl(
	team: Pick<Team, 'error' | 'publish' | 'sessions' | 'start' | 'stop'>,
	checkLaunch: (slug: string) => Promise<void>,
	wait: (milliseconds: number) => Promise<unknown> = (milliseconds) =>
		delay(milliseconds, undefined, { ref: false }),
	answers: typeof firstAnswerReader = firstAnswerReader,
) {
	const results = new Map<string, LaunchChoiceResult>();
	const changing = new Set<string>();

	const running = (slug: string): Session | undefined => {
		const session = team.sessions.get(slug);
		return session?.agent.status === 'running' ? session : undefined;
	};
	const report = (slug: string, outcome: Outcome): LaunchChoiceResult => {
		const result = { ...outcome, at: Date.now() };
		results.set(slug, result);
		// The dialog may be closed by now, so a failure must be seen without it.
		if (['different', 'ended', 'not-restarted'].includes(outcome.phase))
			team.error(outcome.text, slug, 'launch-choice');
		return result;
	};
	const note = (slug: string, text: string): Promise<void> =>
		addActivityNote(slug, text).catch((error: unknown) =>
			team.error(error, slug, 'launch-choice.note'),
		);

	/** The first answer of the new session decides. Only that session's end stops the waiting. */
	async function confirm(
		name: string,
		session: Session,
		choice: LaunchChoice,
		waiting: LaunchChoiceResult,
	): Promise<void> {
		const { slug, provider } = session.agent;
		const answered = answers(Date.parse(session.launch.since));
		const previous = waiting.previous ?? {};
		while (results.get(slug) === waiting) {
			const live = running(slug) === session;
			const record = await loadAgent(slug);
			// A session file that isn't there yet, or can't be read just now, is no answer.
			const answer = record && (await answered(record).catch(() => undefined));
			if (results.get(slug) !== waiting) return;
			if (answer) {
				const text = answerText(answer);
				if (matchesChoice(provider, choice, answer)) {
					report(slug, { phase: 'confirmed', text: `Confirmed: ${text}`, answer });
					await note(slug, choiceText(choice));
				} else
					report(slug, {
						phase: 'different',
						text: `Not confirmed: ${name} answers with ${text}.`,
						answer,
						previous,
					});
				return;
			}
			if (!live) {
				report(slug, {
					phase: 'ended',
					text: `${name}’s session ended before the first answer.`,
					previous,
				});
				return;
			}
			await wait(ANSWER_CHECK_MS);
		}
	}

	async function restart(
		name: string,
		session: Session,
		choice: LaunchChoice | undefined,
	): Promise<LaunchChoiceResult> {
		const { slug } = session.agent;
		const notRestarted = (reason: string): LaunchChoiceResult =>
			report(slug, { phase: 'not-restarted', text: `Not restarted: ${reason}` });
		const refused = await blockedReason(name, session);
		if (refused) return notRestarted(`${refused} Nothing was changed.`);
		// Saved before the stop: a wake-up in between then starts with the new choice as well.
		const previous = await saveLaunchChoice(slug, choice);
		report(slug, { phase: 'restarting', text: 'Restarting…' });
		const undo = async (reason: string): Promise<LaunchChoiceResult> => {
			await restoreLaunchChoice(slug, choice, previous);
			return notRestarted(reason);
		};
		try {
			// Saving takes a moment, and a stop doesn't ask again.
			const late =
				running(slug) === session
					? await blockedReason(name, session)
					: `${name}’s session has just ended.`;
			if (late) return await undo(`${late} Nothing was changed.`);
			const stopped = await team.stop(slug);
			if (!stopped.verified)
				return await undo(
					`the old session could not be stopped safely. Your previous choice is back. The session may still end. If it does, start ${name} again.`,
				);
		} catch (error: unknown) {
			return undo(`${readableError(error)} Your previous choice is back.`);
		}
		let problem = '';
		try {
			await team.start(slug, false);
		} catch (error: unknown) {
			problem = ` ${readableError(error)}`;
		}
		// A wake-up during the stop has reserved the start: ours then returns at once, before that
		// session exists. A start can also return without starting anything.
		for (let check = 0; !problem && !running(slug) && check < START_CHECKS; check += 1)
			await wait(START_CHECK_MS);
		const next = running(slug);
		if (!next || next === session)
			return report(slug, {
				phase: 'ended',
				text: `${name} stopped but did not start again.${problem} Your choice is saved; start ${name} to use it.`,
				previous: previous ?? {},
			});
		const waiting = report(slug, {
			phase: 'waiting',
			text: `Restarted. Waiting for ${name}’s first answer.`,
			previous: previous ?? {},
		});
		void confirm(name, next, choice ?? {}, waiting).catch((error: unknown) =>
			team.error(error, slug, 'launch-choice'),
		);
		return waiting;
	}

	async function known(slug: string): Promise<{
		record: AgentRecord;
		options: LaunchChoiceView['options'];
	}> {
		const record = await loadAgent(slug);
		if (!record) throw new Error('That teammate no longer exists.');
		const options = await launchOptions(record.provider);
		if (!options) throw new Error('Summon can’t set the model for this teammate’s program.');
		return { record, options };
	}

	return {
		view: async (slug: string): Promise<LaunchChoiceView> => {
			const { record, options } = await known(slug);
			const session = running(slug);
			// Started again since: the old failure is over, also after this session's own end.
			if (session && results.get(slug)?.phase === 'ended') results.delete(slug);
			const blocked = session && (await blockedReason(memberLabel(record), session));
			const result = results.get(slug);
			const info = record.modelInfo;
			return {
				options,
				choice: record.launchChoice ?? {},
				launch: session?.launch.nonce ?? null,
				...(info
					? {
							observed: {
								model: info.model,
								...(info.reasoning ? { effort: info.reasoning } : {}),
								at: Date.parse(info.observedAt),
							},
						}
					: {}),
				...(blocked ? { blocked } : {}),
				...(result ? { result } : {}),
			};
		},
		/** `launch` is the session the operator was looking at; another one refuses the change. */
		apply: async (
			slug: string,
			launch: string | null,
			value: unknown,
		): Promise<LaunchChoiceResult> => {
			if (changing.has(slug)) throw new Error('A change for this teammate is under way.');
			changing.add(slug);
			try {
				const { record, options } = await known(slug);
				const choice = checkedLaunchChoice(value, options);
				const name = memberLabel(record);
				const session = running(slug);
				if ((session?.launch.nonce ?? null) !== launch)
					throw new Error(`${name}’s session has changed. Please look again.`);
				if (session) {
					await checkLaunch(slug);
					return await restart(name, session, choice);
				}
				await saveLaunchChoice(slug, choice);
				await note(slug, `${choiceText(choice ?? {})} for the next start`);
				return report(slug, {
					phase: 'saved',
					text: `Saved. ${name} starts with this from now on.`,
				});
			} catch (error: unknown) {
				if (results.get(slug)?.phase === 'restarting') results.delete(slug);
				throw error;
			} finally {
				changing.delete(slug);
				await team.publish();
			}
		},
	};
}
