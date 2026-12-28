import { afterAll, beforeAll, beforeEach, expect, mock, test } from 'bun:test';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { fileSymlinkTest } from './fixtures/file-symlink.ts';

// The main-process half of Room file links: the drive boundary, link resolution and what
// opens, called directly and through the IPC handler.
type Handler = (event: unknown, ...args: unknown[]) => unknown;
const handlers = new Map<string, Handler>();
const calls: [string, string][] = [];
const shell = {
	openExternal: (): Promise<void> => Promise.resolve(),
	openPath: (path: string): Promise<string> => {
		calls.push(['open', path]);
		return Promise.resolve('');
	},
	showItemInFolder: (path: string): void => {
		calls.push(['show', path]);
	},
};
await mock.module('electron', () => ({
	ipcMain: { handle: (name: string, handler: Handler) => handlers.set(name, handler) },
	shell,
}));
const { roomLinkIpc } = await import('../src/desktop/room-link-ipc.ts');
const { openRoomFile, roomFileBoundary } = await import('../src/desktop/room-file-open.ts');

let root: string;
let file = '';
/**
 * Assert a call rejects and its message says why. `expect(...).rejects` is not typed as a Thenable
 * here, so this follows test/board.test.ts's await/catch helper; a resolved call fails.
 */
const rejected = async (work: Promise<unknown>, text: string): Promise<void> => {
	let message: string | undefined;
	await work.catch((error: unknown) => {
		message = String(error);
	});
	expect(message).toBeDefined();
	expect(message).toContain(text);
};

beforeAll(async () => {
	root = await realpath(await mkdtemp(join(tmpdir(), 'room-file-open-')));
	file = join(root, 'notes.txt');
	await writeFile(file, 'hello');
	await mkdir(join(root, 'folder'));
});
beforeEach(() => {
	calls.length = 0;
});
afterAll(async () => {
	await rm(root, { recursive: true, force: true });
});

test('the boundary refuses every form but a plain local drive path', () => {
	for (const value of [
		'',
		null,
		42,
		'notes.txt',
		'src\\a.ts',
		'/d/applications/a.ts',
		'\\\\server\\share\\a.txt',
		'\\\\?\\C:\\Windows\\win.ini',
		'\\\\.\\C:\\Windows\\win.ini',
		'C:\\x\\a\u0007b.txt',
		'C:\\x\\a\u0000b.txt',
		'C:\\x\\a\u0085b.txt',
		'C:\\x\\file.txt:stream',
		'C:\\x\\a|b.txt',
		'C:\\x\\a?.txt',
	])
		expect(() => roomFileBoundary(value)).toThrow();
	expect(roomFileBoundary('C:\\x\\notes.txt')).toBe('C:\\x\\notes.txt');
	expect(roomFileBoundary('D:/x/notes.txt')).toBe('D:/x/notes.txt');
});

test('reserved device names are refused on the stripped base name, superscripts included', () => {
	for (const name of [
		'CON',
		'nul.txt',
		'CON .txt',
		'aux...',
		'Com1',
		'COM¹',
		'lpt³.log',
		'CONIN$',
	])
		expect(() => roomFileBoundary(`C:\\x\\${name}`)).toThrow(/device name/u);
	for (const name of ['console.txt', 'COM10', 'lpt.md', 'nullable.ts', 'conout.txt'])
		expect(roomFileBoundary(`C:\\x\\${name}`)).toBe(`C:\\x\\${name}`);
});

test('a refused or missing path names the path and why, and opens nothing', async () => {
	await rejected(
		openRoomFile(join(root, 'missing.txt'), shell),
		`Cannot open ${join(root, 'missing.txt')}: it does not exist.`,
	);
	await rejected(openRoomFile(`${file}:stream`, shell), 'alternate data streams');
	expect(calls).toEqual([]);
});

test('documents, pictures and code open in the program Windows uses for them', async () => {
	expect(await openRoomFile(file.replaceAll('\\', '/'), shell)).toBe('opened');
	expect(calls).toEqual([['open', file]]);
	for (const name of ['picture.PNG', 'page.html', 'source.cs', 'data.json', 'sheet.xlsx']) {
		calls.length = 0;
		await writeFile(join(root, name), '');
		await openRoomFile(join(root, name), shell);
		expect(calls).toEqual([['open', join(root, name)]]);
	}
});

test('a folder opens, and never a program that has its name', async () => {
	await writeFile(join(root, 'folder.exe'), '');
	await openRoomFile(join(root, 'folder'), shell);
	await openRoomFile(`${root.replaceAll('\\', '/')}/folder/`, shell);
	expect(calls).toEqual([
		['open', `${join(root, 'folder')}\\`],
		['open', `${join(root, 'folder')}\\`],
	]);
});

test('anything that could run, and any unknown type, is only shown in its folder', async () => {
	const types =
		'ts jsx exe com bat cmd ps1 psm1 vbs js mjs wsf hta msi msix appinstaller reg lnk url scr cpl msc jar py pyw sh chm iso vhdx docm xlsm application settingcontent-ms';
	const names = [
		...types.split(' ').map((type) => `tool.${type}`),
		'x.txt.EXE',
		'.txt',
		'make',
		'a.zzz',
	];
	for (const name of names) {
		calls.length = 0;
		await writeFile(join(root, name), '');
		expect(await openRoomFile(join(root, name), shell)).toBe('not-opened-here');
		expect(calls).toEqual([['show', join(root, name)]]);
	}
});

fileSymlinkTest('a link is judged by the file it leads to', async () => {
	await writeFile(join(root, 'real.cmd'), '');
	await symlink(join(root, 'real.cmd'), join(root, 'looks-safe.txt'), 'file');
	await openRoomFile(join(root, 'looks-safe.txt'), shell);
	expect(calls).toEqual([['show', join(root, 'real.cmd')]]);
	calls.length = 0;
	const link = join(root, 'remote.txt');
	await symlink('\\\\localhost\\C$\\Windows\\win.ini', link, 'file');
	await rejected(openRoomFile(link, shell), 'not a local drive');
	expect(calls).toEqual([]);
});

test('a file Windows cannot open is shown in its folder, and a folder gives the reason', async () => {
	const refusing = { ...shell, openPath: () => Promise.resolve('No program for this file.') };
	expect(await openRoomFile(file, refusing)).toBe('no-program');
	expect(calls).toEqual([['show', file]]);
	await rejected(openRoomFile(root, refusing), `Cannot open ${root}: No program for this file.`);
});

test('the IPC handler checks the sender first and enforces the boundary itself', async () => {
	handlers.clear();
	const senders: unknown[] = [];
	roomLinkIpc((event: unknown) => {
		senders.push(event);
		if (event !== 'team-window') throw new Error('Untrusted sender.');
	});
	const open = handlers.get('team:open-room-file');
	expect(open).toBeDefined();
	const call = (sender: string, value: string): Promise<unknown> =>
		Promise.resolve().then(() => open?.(sender, value));
	await rejected(call('other-window', file), 'Untrusted sender.');
	await rejected(call('team-window', '\\\\server\\share\\a.txt'), 'only local drive paths');
	await rejected(call('team-window', 'C:\\x\\CON'), 'device name');
	expect(calls).toEqual([]);
	await call('team-window', file);
	expect(calls).toEqual([['open', file]]);
	expect(senders).toEqual(['other-window', 'team-window', 'team-window', 'team-window']);
});
