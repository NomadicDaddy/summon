import { expect, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { LocalEvent } from '../src/local-room.ts';

import { PULSE_QUESTION_MS, readPulseRoom, slotReader } from '../src/desktop/pulse-source.ts';
import { PULSE_LINK_MS } from '../src/desktop/pulse-times.ts';
import { partyKey } from '../src/desktop/pulse-types.ts';

const now = Date.parse('2026-12-25T18:00:00Z');

function post(
	id: number,
	sender: LocalEvent['sender'],
	fields: Partial<LocalEvent> = {},
): LocalEvent {
	const event = {
		id,
		at: new Date(now - 60_000).toISOString(),
		sender,
		replyTo: null,
		source: 'local',
		...fields,
	};
	if (sender.kind === 'user') return { text: '', ...event };
	return Object.defineProperty(event, 'text', {
		get: () => {
			throw new Error('Pulse read the text of a teammate.');
		},
	}) as LocalEvent;
}
const ago = (ms: number): string => new Date(now - ms).toISOString();
const from = (id: string) => ({ kind: 'agent' as const, id });
const operator = { kind: 'user' as const, id: 'phillip' };
const question = { kind: 'approval' as const, choices: ['Yes', 'No'], allowFreeform: false };

test('posts become lines between parties, and no text of a teammate is read', () => {
	const { links } = readPulseRoom(
		[
			post(1, from('jeb'), { at: ago(PULSE_QUESTION_MS + 1) }),
			post(2, from('carl'), { replyTo: 1 }),
			post(8, from('jeb'), { at: ago(PULSE_LINK_MS + 1) }),
			post(3, operator, { replyTo: 2 }),
			post(4, from('carl')),
			post(5, { kind: 'cli', id: 'cli' }),
			post(6, from('jeb'), { replyTo: 5 }),
			post(7, from('jeb'), { replyTo: 999 }),
		],
		now,
	);
	expect(links.map(({ from, id, to }) => `${id} ${partyKey(from)} ${partyKey(to)}`)).toEqual([
		'2 carl jeb',
		'3 :operator carl',
		'4 carl :room',
		'6 jeb :room',
		'7 jeb :room',
	]);
});

test('a post goes on to everyone it addresses but its author and whom it answers', () => {
	const seats = ['carl', 'jeb', 'mira'].map((slug) => ({ kind: 'seat' as const, slug }));
	const { links } = readPulseRoom(
		[post(1, from('jeb')), post(2, from('carl')), post(3, from('carl'), { replyTo: 1 })],
		now,
		new Map([
			[2, seats],
			[3, [...seats, { kind: 'operator' }]],
		]),
	);
	expect(links.map(({ onward, to }) => [partyKey(to), onward.map(partyKey)])).toEqual([
		[':room', []],
		[':room', ['jeb', 'mira']],
		['jeb', ['mira', ':operator']],
	]);
});

test('a question waits for a day, until it is answered or replied to, newest first', () => {
	const { questions } = readPulseRoom(
		[
			post(1, from('jeb'), { question, at: ago(PULSE_QUESTION_MS + 1) }),
			post(2, from('jeb'), { question, at: ago(PULSE_QUESTION_MS) }),
			post(3, from('carl'), { question }),
			post(4, operator, { replyTo: 3, answer: { questionId: 3, choice: 0 } }),
			post(5, from('carl'), { question }),
			post(6, operator, { replyTo: 5 }),
			post(7, from('edgar'), { question }),
			post(8, from('carl'), { replyTo: 7 }),
		],
		now,
	);
	expect(questions).toEqual([
		{ id: 7, at: now - 60_000, slug: 'edgar', kind: 'approval' },
		{ id: 2, at: now - PULSE_QUESTION_MS, slug: 'jeb', kind: 'approval' },
	]);
});

test('one post from the operator can answer several questions by their numbers', () => {
	const { questions } = readPulseRoom(
		[
			post(118856, from('hugo'), { question }),
			post(118840, from('jeb'), { question }),
			post(11884, from('carl'), { question }),
			post(119045, operator, { text: '118856: yes\n#118840 no' }),
		],
		now,
	);
	expect(questions.map(({ id }) => id)).toEqual([11884]);
});

test('held slots are read once per change of the lease file, and only three facts leave it', async () => {
	const folder = await mkdtemp(join(tmpdir(), 'pulse-'));
	const path = join(folder, 'slot-leases.json');
	const acquiredAt = '2026-12-25T17:54:00.000Z';
	let reads = 0;
	const held = slotReader(
		() => path,
		() => {
			reads++;
			return Promise.resolve([
				{
					slot: 'A' as const,
					state: 'held',
					lease: {
						id: '00000000-0000-4000-8000-000000000000',
						owner: { seat: 'edgar', nonce: 'nonce' },
						run: 'gate',
						source: 'a'.repeat(40),
						acquiredAt,
					},
					exit: 'unverified',
					ageMs: 1,
					lastSettlement: undefined,
				},
				{ slot: 'B' as const, state: 'free', lastSettlement: undefined },
			]);
		},
	);
	try {
		expect(await held()).toEqual([]);
		await writeFile(path, '{}');
		const slots = [{ slot: 'A', slug: 'edgar', since: Date.parse(acquiredAt) }];
		expect([await held(), await held()]).toEqual([slots, slots]);
		expect(reads).toBe(1);
		await writeFile(path, '{ }');
		await held();
		expect(reads).toBe(2);
	} finally {
		await rm(folder, { recursive: true, force: true });
	}
});
