import type { TelegramConfig } from './telegram-api.ts';

import { recordTelegramWaitLimit, telegramPause } from './telegram-poll-status.ts';

/** How long a wake or a catch-up waits for Telegram: for its locks and for its answer together. */
const TELEGRAM_WAIT_MS = 2000;

/**
 * Ask Telegram, but let a wake or a catch-up wait for it no longer than the limit. After a request
 * that failed or ran into the limit, nobody asks this way for a minute, unless a request succeeds
 * first. A failed request is thrown, as without the limit.
 * @returns 'checked', or why nothing is known: a limit that ran out, now or within that minute, or a
 * failure within it.
 */
export async function withinTelegramWait(
	config: TelegramConfig,
	check: (limit: AbortSignal) => Promise<unknown>,
): Promise<'checked' | 'failure' | 'limit'> {
	const pause = await telegramPause(config);
	if (pause) return pause;
	const limit = AbortSignal.timeout(TELEGRAM_WAIT_MS);
	try {
		await check(limit);
		return 'checked';
	} catch (error: unknown) {
		const cut = error instanceof Error && ['AbortError', 'TimeoutError'].includes(error.name);
		if (!limit.aborted || !cut) throw error;
		await recordTelegramWaitLimit(config);
		return 'limit';
	}
}
