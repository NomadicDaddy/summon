import { stat } from 'node:fs/promises';
import { join } from 'node:path';

import type { BoardDocument, BoardSnapshot } from './board-model.ts';

import { BOARD_ITEM_LIMIT, BOARD_RETIRE_PREVIEW, boardDocumentSchema } from './board-model.ts';
import { atomicWrite, missing, optionalText } from './mail-files.ts';
import { storageRoot } from './store.ts';

export const boardPath = (): string => join(storageRoot(), 'board', 'state.json');
const maxBytes = 16 * 1024 * 1024;

/** Normalize legacy history snapshots. The card itself retains all comments. */
export async function readBoardDocument(): Promise<BoardDocument> {
	const info = await stat(boardPath()).catch((error: unknown) => {
		if (!missing(error)) throw error;
		return undefined;
	});
	if (info && info.size > maxBytes) throw new Error('Board storage exceeds its safety limit.');
	const raw = await optionalText(boardPath());
	if (!raw) return { version: 1, revision: 0, items: [], history: [] };
	if (Buffer.byteLength(raw) > maxBytes)
		throw new Error('Board storage exceeds its safety limit.');
	const value = JSON.parse(raw) as { version?: unknown; history?: unknown } | null;
	if (value?.version !== 1 && value?.version !== 2)
		throw new Error('Unsupported Board storage version. Use a compatible Summon build.');
	if (Array.isArray(value.history)) {
		for (const change of value.history as unknown[]) {
			if (!change || typeof change !== 'object') continue;
			for (const side of ['before', 'after'] as const) {
				const snapshot = (change as Record<string, unknown>)[side];
				if (snapshot && typeof snapshot === 'object')
					delete (snapshot as Record<string, unknown>).comments;
			}
		}
	}
	return boardDocumentSchema.parse(value);
}

export function serializeBoard(data: BoardDocument, limitMessage: string): string {
	boardDocumentSchema.parse(data);
	const serialized = JSON.stringify(data);
	if (Buffer.byteLength(serialized) > maxBytes) throw new Error(limitMessage);
	return serialized;
}

export async function writeBoardDocument(data: BoardDocument, limitMessage: string): Promise<void> {
	await atomicWrite(boardPath(), serializeBoard(data, limitMessage));
}

export function boardSnapshot(data: BoardDocument): BoardSnapshot {
	const remaining = BOARD_ITEM_LIMIT - data.items.length;
	return {
		revision: data.revision,
		items: data.items,
		...(remaining <= 100
			? {
					capacityWarning: `${remaining} Board slots remaining. Preview retirement: ${BOARD_RETIRE_PREVIEW}`,
				}
			: {}),
	};
}

export function archiveRoot(data: BoardDocument): string | undefined {
	return data.version === 2 ? data.archiveRoot : undefined;
}
