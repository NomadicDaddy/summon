import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { z } from 'zod';

import { atomicWrite, optionalText } from './mail-files.ts';
import { storageRoot } from './storage-root.ts';
import {
	lockTelegramConfiguration,
	parseTelegramConfig,
	telegramConfigPath,
	telegramConfigRevision,
	TelegramConfigurationChanged,
	telegramRequest,
	TelegramRequestError,
} from './telegram-api.ts';
import { readTelegramConfig } from './telegram-config-file.ts';
import { TELEGRAM_POLL_FRESH_MS, telegramPollStatus } from './telegram-poll-status.ts';
import { telegramRoot } from './telegram-room.ts';

const tokenPattern = /^\d+:[A-Za-z0-9_-]+$/;
const numericId = /^[1-9]\d*$/;
const draftSchema = z
	.object({
		botToken: z.string().max(512),
		chatId: z.string().max(24),
		allowedUserIds: z.string().max(4096),
	})
	.strict();
const verifiedSchema = z.object({ bot: z.string().max(80), chat: z.string().max(120) });

export type TelegramSettingsDraft = z.infer<typeof draftSchema>;
export type TelegramSettingsField = keyof TelegramSettingsDraft | 'form';
export interface TelegramSettingsView {
	enabled: boolean;
	hasToken: boolean;
	chatId: string;
	allowedUserIds: string[];
	verified?: z.infer<typeof verifiedSchema>;
	status: 'Off' | 'Connected' | 'Degraded';
	detail: string;
}
export type TelegramSettingsResult =
	{ view: TelegramSettingsView } | { field: TelegramSettingsField; error: string };

function readVerified(raw: string) {
	const config = JSON.parse(raw) as { verified?: unknown };
	const parsed = verifiedSchema.safeParse(config.verified);
	return parsed.success ? parsed.data : undefined;
}

function safeLabel(value: unknown, credential: string, fallback: string, limit: number): string {
	if (typeof value !== 'string' || value.includes(credential)) return fallback;
	const label = value
		.replace(/[\p{Cc}\p{Cf}]/gu, '')
		.trim()
		.slice(0, limit);
	return label || fallback;
}

export async function readTelegramSettings(root = storageRoot()): Promise<TelegramSettingsView> {
	const initial: TelegramSettingsView = {
		enabled: false,
		hasToken: false,
		chatId: '',
		allowedUserIds: [],
		status: 'Off',
		detail: 'No Telegram configuration saved.',
	};
	const raw = await readTelegramConfig(telegramConfigPath(root), true);
	if (raw === undefined) return initial;
	const config = parseTelegramConfig(raw);
	const verified = readVerified(raw);
	const view = {
		...initial,
		enabled: config.enabled,
		hasToken: true,
		chatId: config.chatId,
		allowedUserIds: config.allowedUserIds,
		...(verified
			? {
					verified: {
						bot: safeLabel(verified.bot, config.botToken, 'Verified bot', 80),
						chat: safeLabel(verified.chat, config.botToken, 'Verified chat', 120),
					},
				}
			: {}),
	};
	if (!config.enabled) return { ...view, detail: 'Telegram is disabled.' };
	const active = { ...config, authority: { root, revision: telegramConfigRevision(raw) } };
	const latest = await telegramPollStatus(active);
	const age = latest ? Date.now() - latest.at : undefined;
	if (age !== undefined && age >= 0 && age <= TELEGRAM_POLL_FRESH_MS && !latest?.failure)
		return {
			...view,
			status: 'Connected',
			detail: `Last poll ${Math.floor(age / 1000)}s ago.`,
		};
	const busy = await optionalText(join(telegramRoot(active), 'poll.lock'));
	return {
		...view,
		status: 'Degraded',
		detail:
			busy !== undefined
				? 'Waiting for a shared Telegram poll.'
				: latest?.failure
					? safeLabel(latest.failure, config.botToken, 'The last poll failed.', 250)
					: latest
						? 'The last successful poll is older than 60 seconds.'
						: 'No successful poll for this configuration yet.',
	};
}

