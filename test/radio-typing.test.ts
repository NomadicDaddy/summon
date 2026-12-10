// The typing rhythm of a `type` step (plan r5.8; Phillip #92868: "the typing is too mechanical").
import { expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { typingSchedule } from '../scripts/radio/typing.ts';

const TEXT =
	'Small one for today: when a search finds nothing, the task app just shows a blank list. Can it say "No tasks match." instead?';
const CPS = 18;

function gaps(offsets: readonly number[]): number[] {
	return offsets.slice(1).map((at, index) => at - (offsets[index] ?? 0));
}

test('the schedule starts at 0, rises, and ends where the plain rate ends', () => {
	const offsets = typingSchedule(TEXT, CPS);
	expect(offsets).toHaveLength(Array.from(TEXT).length);
	expect(offsets[0]).toBe(0);
	for (const gap of gaps(offsets)) expect(gap).toBeGreaterThan(0);
	expect(offsets.at(-1)).toBe((Array.from(TEXT).length - 1) / CPS);
});

test('the same text types the same way every take', () => {
	expect(typingSchedule(TEXT, CPS)).toEqual(typingSchedule(TEXT, CPS));
});

test('the gaps vary, and a sentence break is longer than a typical gap', () => {
	const offsets = typingSchedule(TEXT, CPS);
	const all = gaps(offsets);
	const mean = all.reduce((sum, gap) => sum + gap, 0) / all.length;
	const spread = Math.sqrt(all.reduce((sum, gap) => sum + (gap - mean) ** 2, 0) / all.length);
	expect(spread / mean).toBeGreaterThan(0.3);
	const median = [...all].sort((a, b) => a - b)[Math.floor(all.length / 2)] ?? 0;
	const afterStop = TEXT.indexOf('list. ') + 'list.'.length;
	expect(all[afterStop - 1] ?? 0).toBeGreaterThan(median * 2);
});

test('the schedule has one offset per character the step sends', () => {
	const text = 'Ship it \u{1F600} café';
	expect(typingSchedule(text, 10)).toHaveLength(Array.from(text).length);
	expect(typingSchedule(text, 10).at(-1)).toBe((Array.from(text).length - 1) / 10);
});

test('one character or none needs no rhythm', () => {
	expect(typingSchedule('Y', 10)).toEqual([0]);
	expect(typingSchedule('', 10)).toEqual([]);
});

test('the type step takes each character time from the schedule', async () => {
	const source = await readFile(join(import.meta.dir, '../scripts/radio/steps.ts'), 'utf8');
	expect(source).toContain('const schedule = typingSchedule(step.text, step.cps);');
	expect(source).toContain('const due = step.at + (schedule[index] ?? 0);');
	expect(source).not.toContain('offset / step.cps');
});
