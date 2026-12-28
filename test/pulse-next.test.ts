import { expect, test } from 'bun:test';

import type { Schedule } from '../src/schedule-store.ts';

import { clockTime, dueTime, nextJob } from '../src/desktop/pulse-next.ts';

const now = Date.parse('2026-12-27T18:00:00Z');
const job = (title: string, hours: number, fields: Partial<Schedule> = {}): Schedule => ({
	id: '00000000-0000-4000-8000-000000000000',
	owner: 'carl',
	title,
	prompt: 'never shown',
	everyMinutes: 1440,
	enabled: true,
	nextDueAt: now + hours * 60 * 60_000,
	...fields,
});

test('the next job is the soonest that runs once a day or less, by title and owner alone', () => {
	const schedules = [
		job('Weekly', 5, { everyMinutes: 10_080 }),
		job('Quarter-hourly check', 0.2, { everyMinutes: 15 }),
		job('Paused', 1, { enabled: false }),
		job('Already due', 0),
		job('Daily', 3),
	];
	expect(nextJob({ schedules }, now)).toEqual({
		title: 'Daily',
		slug: 'carl',
		at: now + 3 * 60 * 60_000,
	});
	expect(nextJob({ schedules: schedules.slice(1, 4) }, now)).toBeUndefined();
});

test('a time names its day only when it is not today, and its date when it is far off', () => {
	const today = new Date(2026, 11, 27, 9).getTime();
	const at = (day: number, hour: number): number => new Date(2026, 11, day, hour, 13).getTime();
	const day = (time: number, options: Intl.DateTimeFormatOptions): string =>
		new Date(time).toLocaleDateString(undefined, options);
	expect(dueTime(at(27, 16), today)).toBe(clockTime(at(27, 16)));
	expect(dueTime(at(28, 1), today)).toBe(
		`${day(at(28, 1), { weekday: 'short' })} ${clockTime(at(28, 1))}`,
	);
	expect(dueTime(at(43, 7), today)).toBe(
		`${day(at(43, 7), { month: 'short', day: 'numeric' })} ${clockTime(at(43, 7))}`,
	);
});
