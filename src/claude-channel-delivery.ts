import { readActivity } from './agent-activity.ts';
import { claudeNoticeHoldDetail } from './claude-notice-hold.ts';
import { claudeNoticeAllowed, reserveClaudeNotice } from './claude-turn-state.ts';
import { startMailWatcher } from './mail-watcher.ts';
import { NotificationNotSentError } from './notification-delivery.ts';

const CHANNEL_WRITE_LIMIT_MS = 1_000;

async function writeChannelNotice(send: () => Promise<void>): Promise<void> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		const timedOut = new Promise<never>((_resolve, reject) => {
			timer = setTimeout(() => {
				reject(new Error('Claude channel write timed out; input may have begun.'));
			}, CHANNEL_WRITE_LIMIT_MS);
		});
		await Promise.race([send(), timedOut]);
	} finally {
		clearTimeout(timer);
	}
}

/** Reserve before the channel write; an uncertain transport write never restores idle. */
export async function deliverClaudeChannelNotice(
	name: string,
	nonce: string,
	send: () => Promise<void>,
	revalidate?: () => Promise<boolean>,
): Promise<void> {
	const reservation = await reserveClaudeNotice(name, nonce).catch((error: unknown) => {
		throw new NotificationNotSentError('Claude awaits verified native completion.', {
			cause: error,
		});
	});
	try {
		await reservation.submit(() => writeChannelNotice(send), revalidate);
	} catch (error: unknown) {
		if (error instanceof NotificationNotSentError) await reservation();
		throw error;
	}
}

export function startClaudeChannel(
	name: string,
	nonce: string,
	send: (text: string) => Promise<void>,
): Promise<() => Promise<void>> {
	return startMailWatcher(
		name,
		nonce,
		(text, _revalidate, revalidateAfterReservation) =>
			deliverClaudeChannelNotice(name, nonce, () => send(text), revalidateAfterReservation),
		{
			controlSend: send,
			readinessReminder: false,
			noticeCheckWhenPending: true,
			noticeAllowed: () => claudeNoticeAllowed(name, nonce),
			// A held live-channel seat says why, as a terminal seat does; only its own launch reports.
			noticeHold: async (pending) => {
				if (!pending) return null;
				if ((await readActivity(name))?.nonce !== nonce) return undefined;
				return (await claudeNoticeHoldDetail(name, nonce)) ?? null;
			},
		},
	);
}