export async function checkAndSaveTelegram(input: unknown): Promise<TelegramSettingsResult> {
	const draft = draftSchema.safeParse(input);
	if (!draft.success) return { field: 'form', error: 'Invalid Telegram settings.' };
	const root = storageRoot();
	const path = telegramConfigPath(root);
	const previous = await readTelegramConfig(path);
	const current = previous === undefined ? undefined : parseTelegramConfig(previous);
	const botToken = draft.data.botToken.trim() || current?.botToken || '';
	if (!tokenPattern.test(botToken))
		return { field: 'botToken', error: 'Enter a valid bot token.' };
	const chatId = draft.data.chatId.trim();
	if (!/^-?[1-9]\d*$/.test(chatId) || !Number.isSafeInteger(Number(chatId)))
		return { field: 'chatId', error: 'Enter a numeric Telegram chat ID.' };
	const ids = draft.data.allowedUserIds
		.split(/\r?\n/)
		.map((id) => id.trim())
		.filter(Boolean);
	if (ids.some((id) => !numericId.test(id) || !Number.isSafeInteger(Number(id))))
		return { field: 'allowedUserIds', error: 'Enter one numeric Telegram user ID per line.' };
	if (chatId.startsWith('-') && ids.length === 0)
		return {
			field: 'allowedUserIds',
			error: 'Group chats require at least one Telegram user ID.',
		};
	const candidate = {
		botToken,
		chatId,
		allowedUserIds: ids.length ? [...new Set(ids)] : [chatId],
	};
	const budget = AbortSignal.timeout(8000);
	const authority = { root, previous };
	let field: TelegramSettingsField = 'botToken';
	let verified: z.infer<typeof verifiedSchema>;
	try {
		const bot = await telegramRequest(candidate, 'getMe', {}, budget, authority);
		if (
			!bot ||
			typeof bot !== 'object' ||
			!('id' in bot) ||
			String(bot.id) !== botToken.split(':')[0] ||
			!('is_bot' in bot) ||
			bot.is_bot !== true
		)
			return { field, error: 'Telegram did not verify this bot.' };
		field = 'chatId';
		const chat = await telegramRequest(
			candidate,
			'getChat',
			{ chat_id: chatId },
			budget,
			authority,
		);
		if (
			!chat ||
			typeof chat !== 'object' ||
			!('id' in chat) ||
			String(chat.id) !== chatId ||
			!('type' in chat) ||
			(chatId.startsWith('-')
				? chat.type !== 'group' && chat.type !== 'supergroup'
				: chat.type !== 'private')
		)
			return { field, error: 'Telegram did not verify this chat.' };
		const username = 'username' in bot ? bot.username : undefined;
		verified = {
			bot:
				typeof username === 'string' && /^[a-zA-Z0-9_]{1,64}$/.test(username)
					? `@${username}`
					: 'Verified bot',
			chat: safeLabel('title' in chat ? chat.title : undefined, botToken, chatId, 120),
		};
	} catch (cause: unknown) {
		if (cause instanceof TelegramConfigurationChanged)
			return {
				field: 'form',
				error: 'Telegram settings changed during the check. Check and save again.',
			};
		return {
			field,
			error:
				cause instanceof TelegramRequestError
					? cause.reason
					: 'The Telegram check could not finish.',
		};
	}
	return lockTelegramConfiguration(root, async () => {
		if (root !== storageRoot() || (await readTelegramConfig(path, true)) !== previous)
			return {
				field: 'form',
				error: 'Telegram settings changed during the check. Check and save again.',
			};
		await atomicWrite(
			path,
			JSON.stringify({
				...candidate,
				enabled: current?.enabled ?? false,
				verified,
				generation: randomUUID(),
			}),
		);
		return { view: await readTelegramSettings(root) };
	});
}

export async function setTelegramEnabled(enabled: unknown): Promise<TelegramSettingsResult> {
	if (typeof enabled !== 'boolean') return { field: 'form', error: 'Invalid Telegram setting.' };
	const root = storageRoot();
	return lockTelegramConfiguration(root, async () => {
		const path = telegramConfigPath(root);
		const raw = await readTelegramConfig(path);
		if (raw === undefined)
			return { field: 'form', error: 'Check and save a Telegram configuration first.' };
		const current = parseTelegramConfig(raw);
		const verified = readVerified(raw);
		if (enabled && !verified)
			return { field: 'form', error: 'Check and save a Telegram configuration first.' };
		if (root !== storageRoot()) return { field: 'form', error: 'The selected team changed.' };
		await atomicWrite(
			path,
			JSON.stringify({ ...current, enabled, verified, generation: randomUUID() }),
		);
		return { view: await readTelegramSettings(root) };
	});
}
