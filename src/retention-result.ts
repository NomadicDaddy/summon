import { unlink } from 'node:fs/promises';
import { join } from 'node:path';

import { atomicWrite } from './mail-files.ts';
import { storageRoot } from './store.ts';

export const retentionResultPath = (): string => join(storageRoot(), 'logs', 'retention-count.txt');
/** What a count has so far. The last finished result stays beside it until this one is finished. */
export const retentionProgressPath = (): string =>
	join(storageRoot(), 'logs', 'retention-count.unfinished.txt');

/**
 * Keeps what a count shows. Each write replaces the whole file, so one that is ended from outside
 * leaves complete lines. After a write that failed there is no other, and the count goes on.
 */
export async function retentionResult(began: Date): Promise<{
	add: (text: string) => Promise<void>;
	/** False when the result could not be saved. */
	finish: (text: string) => Promise<boolean>;
}> {
	const parts = [`Count began ${began.toISOString()}.`];
	let failed = false;
	async function write(path: string, end: string): Promise<void> {
		if (failed) return;
		await atomicWrite(path, `${[...parts, end].join('\n')}\n`).catch(() => {
			failed = true;
		});
	}
	async function progress(): Promise<void> {
		await write(retentionProgressPath(), 'This count is not finished.');
	}
	await progress();
	return {
		add: async (text) => {
			parts.push(text);
			await progress();
		},
		finish: async (text) => {
			parts.push(text);
			await write(retentionResultPath(), `Count finished ${new Date().toISOString()}.`);
			if (!failed) await unlink(retentionProgressPath()).catch(() => undefined);
			return !failed;
		},
	};
}
