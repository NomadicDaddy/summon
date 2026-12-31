// What Summon saves is on the disk before its name points to it. This checks the order of the steps
// and where they stop on a fault. It doesn't simulate a power cut.
import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

import { appendLocalEvent, type LocalEvent, localRoomPath } from '../src/local-room.ts';
import { atomicWrite } from '../src/mail-files.ts';
import { sendMessage } from '../src/mailbox.ts';
import { appendRegistrationAudit, registrationAuditPath } from '../src/registration-audit.ts';
import { proposalPath, writeProposal } from '../src/registration-proposal.ts';
import { roomImagePath, saveRoomImage } from '../src/room-image.ts';
import { heartbeatPath, readHeartbeat } from '../src/session-heartbeat.ts';
import { mailHarness } from './fixtures/mail-harness.ts';

let fixture: Awaited<ReturnType<typeof mailHarness>>;
let steps: string[];
/** The flush of a file whose path contains this fails. */
let failing: string | undefined;
const previousHome = process.env.SUMMON_HOME;
const previousAgent = process.env.SUMMON_AGENT;

/** The name a temporary file is saved for: without its random part. */
const plain = (path: unknown): string =>
	basename(String(path)).replace(/(?:\.[0-9a-f]{8}-[0-9a-f-]{27})?\.tmp$/, '');

beforeEach(async () => {
	fixture = await mailHarness();
	process.env.SUMMON_HOME = fixture.records;
	delete process.env.SUMMON_AGENT;
	steps = [];
	failing = undefined;
	const { open, rename, link } = fs;
	spyOn(fs, 'open').mockImplementation(async (...args) => {
		const file = await open(...args);
		const sync = file.sync.bind(file);
		file.sync = async () => {
			if (failing !== undefined && String(args[0]).includes(failing))
				throw new Error('simulated flush failure');
			await sync();
			steps.push(`flush ${plain(args[0])} ${(await file.stat()).size > 0}`);
		};
		return file;
	});
	spyOn(fs, 'rename').mockImplementation(async (from, to) => {
		await rename(from, to);
		steps.push(`replace ${basename(String(to))}`);
	});
	spyOn(fs, 'link').mockImplementation(async (from, to) => {
		await link(from, to);
		if (!String(to).endsWith('.lock')) steps.push(`show ${basename(String(to))}`);
	});
});
afterEach(async () => {
	mock.restore();
	if (previousHome === undefined) delete process.env.SUMMON_HOME;
	else process.env.SUMMON_HOME = previousHome;
	if (previousAgent === undefined) delete process.env.SUMMON_AGENT;
	else process.env.SUMMON_AGENT = previousAgent;
	await fixture.dispose();
});

const stepsFor = (...names: string[]): string[] =>
	steps.filter((step) => names.some((name) => step.split(' ')[1]?.startsWith(name)));
const failure = (work: Promise<unknown>): Promise<string> => work.then(() => 'no error', String);

test('a saved file is written and flushed before it replaces the old one', async () => {
	const path = join(fixture.records, 'state.json');
	await atomicWrite(path, 'new');
	expect(steps).toEqual(['flush state.json true', 'replace state.json']);
	expect(await fs.readFile(path, 'utf8')).toBe('new');
});

test('a failed flush leaves the old content and no temporary file', async () => {
	const folder = join(fixture.records, 'failed');
	const path = join(folder, 'state.json');
	await atomicWrite(path, 'old');
	failing = 'state.json';
	expect(await failure(atomicWrite(path, 'new'))).toContain('simulated flush failure');
	expect(await fs.readFile(path, 'utf8')).toBe('old');
	expect(await fs.readdir(folder)).toEqual(['state.json']);
});

test('only the listed short-lived files are saved without a flush', async () => {
	const unflushed = [
		'launch-status.json',
		'session-heartbeat.json',
		'mention-scan-timings.json',
		'wake-decisions.json',
		'launch.claude-turn',
		'launch.grok-turn',
		'launch.kilo-turn',
	];
	for (const name of unflushed) await atomicWrite(join(fixture.records, name), 'text');
	expect(steps).toEqual(unflushed.map((name) => `replace ${name}`));
	steps = [];
	const flushed = ['room.cursor', 'state.json', 'checkpoint.json', 'launch.claude-turn.json'];
	for (const name of flushed) await atomicWrite(join(fixture.records, name), 'text');
	expect(steps).toEqual(flushed.flatMap((name) => [`flush ${name} true`, `replace ${name}`]));
});

