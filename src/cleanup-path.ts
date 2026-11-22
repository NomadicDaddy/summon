import { win32 } from 'node:path';

const projectRoot = String.raw`D:\applications`;
const worktreesRoot = String.raw`D:\applications.worktrees`;
const windowsDevice = /^(?:aux|con|conin\$|conout\$|nul|prn|(?:com|lpt)[0-9¹²³]) *(?:\.|$)/iu;

type CleanupLocation =
	| { kind: 'scratch'; target: string; ownedRoot: string }
	| { kind: 'worktree'; target: string; ownedRoot: string; canonicalRepository: string };

export function literalWindowsPath(raw: string): string {
	if (!/^[a-z]:[\\/]/i.test(raw))
		throw new Error('Cleanup requires a literal drive-absolute Windows directory path.');

	const components = raw.slice(3).split(/[\\/]/);
	for (const component of components) {
		const hasControl = Array.from(component).some((character) => character.charCodeAt(0) < 32);
		if (
			!component ||
			/[ .]$/.test(component) ||
			/[<>:"|?*]/.test(component) ||
			hasControl ||
			windowsDevice.test(component)
		) {
			throw new Error('Cleanup path contains an ambiguous or reserved Windows component.');
		}
	}
	return raw.replaceAll('/', '\\');
}

function descendants(root: string, target: string): string[] {
	const relative = win32.relative(root, target);
	if (!relative || win32.isAbsolute(relative)) return [];
	const segments = relative.split('\\');
	return segments[0] === '..' ? [] : segments;
}

/** Classify the written path before any lookup. The worker still must verify opened identities. */
export function cleanupLocation(raw: string, seat: string, scratchRoot: string): CleanupLocation {
	const target = literalWindowsPath(raw);
	const scratch = literalWindowsPath(scratchRoot);
	const seatComponent = literalWindowsPath('C:\\' + seat).slice(3);
	if (seatComponent.includes('\\')) throw new Error('Invalid cleanup seat name.');

	const scratchSeat = win32.join(scratch, seatComponent);
	if (seatComponent.toLowerCase() !== 'shared' && descendants(scratchSeat, target).length > 0)
		return { kind: 'scratch', target, ownedRoot: scratchSeat };

	const [project, owner, ...children] = descendants(worktreesRoot, target);
	if (project && owner?.toLowerCase() === seatComponent.toLowerCase() && children.length > 0) {
		return {
			kind: 'worktree',
			target,
			ownedRoot: win32.join(worktreesRoot, project, seatComponent),
			canonicalRepository: win32.join(projectRoot, project),
		};
	}
	throw new Error('Cleanup requires a descendant of your seat scratch or worktree directory.');
}
