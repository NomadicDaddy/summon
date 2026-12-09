import { afterEach, beforeEach, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdir, readdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import type { CommunicationSendTiming } from '../src/communication-gate.ts';

import { communicationSend } from '../src/communication-gate.ts';
import { communicationState, setCommunicationPause } from '../src/communication-state.ts';
import { sendCliMessage } from '../src/local-room-access.ts';
import { localEvents, localRoomPath } from '../src/local-room.ts';
import { locked } from '../src/mail-files.ts';
import { lockTelegramConfiguration, telegramConfig } from '../src/telegram-api.ts';
import {
	refreshTelegramForLocal,
	type TelegramUnavailable,
} from '../src/telegram-local-refresh.ts';
import { roomEvents } from '../src/telegram-room.ts';
import { syncTelegram } from '../src/telegram-sync.ts';
import { mailHarness } from './fixtures/mail-harness.ts';
import { update } from './fixtures/telegram-harness.ts';

const config = { botToken: '123:test-token', chatId: '456', allowedUserIds: ['456'] };
const originalFetch = globalThis.fetch;
const originalRoot = process.env.SUMMON_HOME;
const originalAgent = process.env.SUMMON_AGENT;
let fixture: Awaited<ReturnType<typeof mailHarness>>;

beforeEach(async () => {
	fixture = await mailHarness();
	process.env.SUMMON_HOME = fixture.records;
	process.env.SUMMON_AGENT = '';
	await mkdir(join(fixture.records, 'integrations'));
	await writeFile(join(fixture.records, 'integrations/telegram.json'), JSON.stringify(config));
});

afterEach(async () => {
	globalThis.fetch = originalFetch;
	if (originalRoot === undefined) delete process.env.SUMMON_HOME;
	else process.env.SUMMON_HOME = originalRoot;
	if (originalAgent === undefined) delete process.env.SUMMON_AGENT;
	else process.env.SUMMON_AGENT = originalAgent;
	await fixture.dispose();
});

async function until(check: () => boolean | Promise<boolean>): Promise<void> {
	for (let attempt = 0; attempt < 50; attempt++) {
		if (await check()) return;
		await Bun.sleep(20);
	}
	throw new Error('Telegram poll did not begin.');
}

test('a Room send fetches again after an older poll and observes a later Halt', async () => {
	const first = Promise.withResolvers<Response>();
	let requests = 0;
	globalThis.fetch = Object.assign(
		() => {
			requests++;
			return requests === 1
				? first.promise
				: Promise.resolve(
						Response.json({
							ok: true,
							result: [
								{
									update_id: 1,
									message: {
										message_id: 1,
										date: Math.floor(Date.now() / 1000),
										chat: { id: 456 },
										from: { id: 456, is_bot: false },
										text: 'halt',
									},
								},
							],
						}),
					);
		},
		{ preconnect: originalFetch.preconnect },
	);
	const polling = syncTelegram(config);
	await until(() => requests === 1);
	let sent = false;
	const timing: CommunicationSendTiming = {};
	const sending = communicationSend(
		'send the Room post',
		() => {
			sent = true;
			return Promise.resolve();
		},
		timing,
	).catch((error: unknown) => error);
	try {
		await Bun.sleep(1_300);
		expect(sent).toBe(false);
		expect(requests).toBe(1);
	} finally {
		first.resolve(Response.json({ ok: true, result: [] }));
	}
	await polling;
	expect(String(await sending)).toContain('Halt:');
	expect((await communicationState()).paused).toBe(true);
	expect(sent).toBe(false);
	expect(requests).toBe(2);
	expect(timing.guardMs).toBeGreaterThanOrEqual(0);
	expect(timing.publishMs).toBeUndefined();
	expect(await fixture.read('integrations/telegram-state/123/offset')).toBe('2');
}, 10_000);

test('publication failure retains both timings and the original error', async () => {
	globalThis.fetch = Object.assign(
		() => Promise.resolve(Response.json({ ok: true, result: [] })),
		{ preconnect: originalFetch.preconnect },
	);
	const timing: CommunicationSendTiming = {};
	const error = new Error('Publication failed.');
	const result = await communicationSend(
		'send the mail message',
		() => Promise.reject(error),
		timing,
	).catch((failure: unknown) => failure);
	expect(result).toBe(error);
	expect(timing.guardMs).toBeGreaterThanOrEqual(0);
	expect(timing.publishMs).toBeGreaterThanOrEqual(0);
});

test('a local Room publisher rechecks Halt after waiting on the Room lock', async () => {
	globalThis.fetch = Object.assign(
		() => Promise.resolve(Response.json({ ok: true, result: [] })),
		{ preconnect: originalFetch.preconnect },
	);
	const acquired = Promise.withResolvers<boolean>();
	const release = Promise.withResolvers<boolean>();
	const path = localRoomPath();
	const holding = locked(`${path}.lock`, async () => {
		acquired.resolve(true);
		await release.promise;
	});
	await acquired.promise;
	const sending = sendCliMessage('queued').catch((failure: unknown) => failure);
	try {
		await until(
			async () =>
				(await readdir(dirname(path))).filter(
					(name) => name.startsWith('events.json.lock.') && name.endsWith('.pending'),
				).length === 2,
		);
		await setCommunicationPause(true, 'cli');
	} finally {
		release.resolve(true);
		await holding;
	}
	expect(String(await sending)).toContain('Halt:');
	expect(await Bun.file(path).exists()).toBe(false);
});

test('a contended Room mirror stays pending without extending the local send deadline', async () => {
	globalThis.fetch = Object.assign(
		() => Promise.resolve(Response.json({ ok: true, result: [update(1, 'Mirror later')] })),
		{ preconnect: originalFetch.preconnect },
	);
	const acquired = Promise.withResolvers<boolean>();
	const release = Promise.withResolvers<boolean>();
	const path = localRoomPath();
	const holding = locked(`${path}.lock`, async () => {
		acquired.resolve(true);
		await release.promise;
	});
	await acquired.promise;
	const active = await telegramConfig();
	try {
		const timing: CommunicationSendTiming = {};
		await communicationSend('send the mail message', () => Promise.resolve(), timing);
		expect(timing.guardMs).toBeLessThan(1800);
		expect((await roomEvents(active))[0]?.mirrorPending).toBe(true);
		expect(await Bun.file(path).exists()).toBe(false);
		expect(await fixture.read('integrations/telegram-state/123/offset')).toBe('2');
	} finally {
		release.resolve(true);
		await holding;
	}
	await syncTelegram(active);
	expect((await roomEvents(active))[0]?.mirrorPending).toBeUndefined();
	expect(await fixture.read('room/events.json')).toContain('Mirror later');
});

test('a replayed pending reply waits for its parent even after the Room lock clears', async () => {
	const parent = update(1, 'Pending parent');
	const reply = update(2, 'Pending reply', { reply_to_message: { message_id: 1 } });
	let batch = [parent, reply];
	globalThis.fetch = Object.assign(
		() => Promise.resolve(Response.json({ ok: true, result: batch })),
		{ preconnect: originalFetch.preconnect },
	);
	const acquired = Promise.withResolvers<boolean>();
	const release = Promise.withResolvers<boolean>();
	const holding = locked(`${localRoomPath()}.lock`, async () => {
		acquired.resolve(true);
		await release.promise;
	});
	await acquired.promise;
	const active = await telegramConfig();
	try {
		await syncTelegram(active);
		expect((await roomEvents(active)).every((event) => event.mirrorPending)).toBe(true);
	} finally {
		release.resolve(true);
		await holding;
	}
	batch = [reply];
	await writeFile(join(fixture.records, 'integrations/telegram-state/123/offset'), '2');
	await syncTelegram(active);
	const events = await localEvents();
	const first = events[0];
	if (!first) throw new Error('Missing parent Room event.');
	expect(events.map(({ text, replyTo }) => [text, replyTo])).toEqual([
		['Pending parent', null],
		['Pending reply', first.id],
	]);
});

test('failure recording still shares the local deadline when the configuration lock is busy', async () => {
	const requested = Promise.withResolvers<boolean>();
	const response = Promise.withResolvers<Response>();
	const acquired = Promise.withResolvers<boolean>();
	const release = Promise.withResolvers<boolean>();
	globalThis.fetch = Object.assign(
		() => {
			requested.resolve(true);
			return response.promise;
		},
		{ preconnect: originalFetch.preconnect },
	);
	const timing: CommunicationSendTiming = {};
	const sending = communicationSend('send the mail message', () => Promise.resolve(), timing);
	await requested.promise;
	const holding = lockTelegramConfiguration(fixture.records, async () => {
		acquired.resolve(true);
		await release.promise;
	});
	await acquired.promise;
	try {
		response.resolve(Response.json({ ok: false }, { status: 502 }));
		await sending;
		expect(timing.guardMs).toBeLessThan(2700);
	} finally {
		release.resolve(true);
		await holding;
	}
}, 8000);

test('a locked hibernation target consumes the same deadline without acknowledging its update', async () => {
	globalThis.fetch = Object.assign(
		() =>
			Promise.resolve(Response.json({ ok: true, result: [update(1, '@alpha --hibernate')] })),
		{ preconnect: originalFetch.preconnect },
	);
	const acquired = Promise.withResolvers<boolean>();
	const release = Promise.withResolvers<boolean>();
	const holding = locked(join(fixture.records, 'alpha.json.write-lock'), async () => {
		acquired.resolve(true);
		await release.promise;
	});
	await acquired.promise;
	try {
		const timing: CommunicationSendTiming = {};
		const result = await communicationSend(
			'send the mail message',
			() => Promise.resolve(),
			timing,
		).catch((failure: unknown) => failure);
		expect(String(result)).toContain('Telegram backlog is not drained');
		expect(timing.guardMs).toBeLessThan(2700);
		expect(
			await Bun.file(
				join(fixture.records, 'integrations/telegram-state/123/offset'),
			).exists(),
		).toBe(false);
	} finally {
		release.resolve(true);
		await holding;
	}
}, 8000);

test('lock wait and fetch share one deadline and a temporary deadline does not suppress recovery', async () => {
	const first = Promise.withResolvers<Response>();
	const release = Promise.withResolvers<boolean>();
	let requests = 0;
	const restore = setTimeout(() => first.resolve(Response.json({ ok: true, result: [] })), 1250);
	globalThis.fetch = Object.assign(
		(_url: Parameters<typeof fetch>[0], options?: RequestInit) => {
			requests++;
			if (requests === 1) return first.promise;
			if (requests === 2) {
				return new Promise<Response>((_resolve, reject) => {
					const signal = options?.signal;
					signal?.addEventListener(
						'abort',
						() => {
							release.resolve(true);
							reject(signal.reason as Error);
						},
						{ once: true },
					);
				});
			}
			return Promise.resolve(Response.json({ ok: true, result: [] }));
		},
		{ preconnect: originalFetch.preconnect },
	);
	const polling = syncTelegram(config);
	try {
		await until(() => requests === 1);
		const timing: CommunicationSendTiming = {};
		await communicationSend('send the Room post', () => Promise.resolve(), timing);
		await release.promise;
		expect(requests).toBe(2);
		expect(timing.guardMs).toBeGreaterThanOrEqual(1800);
		expect(timing.guardMs).toBeLessThan(2700);
		await communicationSend('send the Room post', () => Promise.resolve());
		expect(requests).toBe(3);
	} finally {
		clearTimeout(restore);
		first.resolve(Response.json({ ok: true, result: [] }));
		await polling;
	}
}, 8000);

test('a failed continuation refuses publication after a full batch', async () => {
	let requests = 0;
	globalThis.fetch = Object.assign(
		(_url: Parameters<typeof fetch>[0], options?: RequestInit) => {
			requests++;
			if (requests === 1)
				return Promise.resolve(
					Response.json({
						ok: true,
						result: Array.from({ length: 100 }, (_, index) => ({ update_id: index })),
					}),
				);
			return new Promise<Response>((_resolve, reject) => {
				const signal = options?.signal;
				signal?.addEventListener('abort', () => reject(signal.reason as Error), {
					once: true,
				});
			});
		},
		{ preconnect: originalFetch.preconnect },
	);
	let published = false;
	const result = await communicationSend('send the Room post', () => {
		published = true;
		return Promise.resolve();
	}).catch((failure: unknown) => failure);
	expect(String(result)).toContain('Telegram backlog is not drained');
	expect(requests).toBe(2);
	expect(published).toBe(false);
	expect(await fixture.read('integrations/telegram-state/123/backlog')).toBe('pending');
}, 8000);

test('a read reports cached-only promptly while another poll is still pending', async () => {
	const first = Promise.withResolvers<Response>();
	let requests = 0;
	globalThis.fetch = Object.assign(
		() => {
			requests++;
			return first.promise;
		},
		{ preconnect: originalFetch.preconnect },
	);
	const polling = syncTelegram(config);
	await until(() => requests === 1);
	const unavailable: TelegramUnavailable[] = [];
	const refreshed = refreshTelegramForLocal(config, false, (_reason, kind) => {
		unavailable.push(kind);
	});
	try {
		await refreshed;
		expect(unavailable).toEqual(['refresh-busy']);
		expect(requests).toBe(1);
	} finally {
		first.resolve(Response.json({ ok: true, result: [] }));
		await polling;
	}
}, 10_000);

test('a local send reports cached-only after its bounded wait expires', async () => {
	const lock = join(fixture.records, 'integrations/telegram-state/123/poll.lock');
	await mkdir(join(fixture.records, 'integrations/telegram-state/123'), { recursive: true });
	await writeFile(lock, JSON.stringify({ pid: process.pid, nonce: randomUUID() }));
	let requests = 0;
	globalThis.fetch = Object.assign(
		() => {
			requests++;
			return Promise.resolve(Response.json({ ok: true, result: [] }));
		},
		{ preconnect: originalFetch.preconnect },
	);
	const unavailable: TelegramUnavailable[] = [];
	const started = Date.now();
	await refreshTelegramForLocal(config, true, (_reason, kind) => {
		unavailable.push(kind);
	});
	expect(Date.now() - started).toBeGreaterThanOrEqual(1800);
	expect(Date.now() - started).toBeLessThan(2700);
	expect(unavailable).toEqual(['refresh-busy']);
	expect(requests).toBe(0);
}, 15_000);

test('a failed fetch after acquiring the lock remains an explicit cached-only result', async () => {
	globalThis.fetch = Object.assign(
		() => Promise.resolve(Response.json({ ok: false }, { status: 502 })),
		{ preconnect: originalFetch.preconnect },
	);
	const unavailable: TelegramUnavailable[] = [];
	await refreshTelegramForLocal(config, true, (_reason, kind) => {
		unavailable.push(kind);
	});
	expect(unavailable).toEqual(['request-failed']);
});
