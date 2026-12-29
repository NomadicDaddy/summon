import { join } from 'node:path';
import { z } from 'zod';

import { atomicWrite, optionalText } from './mail-files.ts';
import { ownMailbox } from './mail-identity.ts';
import { runtimePath } from './mail-session.ts';
import { retainWakeError } from './wake-errors.ts';

const room = z
	.object({
		result: z.enum([
			'queued-hold',
			'no-work',
			'not-addressed',
			'checkpoint-covered',
			'batching',
			'eligible',
		]),
		committed: z.number().int().nonnegative(),
		advertised: z.number().int().nonnegative(),
		holdThrough: z.number().int().nonnegative(),
		deadline: z.number().optional(),
	})
	.strict();

const decision = z
	.object({
		stage: z.string().max(80),
		result: z.string().max(80),
		room: room.optional(),
		checkpoint: z.object({ id: z.string().max(40), roomThrough: z.number() }).optional(),
		sources: z
			.array(z.object({ source: z.string().max(16), through: z.number() }))
			.max(5)
			.optional(),
		submission: z
			.string()
			.regex(/^[a-f0-9]{64}$/)
			.optional(),
	})
	.strict();
const record = z.object({
	check: decision,
	firstAt: z.number(),
	lastAt: z.number(),
	count: z.number(),
});
const history = z.object({
	nonce: z.string(),
	records: z.array(record).max(32),
});

export type RoomWakeDecision = z.infer<typeof room>;
export type WakeDecision = z.infer<typeof decision>;
const file = (name: string) => join(runtimePath(name), 'wake-decisions.json');

async function read(name: string) {
	ownMailbox(name);
	const raw = await optionalText(file(name));
	if (!raw) return;
	if (Buffer.byteLength(raw) > 64_000) throw new Error('Wake decision history is oversized.');
	return history.parse(JSON.parse(raw) as unknown);
}

export async function latestWakeDecision(name: string, nonce: string) {
	const value = await read(name);
	return value?.nonce === nonce ? value.records.at(-1) : undefined;
}

/** How old the saved time of an unchanged decision may get before it is renewed. */
const RENEW_MS = 60_000;
/** Identical checks since the last save, by file, so that the row's count stays right. */
const unsaved = new Map<string, number>();

/**
 * Consecutive identical decisions share one row. Its time and count are saved at most once a minute,
 * because a receiver decides the same thing again at every change around its seat.
 */
export async function saveWakeDecision(
	name: string,
	nonce: string,
	check: WakeDecision,
	now = Date.now(),
) {
	const path = file(name);
	try {
		const normalized = decision.parse(check);
		const previous = await read(name);
		const records = previous?.nonce === nonce ? previous.records : [];
		const last = records.at(-1);
		const waiting = unsaved.get(path) ?? 0;
		if (last && JSON.stringify(last.check) === JSON.stringify(normalized)) {
			// A clock set back must not keep the old time for good.
			if (now >= last.lastAt && now - last.lastAt < RENEW_MS) {
				unsaved.set(path, waiting + 1);
				return;
			}
			last.lastAt = now;
			last.count += waiting + 1;
		} else {
			if (last) last.count += waiting;
			records.push({ check: normalized, firstAt: now, lastAt: now, count: 1 });
		}
		unsaved.delete(path);
		await atomicWrite(path, JSON.stringify({ nonce, records: records.slice(-32) }));
	} catch {
		await retainWakeError(
			name,
			'wake decision persistence',
			new Error('Wake decision history could not be saved.'),
		).catch(() => undefined);
	}
}
