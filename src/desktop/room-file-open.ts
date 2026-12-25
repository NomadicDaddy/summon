import { realpath, stat } from 'node:fs/promises';
import { win32 } from 'node:path';

// Win32 device names, matched on a component's base name after Win32's own trailing dot and space
// stripping. The superscript digits are the ones Win32 also treats as COM and LPT ports.
const RESERVED = /^(con|prn|aux|nul|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³])$/iu;
const DRIVE = /^[A-Za-z]:[\\/]/u;
const CONTROL = /\p{Cc}/u;
const FORBIDDEN = /[<>"|?*]/u;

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

/**
 * File types that only show something. Agents write these links, so one click must never start a
 * program: every other type is shown in its folder, and a type nobody thought of stays safe.
 */
const OPENS = new Set(
	[
		'txt log md markdown rst csv tsv json jsonl jsonc yml yaml toml ini conf xml lock diff patch',
		'png jpg jpeg gif webp bmp ico avif tif tiff svg mp3 wav ogg flac m4a mp4 webm mov mkv',
		'pdf docx xlsx pptx odt ods odp rtf epub zip 7z tar gz',
		'html htm css scss tsx jsx sql cs go rs java c h cpp hpp',
	].flatMap((line) => line.split(' ')),
);

/** Opened, or only shown in its folder: a type Summon does not open, or one Windows cannot. */
export type RoomFileOutcome = 'opened' | 'not-opened-here' | 'no-program';

/** What Windows does for a link; the Team Window passes Electron's own shell. */
export interface RoomFileShell {
	/** Opens a folder, or a file in its usual program. Resolves to an error text, empty if none. */
	openPath: (path: string) => Promise<string>;
	showItemInFolder: (path: string) => void;
}

/** Check and resolve a Room file link, then open it the way Windows normally does. */
export async function openRoomFile(value: unknown, shell: RoomFileShell): Promise<RoomFileOutcome> {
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
	let target = resolved;
	if (info.isDirectory()) {
		// The closing separator keeps Windows from running a program that has the folder's name.
		target = win32.join(resolved, '\\');
	} else if (!info.isFile()) refuse(path, 'it is not a regular file');
	else if (!OPENS.has(win32.extname(resolved).slice(1).toLowerCase())) {
		shell.showItemInFolder(resolved);
		return 'not-opened-here';
	}
	const error = await shell.openPath(target);
	if (!error) return 'opened';
	if (info.isDirectory()) throw new Error(`Cannot open ${path}: ${error}`);
	shell.showItemInFolder(resolved);
	return 'no-program';
}
