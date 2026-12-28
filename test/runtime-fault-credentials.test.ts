import { expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { runtimeFaultText } from '../src/runtime-fault-model.ts';
import { appendRuntimeFault, readRuntimeFaults } from '../src/runtime-faults.ts';
import { runtimeFaultFixture as fixture } from './fixtures/runtime-fault-test.ts';

/* Made-up credentials, put together here so that no file holds one in one piece. */
const SECRET = 'MadeUpValue7';
const body = (length: number): string => 'Aa1_-Zz9'.repeat(8).slice(0, length);
const bare = {
	aws: ['AKIA', 'MADEUP0123456789'].join(''),
	awsTemporary: ['ASIA', 'MADEUP0123456789'].join(''),
	google: ['AIza', body(35)].join(''),
	telegram: ['1234567890', body(35)].join(':'),
	openai: ['sk', body(24)].join('-'),
	xai: ['xai', body(24)].join('-'),
	github: ['ghp', body(24)].join('_'),
	jwt: [body(12), body(12), body(12)].join('.'),
};
const nested = (depth: number): string => {
	let text = JSON.stringify({ chatId: '456', botToken: SECRET, note: 'x' });
	for (let level = 1; level < depth; level++) text = JSON.stringify({ body: text });
	return text;
};
const leaking: Record<string, string> = {
	...Object.fromEntries(
		Object.entries(bare).map(([name, value]) => [`bare ${name}`, `Request ${value} refused.`]),
	),
	'Telegram path without a scheme': `Unable to reach api.telegram.org/bot${bare.telegram}/getMe`,
	'Telegram, percent-encoded': `Unable to reach /bot${bare.telegram.replace(':', '%3A')}/getMe`,
	...Object.fromEntries(
		[
			'authToken',
			'botToken',
			'BOTTOKEN',
			'telegram_bot_token',
			'accessToken',
			'client_secret',
			'aws_secret_access_key',
			'apiKey',
			'token',
			'password',
		].flatMap((name) => [
			[`${name}=`, `Setup failed: ${name}=${SECRET}, retrying.`],
			[`${name}: in quotes`, `Setup failed: ${name}: "one ${SECRET} two", retrying.`],
		]),
	),
	...Object.fromEntries(
		['==', ':=', '=>'].map((sign) => [
			`a value after ${sign}`,
			`Setup failed: botToken ${sign} ${SECRET}, retrying.`,
		]),
	),
	'a database address': `Unable to reach postgres://user:${SECRET}@db.invalid/main now.`,
	'a Telegram token cut off with the reason': `Unable to reach /bot${bare.telegram.slice(0, -10)}`,
	'an escaped quote in the value': `Setup failed: token="a\\"${SECRET}" retrying.`,
	'a value whose quote was cut off': `Setup failed: botToken='one ${SECRET} two`,
	'an object as code writes it': `Setup failed for { chatId: '456', botToken: '${SECRET}' }`,
	'an encoded field without its bracket': `Setup failed near \\"botToken\\":\\"${SECRET}\\",`,
	...Object.fromEntries(
		[1, 2, 3, 4].map((depth) => [
			`JSON encoded ${depth} times`,
			`Setup failed for ${nested(depth)}`,
		]),
	),
	'encoded JSON inside quotes': `Setup failed for ${JSON.stringify(nested(1))}`,
	'encoded JSON that was cut off': `Setup failed for ${JSON.stringify(nested(1)).slice(0, -12)}`,
	'an encoded list': `Setup failed for ${JSON.stringify(JSON.stringify(['a', SECRET]))}`,
};
const secrets = [SECRET, ...Object.values(bare).map((value) => value.slice(-10)), body(20)];

for (const [name, text] of Object.entries(leaking))
	test(`a credential never stays in a reason: ${name}`, () => {
		// The case must hold a secret, or passing it would show nothing.
		expect(secrets.some((secret) => text.includes(secret))).toBe(true);
		const kept = runtimeFaultText(text);
		for (const secret of secrets) expect(kept).not.toContain(secret);
		expect(kept).toMatch(/^(?:Request|Setup failed|Unable to reach)/);
	});

test('neither the journal nor its reader holds one of these credentials', async () =>
	fixture(async (root) => {
		for (const text of Object.values(leaking))
			await appendRuntimeFault(
				{ level: 'error', source: 'fixture.credentials', text },
				'2026-12-27T20:00:00.000Z',
			);
		const journal = await readFile(join(root, 'logs/runtime-faults/current.jsonl'), 'utf8');
		expect(journal.trim().split('\n')).toHaveLength(Object.keys(leaking).length);
		const read = JSON.stringify(await readRuntimeFaults({ limit: 200 }));
		for (const secret of secrets) {
			expect(journal).not.toContain(secret);
			expect(read).not.toContain(secret);
		}
	}));

test('a credential at the length limit is removed before the reason is cut', () => {
	const kept = runtimeFaultText(`${'x '.repeat(1015)}${bare.telegram} refused.`);
	expect(kept).toHaveLength(2048);
	expect(kept).not.toContain('1234567890');
});

test('ordinary reasons stay as they are', () => {
	for (const text of [
		'Telegram request failed with HTTP 502.',
		'The bot token is missing in Team Settings.',
		'Tokens: 512 of 1024 used; tokenizer: fast.',
		'Lock busy after 5 attempts: poll.lock [EBUSY]',
		'Commit e9b996f6999535ce0d546cd7c76c84e552728bf8 is not on main.',
		'Slot C, run 123456:789 at 10:18:30 {pid 4711}',
		'Loading file:///D:/work/index.html took 3 s, see mail to a@b.invalid.',
		'AKIA and AIza are the first letters of two kinds of keys.',
		'EPERM: operation not permitted, rename D:\\work\\a.json',
		'Session 0190f3a2-7b1c-7def-8123-456789abcdef ended (code 1).',
	])
		expect(runtimeFaultText(text)).toBe(text);
	expect(runtimeFaultText(`Setup failed: botToken=${SECRET}, retrying.`)).toBe(
		'Setup failed: botToken=[redacted], retrying.',
	);
	expect(runtimeFaultText(`Setup failed for ${nested(2)}`)).toBe(
		'Setup failed for [structured detail omitted]',
	);
});

test('a long hostile reason is filtered quickly', () => {
	const started = performance.now();
	for (const piece of ['token="', 'a-', '\\', '[ ', 'token', '1234567', '{\\'])
		runtimeFaultText(`x ${piece.repeat(Math.floor(8000 / piece.length))}`);
	expect(performance.now() - started).toBeLessThan(2000);
});
