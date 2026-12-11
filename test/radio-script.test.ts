import { expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { concatList, type Probe, probeProblems } from '../scripts/radio/encode.ts';
import { parseScript } from '../scripts/radio/script.ts';

const demo: unknown = JSON.parse(
	await readFile(join(import.meta.dir, '..', 'scripts', 'radio', 'demo-90s.json'), 'utf8'),
);

// The refusal cases below swap steps in this script: its select at 15 s (step 3) and its type at
// 18 s (step 4), with the next step at 24 s. The shipped demo is a stand-in script, which allows no
// select, so the cases keep a hibernated script of their own.
const base: { duration: number; store: unknown; steps: Record<string, unknown>[] } = {
	duration: 90,
	store: {
		seats: [
			{ name: 'Iris', provider: 'claude', expertise: 'Builder for the task app.' },
			{ name: 'Otto', provider: 'codex', expertise: 'Builder for the API.' },
		],
		room: [],
		board: [],
		schedules: [],
	},
	steps: [
		{ at: 0, do: 'open', screen: 'board' },
		{ at: 10, do: 'close', screen: 'board' },
		{ at: 12, do: 'open', screen: 'teamRoom' },
		{ at: 15, do: 'select', seat: 'Iris' },
		{ at: 18, do: 'type', target: 'composer', text: 'Morning, team.', cps: 16 },
		{ at: 24, do: 'send' },
		{ at: 85, do: 'wait' },
	],
};
const SELECT = 3;
const TYPE = 4;

function withStep(index: number, step: Record<string, unknown>): unknown {
	const steps = base.steps.map((entry, at) => (at === index ? step : entry));
	return { ...base, steps };
}

test('the shipped 90-second demo is a valid stand-in script', () => {
	const script = parseScript(demo);
	expect(script.duration).toBe(89);
	expect(script.sessions).toBe('stand-in');
	expect(script.steps.some((step) => step.do === 'select')).toBe(false);
	expect(script.store.seats.map((seat) => `${seat.name}:${seat.provider}`)).toEqual([
		'Juno:claude',
		'Iris:claude',
		'Otto:codex',
		'Wren:codex',
	]);
});

test('the refusal cases start from a valid script with its select and type in place', () => {
	expect(parseScript(base).duration).toBe(90);
	expect([base.steps[SELECT]?.do, base.steps[TYPE]?.do]).toEqual(['select', 'type']);
});

test('an unknown action, screen, target or seat stops with the step named', () => {
	expect(() => parseScript(withStep(SELECT, { at: 15, do: 'start', seat: 'Iris' }))).toThrow(
		/^step 3 \(start\)/,
	);
	expect(() => parseScript(withStep(0, { at: 0, do: 'open', screen: 'telegram' }))).toThrow(
		/^step 0 \(open\): screen/,
	);
	// Maintenance's modal hides the roster, so it is refused by name.
	for (const action of ['open', 'close'])
		expect(() =>
			parseScript(withStep(0, { at: 0, do: action, screen: 'maintenance' })),
		).toThrow(/^step 0 \((open|close)\): Maintenance is not a Radio screen/);
	expect(() =>
		parseScript(withStep(TYPE, { at: 18, do: 'type', target: 'title', text: 'Hi', cps: 10 })),
	).toThrow(/^step 4 \(type\): target/);
	expect(() => parseScript(withStep(SELECT, { at: 15, do: 'select', seat: 'Nobody' }))).toThrow(
		'step 3 (select): seat "Nobody" is not in store.seats.',
	);
});

test('duration is required and must come after the last step', () => {
	const missing = { store: base.store, steps: base.steps };
	expect(() => parseScript(missing)).toThrow('positive "duration"');
	expect(() => parseScript({ ...base, duration: 77 })).toThrow('must be later than the last');
});

test('steps must be in time order and typing must finish before the next step', () => {
	expect(() => parseScript(withStep(1, { at: 0, do: 'wait' }))).toThrow(
		'step 1 (wait): "at" must be later',
	);
	const long = { at: 18, do: 'type', target: 'composer', text: 'x'.repeat(200), cps: 16 };
	expect(() => parseScript(withStep(TYPE, long))).toThrow(
		/^step 4 \(type\): typing ends at 30\.50 s/,
	);
});

// The window counts what Input.insertText receives: one code point per insert, so an emoji is one
// character and a combining accent is its own (Roger #92873). The base's next step is at 24 s, six
// seconds after this one: 60 characters at 10 a second fit exactly, and one more does not.
test('typing is timed by the characters sent, an emoji or a combining mark included', () => {
	const typed = (text: string) => ({ at: 18, do: 'type', target: 'composer', text, cps: 10 });
	for (const unit of ['\u{1F600}', 'é']) {
		const inside = unit.repeat(60 / Array.from(unit).length);
		expect(Array.from(inside)).toHaveLength(60);
		expect(() => parseScript(withStep(TYPE, typed(inside)))).not.toThrow();
		expect(() => parseScript(withStep(TYPE, typed(`${inside}x`)))).toThrow(
			/^step 4 \(type\): typing ends at 24\.10 s, after the next step at 24 s\./,
		);
	}
});

test('no text can mention a seat or carry a hibernation command', () => {
	const mention = { at: 18, do: 'type', target: 'composer', text: 'Hello @iris', cps: 16 };
	expect(() => parseScript(withStep(TYPE, mention))).toThrow('may not contain "@" or "--"');
	const command = { at: 18, do: 'type', target: 'composer', text: '--hibernate iris', cps: 16 };
	expect(() => parseScript(withStep(TYPE, command))).toThrow('may not contain "@" or "--"');
});

test('the frame list holds the first frame from 0 and the last until the duration', () => {
	const list = concatList(
		[
			{ file: 'a.jpg', at: 0.4 },
			{ file: 'b.jpg', at: 2.5 },
			{ file: 'c.jpg', at: 7 },
			{ file: 'late.jpg', at: 10.2 },
		],
		10,
	);
	expect(list).toBe(
		[
			'ffconcat version 1.0',
			"file 'a.jpg'",
			'duration 2.500000',
			"file 'b.jpg'",
			'duration 4.500000',
			"file 'c.jpg'",
			'duration 3.000000',
			"file 'c.jpg'",
			'',
		].join('\n'),
	);
	const total = [...list.matchAll(/duration ([\d.]+)/g)].reduce(
		(sum, match) => sum + Number(match[1]),
		0,
	);
	expect(total).toBeCloseTo(10, 6);
	expect(() => concatList([], 10)).toThrow('No frames');
});

test('the probe bar checks size, rate, duration and frame count from the file', () => {
	const good: Probe = {
		width: 1920,
		height: 1080,
		rFrameRate: '24/1',
		frames: 2160,
		duration: 90,
	};
	expect(probeProblems(good, 90)).toEqual([]);
	expect(
		probeProblems(
			{ ...good, height: 1050, frames: 2100, duration: 87.5, rFrameRate: '30/1' },
			90,
		),
	).toEqual([
		'size 1920x1050, not 1920x1080',
		'frame rate 30/1, not 24/1',
		'duration 87.5 s, not 90 s ±1/24',
		'2100 frames, not 2160 ±1',
	]);
});

test('no shipped script, team or seat folder, or engine doc speaks of simulation', async () => {
	// Phillip #92838: the team, the app and everything a video can show are named plainly.
	const files = [
		['scripts', 'radio', 'demo-90s.json'],
		['scripts', 'radio', 'ryan-2min.json'],
		['scripts', 'radio', 'engine-setup.ts'],
		['scripts', 'radio', 'store-guard.ts'],
		['docs', 'reference', 'summon-radio-engine.md'],
	];
	for (const parts of files) {
		const text = await readFile(join(import.meta.dir, '..', ...parts), 'utf8');
		expect({ file: parts.join('/'), found: /simulat/i.exec(text)?.[0] ?? null }).toEqual({
			file: parts.join('/'),
			found: null,
		});
	}
});
