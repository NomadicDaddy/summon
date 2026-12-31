import { dirname } from 'node:path';

import { codexBinding, type OwnedCodexLaunch } from './codex-binding.ts';
import { codexTurnFinishedAt, codexTurnRunning } from './codex-turn-log.ts';
import { type CodexTurnPhase, readCodexThreadStatuses } from './codex-turn-rpc.ts';
import { runtimePath } from './mail-session.ts';

const rosterTtl = 15_000;
const rosterCache = new Map<string, { phase: CodexTurnPhase; at: number }>();
const rosterRefreshes = new Set<string>();

function cacheKey(launch: OwnedCodexLaunch, thread: string): string {
	return `${runtimePath(launch.name)}\0${launch.nonce}\0${thread}`;
}

/**
 * The daemon's word for each thread. Where it has none, the thread's own log can still show that the
 * last turn has finished. It never makes a turn busy: one that broke off would hold notices for good.
 */
async function threadPhases(
	launches: readonly { launch: OwnedCodexLaunch; thread: string | undefined }[],
): Promise<Map<string, CodexTurnPhase>> {
	const bound = launches.flatMap(({ launch, thread }) => (thread ? [{ launch, thread }] : []));
	const phases = await readCodexThreadStatuses([...new Set(bound.map(({ thread }) => thread))]);
	await Promise.all(
		bound.map(async ({ launch, thread }) => {
			if ((phases.get(thread) ?? 'unknown') !== 'unknown') return;
			if ((await codexTurnFinishedAt(launch, thread).catch(() => undefined)) !== undefined)
				phases.set(thread, 'idle');
		}),
	);
	return phases;
}

/** Batch only owned, current launch bindings; no title, transcript or other thread is selected. */
export async function codexTurns(
	launches: readonly OwnedCodexLaunch[],
): Promise<Map<string, CodexTurnPhase>> {
	const phases = new Map<string, CodexTurnPhase>(launches.map(({ name }) => [name, 'unknown']));
	const bound = await Promise.all(
		launches.map(async (launch) => ({
			launch,
			thread: await codexBinding(launch).catch(() => undefined),
		})),
	);
	const observed = await threadPhases(bound);
	for (const { launch, thread } of bound) {
		// A clear, relaunch or rebind during the read cannot lend its idle to the earlier launch.
		if (thread && (await codexBinding(launch).catch(() => undefined)) === thread)
			phases.set(launch.name, observed.get(thread) ?? 'unknown');
	}
	return phases;
}

export async function codexTurn(name: string, nonce: string): Promise<CodexTurnPhase> {
	return (await codexTurns([{ name, nonce }])).get(name) ?? 'unknown';
}

/**
 * Whether a notice sent now would wait behind a running turn. The log may say so where the daemon has
 * no answer, but only for notices, which lose nothing by it: every other reader still sees unknown.
 */
export async function codexHoldsNotices(
	name: string,
	nonce: string,
	launchedAt: number,
): Promise<boolean> {
	const phase = await codexTurn(name, nonce);
	if (phase !== 'unknown') return phase === 'busy';
	const thread = await codexBinding({ name, nonce });
	return !!thread && codexTurnRunning(thread, launchedAt);
}

/** When the last turn finished, by the log alone; undefined unless it is over. */
export async function codexTurnFinished(name: string, nonce: string): Promise<number | undefined> {
	const thread = await codexBinding({ name, nonce });
	return thread ? codexTurnFinishedAt({ name, nonce }, thread) : undefined;
}

/**
 * Idle evidence that differs after every turn the log shows, so that a short turn between two looks
 * is noticed. Undefined unless the turn is over.
 */
export async function codexIdleEvidence(name: string, nonce: string): Promise<string | undefined> {
	if ((await codexTurn(name, nonce)) !== 'idle') return;
	const at = await codexTurnFinished(name, nonce).catch(() => undefined);
	return `idle:${String(at ?? '')}`;
}

/** Roster observations expire after 15 s; Stop and rest use the uncached readers above. */
export async function codexRosterTurns(
	launches: readonly OwnedCodexLaunch[],
): Promise<Map<string, CodexTurnPhase>> {
	const phases = new Map<string, CodexTurnPhase>(launches.map(({ name }) => [name, 'unknown']));
	const bound = await Promise.all(
		launches.slice(0, 64).map(async (launch) => {
			const thread = await codexBinding(launch).catch(() => undefined);
			return { launch, thread, key: thread ? cacheKey(launch, thread) : undefined };
		}),
	);
	const now = Date.now();
	const stale = bound.filter(({ launch, key }) => {
		const cached = key ? rosterCache.get(key) : undefined;
		if (cached && now >= cached.at && now - cached.at < rosterTtl) {
			phases.set(launch.name, cached.phase);
			return false;
		}
		return key !== undefined;
	});
	const first = stale[0];
	if (!first) return phases;
	const store = dirname(runtimePath(first.launch.name));
	if (rosterRefreshes.has(store)) return phases;
	rosterRefreshes.add(store);
	// Do not await the daemon from the 2 s roster poll, including the first observation.
	void (async () => {
		const observed = await threadPhases(stale).catch(() => new Map<string, CodexTurnPhase>());
		for (const { launch, thread, key } of stale) {
			if (
				thread &&
				key &&
				cacheKey(launch, thread) === key &&
				(await codexBinding(launch).catch(() => undefined)) === thread
			) {
				rosterCache.set(key, { phase: observed.get(thread) ?? 'unknown', at: Date.now() });
				while (rosterCache.size > 64) {
					const oldest = rosterCache.keys().next().value;
					if (oldest === undefined) break;
					rosterCache.delete(oldest);
				}
			}
		}
	})()
		.catch(() => {})
		.finally(() => rosterRefreshes.delete(store));
	return phases;
}
