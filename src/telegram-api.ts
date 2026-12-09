import { createHash } from 'node:crypto';
import { join } from 'node:path';

import { assertCommunicationsOpen } from './communication-state.ts';
import { locked } from './mail-files.ts';
import { storageRoot } from './store.ts';
import { readTelegramConfig } from './telegram-config-file.ts';

export interface TelegramConfig {
	botToken: string;
	chatId: string;
	allowedUserIds: string[];
	/** Private authority for operations that cross an async boundary. */
	authority?: { root: string; revision: string };
}

export class TelegramConfigurationChanged extends Error {
	constructor() {
		super('Telegram settings changed before the operation finished.');
		this.name = 'TelegramConfigurationChanged';
	}
}

export function telegramConfigPath(root = storageRoot()): string {
	return join(root, 'integrations', 'telegram.json');
}

export function telegramConfigRevision(raw: string): string {
	return createHash('sha256').update(raw).digest('hex');
}

export function lockTelegramConfiguration<T>(
	root: string,
	operation: () => Promise<T>,
	signal?: AbortSignal,
): Promise<T> {
	return locked(`${telegramConfigPath(root)}.lock`, operation, undefined, signal);
}

export async function withCurrentTelegram<T>(
	config: TelegramConfig,
	operation: () => Promise<T>,
	signal?: AbortSignal,
): Promise<T> {
	const authority = config.authority;
	if (!authority) return operation();
	return lockTelegramConfiguration(
		authority.root,
		async () => {
			const current = await optionalTelegramConfig(false, authority.root);
			if (
				storageRoot() !== authority.root ||
				current?.authority?.revision !== authority.revision
			)
				throw new TelegramConfigurationChanged();
			signal?.throwIfAborted();
			return operation();
		},
		signal,
	);
}

/** Public diagnostics never retain fetch errors, which may contain the credential-bearing URL. */
export class TelegramRequestError extends Error {
	readonly reason: string;
	/** A blip that usually clears on the next refresh: a timeout, a dropped connection, HTTP 429 or 5xx. */
	readonly transient: boolean;

	constructor(reason: string, transient = false) {
		super(
			`Telegram request could not be confirmed. ${reason} Check the chat before retrying a send.`,
		);
		this.name = 'TelegramRequestError';
		this.reason = reason;
		this.transient = transient;
	}
}

/** Certificate verification failures as Bun and Node report them: untrusted, expired, or the wrong name. */
const CERTIFICATE_FAILURES = new Set([
	'CERT_HAS_EXPIRED',
	'CERT_NOT_YET_VALID',
	'CERT_UNTRUSTED',
	'DEPTH_ZERO_SELF_SIGNED_CERT',
	'ERR_TLS_CERT_ALTNAME_INVALID',
	'SELF_SIGNED_CERT_IN_CHAIN',
	'UNABLE_TO_GET_ISSUER_CERT',
	'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
	'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
]);

function requestFailure(error: unknown): TelegramRequestError {
	const details = error && typeof error === 'object' ? (error as Record<string, unknown>) : {};
	if (details.name === 'TimeoutError' || details.name === 'AbortError')
		return new TelegramRequestError('The Telegram request timed out.', true);
	// A certificate failure will not clear by itself, so it is the one connection failure reported at once.
	if (typeof details.code === 'string' && CERTIFICATE_FAILURES.has(details.code))
		return new TelegramRequestError('Telegram TLS certificate verification failed.');
	const codes: Record<string, string> = {
		EAI_AGAIN: 'Telegram DNS lookup temporarily failed.',
		ECONNREFUSED: 'The connection to Telegram was refused.',
		ECONNRESET: 'The connection to Telegram was reset.',
		ENOTFOUND: 'Telegram DNS lookup failed.',
		ETIMEDOUT: 'The connection to Telegram timed out.',
	};
	return new TelegramRequestError(
		typeof details.code === 'string' && Object.hasOwn(codes, details.code)
			? (codes[details.code] ?? 'The Telegram network request failed.')
			: 'The Telegram network request failed.',
		true,
	);
}

async function readBounded(response: Response): Promise<string> {
	const limit = 4 * 1024 * 1024;
	if (Number(response.headers.get('content-length')) > limit) {
		await response.body?.cancel();
		throw new TelegramRequestError('The Telegram response exceeded the 4 MiB safety limit.');
	}
	if (!response.body)
		throw new TelegramRequestError('Telegram returned an empty response.', true);
	const reader = response.body.getReader();
	const decoder = new TextDecoder();
	let bytes = 0;
	let text = '';
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) return text + decoder.decode();
			bytes += value.byteLength;
			if (bytes > limit) {
				await reader.cancel();
				throw new TelegramRequestError(
					'The Telegram response exceeded the 4 MiB safety limit.',
				);
			}
			text += decoder.decode(value, { stream: true });
		}
	} finally {
		reader.releaseLock();
	}
}

