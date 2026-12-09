import { afterEach, beforeEach, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';

import { communicationState } from '../src/communication-state.ts';
import { telegramConfig } from '../src/telegram-api.ts';
import {
	checkAndSaveTelegram,
	readTelegramSettings,
	setTelegramEnabled,
} from '../src/telegram-settings.ts';
import { syncTelegram } from '../src/telegram-sync.ts';
import { mailHarness } from './fixtures/mail-harness.ts';
import { update } from './fixtures/telegram-harness.ts';

const originalFetch = globalThis.fetch;
const originalRoot = process.env.SUMMON_HOME;
const botToken = `123:fake-test-${randomUUID()}`;
const draft = { botToken, chatId: '456', allowedUserIds: '' };
let fixture: Awaited<ReturnType<typeof mailHarness>>;
let requests: string[];

function telegramResponse(result: unknown): Response {
	return Response.json({ ok: true, result });
}

function fakeTelegram(respond: (method: string) => Response | Promise<Response>): void {
	globalThis.fetch = Object.assign(
		(url: Parameters<typeof fetch>[0]) => {
			const address = typeof url === 'string' ? url : url instanceof URL ? url.href : url.url;
			const method = address.split('/').at(-1) ?? '';
			requests.push(method);
			return Promise.resolve(respond(method));
		},
		{ preconnect: originalFetch.preconnect },
	);
}

function success(method: string): Response {
	if (method === 'getMe')
		return telegramResponse({ id: 123, is_bot: true, username: 'test_bot' });
	if (method === 'getChat')
		return telegramResponse({ id: 456, type: 'private', title: botToken });
	if (method === 'getUpdates') return telegramResponse([]);
	throw new Error('Unexpected fixture request.');
}

beforeEach(async () => {
	fixture = await mailHarness();
	process.env.SUMMON_HOME = fixture.records;
	requests = [];
	fakeTelegram(success);
});

afterEach(async () => {
	globalThis.fetch = originalFetch;
	if (originalRoot === undefined) delete process.env.SUMMON_HOME;
	else process.env.SUMMON_HOME = originalRoot;
	await fixture.dispose();
});

test('check and save verifies privately, requires group user IDs and reports only current poll health', async () => {
	expect(await readTelegramSettings()).toMatchObject({ status: 'Off', hasToken: false });
	expect(await checkAndSaveTelegram({ ...draft, chatId: '-456' })).toMatchObject({
		field: 'allowedUserIds',
	});
	expect(requests).toEqual([]);
	expect(await checkAndSaveTelegram(draft)).toMatchObject({
		view: {
			status: 'Off',
			hasToken: true,
			allowedUserIds: ['456'],
			verified: { bot: '@test_bot', chat: '456' },
		},
	});
	expect(requests).toEqual(['getMe', 'getChat']);
	expect(JSON.stringify(await readTelegramSettings())).not.toContain(botToken);
	expect(await setTelegramEnabled(true)).toMatchObject({ view: { status: 'Degraded' } });
	await syncTelegram(await telegramConfig());
	expect(await readTelegramSettings()).toMatchObject({ status: 'Connected' });
	expect(await checkAndSaveTelegram({ ...draft, botToken: '' })).toMatchObject({
		view: { status: 'Degraded', enabled: true, hasToken: true },
	});
	expect((await telegramConfig()).botToken).toBe(botToken);
	expect(await readTelegramSettings(join(fixture.records, 'another-team'))).toMatchObject({
		status: 'Off',
		hasToken: false,
	});
});

test('turning Telegram off supersedes an in-flight check and old poll after re-enable', async () => {
	await checkAndSaveTelegram(draft);
	await setTelegramEnabled(true);
	const requestStarted = Promise.withResolvers<boolean>();
	const delayed = Promise.withResolvers<Response>();
	fakeTelegram((method) => {
		if (method !== 'getUpdates') return success(method);
		requestStarted.resolve(true);
		return delayed.promise;
	});
	const polling = syncTelegram(await telegramConfig()).catch((failure: unknown) => failure);
	await requestStarted.promise;
	const checkingStarted = Promise.withResolvers<boolean>();
	const checkingResult = Promise.withResolvers<Response>();
	fakeTelegram((method) => {
		if (method !== 'getChat') return success(method);
		checkingStarted.resolve(true);
		return checkingResult.promise;
	});
	const checking = checkAndSaveTelegram(draft);
	await checkingStarted.promise;
	try {
		expect(await setTelegramEnabled(false)).toMatchObject({ view: { status: 'Off' } });
		expect(await setTelegramEnabled(true)).toMatchObject({ view: { status: 'Degraded' } });
	} finally {
		checkingResult.resolve(success('getChat'));
		delayed.resolve(telegramResponse([update(42, 'halt')]));
	}
	const rejected = await checking;
	expect(rejected).toMatchObject({ field: 'form' });
	expect('error' in rejected && rejected.error).toContain('changed');
	expect(String(await polling)).toContain('Telegram settings changed');
	expect((await communicationState()).paused).toBe(false);
	expect(
		await Bun.file(join(fixture.records, 'integrations/telegram-state/123/offset')).exists(),
	).toBe(false);
	expect(await readTelegramSettings()).toMatchObject({ status: 'Degraded' });
});

test('an intervening settings change prevents a second request from the old draft', async () => {
	await checkAndSaveTelegram(draft);
	await setTelegramEnabled(true);
	requests.length = 0;
	const started = Promise.withResolvers<boolean>();
	const delayed = Promise.withResolvers<Response>();
	fakeTelegram((method) => {
		if (method !== 'getMe') return success(method);
		started.resolve(true);
		return delayed.promise;
	});
	const checking = checkAndSaveTelegram(draft);
	await started.promise;
	try {
		expect(await setTelegramEnabled(false)).toMatchObject({ view: { status: 'Off' } });
	} finally {
		delayed.resolve(success('getMe'));
	}
	expect(await checking).toMatchObject({ field: 'form' });
	expect(requests).toEqual(['getMe']);
});
