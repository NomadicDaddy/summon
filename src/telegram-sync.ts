import { join } from 'node:path';

import { applyTelegramSignal } from './communication-state.ts';
import { humanHibernationCommand } from './hibernation.ts';
import { atomicWrite, LockBusyError, locked, optionalText } from './mail-files.ts';
import {
	type TelegramConfig,
	telegramRequest,
	TelegramRequestError,
	withCurrentTelegram,
} from './telegram-api.ts';
import { recordTelegramHealth } from './telegram-health.ts';
import { recordTelegramPollStatus } from './telegram-poll-status.ts';
import { recordRoomEvent, repairRoomMirrors, telegramRoot } from './telegram-room.ts';

const LOCAL_READ_LOCK_ATTEMPTS = 40;
const LOCAL_SEND_LOCK_ATTEMPTS = 320;
export const TELEGRAM_UNDRAINED = 'Telegram backlog is not drained; sync again before sending.';

export async function telegramBacklogKnown(config: TelegramConfig): Promise<boolean> {
	const state = await optionalText(join(telegramRoot(config), 'backlog'));
	if (state === undefined || state === 'clear') return false;
	if (state === 'pending') return true;
	throw new Error('Invalid Telegram backlog state.');
}

function object(value: unknown): Record<string, unknown> | undefined {
	return value !== null && typeof value === 'object' && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

export async function syncTelegram(
	config: TelegramConfig,
	drain = false,
	minimumInterval = 0,
	local = false,
	onPollSuccess?: () => void,
	deadline?: AbortSignal,
	/** Ends only the wait for locks and for the answer; one that has arrived is always stored. */
	answerLimit?: AbortSignal,
): Promise<number> {
	const waiting = answerLimit ?? deadline;
	if (!config.allowedUserIds.length)
		throw new Error(
			'Receiving Telegram requires allowedUserIds in telegram.json. Use Telegram user IDs, not agent names.',
		);
	const polledPath = join(telegramRoot(config), 'polled-at');
	const recent = async (): Promise<boolean> => {
		const polled = Number((await optionalText(polledPath)) ?? '0');
		return !drain && minimumInterval > 0 && Date.now() - polled < minimumInterval;
	};
	if (await recent()) return 0;
	const pollLock = join(telegramRoot(config), 'poll.lock');
	return locked(
		pollLock,
		async () => {
			if (await recent()) return 0;
			// Share the polling cadence across active receivers, including during API outages.
			await withCurrentTelegram(
				config,
				() => atomicWrite(polledPath, String(Date.now())),
				waiting,
			);
			const offsetPath = join(telegramRoot(config), 'offset');
			const backlogPath = join(telegramRoot(config), 'backlog');
			let offset = Number((await optionalText(offsetPath)) ?? '0');
			if (!Number.isSafeInteger(offset) || offset < 0)
				throw new Error('Invalid Telegram update cursor.');
			let accepted = 0;
			for (let batch = 0; batch < 10; batch++) {
				const result = await telegramRequest(
					config,
					'getUpdates',
					{
						offset,
						timeout: 0,
						limit: 100,
						allowed_updates: ['message'],
					},
					waiting,
				).catch(async (error: unknown) => {
					if (error instanceof TelegramRequestError && !waiting?.aborted)
						await withCurrentTelegram(
							config,
							async () => {
								await recordTelegramPollStatus(config, error.reason);
								await recordTelegramHealth(config, error);
							},
							waiting,
						);
					if (batch > 0) throw new Error(TELEGRAM_UNDRAINED, { cause: error });
					throw error;
				});
				if (!Array.isArray(result)) throw new Error('Telegram returned invalid updates.');
				try {
					if (result.length > 0 && !(await telegramBacklogKnown(config)))
						await withCurrentTelegram(
							config,
							() => atomicWrite(backlogPath, 'pending'),
							deadline,
						);
					for (const item of result) {
						const update = object(item);
						if (
							!update ||
							!Number.isSafeInteger(update.update_id) ||
							Number(update.update_id) < 0
						)
							throw new Error('Telegram returned an invalid update ID.');
						if (Number(update.update_id) < offset) continue;
						await withCurrentTelegram(
							config,
							async () => {
								const message = object(update.message);
								const chat = object(message?.chat);
								const sender = object(message?.from);
								if (
									message &&
									chat &&
									sender &&
									String(chat.id) === config.chatId &&
									sender.is_bot === false &&
									config.allowedUserIds.includes(String(sender.id)) &&
									!message.sender_chat &&
									!message.forward_origin &&
									typeof message.text === 'string' &&
									message.text.length <= 4096 &&
									Number.isSafeInteger(message.message_id) &&
									Number(message.message_id) > 0
								) {
									const reply = object(message.reply_to_message);
									await humanHibernationCommand(
										message.text,
										Number(message.date) * 1000,
										deadline,
									);
									await applyTelegramSignal(
										config.botToken.split(':')[0] ?? '',
										Number(update.update_id),
										message.date,
										message.text,
										String(sender.id),
										deadline,
									);
									await recordRoomEvent(
										config,
										{
											messageId: Number(message.message_id),
											sender: { kind: 'user', id: String(sender.id) },
											text: message.text,
											replyTo: Number.isSafeInteger(reply?.message_id)
												? Number(reply?.message_id)
												: null,
										},
										undefined,
										{ signal: deadline },
									);
									accepted++;
								}
								offset = Number(update.update_id) + 1;
								// Persist only after the event is durable; a crash replays safely by message ID.
								await atomicWrite(offsetPath, String(offset));
							},
							deadline,
						);
					}
					await withCurrentTelegram(
						config,
						async () => {
							if (result.length < 100 && (await telegramBacklogKnown(config)))
								await atomicWrite(backlogPath, 'clear');
							if (!drain || result.length < 100) {
								await recordTelegramHealth(config);
								await recordTelegramPollStatus(config);
								onPollSuccess?.();
							}
						},
						deadline,
					);
				} catch (error: unknown) {
					if (deadline?.aborted && (batch > 0 || result.length > 0))
						throw new Error(TELEGRAM_UNDRAINED, { cause: error });
					throw error;
				}
				if (!drain || result.length < 100) {
					if (!deadline) await repairRoomMirrors(config);
					return accepted;
				}
			}
			throw new Error(TELEGRAM_UNDRAINED);
		},
		// A local send needs its own fetch after a poll that began before the send. Reads keep the
		// shorter cached-state fallback; direct Telegram sends retain their existing longer wait.
		local ? (drain ? LOCAL_SEND_LOCK_ATTEMPTS : LOCAL_READ_LOCK_ATTEMPTS) : drain ? 800 : 1,
		waiting,
	).catch((error: unknown) => {
		// Another receiver owns the refresh. Reads can use the durable history meanwhile.
		// Local consumers need an explicit busy diagnostic rather than implied freshness.
		if (!drain && !local && error instanceof LockBusyError && error.path === pollLock) return 0;
		throw error;
	});
}