export function parseTelegramConfig(raw: string): TelegramConfig & { enabled: boolean } {
	let value: unknown;
	try {
		value = JSON.parse(raw) as unknown;
	} catch {
		throw new Error('Invalid Telegram configuration JSON.');
	}
	if (!value || typeof value !== 'object') throw new Error('Invalid Telegram configuration.');
	const config = value as Record<string, unknown>;
	if (config.enabled !== undefined && typeof config.enabled !== 'boolean')
		throw new Error('Invalid Telegram enabled setting.');
	if (
		typeof config.botToken !== 'string' ||
		!/^\d+:[A-Za-z0-9_-]+$/.test(config.botToken) ||
		typeof config.chatId !== 'string' ||
		!/^-?\d+$/.test(config.chatId)
	)
		throw new Error('Telegram configuration requires botToken and numeric chatId strings.');
	// A private chat's positive ID identifies its sole human participant. Groups require an allowlist.
	const ids = config.allowedUserIds ?? (Number(config.chatId) > 0 ? [config.chatId] : []);
	if (
		!Array.isArray(ids) ||
		!ids.every((id: unknown) => typeof id === 'string' && /^\d+$/.test(id))
	)
		throw new Error('Telegram allowedUserIds must be an array of numeric user ID strings.');
	if (Number(config.chatId) < 0 && ids.length === 0)
		throw new Error('Group chats require allowedUserIds in telegram.json.');
	return {
		botToken: config.botToken,
		chatId: config.chatId,
		allowedUserIds: ids as string[],
		enabled: config.enabled !== false,
	};
}

export async function optionalTelegramConfig(
	readOnly = false,
	root = storageRoot(),
): Promise<TelegramConfig | undefined> {
	const raw = await readTelegramConfig(telegramConfigPath(root), readOnly);
	if (raw === undefined) return undefined;
	const { enabled, ...config } = parseTelegramConfig(raw);
	if (!enabled) return undefined;
	return {
		...config,
		authority: { root, revision: telegramConfigRevision(raw) },
	};
}

export async function telegramConfig(readOnly = false): Promise<TelegramConfig> {
	const config = await optionalTelegramConfig(readOnly);
	if (!config) throw new Error('Telegram is off or not configured for this team.');
	return config;
}

export async function telegramRequest(
	config: TelegramConfig,
	method: 'sendMessage' | 'getUpdates' | 'getMe' | 'getChat',
	body: Record<string, unknown>,
	deadline?: AbortSignal,
	draft?: { root: string; previous: string | undefined },
): Promise<unknown> {
	const timeout = AbortSignal.timeout(15_000);
	const signal = deadline ? AbortSignal.any([timeout, deadline]) : timeout;
	const dispatch = async () => {
		if (method === 'sendMessage') await assertCommunicationsOpen();
		signal.throwIfAborted();
		const request = fetch(`https://api.telegram.org/bot${config.botToken}/${method}`, {
			method: 'POST',
			redirect: 'error',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(body),
			signal,
		}).catch((error: unknown) => ({ failure: requestFailure(error) }));
		return { request };
	};
	const { request } = draft
		? await lockTelegramConfiguration(
				draft.root,
				async () => {
					const raw = await readTelegramConfig(telegramConfigPath(draft.root), true);
					if (storageRoot() !== draft.root || raw !== draft.previous)
						throw new TelegramConfigurationChanged();
					return dispatch();
				},
				deadline,
			)
		: await withCurrentTelegram(config, dispatch, deadline);
	let response: Response;
	let value: unknown;
	let parsing = false;
	try {
		const result = await request;
		if ('failure' in result) throw result.failure;
		response = result;
		const text = await readBounded(response);
		deadline?.throwIfAborted();
		parsing = true;
		value = JSON.parse(text) as unknown;
	} catch (error: unknown) {
		deadline?.throwIfAborted();
		if (error instanceof TelegramRequestError) throw error;
		throw parsing
			? new TelegramRequestError('Telegram returned invalid JSON.', true)
			: requestFailure(error);
	}
	if (
		!response.ok ||
		!value ||
		typeof value !== 'object' ||
		!('ok' in value) ||
		value.ok !== true ||
		!('result' in value)
	)
		throw new TelegramRequestError(
			`Telegram rejected the request (HTTP ${response.status}). Check bot access and configuration.`,
			response.status === 429 || response.status >= 500,
		);
	return value.result;
}
