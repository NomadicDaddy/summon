import { createHash } from 'node:crypto';
import { readdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { z } from 'zod';

import type { BoardChange, BoardDocument, BoardItem } from './board-model.ts';

import { assertBoardReadersCompatible } from './board-capability.ts';
import { archiveRoot, boardPath, readBoardDocument, serializeBoard } from './board-document.ts';
import { discardBoardTemps, prepareBoardFile, publishBoardState } from './board-durable-files.ts';
import { completeBoardHistory } from './board-history.ts';
import { BOARD_ITEM_LIMIT, boardArchiveDigest } from './board-model.ts';
import { retiredBoardEntries, stageRetirement } from './board-retirement-archive.ts';
import { communicationSend } from './communication-gate.ts';
import { assertCommunicationsOpen } from './communication-state.ts';
import { locked, missing } from './mail-files.ts';
import { messageId, operatorOnly } from './mail-identity.ts';

const maxExplicitIds = 100;
const digest = (bytes: Buffer | string): string => createHash('sha256').update(bytes).digest('hex');
const planSchema = z
	.object({
		board: boardArchiveDigest,
		state: boardArchiveDigest,
		revision: z.number().int().nonnegative(),
		ids: z.array(z.uuid()).max(maxExplicitIds),
		selection: boardArchiveDigest,
	})
	.strict();
type Plan = z.infer<typeof planSchema>;

function taskTargets(data: BoardDocument): Set<string> {
	return new Set(
		data.items.flatMap(({ blockedOn }) =>
			blockedOn?.kind === 'task' ? [blockedOn.target] : [],
		),
	);
}

function selectRetirementCards(data: BoardDocument, ids: string[]) {
	const blocked = taskTargets(data);
	const eligible = data.items.filter(
		(item) => item.state === 'done' && item.blockedOn === null && !blocked.has(item.id),
	);
	const wanted = new Set(ids);
	const selected = eligible.filter((item) => (wanted.size ? wanted.has(item.id) : item.archived));
	const selectedIds = new Set(selected.map(({ id }) => id));
	const refused = ids.filter((id) => !selectedIds.has(id));
	return { eligible, selected, refused };
}

const revisions = (items: BoardItem[]) => items.map(({ id, revision }) => ({ id, revision }));

export async function previewBoardRetirement(ids: string[]) {
	operatorOnly();
	if (ids.length > maxExplicitIds || new Set(ids).size !== ids.length)
		throw new Error(`Select up to ${maxExplicitIds} distinct Board cards by ID.`);
	ids.forEach(messageId);
	const data = await readBoardDocument();
	const { eligible, selected, refused } = selectRetirementCards(data, ids);
	const cards = selected.map(({ id, revision, title, archived }) => ({
		id,
		revision,
		title,
		archived,
	}));
	const plan =
		selected.length && !refused.length
			? Buffer.from(
					JSON.stringify({
						board: digest(boardPath()),
						state: digest(JSON.stringify(data)),
						revision: data.revision,
						ids,
						selection: digest(JSON.stringify(revisions(selected))),
					} satisfies Plan),
				).toString('base64url')
			: null;
	const readers = await assertBoardReadersCompatible().then(
		() => ({ ready: true }),
		(error: unknown) => ({
			ready: false,
			reason: error instanceof Error ? error.message : 'Board reader verification failed.',
		}),
	);
	return {
		revision: data.revision,
		active: data.items.length,
		eligible: eligible.length,
		eligibleArchived: eligible.filter((item) => item.archived).length,
		cards,
		refused,
		readers,
		refusedCount: ids.length
			? refused.length
			: data.items.filter((item) => item.archived && item.state === 'done').length -
				selected.length,
		plan,
	};
}

async function verifyBackup(directory: string): Promise<void> {
	const boardDirectory = await realpath(resolve(boardPath(), '..'));
	const backup = await realpath(directory);
	if (backup === boardDirectory) throw new Error('Choose a separate Board backup directory.');
	const history = await readdir(join(boardDirectory, 'history')).catch((error: unknown) => {
		if (missing(error)) return [];
		throw error;
	});
	for (const path of [
		'state.json',
		...history
			.filter((name) => /^[a-f0-9]{64}\.json$/.test(name))
			.map((name) => join('history', name)),
	]) {
		if ((await realpath(join(boardDirectory, path))) === (await realpath(join(backup, path))))
			throw new Error(`Board backup points back to the live file at ${path}.`);
		const [current, retained] = await Promise.all([
			readFile(join(boardDirectory, path)),
			readFile(join(backup, path)),
		]);
		if (digest(current) !== digest(retained))
			throw new Error(`Board backup differs at ${path}.`);
	}
}

export async function applyBoardRetirement(encoded: string, backupDirectory?: string) {
	operatorOnly();
	if (!/^[A-Za-z0-9_-]{1,10000}$/.test(encoded))
		throw new Error('Invalid Board retirement plan.');
	const plan = planSchema.parse(
		JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as unknown,
	);
	return communicationSend('retire completed Board cards', () =>
		locked(`${boardPath()}.lock`, async () => {
			const data = await readBoardDocument();
			if (
				plan.board !== digest(boardPath()) ||
				data.revision !== plan.revision ||
				plan.state !== digest(JSON.stringify(data))
			)
				throw new Error('Board retirement preview is stale. Run a new preview.');
			const { selected: items, refused } = selectRetirementCards(data, plan.ids);
			const cards = revisions(items);
			if (
				!items.length ||
				refused.length ||
				new Set(plan.ids).size !== plan.ids.length ||
				plan.selection !== digest(JSON.stringify(cards))
			)
				throw new Error('Board retirement selection changed. Run a new preview.');
			if (data.version === 1) {
				if (!backupDirectory)
					throw new Error(
						'The first retirement requires a verified Board backup directory.',
					);
				await verifyBackup(backupDirectory);
			}
			await assertBoardReadersCompatible();
			const selected = new Set(items.map(({ id }) => id));
			const root = await stageRetirement(
				archiveRoot(data),
				items,
				data.history.filter(({ itemId }) => selected.has(itemId)),
			);
			const next: BoardDocument = {
				version: 2,
				revision: data.revision + 1,
				items: data.items.filter(({ id }) => !selected.has(id)),
				history: data.history.filter(({ itemId }) => !selected.has(itemId)),
				archiveRoot: root,
			};
			const serialized = serializeBoard(
				next,
				'Board retirement would exceed the state byte limit.',
			);
			const state = await prepareBoardFile(boardPath(), serialized);
			try {
				await assertBoardReadersCompatible();
				await assertCommunicationsOpen();
				await publishBoardState(state);
			} finally {
				await discardBoardTemps([state]);
			}
			return {
				revision: next.revision,
				retired: cards,
				remaining: BOARD_ITEM_LIMIT - next.items.length,
			};
		}),
	);
}

/** Export current state and retirement history for a quiesced, separately approved rollback. */
export async function exportBoardV1(destination: string) {
	operatorOnly();
	return locked(`${boardPath()}.lock`, async () => {
		const data = await readBoardDocument();
		const items = [...data.items];
		const ids = new Set(items.map(({ id }) => id));
		const retiredHistory = new Map<string, BoardChange[]>();
		if (data.version === 2) {
			for await (const entry of retiredBoardEntries(data.archiveRoot, '')) {
				if (items.length >= BOARD_ITEM_LIMIT)
					throw new Error(
						'The latest Board exceeds the v1 card limit. Keep a compatible reader.',
					);
				const retired = await entry.read();
				if (ids.has(retired.item.id))
					throw new Error('Board export found a duplicate card ID.');
				ids.add(retired.item.id);
				items.push(retired.item);
				retiredHistory.set(retired.item.id, retired.history);
			}
		}
		const liveHistory = new Map<string, BoardChange[]>();
		for (const change of data.history) {
			const changes = liveHistory.get(change.itemId) ?? [];
			changes.push(change);
			liveHistory.set(change.itemId, changes);
		}
		for (const [id, changes] of retiredHistory)
			liveHistory.set(id, completeBoardHistory([...(liveHistory.get(id) ?? []), ...changes]));
		const serialized = serializeBoard(
			{
				version: 1,
				revision: data.revision,
				items,
				history: [...liveHistory.values()].flat(),
			},
			'The latest Board exceeds the v1 byte limit. Keep a compatible reader.',
		);
		await writeFile(destination, serialized, { flag: 'wx', mode: 0o600 });
		return { revision: data.revision, cards: items.length, sha256: digest(serialized) };
	});
}
