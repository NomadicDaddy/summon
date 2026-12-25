/**
 * Settles a step that exited 0: a pass, the skip its gate reported, or a failure.
 *
 * A cached step's key and inputs are resolved again before its pass is reported (cache.ts). When
 * they moved while it ran, or cannot be read again, the step checked a tree that is no longer the
 * one being gated, so it fails with that reason and is never counted as passed. A step with no
 * cache block, or one that is uncacheable or could not be keyed, has nothing to compare: its exit 0
 * passes as before.
 *
 * smokestack owns this file and delivers it with `bun run shared-core:write`. Change it in
 * smokestack; every repository that takes it holds a byte-identical copy.
 */
import type { CacheSession } from './cache.ts';
import type { Step } from './config.ts';
import type { GateOptions, GateResult } from './gate.ts';
import type { StepStatus } from './result-file.ts';

import { seconds } from './gate-summary.ts';
import { classifyExit0 } from './skip-report.ts';

type Assessed = Exclude<Awaited<ReturnType<CacheSession['assess']>>, { replay: true }>;

/** Records what happened to one selected step, for the result file (result-file.ts). */
export function note(
	result: GateResult,
	name: string,
	status: StepStatus,
	durationMs: null | number = null,
	reason: null | string = null,
): void {
	(result.steps ??= []).push({ durationMs, name, reason, status });
}

/**
 * After an exit 0: a pass, the skip its gate reported (a fail under `onSkip: "fail"`), or a
 * failure because the step's tree moved while it ran.
 */
export async function settleExit0(
	step: Step,
	options: GateOptions,
	result: GateResult,
	report: string,
	ms: number,
	assessed: Assessed | null,
): Promise<void> {
	const { cache } = options;
	const took = seconds(ms);
	const verdict = classifyExit0(report, step.onSkip ?? 'skip');
	if (verdict.kind !== 'pass' && assessed !== null) cache?.forget(step);
	if (verdict.kind === 'fail') {
		console.error(`[FAIL] ${step.name} (${verdict.why}) ${took}`);
		result.failures.push({ detail: verdict.detail, name: step.name });
		note(result, step.name, 'fail', ms);
		return;
	}
	if (verdict.kind === 'skipped') {
		console.info(`[SKIPPED] ${step.name} (${verdict.reason}) ${took}`);
		result.skipped += 1;
		note(result, step.name, 'skip', ms, verdict.reason);
		return;
	}
	const before = assessed?.before ?? null;
	const recorded = cache !== null && before !== null ? await cache.record(step, before) : null;
	if (recorded?.kind === 'unknown-tree') {
		console.error(`[FAIL] ${step.name} (${recorded.why}) ${took}`);
		result.failures.push({ detail: recorded.why, name: step.name });
		note(result, step.name, 'fail', ms, recorded.why);
		return;
	}
	console.info(`[PASS] ${step.name} ${took}`);
	result.passed += 1;
	note(result, step.name, 'pass', ms);
	if (recorded !== null) console.info(`    cache: ${recorded.note}`);
}
