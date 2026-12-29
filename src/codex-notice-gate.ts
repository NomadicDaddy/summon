import { codexHoldsNotices, codexTurnFinished } from './codex-turn.ts';
import { noticesHeldPrefix } from './mail-session.ts';

/**
 * Only positive evidence of a running turn holds ordinary notices: read coverage does not finish a
 * native turn, and Codex shows a queued notice only once the turn is over, when its posts have often
 * been read. The evidence is the daemon's answer or, where no daemon runs, the thread's own log.
 * Without any, including after a failed read, notices go out, because holding on it left seats deaf
 * to all ordinary work. Coalescing and the pre-send rechecks still apply, and a missing answer is
 * never reported as verified idle.
 */
export function codexNoticeGate(
	name: string,
	nonce: string,
	predecessorRead?: () => Promise<boolean>,
) {
	let busy = false;
	let predecessorHeld = false;
	return {
		noticeCheckWhenPending: true,
		noticeAllowed: async (): Promise<boolean> => {
			predecessorHeld = predecessorRead
				? !(await predecessorRead().catch(() => false))
				: false;
			if (predecessorHeld) return false;
			busy = await codexHoldsNotices(name, nonce).catch(() => false);
			return !busy;
		},
		/** Whether the turn that holds notices is over by now, so that the receiver can look at once. */
		holdEnded: async (): Promise<boolean> =>
			busy && (await codexTurnFinished(name, nonce).catch(() => undefined)) !== undefined,
		noticeHold: (pending: boolean): Promise<string | null> => {
			// Consumed work cannot lend its old busy observation to an empty cycle. Fresh work
			// still goes through noticeAllowed; clearing this label never establishes native idle.
			if (!pending) {
				busy = false;
				predecessorHeld = false;
			}
			if (predecessorHeld)
				return Promise.resolve(
					`${noticesHeldPrefix}Codex recovery pending previous launch read coverage.`,
				);
			return Promise.resolve(busy ? `${noticesHeldPrefix}Codex native busy.` : null);
		},
	};
}
