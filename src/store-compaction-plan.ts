import { createHash } from 'node:crypto';
import { join } from 'node:path';

import type { RetainedFileProof } from './retained-file-compaction.ts';
import type { RetentionProof, RetentionRow } from './store-retention-selector.ts';

import { compactRetainedFiles, observeRetainedFile } from './retained-file-compaction.ts';
import { selectRetentionRow } from './store-retention-selector.ts';

type Packable = Extract<RetentionProof, { family: 'mail' | 'wake' }>;

export interface CompactionEntry {
	directory: string;
	name: string;
	retention: Packable;
}

interface CompactionBatch {
	directory: string;
	candidates: RetainedFileProof[];
}

interface CompactionPlan {
	generation: string;
	fingerprint: string;
	rows: RetentionRow[];
	batches: CompactionBatch[];
}

/**
 * Binds the eligibility observer's reference generation and the exact loose file observations.
 * The observer must include every affected reader and writer. Its incomplete proofs remain KEEP.
 */
export async function previewCopiedStoreCompaction(
	entries: CompactionEntry[],
	generation: string,
): Promise<CompactionPlan> {
	const rows: RetentionRow[] = [];
	const grouped = new Map<string, RetainedFileProof[]>();
	for (const { directory, name, retention } of entries) {
		const file = await observeRetainedFile(directory, name).catch(() => undefined);
		const path = join(directory, name);
		const row = selectRetentionRow({
			...retention,
			path,
			identity: file?.identity ?? null,
			sha256: file?.sha256 ?? null,
			bytes: file?.bytes ?? null,
			plainFile: retention.plainFile && file !== undefined,
			singleLink: retention.singleLink && file !== undefined,
			generationAfter: generation,
		});
		rows.push(row);
		if (row.status !== 'CANDIDATE' || !file) continue;
		const group = grouped.get(directory);
		if (group) group.push(file);
		else grouped.set(directory, [file]);
	}
	const batches = [...grouped].map(([directory, candidates]) => ({ directory, candidates }));
	const fingerprint = createHash('sha256')
		.update(JSON.stringify([generation, rows, batches]))
		.digest('hex');
	return { generation, fingerprint, rows, batches };
}

/**
 * Owns no live maintenance route. The copied-store runner holds exclusion while it refreshes
 * the semantic and physical proof. Hash checks at each write make interruptions recoverable.
 */
export async function applyCopiedStoreCompaction(
	approved: CompactionPlan,
	refresh: () => Promise<CompactionPlan>,
	assertOffline: () => Promise<void>,
): Promise<void> {
	await assertOffline();
	const current = await refresh();
	if (current.generation !== approved.generation || current.fingerprint !== approved.fingerprint)
		throw new Error('Copied retention inputs changed; obtain a new preview.');
	for (const { directory, candidates } of current.batches) {
		for (let offset = 0; offset < candidates.length; offset += 64)
			await compactRetainedFiles(
				directory,
				candidates.slice(offset, offset + 64),
				assertOffline,
			);
	}
}
