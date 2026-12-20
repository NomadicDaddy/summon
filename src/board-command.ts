import type { BoardSnapshot } from './board-model.ts';

import { searchRetiredBoard } from './board-retirement-search.ts';
import { applyBoardRetirement, exportBoardV1, previewBoardRetirement } from './board-retirement.ts';
import {
	addBoardComment,
	boardHistory,
	boardWork,
	createBoardItem,
	readBoard,
	readBoardItem,
	updateBoardItem,
} from './board.ts';

function mutationResult(board: BoardSnapshot, id?: string) {
	const item = id ? board.items.find((candidate) => candidate.id === id) : board.items.at(-1);
	if (!item) throw new Error('Changed Board item missing from mutation result.');
	return { revision: board.revision, item };
}

export async function boardCommand(args: string[]): Promise<void> {
	const [action, id, revision, body] = args;
	let result: unknown;
	if ((action === 'list' && args.length === 1) || args.length === 0) result = await readBoard();
	// A launched session asks about itself and passes no name; the operator names whose work to see.
	else if (action === 'mine' && args.length <= 2) result = await boardWork(id);
	else if (action === 'history' && id && args.length === 2) result = await boardHistory(id);
	else if (action === 'show' && id && args.length === 2) result = await readBoardItem(id);
	else if (action === 'search-retired' && id && args.length <= 4)
		result = await searchRetiredBoard(id, revision ?? null, body);
	else if (action === 'retire' && id === 'preview')
		result = await previewBoardRetirement(args.slice(2));
	else if (action === 'retire' && id === 'apply' && revision && args.length <= 4)
		result = await applyBoardRetirement(revision, body);
	else if (action === 'export-v1' && id && args.length === 2) result = await exportBoardV1(id);
	else if (action === 'create' && id && args.length === 2)
		result = mutationResult(await createBoardItem(JSON.parse(id) as unknown));
	else if (action === 'update' && id && revision && body && args.length === 4)
		result = mutationResult(
			await updateBoardItem(id, Number(revision), JSON.parse(body) as unknown),
			id,
		);
	// A comment takes no revision: appends do not conflict, so there is nothing to be stale against.
	else if (action === 'comment' && id && revision && args.length === 3)
		result = mutationResult(await addBoardComment(id, revision), id);
	else
		throw new Error(
			'Usage: summon --board list | mine [name] | show <id> | history <id> | create <json> | update <id> <revision> <json> | comment <id> <text> | search-retired <query> [cursor] [owner] | retire preview [id ...] | retire apply <plan> [backup-directory] | export-v1 <new-file>',
		);
	console.log(JSON.stringify(result));
}
