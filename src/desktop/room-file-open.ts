import { spawn } from 'node:child_process';
import { realpath, stat } from 'node:fs/promises';
import { win32 } from 'node:path';

// Win32 device names, matched on a component's base name after Win32's own trailing dot and space
// stripping. The superscript digits are the ones Win32 also treats as COM and LPT ports.
const RESERVED = /^(con|prn|aux|nul|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³])$/iu;
const DRIVE = /^[A-Za-z]:[\\/]/u;
const CONTROL = /\p{Cc}/u;
const FORBIDDEN = /[<>"|?*]/u;
/** How long a launch may run before a nonzero exit no longer counts as a failed launch. */
export const LAUNCH_SETTLE_MS = 1500;

const shown = (value: string): string => value.replace(/\p{Cc}/gu, '?');

function refuse(value: string, why: string): never {
	throw new Error(`Cannot open ${shown(value)}: ${why}.`);
}

/** The local drive-path boundary, enforced before any filesystem access. Returns the path. */
export function roomFileBoundary(value: unknown): string {
	if (typeof value !== 'string' || value.length === 0) throw new Error('Invalid file link.');
	if (CONTROL.test(value)) refuse(value, 'the path holds control characters');
	if (!DRIVE.test(value)) refuse(value, 'only local drive paths such as C:\\folder\\file open');
	if (value.indexOf(':', 2) !== -1) refuse(value, 'alternate data streams are refused');
	if (FORBIDDEN.test(value)) refuse(value, 'the path holds characters Windows does not allow');
	for (const component of value.slice(3).split(/[\\/]/u)) {
		const stripped = component.replace(/[. ]+$/u, '');
		const base = (stripped.split('.')[0] ?? '').replace(/ +$/u, '');
		if (RESERVED.test(base)) refuse(value, `${component} is a Windows device name`);
	}
	return value;
}

/** The system directory as the loader reports it: where ntdll.dll was mapped from. */
export function loaderSystemDirectory(sharedObjects: readonly unknown[]): string {
	const ntdll = sharedObjects.filter(
		(entry): entry is string =>
			typeof entry === 'string' && win32.basename(entry).toLowerCase() === 'ntdll.dll',
	);
	const only = ntdll.length === 1 ? ntdll[0] : undefined;
	if (only === undefined)
		throw new Error(
			`Cannot find Notepad: the loader reported ${ntdll.length} ntdll.dll entries.`,
		);
	const directory = win32.dirname(only);
	if (!/^[A-Za-z]:\\[^:]*$/u.test(directory) || CONTROL.test(directory))
		throw new Error(`Cannot find Notepad: ${shown(directory)} is not a local system folder.`);
	return directory;
}

function reportedObjects(): unknown[] {
	const report: unknown = process.report.getReport();
	const objects =
		report && typeof report === 'object' && 'sharedObjects' in report
			? report.sharedObjects
			: undefined;
	return Array.isArray(objects) ? (objects as unknown[]) : [];
}

let systemDirectory: string | undefined;

/** Notepad's absolute path, from the loader's system directory, read once per process. */
export function systemNotepad(objects: () => readonly unknown[] = reportedObjects): string {
	systemDirectory ??= loaderSystemDirectory(objects());
	return win32.join(systemDirectory, 'notepad.exe');
}

export type Launch = (executable: string, file: string) => Promise<void>;

/** Start an executable with one argument and no shell; a spawn error or early nonzero exit fails. */
export const launchDetached: Launch = (executable, file) =>
	new Promise((resolve, reject) => {
		const child = spawn(executable, [file], {
			cwd: win32.dirname(executable),
			detached: true,
			shell: false,
			stdio: 'ignore',
		});
		const settled = setTimeout(() => {
			child.unref();
			resolve();
		}, LAUNCH_SETTLE_MS);
		child.once('error', (cause) => {
			clearTimeout(settled);
			reject(new Error(`Cannot open ${file}: Notepad did not start (${cause.message}).`));
		});
		child.once('exit', (code) => {
			clearTimeout(settled);
			if (code === 0) resolve();
			else
				reject(new Error(`Cannot open ${file}: Notepad exited with code ${String(code)}.`));
		});
	});

/** Check, resolve and open a Room file link in the system Notepad. */
export async function openRoomFile(
	value: unknown,
	notepad: () => string = systemNotepad,
	launch: Launch = launchDetached,
): Promise<void> {
	const path = roomFileBoundary(value);
	let resolved: string;
	try {
		resolved = await realpath(path);
	} catch (cause) {
		const code = cause && typeof cause === 'object' && 'code' in cause ? cause.code : undefined;
		refuse(path, code === 'ENOENT' ? 'it does not exist' : 'it cannot be read');
	}
	if (!DRIVE.test(resolved)) refuse(path, `it resolves to ${shown(resolved)}, not a local drive`);
	roomFileBoundary(resolved);
	const info = await stat(resolved);
	if (info.isDirectory()) refuse(path, 'it is a folder');
	if (!info.isFile()) refuse(path, 'it is not a regular file');
	await launch(notepad(), resolved);
}
