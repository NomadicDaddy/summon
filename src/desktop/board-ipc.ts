import { ipcMain } from 'electron';

import { findRetiredBoardCards, searchRetiredBoard } from '../board-retirement-search.ts';
import { readBoard, readBoardItem } from '../board.ts';
import { moveBoard, ownBoard } from './board-move.ts';

export function boardIpc(trusted: (event: Electron.IpcMainInvokeEvent) => void): void {
	ipcMain.handle('team:board-read', (event) => {
		trusted(event);
		return readBoard();
	});
	ipcMain.handle('team:board-item', (event, id: unknown) => {
		trusted(event);
		if (typeof id !== 'string') throw new Error('Invalid Board card ID.');
		return readBoardItem(id);
	});
	ipcMain.handle('team:board-retired-search', (event, query: unknown, cursor: unknown) => {
		trusted(event);
		return searchRetiredBoard(query, cursor);
	});
	ipcMain.handle('team:board-retired-prefix', (event, prefix: unknown) => {
		trusted(event);
		return findRetiredBoardCards(prefix);
	});
	ipcMain.handle('team:board-move', (event, id: unknown, revision: unknown, move: unknown) => {
		trusted(event);
		return moveBoard(id, revision, move);
	});
	ipcMain.handle('team:board-owner', (event, id: unknown, revision: unknown, owner: unknown) => {
		trusted(event);
		return ownBoard(id, revision, owner);
	});
}
