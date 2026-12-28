import { afterEach, beforeEach, expect, test } from 'bun:test';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { currentRoomInputs } from '../src/current-request-selection.ts';
import { readPulseRoom } from '../src/desktop/pulse-source.ts';
import { readHeadDown, sessionHeartbeat } from '../src/head-down-model.ts';
import { endHeadDown } from '../src/head-down.ts';
import { localRoomReplies } from '../src/local-room-replies.ts';
import { appendLocalEvent, localEvents, localRoomPath } from '../src/local-room.ts';
import { checkpointRoomEvents } from '../src/room-catch-up.ts';
import { answerRoom } from '../src/room-question-access.ts';
import { newRecord } from '../src/store.ts';
import { mailHarness } from './fixtures/mail-harness.ts';

let fixture: Awaited<ReturnType<typeof mailHarness>>;
const previous = { agent: process.env.SUMMON_AGENT, home: process.env.SUMMON_HOME };

beforeEach(async () => {
	fixture = await mailHarness();
	process.env.SUMMON_HOME = fixture.records;
	delete process.env.SUMMON_AGENT;
});

afterEach(async () => {
	if (previous.home === undefined) delete process.env.SUMMON_HOME;
	else process.env.SUMMON_HOME = previous.home;
	if (previous.agent !== undefined) process.env.SUMMON_AGENT = previous.agent;
	await fixture.dispose();
});

const room = (args: string[], agent = 'alpha') => fixture.run(['--room', ...args], agent);
const refusal = (promise: Promise<unknown>): Promise<string> =>
	promise.then(
		() => '',
		(error: unknown) => String(error),
	);
async function ask(text = 'Go on?'): Promise<number> {
	expect((await room(['ask', '--approval', text])).code).toBe(0);
	return (await localEvents()).length;
}
const waiting = async (): Promise<number[]> =>
	readPulseRoom(await localEvents(), Date.now()).questions.map(({ id }) => id);

test('a withdrawn question takes no answer, and every reader sees that it was withdrawn', async () => {
	const id = await ask();
	const other = await ask('Go on with the new version?');
	expect(await waiting()).toEqual([other, id]);
	const sent = await room([
		'withdraw',
		String(id),
		'The version is faulty.',
		'--replaced-by',
		'2',
	]);
	expect(sent.error).toBe('');
	const events = await localEvents();
	expect(events[2]).toMatchObject({
		closing: { questionId: id, kind: 'withdrawn', replacedBy: other },
		replyTo: id,
		sender: { kind: 'agent', id: 'alpha' },
		text: 'The version is faulty.',
	});
	expect(await waiting()).toEqual([other]);
	expect(await refusal(answerRoom(id, 0))).toContain(
		'This question has been withdrawn by alpha in #3: The version is faulty.',
	);
	expect(await localEvents()).toHaveLength(3);

	const closed = { by: 'alpha', kind: 'withdrawn', post: 3, replacedBy: other };
	for (const args of [
		['show', String(id)],
		['read', '0'],
	]) {
		const { out } = await room(args, 'beta');
		const read = JSON.parse(out) as { event?: unknown; events?: unknown[] };
		expect(read.event ?? read.events?.[0]).toMatchObject({ id, closed });
	}
	expect(checkpointRoomEvents(events, 0, 'beta')[0]).toMatchObject({ id, closed });
	const inputs = currentRoomInputs(
		'alpha',
		[
			...events,
			{
				at: new Date().toISOString(),
				id: 4,
				replyTo: id,
				sender: { kind: 'user', id: 'operator' },
				source: 'local',
				text: 'Thanks',
			},
		],
		3,
	);
	expect(inputs.find((input) => input.id === String(id))?.value).toMatchObject({ closed });
	expect((await localRoomReplies([id]))[id]?.[0]?.decision?.id).toBe(3);
	// The question itself stays word for word.
	expect(events[0]?.text).toBe('Go on?');
	expect(events[0]).not.toHaveProperty('closed');
});

test('an answered or closed question cannot be taken back, and the first of two at once counts', async () => {
	const answered = await ask();
	await answerRoom(answered, 0);
	expect((await room(['withdraw', '1', 'Too late'])).error).toContain(
		'already been answered in #2',
	);
	const id = await ask();
	const both = await Promise.allSettled([
		answerRoom(id, 1),
		appendLocalEvent({
			closing: { questionId: id, kind: 'settled' },
			replyTo: id,
			sender: { kind: 'agent', id: 'alpha' },
			source: 'local',
			text: 'Settled in the terminal.',
		}),
	]);
	expect(both.map(({ status }) => status).sort()).toEqual(['fulfilled', 'rejected']);
	expect(await localEvents()).toHaveLength(4);
	expect((await room(['settled', String(id), 'Again'])).code).not.toBe(0);
	expect(await localEvents()).toHaveLength(4);
});

