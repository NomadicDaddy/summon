import type { PublicScheduleState } from '../schedule-store.ts';
import type { PulseJob } from './pulse-types.ts';

const DAY_MINUTES = 24 * 60;
const DAY = DAY_MINUTES * 60_000;

/**
 * The next scheduled job that runs once a day or less. The quarter-hourly and hourly checks are left
 * out: one of them would always be next, and hide what a day holds.
 */
export function nextJob(
	{ schedules }: Pick<PublicScheduleState, 'schedules'>,
	now: number,
): PulseJob | undefined {
	let next: PulseJob | undefined;
	for (const { enabled, everyMinutes, nextDueAt, owner, title } of schedules) {
		if (!enabled || everyMinutes < DAY_MINUTES || nextDueAt <= now) continue;
		if (!next || nextDueAt < next.at) next = { title, slug: owner, at: nextDueAt };
	}
	return next;
}

export const clockTime = (at: number): string =>
	new Date(at).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });

/** "4:13 PM" today, "Wed 4:13 PM" within six days, and "Jan 12 4:13 PM" after that. */
export function dueTime(at: number, now: number): string {
	const due = new Date(at);
	const time = clockTime(at);
	if (due.toDateString() === new Date(now).toDateString()) return time;
	const day: Intl.DateTimeFormatOptions =
		at - now < 6 * DAY ? { weekday: 'short' } : { month: 'short', day: 'numeric' };
	return `${due.toLocaleDateString(undefined, day)} ${time}`;
}
