import { unlink } from 'node:fs/promises';
import { join } from 'node:path';

import { atomicWrite } from './mail-files.ts';
import { storageRoot } from './store.ts';

export const retentionResultPath = (): string => join(storageRoot(), 'logs', 'retention-count.txt');
/** What a count has so far. The last finished result stays beside it until this one is finished. */
export const retentionProgressPath = (): string =>
	join(storageRoot(), 'logs', 'retention-count.unfinished.txt');

/**
 * Keeps what a count shows. Each write replaces the whole file, so a count that is ended from
 * outside leaves complete lines. Progress that can't be written is given up after one failure; the
 * result itself is always tried.
 */
export async function retentionResult(began: Date): Promise<{
	add: (text: string) => Promise<void>;
	/** False when the result could not be saved. */
	finish: (text: string) => Promise<boolean>;
}> {
	const parts = [`Count began ${began.toISOString()}.`];
	let progressFailed = false;
	function written(path: string, end: string): Promise<boolean> {
		return atomicWrite(path, `${[...parts, end].join('\n')}\n`).then(
			() => true,
			() => false,
		);
	}
	async function progress(): Promise<void> {
		if (progressFailed) return;
		progressFailed = !(await written(retentionProgressPath(), 'This count is not finished.'));
	}
	await progress();
	return {
		add: async (text) => {
			parts.push(text);
			await progress();
		},
		finish: async (text) => {
			parts.push(text);
			const saved = await written(
				retentionResultPath(),
				`Count finished ${new Date().toISOString()}.`,
			);
			if (saved) await unlink(retentionProgressPath()).catch(() => undefined);
			return saved;
		},
	};
}
