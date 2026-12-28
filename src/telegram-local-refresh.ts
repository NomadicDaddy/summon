import { join } from 'node:path';

import type { TelegramConfig } from './telegram-api.ts';

import { LockBusyError } from './mail-files.ts';
import { TelegramConfigurationChanged, TelegramRequestError } from './telegram-api.ts';
import { TELEGRAM_POLL_FRESH_MS, telegramPollStatus } from './telegram-poll-status.ts';
import { telegramRoot } from './telegram-room.ts';
import { syncTelegram, TELEGRAM_UNDRAINED, telegramBacklogKnown } from './telegram-sync.ts';
import { withinTelegramWait } from './telegram-wait.ts';

/** Why a refresh could not complete: another process held the poll lock, or the request failed. */
export type TelegramUnavailable = 'refresh-busy' | 'request-failed';

export const TELEGRAM_REFRESH_BUSY_REASON =
	'Another Telegram refresh held the poll lock beyond the bounded wait; using recorded state.';

const TELEGRAM_WAIT_REASON =
	'Telegram has not answered in time or has just failed; using recorded state.';

/** A remote outage cannot veto local work. Local state/configuration errors still propagate. */
export async function refreshTelegramForLocal(
	config: TelegramConfig,
	drain: boolean,
	onUnavailable: (reason: string, kind: TelegramUnavailable) => void,
): Promise<void> {
	const deadline = drain ? AbortSignal.timeout(2000) : undefined;
	if (drain) {
		const last = await telegramPollStatus(config);
		if (last?.failure && Math.abs(Date.now() - last.at) < TELEGRAM_POLL_FRESH_MS) {
			if (await telegramBacklogKnown(config)) throw new Error(TELEGRAM_UNDRAINED);
			onUnavailable(last.failure, 'request-failed');
			return;
		}
	}
	try {
		if (drain) await syncTelegram(config, true, 0, true, undefined, deadline);
		else {
			const wait = await withinTelegramWait(config, (limit) =>
				syncTelegram(config, false, 0, true, undefined, undefined, limit),
			);
			if (wait !== 'checked')
				onUnavailable(
					TELEGRAM_WAIT_REASON,
					wait === 'failure' ? 'request-failed' : 'refresh-busy',
				);
		}
	} catch (error: unknown) {
		if (drain && (await telegramBacklogKnown(config)))
			throw new Error(TELEGRAM_UNDRAINED, { cause: error });
		if (
			error instanceof LockBusyError &&
			error.path === join(telegramRoot(config), 'poll.lock')
		) {
			onUnavailable(TELEGRAM_REFRESH_BUSY_REASON, 'refresh-busy');
			return;
		}
		if (error instanceof TelegramConfigurationChanged) {
			onUnavailable(error.message, 'request-failed');
			return;
		}
		if (
			deadline?.aborted &&
			error instanceof Error &&
			(error.name === 'TimeoutError' || error.name === 'AbortError')
		) {
			onUnavailable('The Telegram refresh exceeded the local send deadline.', 'refresh-busy');
			return;
		}
		if (!(error instanceof TelegramRequestError)) throw error;
		onUnavailable(error.reason, 'request-failed');
	}
}
