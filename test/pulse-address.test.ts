import { expect, test } from 'bun:test';

import { addresseeReader } from '../src/desktop/pulse-address.ts';
import { partyKey } from '../src/desktop/pulse-types.ts';

const team = ['carl', 'jeb', 'mira'];
const reader = () =>
	addresseeReader(
		() => Promise.resolve(team),
		() => Promise.resolve(['Phillip', 'operator']),
	);

async function namesIn(
	text: string,
	groups?: { online?: string[]; offline?: string[] },
): Promise<string[]> {
	const known = await reader()([{ id: 1, text, ...(groups ? { groups } : {}) }]);
	return (known.get(1) ?? []).map(partyKey);
}

test('a post reaches the whole team, its stored groups, or the ones it names', async () => {
	expect(await namesIn('@all please read')).toEqual(team);
	expect(await namesIn('@online now', { online: ['jeb'] })).toEqual(['jeb']);
	expect(await namesIn('@offline later', { offline: ['carl', 'mira'] })).toEqual([
		'carl',
		'mira',
	]);
	expect(await namesIn('@mira and @operator: done')).toEqual(['mira', ':operator']);
	expect(await namesIn('@online and @carl', { online: ['carl', 'jeb'] })).toEqual([
		'carl',
		'jeb',
	]);
	expect(await namesIn('carl and the operator, without an @')).toEqual([]);
});

test('a name or group inside a quote or code addresses nobody', async () => {
	for (const mention of ['@all', '@online', '@offline', '@carl', '@operator'])
		for (const text of [`> ${mention} hello`, `\`${mention}\``, `He wrote "${mention} hello"`])
			expect([text, await namesIn(text)]).toEqual([text, []]);
});

test('a post is looked through once, and forgotten when it leaves the hour', async () => {
	let asked = 0;
	const read = addresseeReader(
		() => {
			asked++;
			return Promise.resolve(team);
		},
		() => Promise.resolve([]),
	);
	const posts = [
		{ id: 1, text: '@carl' },
		{ id: 2, text: '@jeb' },
	];
	await read(posts);
	await read(posts);
	expect(asked).toBe(1);
	expect([...(await read([...posts.slice(1), { id: 3, text: '@mira' }])).keys()]).toEqual([2, 3]);
	expect(asked).toBe(2);
});
