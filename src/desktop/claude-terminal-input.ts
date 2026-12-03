import { setTimeout } from 'node:timers/promises';

import type { TerminalProcess } from './team.ts';

import {
	assertInputCurrent,
	NotificationEnterWithheldError,
	NotificationNotSentError,
	NotificationUnsubmittedError,
} from '../notification-delivery.ts';
import { recordTerminalDraft, saveTerminalDraft, terminalDraft } from './terminal-draft.ts';

const SUBMIT_DELAY_MS = 100;

/** Human input belongs to the human; an automatic Enter must never submit their draft. */
export function recordClaudeInput(pty: TerminalProcess, data: string, humanInput = true): void {
	recordTerminalDraft(pty, data, humanInput, true);
}

/** Claude treats text plus CR in one input burst as a pasted newline, not submission. */
export function claudeNoticeSender(
	pty: TerminalProcess,
	assertReady: () => Promise<void>,
	wait: () => Promise<void> = () => setTimeout(SUBMIT_DELAY_MS),
): (text: string, revalidate?: () => Promise<boolean>) => Promise<void> {
	let pending = Promise.resolve();
	return (text, revalidate) => {
		const delivery = pending.then(async () => {
			try {
				await assertReady();
				if (revalidate) await assertInputCurrent(revalidate);
			} catch (error: unknown) {
				throw new NotificationNotSentError(
					error instanceof Error ? error.message : 'Claude terminal is unavailable.',
					{ cause: error },
				);
			}
			const state = terminalDraft(pty);
			if (state.draft)
				throw new NotificationNotSentError(
					'Claude notice waits for the human input draft.',
				);
			const version = state.version;
			saveTerminalDraft(pty, version, true);
			try {
				pty.write(`\u001b[200~${text}\u001b[201~`);
				await wait();
			} catch (error: unknown) {
				throw new NotificationUnsubmittedError(error);
			}
			// After paste, a refusal must withhold Enter and preserve the input boundary.
			try {
				await assertReady();
				if (revalidate) await assertInputCurrent(revalidate);
				if (terminalDraft(pty).version !== version)
					throw new Error('Human input changed before the Claude notice could submit.');
			} catch (error: unknown) {
				throw new NotificationEnterWithheldError(error, version);
			}
			try {
				pty.write('\r');
				saveTerminalDraft(pty, version, false);
			} catch (error: unknown) {
				throw new NotificationUnsubmittedError(error);
			}
		});
		pending = delivery.catch(() => {});
		return delivery;
	};
}