test('a proposal is flushed before its name appears, and never replaces another one', async () => {
	await writeProposal('New text');
	const [flushed, shown] = steps;
	const name = shown?.split(' ')[1] ?? 'missing';
	expect([flushed, shown]).toEqual([`flush ${name} true`, `show ${name}`]);
	const folder = dirname(proposalPath('New text'));
	await writeProposal('New text');
	expect(await fs.readdir(folder)).toEqual([name]);

	await fs.writeFile(proposalPath('New text'), 'Different');
	expect(await failure(writeProposal('New text'))).toContain('it was not replaced');
	expect(await fs.readFile(proposalPath('New text'), 'utf8')).toBe('Different');
	expect(await fs.readdir(folder)).toEqual([name]);

	failing = 'proposal';
	expect(await failure(writeProposal('Other text'))).toContain('simulated flush failure');
	expect(await fs.readdir(folder)).toEqual([name]);
});

test('a heartbeat that a power cut zeroed reads as none until the next one is saved', async () => {
	const beat = { nonce: 'launch', pid: 1, at: 1 };
	await atomicWrite(heartbeatPath('alpha'), '\0'.repeat(60));
	expect(await readHeartbeat('alpha')).toBeUndefined();
	await atomicWrite(heartbeatPath('alpha'), JSON.stringify(beat));
	expect(await readHeartbeat('alpha')).toEqual(beat);
});

test('a message is flushed before the inbox shows it', async () => {
	const id = await sendMessage('alpha', 'beta', 'Body');
	const names = [id, `${id}.md`];
	const message = steps.filter((step) => names.includes(step.split(' ')[1] ?? ''));
	expect(message).toEqual([`flush ${id} true`, `show ${id}.md`]);
});

test('a message whose flush fails is not in the inbox, and its sender learns of it', async () => {
	const id = randomUUID();
	failing = join('beta', 'inbox', id);
	expect(await failure(sendMessage('alpha', 'beta', 'Body', { id }))).toContain(
		'simulated flush failure',
	);
	expect(await fs.readdir(join(fixture.records, 'mailboxes', 'beta', 'inbox'))).toEqual([]);
});

async function fullRoom(): Promise<LocalEvent[]> {
	const events: LocalEvent[] = Array.from({ length: 1200 }, (_, index) => ({
		id: index + 1,
		at: new Date().toISOString(),
		sender: { kind: 'user', id: 'operator' },
		text: `Event ${index + 1}`,
		replyTo: null,
		source: 'local',
	}));
	await fs.mkdir(join(fixture.records, 'room'));
	await fs.writeFile(localRoomPath(), JSON.stringify(events));
	return events;
}
const post = () =>
	appendLocalEvent({
		sender: { kind: 'user', id: 'operator' },
		text: 'One more',
		replyTo: null,
		source: 'local',
	});

test('the Room archive is flushed and in place before the live file lets go of its posts', async () => {
	await fullRoom();
	await post();
	const [archive] = await fs.readdir(join(fixture.records, 'room', 'archive'));
	const live = basename(localRoomPath());
	expect(stepsFor(archive ?? 'missing', live)).toEqual([
		`flush ${archive} true`,
		`replace ${archive}`,
		`flush ${live} true`,
		`replace ${live}`,
	]);
});

test('a Room archive that fails to flush leaves every post in the live file', async () => {
	const events = await fullRoom();
	failing = join('room', 'archive');
	expect(await failure(post())).toContain('simulated flush failure');
	expect(JSON.parse(await fs.readFile(localRoomPath(), 'utf8'))).toEqual(events);
});

test('a picture in the Room is flushed before its post can name it', async () => {
	const id = await saveRoomImage(Buffer.from('picture'));
	expect(stepsFor(id)).toEqual([`flush ${id}.png true`, `replace ${id}.png`]);
	steps = [];
	expect(await saveRoomImage(Buffer.from('picture'))).toBe(id);
	expect(steps).toEqual([]);
});

test('a picture whose flush failed is not there, and the next try saves it', async () => {
	const picture = Buffer.from('picture');
	failing = 'images';
	expect(await failure(saveRoomImage(picture))).toContain('simulated flush failure');
	expect(await fs.readdir(join(fixture.records, 'room', 'images'))).toEqual([]);
	failing = undefined;
	const id = await saveRoomImage(picture);
	expect(await fs.readFile(roomImagePath(id))).toEqual(picture);
});

test('a damaged picture under the right name is replaced when it is saved again', async () => {
	const picture = Buffer.from('picture');
	const id = await saveRoomImage(picture);
	await fs.writeFile(roomImagePath(id), Buffer.alloc(picture.length));
	expect(await saveRoomImage(picture)).toBe(id);
	expect(await fs.readFile(roomImagePath(id))).toEqual(picture);
});

test('a line of the registration audit is flushed before it counts as written', async () => {
	const entry = {} as Parameters<typeof appendRegistrationAudit>[0];
	await appendRegistrationAudit(entry);
	expect(stepsFor(basename(registrationAuditPath()))).toContain(
		'flush registration-text.jsonl true',
	);
	failing = 'registration-text.jsonl';
	expect(await failure(appendRegistrationAudit(entry))).toContain('simulated flush failure');
});
