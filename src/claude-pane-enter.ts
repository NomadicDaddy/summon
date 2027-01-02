import { z } from 'zod';

/**
 * The turn that was running when a pane Enter cleared it from the record, and whether it has ended.
 * An Enter that submits is followed by a native submit, which restores the turn and drops this. An
 * Enter on an empty box is followed by nothing, so without this the record would stay busy after
 * that turn's own completion (measured on January 1, 2027: three and a half hours without notices).
 * It proves nothing by itself: only Claude's own idle report after the turn's end may use it.
 */
export const paneEnterSchema = z
	.object({ turn: z.string().min(1).max(128), ended: z.boolean() })
	.strict();

type PaneEnter = z.infer<typeof paneEnterSchema>;

interface Entered {
	attached: boolean;
	phase: string;
	turn: string | null;
	paneEnter?: PaneEnter | undefined;
}

/** Input that may begin another turn withdraws an end already seen; a running turn keeps its note. */
export function withoutEndedTurn(state: Pick<Entered, 'paneEnter'>): PaneEnter | undefined {
	return state.paneEnter?.ended ? undefined : state.paneEnter;
}

/** What an Enter leaves behind: the turn it clears, or the one an earlier Enter cleared. */
export function paneEnterAfter(state: Entered): PaneEnter | undefined {
	if (state.attached && state.phase === 'busy' && state.turn)
		return { turn: state.turn, ended: false };
	return withoutEndedTurn(state);
}

/** The forgotten turn's own completion, for whatever reason it ended; any other changes nothing. */
export function paneEnterEnded(state: Entered, turn: string | null): PaneEnter | undefined {
	return state.paneEnter && state.paneEnter.turn === turn
		? { ...state.paneEnter, ended: true }
		: state.paneEnter;
}
