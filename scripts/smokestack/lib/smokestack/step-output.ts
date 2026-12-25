/**
 * Forwards a step's piped output to the console and its log (step-log.ts) at the pace of the
 * slower of the two. A step with a log has its output piped, so without this a chatty step and a
 * slow console or disk would make the runner buffer without bound.
 *
 * smokestack owns this file and delivers it with `bun run shared-core:write`. Change it in
 * smokestack; every repository that takes it holds a byte-identical copy.
 */
import type { Readable, Writable } from 'node:stream';

/** The sink events that end its hold on the source: drained, failed or gone. */
const SETTLING = ['close', 'drain', 'error'] as const;

/**
 * Sends each chunk `from` gives to every sink, pausing `from` while any sink is full and resuming
 * once each has drained, so a chatty step and a slow console or disk never buffer without bound.
 * A sink that fails or closes is skipped, and that resumes `from` too: the step must never block
 * on a pipe nobody reads.
 */
export function forward(from: Readable, sinks: readonly Writable[]): void {
	const full = new Set<Writable>();
	const settle = (sink: Writable): void => {
		full.delete(sink);
		if (full.size === 0) from.resume();
	};
	// One set of listeners per sink, removed when `from` closes: the console streams outlive
	// every step, and listeners left on them per logged step would pile up across the gate.
	const listeners = sinks.map((sink) => {
		const onSettled = (): void => settle(sink);
		for (const event of SETTLING) sink.on(event, onSettled);
		return { onSettled, sink };
	});
	from.once('close', () => {
		for (const { onSettled, sink } of listeners) {
			for (const event of SETTLING) sink.off(event, onSettled);
		}
	});
	from.on('data', (chunk: Buffer) => {
		for (const sink of sinks) {
			if (sink.errored !== null || sink.destroyed) continue;
			if (!sink.write(chunk)) full.add(sink);
		}
		if (full.size > 0) from.pause();
	});
}
