import { join } from 'node:path';

import { atomicWrite } from '../mail-files.ts';
import { plainProblem } from '../retention-files.ts';
import { runRetention } from '../retention-run.ts';
import { appendRuntimeFault } from '../runtime-faults.ts';
import { storageRoot } from '../store.ts';

/** Starts well after the window is ready, so opening it and resuming teammates come first. */
const START_DELAY_MS = 120_000;
/** About as long as a batch of deletions takes, so the pass uses at most half of one core. */
const PAUSE_MS = 1000;

async function warn(text: string): Promise<void> {
	await appendRuntimeFault(
		{
			level: 'warning',
			source: 'mail.retention',
			text: `Mail clean-up: ${text.slice(0, 1024)}`,
		},
		new Date().toISOString(),
	).catch(() => undefined);
}

/**
 * One clean-up pass per window. It runs in the window's own process and stops when that closes;
 * the next window carries on. A store without a release does nothing and says nothing.
 */
export function startRetention(closing: () => boolean, delayMs = START_DELAY_MS): () => void {
	let ended = false;
	const stopped = (): boolean => ended || closing();
	const pass = async (): Promise<void> => {
		if (stopped()) return;
		const startedAt = new Date().toISOString();
		const report = await runRetention('delete', { stopped, pauseMs: PAUSE_MS });
		if (!report) return;
		const problems = Object.entries(report.seats).flatMap(([name, { problem }]) =>
			problem ? [`${name}: ${problem}`] : [],
		);
		if (report.schedules.problem)
			problems.unshift(`scheduled runs: ${report.schedules.problem}`);
		if (report.problem) problems.unshift(report.problem);
		// Closing the window is ordinary, not a fault.
		if (problems.length && !stopped()) await warn(problems.join(' '));
		const saved = { ...report, startedAt, finishedAt: new Date().toISOString() };
		await atomicWrite(
			join(storageRoot(), 'logs', 'retention.json'),
			`${JSON.stringify(saved)}\n`,
		);
	};
	const timer = setTimeout(() => {
		pass().catch(async (error: unknown) => {
			await warn(plainProblem(error));
		});
	}, delayMs);
	return () => {
		ended = true;
		clearTimeout(timer);
	};
}