test('the author, the PM and the operator can take a question back, nobody else', async () => {
	for (const text of ['One?', 'Two?', 'Three?']) await ask(text);
	const refused = await room(['settled', '1', 'Decided elsewhere.'], 'beta');
	expect(refused.code).not.toBe(0);
	expect(refused.error).toContain('Question #1 is from alpha.');
	await writeFile(
		join(fixture.records, 'beta.json'),
		JSON.stringify({ ...newRecord('beta', fixture.root, 'claude'), memberType: 'pm' }),
	);
	expect((await room(['settled', '1', 'Answered in my window.'], 'beta')).error).toBe('');
	const body = join(fixture.root, 'why.md');
	await writeFile(body, 'No longer needed.');
	expect((await room(['withdraw', '2', '--body-file', body], '')).error).toBe('');
	const events = await localEvents();
	expect(
		events.slice(3).map(({ closing, sender, text }) => [sender, closing?.kind, text]),
	).toEqual([
		[{ kind: 'agent', id: 'beta' }, 'settled', 'Answered in my window.'],
		[{ kind: 'user', id: 'operator' }, 'withdrawn', 'No longer needed.'],
	]);
	expect(await waiting()).toEqual([3]);
});

test('a wrong number, a missing reason and an unknown replacement write nothing', async () => {
	await ask();
	await room(['send', 'An ordinary post']);
	for (const [args, message] of [
		[['withdraw', '2', 'Why'], 'Post #2 is not a question.'],
		[['withdraw', '9', 'Why'], 'Post #9 is not a question.'],
		[['withdraw', '1'], 'Usage:'],
		[['withdraw', '1', ' '], 'Usage:'],
		[['withdraw', '1', 'Why', '--replaced-by'], 'Usage:'],
		[['withdraw', '1', 'Why', '--replaced-by', '9'], 'The replacing post is not in'],
		[['withdraw', '1', 'Why', '--replaced-by', '1'], 'Invalid room question or answer.'],
	] as const) {
		const result = await room([...args]);
		expect(result.code).not.toBe(0);
		expect(result.error).toContain(message);
	}
	expect(await localEvents()).toHaveLength(2);
});

test('an old question in an archive can be taken back, and stays so', async () => {
	await ask();
	const [question] = await localEvents();
	const filler = Array.from({ length: 1300 }, (_, index) => ({
		at: new Date().toISOString(),
		id: index + 2,
		replyTo: null,
		sender: { kind: 'agent', id: 'beta' },
		source: 'local',
		text: 'Filler',
	}));
	await writeFile(localRoomPath(), JSON.stringify([question, ...filler]));
	// This post moves the question into an archive; the next one closes it from there.
	expect((await room(['send', 'Next'])).error).toBe('');
	expect(await readdir(join(fixture.records, 'room', 'archive'))).toHaveLength(1);
	const live = JSON.parse(await readFile(localRoomPath(), 'utf8')) as { id: number }[];
	expect(live[0]?.id).toBeGreaterThan(1);
	expect((await room(['withdraw', '1', 'Out of date'])).error).toBe('');
	expect(await refusal(answerRoom(1, 0))).toContain('has been withdrawn');
	const { out } = await room(['show', '1'], 'beta');
	expect(JSON.parse(out)).toMatchObject({ event: { closed: { kind: 'withdrawn', post: 1303 } } });
	expect((await localEvents()).at(-1)?.closing?.questionId).toBe(1);
});

test('a head-down request is ended by its own command, and a refused Yes grants nothing', async () => {
	await sessionHeartbeat('alpha', 'test-launch');
	const requested = await fixture.run(
		['--head-down', 'request', 'Goal', 'Done', '--return-to-normal'],
		'alpha',
	);
	expect(requested.error).toBe('');
	const state = await readHeadDown('alpha');
	if (!state) throw new Error('Head-down request missing');
	const refused = await room(['withdraw', String(state.questionId), 'Not needed']);
	expect(refused.error).toContain(`summon --head-down end alpha ${state.id}`);
	// Taken back all the same, as in a race with the check above: the late Yes must grant nothing.
	await appendLocalEvent({
		closing: { questionId: state.questionId, kind: 'withdrawn' },
		replyTo: state.questionId,
		sender: { kind: 'agent', id: 'alpha' },
		source: 'local',
		text: 'Not needed',
	});
	expect(await refusal(answerRoom(state.questionId, 0))).toContain('has been withdrawn');
	expect((await readHeadDown('alpha'))?.phase).toBe('requested');
	await endHeadDown('alpha', state.id, 'Not needed');
	expect((await readHeadDown('alpha'))?.phase).toBe('ended');
});
