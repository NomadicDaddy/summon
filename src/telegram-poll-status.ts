import { join } from 'node:path';
import { z } from 'zod';

import type { TelegramConfig } from './telegram-api.ts';

import { atomicWrite, optionalText } from './mail-files.ts';

const pollStatus = z.object({
	revision: z.string(),
	at: z.number().int().nonnegative(),
	failure: z.string().optional(),
});

const waitLimit = z.object({ revision: z.string(), at: z.number().int().nonnegative() });

export const TELEGRAM_POLL_FRESH_MS = 60_000;

/** Read only a record from the selected configuration generation. */
async function currentRecord<T extends { revision: string }>(
	config: TelegramConfig,
	file: string,
	schema: z.ZodType<T>,
): Promise<T | undefined> {
	if (!config.authority) return undefined;
	const raw = await optionalText(join(config.authority.root, 'integrations', file));
	if (raw === undefined) return undefined;
	try {
		const result = schema.safeParse(JSON.parse(raw) as unknown);
		if (result.success && result.data.revision === config.authority.revision)
			return result.data;
	} catch {
		// This snapshot is only a health observation. Unknown data forces a fresh poll.
	}
	return undefined;
}

/** What the last request came to. */
export function telegramPollStatus(
	config: TelegramConfig,
): Promise<z.infer<typeof pollStatus> | undefined> {
	return currentRecord(config, 'telegram-poll-status.json', pollStatus);
}

/** The caller holds the configuration lock and has checked this generation. */
export async function recordTelegramPollStatus(config: TelegramConfig, failure?: string) {
	if (!config.authority) return;
	const { root, revision } = config.authority;
	await atomicWrite(
		join(root, 'integrations', 'telegram-poll-status.json'),
		JSON.stringify({ revision, at: Date.now(), failure }),
	);
}

/** A wake or a catch-up gave up at its limit. Kept apart: no request is known to have failed. */
export async function recordTelegramWaitLimit(config: TelegramConfig): Promise<void> {
	if (!config.authority) return;
	const { root, revision } = config.authority;
	await atomicWrite(
		join(root, 'integrations', 'telegram-wait-limit.json'),
		JSON.stringify({ revision, at: Date.now() }),
	);
}

/** Why wakes and catch-ups leave Telegram out for now; a later successful request ends it. */
export async function telegramPause(
	config: TelegramConfig,
): Promise<'failure' | 'limit' | undefined> {
	const fresh = (at: number): boolean => Math.abs(Date.now() - at) < TELEGRAM_POLL_FRESH_MS;
	const last = await telegramPollStatus(config);
	if (last?.failure && fresh(last.at)) return 'failure';
	const limit = await currentRecord(config, 'telegram-wait-limit.json', waitLimit);
	if (!limit || !fresh(limit.at)) return undefined;
	const answeredSince = last !== undefined && !last.failure && last.at >= limit.at;
	return answeredSince ? undefined : 'limit';
}
