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
	launchedAt: number,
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
			busy = await codexHoldsNotices(name, nonce, launchedAt).catch(() => false);
			return !busy;
		},
		/** True once, when the turn that holds notices is over, so that the receiver looks at once. */
		holdEnded: async (): Promise<boolean> => {
			if (!busy) return false;
			const finishedAt = await codexTurnFinished(name, nonce).catch(() => undefined);
			if (finishedAt === undefined) return false;
			// A receiver that is halted or resting never asks again, so nothing else would clear this.
			busy = false;
			return true;
		},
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
