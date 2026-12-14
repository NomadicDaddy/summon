import { assertCommunicationsOpen } from './communication-state.ts';
import { headDownPath, readHeadDown, saveHeadDown } from './head-down-model.ts';
import { appendLocalEvent } from './local-room.ts';
import { locked } from './mail-files.ts';

/** The Window may end only the observed request for the same running launch. */
export async function releaseIdleHeadDown(
	name: string,
	id: string,
	nonce: string,
	idleMs: number,
	stillIdle: () => Promise<boolean>,
): Promise<void> {
	const ended = await locked(`${headDownPath(name)}.lock`, async () => {
		const state = await readHeadDown(name);
		if (state?.phase !== 'active' || state.id !== id || state.nonce !== nonce) return false;
		const reason = `observed idle for ${Math.floor(idleMs / 60_000)} minutes`;
		await assertCommunicationsOpen();
		if (!(await stillIdle())) return false;
		await saveHeadDown(name, { ...state, phase: 'ended', reason, idleReleasePending: true });
		return true;
	});
	if (ended) await flushIdleHeadDownRelease(name);
}

/** Commit Normal before publishing, and retry a failed Room write without duplicating it. */
export async function flushIdleHeadDownRelease(name: string): Promise<void> {
	const state = await readHeadDown(name);
	if (state?.phase !== 'ended' || !state.idleReleasePending) return;
	await locked(`${headDownPath(name)}.lock`, async () => {
		const pending = await readHeadDown(name);
		if (pending?.id !== state.id || pending.phase !== 'ended' || !pending.idleReleasePending)
			return;
		await assertCommunicationsOpen();
		await appendLocalEvent({
			sender: { kind: 'cli', id: 'Summon' },
			text: `${name}: ended head-down request ${pending.id} (${pending.reason}). Queued notifications may now be delivered.`,
			replyTo: pending.questionId,
			source: `idle-head-down:${pending.id}`,
		});
		await saveHeadDown(name, { ...pending, idleReleasePending: false });
	});
}
