import { randomUUID } from 'node:crypto';
import { mkdir, open } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { locked } from './mail-files.ts';
import { operatorOnly } from './mail-identity.ts';
import { acquireSessionLock } from './session-lock.ts';
import { loadAgent, type SessionRef, slugFor, storageRoot, updateAgentRecord } from './store.ts';

interface HistoryLine {
	id: string;
	target: string;
	step: 'clearing' | 'cleared' | 'failed' | 'nothing to clear';
	sessions?: SessionRef[];
}

/** Append only. The cleared session IDs are kept here, so that a conversation can be found again. */
async function appendHistory(line: HistoryLine): Promise<void> {
	const path = join(storageRoot(), 'audit', 'cleared-sessions.jsonl');
	await mkdir(dirname(path), { recursive: true, mode: 0o700 });
	await locked(`${path}.lock`, async () => {
		const file = await open(path, 'a+', 0o600);
		try {
			// A line that a crash cut off gets its end first, so that it can't spoil this one.
			const { size } = await file.stat();
			const last = await file.read({
				buffer: Buffer.alloc(1),
				position: Math.max(0, size - 1),
			});
			if (size > 0 && last.buffer.toString() !== '\n') await file.writeFile('\n');
			await file.writeFile(
				`${JSON.stringify({ at: new Date().toISOString(), ...line })}\n`,
				'utf8',
			);
			await file.sync();
		} finally {
			await file.close();
		}
	});
}

/**
 * `summon --new-conversation <name>`: a stopped teammate's next start begins a new conversation.
 * Only the registration forgets the saved ones; the provider's own files stay.
 */
export async function newConversation(name: string): Promise<void> {
	operatorOnly();
	const slug = slugFor(name);
	const registered = await loadAgent(slug);
	if (!registered) throw new Error(`No agent named "${name}" exists.`);
	if (registered.memberType === 'pm')
		throw new Error('The PM keeps its conversation. Nothing was changed.');
	const lock = await acquireSessionLock(slug);
	if (!lock) throw new Error(`${name} is running. Stop its session first. Nothing was changed.`);
	try {
		const id = randomUUID();
		let sessions: SessionRef[] = [];
		await updateAgentRecord(
			slug,
			(record) => {
				({ sessions } = record);
				record.sessions = [];
			},
			undefined,
			undefined,
			async (write) => {
				if (sessions.length === 0)
					return appendHistory({ id, target: slug, step: 'nothing to clear' });
				await appendHistory({ id, target: slug, step: 'clearing', sessions });
				try {
					await write();
				} catch (error: unknown) {
					await appendHistory({ id, target: slug, step: 'failed' });
					throw error;
				}
				await appendHistory({ id, target: slug, step: 'cleared' }).catch(
					(error: unknown) => {
						throw new Error(
							`${slug}: the saved conversations are cleared, but the history could not note it. Nothing needs to be repeated. ${error instanceof Error ? error.message : String(error)}`,
							{ cause: error },
						);
					},
				);
			},
		);
		console.log(
			sessions.length === 0
				? `${slug} has no saved conversation. Its next start begins a new one anyway.`
				: `${slug}: ${sessions.length} saved conversation(s) cleared. The next start begins a new one. The old ones stay in the provider's own files, and their IDs in audit/cleared-sessions.jsonl.`,
		);
	} finally {
		await lock.release();
	}
}
