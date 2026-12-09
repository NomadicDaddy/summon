import { join } from 'node:path';
import { z } from 'zod';

import type { TelegramConfig } from './telegram-api.ts';

import { atomicWrite, optionalText } from './mail-files.ts';

const pollStatus = z.object({
	revision: z.string(),
	at: z.number().int().nonnegative(),
	failure: z.string().optional(),
});

export const TELEGRAM_POLL_FRESH_MS = 60_000;

/** Read only a status from the selected configuration generation. */
export async function telegramPollStatus(config: TelegramConfig) {
	if (!config.authority) return undefined;
	const path = join(config.authority.root, 'integrations', 'telegram-poll-status.json');
	const raw = await optionalText(path);
	if (raw === undefined) return undefined;
	try {
		const result = pollStatus.safeParse(JSON.parse(raw) as unknown);
		if (result.success && result.data.revision === config.authority.revision)
			return result.data;
	} catch {
		// This snapshot is only a health observation. Unknown data forces a fresh poll.
	}
	return undefined;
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
