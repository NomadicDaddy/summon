import type { TerminalProcess } from './team.ts';

import { claudeTurn } from '../claude-turn-state.ts';
import { observeIdleDraftHold, terminalDraft } from './terminal-draft.ts';

/** Only a current receiver can release a pane hold using the native Claude turn record. */
export function observeClaudeDraftHold(
	pty: TerminalProcess,
	slug: string,
	nonce: string,
	running: () => boolean,
) {
	const observe = observeIdleDraftHold(pty);
	return async (now?: number): Promise<void> => {
		const pane = terminalDraft(pty);
		if (!pane.human) return;
		const turn = await claudeTurn(slug, nonce).catch(() => undefined);
		const idle =
			turn?.attached && turn.phase === 'idle' && !turn.draft && turn.compactions === 0;
		if (running())
			observe(pane.version, idle ? `${turn.epoch}:${turn.generation}` : undefined, now);
	};
}
