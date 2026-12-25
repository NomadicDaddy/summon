/**
 * The last lines of a gate run (gate.ts), which people and tools read as its result.
 *
 * smokestack owns this file and delivers it with `bun run shared-core:write`. Change it in
 * smokestack; every repository that takes it holds a byte-identical copy.
 */
import type { GateResult, Mode } from './gate.ts';

export function seconds(ms: number): string {
	return `${(ms / 1000).toFixed(1)}s`;
}

/**
 * Prints the verdict. `fullCount` is the number of steps in the full gate, so a fast run says in its
 * verdict that it was not the full gate.
 */
export function summarise(result: GateResult, mode: Mode, fullCount: number, ms: number): void {
	const scope =
		mode === 'fast' ? ` (fast subset of ${fullCount} qc steps, not the full gate)` : '';
	const replayed = result.replayed > 0 ? ` (${result.replayed} replayed from the cache)` : '';
	const skipped = result.skipped > 0 ? `, ${result.skipped} skipped` : '';
	const counts =
		`${result.selected} selected, ${result.passed} passed${replayed}${skipped}, ` +
		`${result.failures.length} failed, ${result.notRun} not run`;
	if (result.interrupted) {
		console.error(`smokestack: ${mode} INTERRUPTED${scope}: ${counts} (${seconds(ms)})`);
		return;
	}
	if (result.failures.length === 0) {
		console.info(`smokestack: ${mode} passed${scope}: ${counts} (${seconds(ms)})`);
		return;
	}
	console.error(`smokestack: ${mode} FAILED${scope}: ${counts} (${seconds(ms)})`);
	for (const failure of result.failures) {
		console.error(`  [FAIL] ${failure.name} (${failure.detail})`);
	}
}
