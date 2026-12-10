// The Summon Radio script format (plan r9 section 3). A script names a fabricated team and a timed
// list of Team Window actions. Validation is pure: a script that fails stops before anything is
// written or launched, and the message names the step.
import { z } from 'zod';

import { boardStates } from '../../src/board-states.ts';
import { providers } from '../../src/store.ts';
import { planLive } from './live-plan.ts';
import { cardTitle, postText, safeText, seatName } from './safe-text.ts';

// Maintenance is left out on purpose: it opens as a modal over the roster and hides the team's
// name and seats, which every frame of a Radio video shows.
export const screens = ['teamRoom', 'board', 'diary', 'repos', 'schedules'] as const;
export type Screen = (typeof screens)[number];
const targets = ['composer'] as const;

const seat = z
	.object({
		name: seatName,
		provider: z.enum(providers),
		expertise: safeText(500),
		domain: safeText(500).optional(),
		// The line a stand-in session reports through Summon's own --status (stand-in plan r4). A
		// leading dash would reach the CLI as a flag (Morticia #92319).
		status: safeText(120)
			.refine((text) => !text.startsWith('-'), 'A status may not start with "-".')
			.optional(),
	})
	.strict();
const post = z
	.object({
		from: seatName,
		text: postText,
		replyTo: z.number().int().positive().nullable(),
		minutesAgo: z.number().int().min(0).max(10_080),
	})
	.strict();
const card = z
	.object({
		title: cardTitle,
		project: safeText(200),
		owner: seatName,
		state: z.enum(boardStates),
		description: safeText(2000),
	})
	.strict();
const schedule = z
	.object({
		owner: seatName,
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
	z.object({ at, do: z.literal('select'), seat: seatName }).strict(),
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
			from: seatName,
			text: postText,
			replyTo: z.number().int().positive().nullable(),
		})
		.strict(),
	// A board card moved to another state during the take, named by its unique title.
	z.object({ at, do: z.literal('move'), card: cardTitle, state: z.enum(boardStates) }).strict(),
]);
export type Step = z.infer<typeof stepSchema>;
/**
 * How the fictional seats appear. Absent, every seat is hibernated and none can start. "stand-in"
 * starts each seat for real with Radio's stand-in as its provider (stand-in plan r4), so only
 * providers the stand-in speaks for are allowed.
 */
export type Sessions = 'hibernated' | 'stand-in';
export const STAND_IN_PROVIDERS = ['claude', 'codex'] as const;
export interface Script {
	duration: number;
	sessions: Sessions;
	store: StoreSpec;
	steps: Step[];
}

function sessionsOf(value: unknown, store: StoreSpec): Sessions {
	if (value === undefined) return 'hibernated';
	if (value !== 'stand-in') throw new Error('"sessions" may only be "stand-in".');
	for (const seat of store.seats) {
		if (!(STAND_IN_PROVIDERS as readonly string[]).includes(seat.provider))
			throw new Error(
				`Seat "${seat.name}" uses ${seat.provider}; a stand-in script allows only ` +
					`${STAND_IN_PROVIDERS.join(' and ')}.`,
			);
		// Every row is checked for Ready with its own line at every step, so each needs one.
		if (seat.status === undefined)
			throw new Error(`Seat "${seat.name}" needs a "status" in a stand-in script.`);
	}
	return 'stand-in';
}

/** Each seat's status line by slug, for a stand-in script; `slug` is the store's seat slug. */
export function seatStatuses(
	store: StoreSpec,
	slug: (name: string) => string,
): Record<string, string> {
	return Object.fromEntries(store.seats.map((seat) => [slug(seat.name), seat.status ?? '']));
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
	const { duration, sessions, store, steps, ...rest } = raw as Record<string, unknown>;
	const extra = Object.keys(rest);
	if (extra.length) throw new Error(`Unknown script field: ${extra.join(', ')}.`);
	if (typeof duration !== 'number' || !Number.isFinite(duration) || duration <= 0)
		throw new Error('The script needs a positive "duration" in seconds.');
	const storeResult = storeSchema.safeParse(store);
	if (!storeResult.success) throw new Error(`store: ${issueText(storeResult.error)}`);
	const mode = sessionsOf(sessions, storeResult.data);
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
				`${describe(index, value)}: Maintenance is not a Radio screen; its modal hides the roster.`,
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
		// A selected seat's session header shows its folder, which a stand-in take keeps in the
		// run root (stand-in plan r5.2).
		if (step.do === 'select' && mode === 'stand-in')
			throw new Error(
				`${describe(index, step)}: a stand-in script may not select a seat; its header would show the run's folder.`,
			);
		parsed.push(step);
	}
	const last = parsed.at(-1);
	if (!last || duration <= last.at)
		throw new Error(
			`"duration" (${String(duration)}) must be later than the last step's "at".`,
		);
	for (const [index, step] of parsed.entries()) {
		if (step.do !== 'type') continue;
		// The characters Input.insertText receives, one each; the window keeps a final interval
		// after the last one starts, so the next step never lands on it (Roger #92873).
		const finish = step.at + Array.from(step.text).length / step.cps;
		const next = parsed[index + 1]?.at ?? duration;
		if (finish > next)
			throw new Error(
				`${describe(index, step)}: typing ends at ${finish.toFixed(2)} s, after the next step at ${String(next)} s.`,
			);
	}
	planLive(storeResult.data, parsed);
	return { duration, sessions: mode, store: storeResult.data, steps: parsed };
}
