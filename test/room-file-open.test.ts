import { afterAll, beforeAll, expect, mock, test } from 'bun:test';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, win32 } from 'node:path';

import { fileSymlinkTest } from './fixtures/file-symlink.ts';

// The main-process half of Room file links: the drive boundary, link resolution, Notepad's
// loader-reported location and the launch, called directly and through the IPC handler.
type Handler = (event: unknown, ...args: unknown[]) => unknown;
const handlers = new Map<string, Handler>();
await mock.module('electron', () => ({
	ipcMain: { handle: (name: string, handler: Handler) => handlers.set(name, handler) },
	shell: { openExternal: () => Promise.resolve() },
}));
const { roomLinkIpc } = await import('../src/desktop/room-link-ipc.ts');
const { launchDetached, loaderSystemDirectory, openRoomFile, roomFileBoundary, systemNotepad } =
	await import('../src/desktop/room-file-open.ts');

let root = '';
let file = '';
const launches: [string, string][] = [];
const record = (executable: string, target: string): Promise<void> => {
	launches.push([executable, target]);
	return Promise.resolve();
};
const notepad = (): string => 'C:\\Windows\\System32\\notepad.exe';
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

test('a refused, missing or folder path names the path and why, and launches nothing', async () => {
	launches.length = 0;
	await rejected(
		openRoomFile(join(root, 'missing.txt'), notepad, record),
		`Cannot open ${join(root, 'missing.txt')}: it does not exist.`,
	);
	await rejected(openRoomFile(join(root, 'folder'), notepad, record), 'it is a folder.');
	await rejected(openRoomFile(`${file}:stream`, notepad, record), 'alternate data streams');
	expect(launches).toEqual([]);
});

test('an existing file opens in Notepad as its single resolved argument', async () => {
	launches.length = 0;
	await openRoomFile(file.replaceAll('\\', '/'), notepad, record);
	expect(launches).toEqual([[notepad(), file]]);
});

fileSymlinkTest('a link resolving to a remote target is refused before any launch', async () => {
	launches.length = 0;
	const link = join(root, 'remote.txt');
	await symlink('\\\\localhost\\C$\\Windows\\win.ini', link, 'file');
	await rejected(openRoomFile(link, notepad, record), 'not a local drive');
	expect(launches).toEqual([]);
});

test('the loader directory is the single ntdll.dll entry on a local drive', () => {
	const ntdll = 'C:\\WINDOWS\\SYSTEM32\\ntdll.dll';
	expect(loaderSystemDirectory(['C:\\x\\a.dll', ntdll, 7])).toBe('C:\\WINDOWS\\SYSTEM32');
	expect(() => loaderSystemDirectory([])).toThrow('0 ntdll.dll entries');
	expect(() => loaderSystemDirectory([ntdll, 'D:\\Windows\\System32\\ntdll.dll'])).toThrow(
		'2 ntdll.dll entries',
	);
	expect(() => loaderSystemDirectory(['\\\\server\\share\\ntdll.dll'])).toThrow('not a local');
	expect(() => loaderSystemDirectory(['ntdll.dll'])).toThrow('not a local');
});

test('Notepad comes from the loader, never from SystemRoot, the working folder or PATH', async () => {
	const planted = join(root, 'planted');
	await mkdir(join(planted, 'System32'), { recursive: true });
	await writeFile(join(planted, 'notepad.exe'), 'planted');
	await writeFile(join(planted, 'System32', 'notepad.exe'), 'planted');
	const saved = { cwd: process.cwd(), path: process.env.PATH, root: process.env.SystemRoot };
	process.chdir(planted);
	process.env.PATH = `${planted};${saved.path ?? ''}`;
	process.env.SystemRoot = planted;
	try {
		const executable = systemNotepad();
		expect(win32.isAbsolute(executable)).toBe(true);
		expect(executable.toLowerCase()).toMatch(/^[a-z]:\\windows\\system32\\notepad\.exe$/u);
		expect(executable.toLowerCase().startsWith(planted.toLowerCase())).toBe(false);
	} finally {
		process.chdir(saved.cwd);
		process.env.PATH = saved.path;
		process.env.SystemRoot = saved.root;
	}
});

test('a launch that cannot start, or exits nonzero at once, is a failed launch', async () => {
	await rejected(launchDetached(join(root, 'no-such.exe'), file), 'Notepad did not start');
	const where = win32.join(win32.dirname(systemNotepad()), 'where.exe');
	await rejected(launchDetached(where, 'room-file-open-no-such-name'), 'exited with code 1');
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
	expect(senders).toEqual(['other-window', 'team-window', 'team-window']);
});
