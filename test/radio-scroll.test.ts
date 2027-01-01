// Scrolling a control into view before the recorder clicks it: the dialog's footer doesn't count.
import { expect, test } from 'bun:test';

import { scrollIntoBox } from '../scripts/radio/sessions.ts';

/** A dialog whose body shows y 100 to 900, above a footer that reaches to 980. */
function dialog(top: number, glide: number[] = []) {
	let y = top;
	let turns = 0;
	return {
		box: () => Promise.resolve({ left: 100, top: 100, right: 1000, bottom: 900 }),
		centre: () => Promise.resolve({ x: 120, y: y + (glide.shift() ?? 0) }),
		wheel: (_: unknown, by: number) => {
			turns++;
			y -= by;
			return Promise.resolve();
		},
		turns: () => turns,
	};
}

test('a control behind the footer is scrolled into the body before it is clicked', async () => {
	const behind = dialog(940);
	expect(await scrollIntoBox(behind, '.body', '#control', 'test')).toEqual({ x: 120, y: 540 });
	expect(behind.turns()).toBe(1);
	const shown = dialog(400);
	expect(await scrollIntoBox(shown, '.body', '#control', 'test')).toEqual({ x: 120, y: 400 });
	expect(shown.turns()).toBe(0);
});

test('a control scrolled past the top of the body is brought back', async () => {
	const past = dialog(40);
	expect(await scrollIntoBox(past, '.body', '#control', 'test')).toEqual({ x: 120, y: 240 });
	expect(past.turns()).toBe(1);
});

test('a control that still moves is returned only where it comes to rest', async () => {
	expect(await scrollIntoBox(dialog(400, [90, 40, 10]), '.body', '#control', 'test')).toEqual({
		x: 120,
		y: 400,
	});
});

test('a control that never comes into the body stops the take by its name', async () => {
	const stuck = { ...dialog(940), wheel: () => Promise.resolve() };
	await expect(scrollIntoBox(stuck, '.body', '#control', 'test')).rejects.toThrow(
		'test: #control never came into view.',
	);
});
