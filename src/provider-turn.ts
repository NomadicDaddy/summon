import type { Provider } from './store.ts';

import { claudeTurn } from './claude-turn-state.ts';
import { codexIdleEvidence, codexTurn } from './codex-turn.ts';
import { grokTurn } from './grok-turn-state.ts';
import { kiloTurn } from './kilo-turn-state.ts';

function storedTurn(provider: Exclude<Provider, 'codex'>, slug: string, nonce: string) {
	if (provider === 'claude') return claudeTurn(slug, nonce);
	if (provider === 'kilo') return kiloTurn(slug, nonce);
	return grokTurn(slug, nonce);
}

/** Codex names its last finished turn. Claude, Grok and Kilo expose a generation across scans. */
export async function idleTurnEvidence(provider: Provider, slug: string, nonce: string) {
	if (provider === 'codex') return codexIdleEvidence(slug, nonce);
	const state = await storedTurn(provider, slug, nonce);
	if (state?.phase !== 'idle') return;
	if ('attached' in state && (!state.attached || state.compactions > 0)) return;
	return String(state.generation);
}

/**
 * Current-launch provider evidence, distinct from the teammate's self-reported activity.
 * Codex reads its bound thread's live daemon status, or else a finished turn in that thread's log,
 * and fails closed without either.
 * Other providers' missing records retain their existing policy unless the caller asks for
 * missing evidence to count as unknown; old launches never count.
 */
export async function providerTurn(
	provider: Provider,
	slug: string,
	nonce: string,
	options: { missingIsUnknown?: boolean } = {},
): Promise<'busy' | 'unknown' | undefined> {
	if (provider === 'codex') {
		const phase = await codexTurn(slug, nonce).catch(() => 'unknown' as const);
		return phase === 'idle' ? undefined : phase;
	}
	let state;
	try {
		state = await storedTurn(provider, slug, nonce);
	} catch {
		// Malformed, mismatched or unreadable evidence must not be treated as observed idle.
		return 'unknown';
	}
	if (state === undefined && options.missingIsUnknown) return 'unknown';
	return state?.phase === 'busy' || state?.phase === 'unknown' ? state.phase : undefined;
}
