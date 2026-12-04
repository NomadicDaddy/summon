import { expect, test } from 'bun:test';
import { join } from 'node:path';

import { checkpointText } from '../src/checkpoint-text.ts';
import { mailHarness } from './fixtures/mail-harness.ts';

test('readable checkpoint includes all fields, bodies, fragments and recovery warnings', () => {
	const value = {
		receipt: 'exact receipt',
		changed: false,
		more: true,
		package: { phase: 'final', page: 3, pages: 3 },
		mail: {
			messages: [{ text: 'first\nsecond \\n 😀', header: { from: 'beta', kind: 'request' } }],
			errors: [{ error: 'unread failure' }],
		},
		fragments: [
			{ text: '{"text":"fragment\\n"}', offset: 12, end: 40, size: 99, source: 'hold' },
		],
		warning: 'replay warning',
		nextReadError: 'transport failed',
		acknowledgedReceipt: 'prior receipt',
		futureField: { value: 'must remain visible' },
	};
	const rendered = checkpointText(value);
	for (const text of [
		'CHECKPOINT FINAL RECEIPT',
		'exact receipt',
		'first\nsecond \\n 😀',
		'{"text":"fragment\\n"}',
		'unread failure',
		'replay warning',
		'transport failed',
		'prior receipt',
		'must remain visible',
		'more: true',
		'fragments[0].offset: 12',
	])
		expect(rendered).toContain(text);
	expect(value.mail.messages[0]?.text).toBe('first\nsecond \\n 😀');
	expect(checkpointText({ text: '\u001b[2J\rhidden\u0085' })).toContain(
		'\\u001b[2J\\u000dhidden\\u0085',
	);
	expect(
		checkpointText({
			hibernated: true,
			changed: false,
			more: false,
			instruction: 'Remain dormant',
		}),
	).toStartWith('CHECKPOINT HIBERNATED');
});

test('text view replays the same page and requires its separate final receipt', async () => {
	const fixture = await mailHarness();
	try {
		expect((await fixture.run(['--room', 'send', 'full body\nsecond line'], 'beta')).code).toBe(
			0,
		);
		const page = JSON.parse((await fixture.run(['--checkpoint'], 'alpha')).out) as {
			receipt: string;
		};
		const before = await fixture.read('runtime/alpha/checkpoint.json');
		const replay = await fixture.run(['--checkpoint', '--format', 'text'], 'alpha');
		expect(replay.code).toBe(0);
		expect(replay.out).toContain('CHECKPOINT PAGE');
		expect(replay.out).toContain(page.receipt);
		expect(replay.out).toContain('full body\nsecond line');
		expect(await fixture.read('runtime/alpha/checkpoint.json')).toBe(before);
		expect(await Bun.file(join(fixture.records, 'runtime/alpha/room.cursor')).exists()).toBe(
			false,
		);
		const final = await fixture.run(
			['--checkpoint', page.receipt, '--format', 'text'],
			'alpha',
		);
		expect(final.out).toContain('CHECKPOINT FINAL RECEIPT');
		expect(final.out).toContain('more: true');
		expect(await Bun.file(join(fixture.records, 'runtime/alpha/room.cursor')).exists()).toBe(
			false,
		);
		const pending = await fixture.read('runtime/alpha/checkpoint.json');
		const packet = await fixture.read('runtime/alpha/checkpoint-package.json');
		const { finalReceipt } = JSON.parse(packet) as { finalReceipt: string };
		const issuedFinal = await fixture.run(['--checkpoint', '--format', 'text'], 'alpha');
		expect(issuedFinal.code).toBe(0);
		expect(issuedFinal.out).toContain('CHECKPOINT FINAL RECEIPT');
		expect(issuedFinal.out).toContain('This final receipt was already issued.');
		expect(issuedFinal.out).toContain(`Run summon --checkpoint ${finalReceipt} to commit`);
		expect(issuedFinal.out).not.toContain('Read it completely');
		expect(issuedFinal.out).not.toContain('read every body and fragment');
		const acknowledgedPage = await fixture.run(['--checkpoint', page.receipt], 'alpha');
		expect(acknowledgedPage.code).toBe(0);
		const finalReplay = JSON.parse(acknowledgedPage.out) as { warning: string };
		expect(finalReplay).toMatchObject({
			receipt: finalReceipt,
			changed: false,
			more: true,
			package: { phase: 'final' },
		});
		expect(finalReplay.warning).toContain(
			'The previous page receipt was already acknowledged.',
		);
		const command = /Run (summon --checkpoint [a-f0-9-]+) to commit/u.exec(
			finalReplay.warning,
		)?.[1];
		expect(command).toBe(`summon --checkpoint ${finalReceipt}`);
		if (!command) throw new Error('Missing final receipt command');
		expect(await fixture.read('runtime/alpha/checkpoint.json')).toBe(pending);
		expect(await fixture.read('runtime/alpha/checkpoint-package.json')).toBe(packet);
		expect(await Bun.file(join(fixture.records, 'runtime/alpha/room.cursor')).exists()).toBe(
			false,
		);
		const quiet = await fixture.run(command.split(' ').slice(1), 'alpha');
		expect(quiet.code).toBe(0);
		expect(JSON.parse(quiet.out)).toMatchObject({ changed: false, more: false });
		expect(await fixture.read('runtime/alpha/room.cursor')).toBe('1');
		for (const args of [
			['--format', 'json'],
			['--format'],
			['bad', '--format', 'text', 'extra'],
		])
			expect((await fixture.run(['--checkpoint', ...args], 'alpha')).code).toBe(1);
	} finally {
		await fixture.dispose();
	}
});
