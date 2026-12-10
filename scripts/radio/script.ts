// The Summon Radio script format (plan r9 section 3). A script names a fabricated team and a timed
// list of Team Window actions. Validation is pure: a script that fails stops before anything is
// written or launched, and the message names the step.
import { z } from 'zod';

import { boardStates } from '../../src/board-states.ts';
import { providers } from '../../src/store.ts';
import { planLive } from './live-plan.ts';

// Maintenance is left out on purpose: it opens as a modal over the roster and hides the Simulated
// team mark, which spec 3 requires in every frame of every run.
export const screens = ['teamRoom', 'board', 'diary', 'repos', 'schedules'] as const;
export type Screen = (typeof screens)[number];
const targets = ['composer'] as const;

// No text may wake or command a seat: an @ mention starts a session (team-wakes.ts), and
// `--hibernate` / `--unhibernate` are operator commands (hibernation.ts).
const safeText = (max: number) =>
	z
		.string()
		.trim()
		.min(1)
		.max(max)
		.refine((value) => !value.includes('@') && !value.includes('--'), {
			error: 'text may not contain "@" or "--"',
		});
const name = z.string().regex(/^[A-Za-z][A-Za-z0-9_-]{0,31}$/);

const seat = z
	.object({
		name,
		provider: z.enum(providers),
		expertise: safeText(500),
		domain: safeText(500).optional(),
	})
	.strict();
const post = z
	.object({
		from: name,
		text: safeText(2000),
		replyTo: z.number().int().positive().nullable(),
		minutesAgo: z.number().int().min(0).max(10_080),
	})
	.strict();
const card = z
	.object({
		title: safeText(200),
		project: safeText(200),
		owner: name,
		state: z.enum(boardStates),
		description: safeText(2000),
	})
	.strict();
const schedule = z
	.object({
		owner: name,
		title: safeText(120),
		everyMinutes: z.number().int().min(1),
		prompt: safeText(2000),
	})
	.strict();
export const storeSchema = z
	.object({
		seats: z.array(seat).min(1).max(8),
		room: z.array(post).max(200),
		board: z.array(card).max(20),
		schedules: z.array(schedule).max(5),
	})
	.strict();
export type StoreSpec = z.infer<typeof storeSchema>;

const at = z.number().min(0);
const stepSchema = z.discriminatedUnion('do', [
	z.object({ at, do: z.literal('open'), screen: z.enum(screens) }).strict(),
	z.object({ at, do: z.literal('close'), screen: z.enum(screens) }).strict(),
	z.object({ at, do: z.literal('select'), seat: name }).strict(),
	z
		.object({
			at,
			do: z.literal('type'),
			target: z.enum(targets),
			text: safeText(1000),
			cps: z.number().min(1).max(60),
		})
		.strict(),
	z.object({ at, do: z.literal('send') }).strict(),
	z.object({ at, do: z.literal('wait') }).strict(),
	// A fictional seat's message, written into the store during the take (live-steps plan r3).
	z
		.object({
			at,
			do: z.literal('post'),
			from: name,
			text: safeText(2000),
			replyTo: z.number().int().positive().nullable(),
		})
		.strict(),
	// A board card moved to another state during the take, named by its unique title.
	z
		.object({ at, do: z.literal('move'), card: safeText(200), state: z.enum(boardStates) })
		.strict(),
]);
export type Step = z.infer<typeof stepSchema>;
export interface Script {
	duration: number;
	store: StoreSpec;
	steps: Step[];
}

function describe(index: number, value: unknown): string {
	const action =
		value && typeof value === 'object' && 'do' in value ? String(value.do) : 'unknown action';
	return `step ${String(index)} (${action})`;
}

function issueText(error: z.ZodError): string {
	return error.issues
		.map((issue) => `${issue.path.join('.') || 'value'}: ${issue.message}`)
		.join('; ');
}

/** Parse and check a script, throwing an error that names the first step at fault. */
export function parseScript(raw: unknown): Script {
	if (!raw || typeof raw !== 'object') throw new Error('The script must be a JSON object.');
	const { duration, store, steps, ...rest } = raw as Record<string, unknown>;
	const extra = Object.keys(rest);
	if (extra.length) throw new Error(`Unknown script field: ${extra.join(', ')}.`);
	if (typeof duration !== 'number' || !Number.isFinite(duration) || duration <= 0)
		throw new Error('The script needs a positive "duration" in seconds.');
	const storeResult = storeSchema.safeParse(store);
	if (!storeResult.success) throw new Error(`store: ${issueText(storeResult.error)}`);
	if (!Array.isArray(steps) || steps.length === 0) throw new Error('The script needs steps.');
	const seats = new Set(storeResult.data.seats.map((entry) => entry.name.toLowerCase()));
	const parsed: Step[] = [];
	for (const [index, value] of (steps as unknown[]).entries()) {
		if (
			value &&
			typeof value === 'object' &&
			'screen' in value &&
			value.screen === 'maintenance'
		)
			throw new Error(
				`${describe(index, value)}: Maintenance is not a Radio screen; its modal hides the Simulated team mark.`,
			);
		const result = stepSchema.safeParse(value);
		if (!result.success)
			throw new Error(`${describe(index, value)}: ${issueText(result.error)}`);
		const step = result.data;
		const previous = parsed.at(-1);
		if (previous && step.at <= previous.at)
			throw new Error(`${describe(index, step)}: "at" must be later than the step before.`);
		if (step.do === 'select' && !seats.has(step.seat.toLowerCase()))
			throw new Error(`${describe(index, step)}: seat "${step.seat}" is not in store.seats.`);
		parsed.push(step);
	}
	const last = parsed.at(-1);
	if (!last || duration <= last.at)
		throw new Error(
			`"duration" (${String(duration)}) must be later than the last step's "at".`,
		);
	for (const [index, step] of parsed.entries()) {
		if (step.do !== 'type') continue;
		const finish = step.at + step.text.length / step.cps;
		const next = parsed[index + 1]?.at ?? duration;
		if (finish > next)
			throw new Error(
				`${describe(index, step)}: typing ends at ${finish.toFixed(2)} s, after the next step at ${String(next)} s.`,
			);
	}
	planLive(storeResult.data, parsed);
	return { duration, store: storeResult.data, steps: parsed };
}
