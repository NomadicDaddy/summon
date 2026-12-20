import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { open, rename, unlink } from 'node:fs/promises';
import { dirname, resolve, toNamespacedPath } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { requireExecutable } from './executable.ts';
import { errorCode, missing } from './mail-files.ts';

export interface PreparedBoardFile {
	from: string;
	to: string;
}

export async function prepareBoardFile(path: string, text: string): Promise<PreparedBoardFile> {
	const to = resolve(path);
	const from = `${to}.${randomUUID()}.tmp`;
	const file = await open(from, 'wx', 0o600);
	try {
		try {
			await file.writeFile(text, 'utf8');
			await file.sync();
		} finally {
			await file.close();
		}
	} catch (error: unknown) {
		await unlink(from).catch(() => undefined);
		throw error;
	}
	return { from, to };
}

// Pass only the fixed script as an argument. File paths travel as data through stdin.
// https://learn.microsoft.com/windows/win32/api/winbase/nf-winbase-movefileexw
const WINDOWS_MOVE = `
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false, $true)
Add-Type -TypeDefinition @'
using System.Runtime.InteropServices;
public static class SummonBoardMove {
    [DllImport("kernel32.dll", EntryPoint = "MoveFileExW", CharSet = CharSet.Unicode, SetLastError = true, ExactSpelling = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool Move(string from, string to, uint flags);

    public static int Rename(string from, string to) {
        const uint ReplaceExisting = 1;
        const uint WriteThrough = 8;
        return Move(from, to, ReplaceExisting | WriteThrough) ? 0 : Marshal.GetLastWin32Error();
    }
}
'@
$moves = [Console]::In.ReadToEnd() | ConvertFrom-Json
foreach ($move in $moves) {
    for ($attempt = 0; ; $attempt++) {
        $code = [SummonBoardMove]::Rename($move.from, $move.to)
        if ($code -eq 0) { break }
        if ($attempt -ge 30 -or $code -notin 5,32,33) {
            throw "Board write-through rename failed (Win32 $code)."
        }
        Start-Sleep -Milliseconds 100
    }
}
`;

function moveWindows(files: PreparedBoardFile[]): Promise<void> {
	const input = JSON.stringify(
		files.map(({ from, to }) => ({
			from: toNamespacedPath(from),
			to: toNamespacedPath(to),
		})),
	);
	return new Promise((resolve, reject) => {
		let inputError: Error | undefined;
		const child = execFile(
			requireExecutable('pwsh'),
			['-NoProfile', '-NonInteractive', '-Command', WINDOWS_MOVE],
			{ windowsHide: true, timeout: 120_000, maxBuffer: 32_768 },
			(error, _stdout, stderr) => {
				if (error || inputError) {
					reject(
						new Error(
							stderr.trim() ||
								inputError?.message ||
								'Board write-through rename did not complete.',
						),
					);
				} else resolve();
			},
		);
		child.stdin?.on('error', (error) => {
			inputError = error;
		});
		child.stdin?.end(input);
	});
}

async function syncDirectories(files: PreparedBoardFile[]): Promise<void> {
	for (const dir of new Set(files.map(({ to }) => dirname(to)))) {
		const handle = await open(dir, 'r');
		try {
			await handle.sync();
		} finally {
			await handle.close();
		}
	}
}

/** An interrupted helper can leave only unreferenced immutable archive bytes behind. */
export async function publishBoardArchive(files: PreparedBoardFile[]): Promise<void> {
	if (!files.length) return;
	if (process.platform === 'win32') {
		await moveWindows(files);
		return;
	}
	for (const file of files) await rename(file.from, file.to);
	await syncDirectories(files);
}

/** The lock owner itself must rename state, so no orphan can overwrite a later writer. */
export async function publishBoardState(file: PreparedBoardFile): Promise<void> {
	const started = performance.now();
	for (let attempt = 0; ; attempt++) {
		try {
			await rename(file.from, file.to);
			break;
		} catch (error: unknown) {
			if (
				process.platform !== 'win32' ||
				performance.now() - started >= 3000 ||
				!['EPERM', 'EBUSY', 'EACCES'].includes(errorCode(error) ?? '')
			)
				throw error;
			await delay(Math.min(10 * 2 ** attempt, 100));
		}
	}
	if (process.platform !== 'win32') await syncDirectories([file]);
}

export async function discardBoardTemps(files: PreparedBoardFile[]): Promise<void> {
	for (const { from } of files)
		await unlink(from).catch((error: unknown) => {
			if (!missing(error)) throw error;
		});
}
