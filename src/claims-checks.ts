import { execFileSync } from 'node:child_process';
import { lstat, readFile, realpath } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';

import type { Claim, ClaimResult } from './claims-model.ts';

import { requireExecutable } from './executable.ts';
import { localEvents } from './local-room.ts';
import { canonicalPath, redirectedComponent, sameRoot } from './path-identity.ts';

const forbidden =
	/(?:^|[\\/])(?:secrets|\.git|\.codex|\.claude|\.summon|mailboxes|\.ssh|\.aws|\.wrangler|\.env(?:\..*)?)(?:[\\/]|$)|(?:credential|password|token|secret|private[-_]?key)/i;
const inside = (root: string, path: string): boolean => {
	const part = relative(root, path);
	return !isAbsolute(part) && part !== '..' && !part.startsWith(`..${sep}`);
};

/** A target may mix the written and real spellings of aliases already present in the owner root. */
function mixedOwnerRoot(target: string, written: string, real: string): string | undefined {
	if (process.platform !== 'win32' || !sameRoot(written, real)) return undefined;
	const writtenParts = written.split(sep);
	const realParts = real.split(sep);
	const targetParts = target.split(sep);
	if (writtenParts.length !== realParts.length || targetParts.length < writtenParts.length)
		return undefined;
	for (let i = 0; i < writtenParts.length; i++) {
		const part = targetParts[i]?.toLowerCase();
		if (part !== writtenParts[i]?.toLowerCase() && part !== realParts[i]?.toLowerCase())
			return undefined;
	}
	return targetParts.slice(0, writtenParts.length).join(sep);
}

/** No network paths, private stores, junction escapes or alternate data streams. */
async function claimPath(path: unknown, root: string): Promise<string> {
	if (
		typeof path !== 'string' ||
		!isAbsolute(path) ||
		path.startsWith('\\\\') ||
		path.startsWith('//') ||
		forbidden.test(path) ||
		path.slice(2).includes(':')
	)
		throw new Error('Target is outside published-claim scope.');
	const base = await realpath(root);
	const written = resolve(root);
	const target = resolve(path);
	if (forbidden.test(base) || forbidden.test(target))
		throw new Error('Target must be inside the owner working directory.');
	// Containment is checked first against the written and real root. Only a mix of aliases already
	// present in those roots may probe an alternate owner prefix; an outside target is never probed.
	let contained = inside(written, target) || inside(base, target);
	if (!contained) {
		const aliasRoot = mixedOwnerRoot(target, written, base);
		// A redirected configured root could mix into an unrelated sibling. Verify the root before
		// probing only the candidate owner prefix; a separately shortened root stays outside.
		if (
			aliasRoot &&
			!(await redirectedComponent(written)) &&
			!(await redirectedComponent(aliasRoot)) &&
			(await canonicalPath(aliasRoot)).toLowerCase() === base.toLowerCase()
		)
			contained = true;
	}
	if (!contained) throw new Error('Target must be inside the owner working directory.');
	// Links and redirected drives are refused on the path as written. A spelling alias (an 8.3 short
	// name) is neither, so the target's identity decides containment and the forbidden names.
	if (await redirectedComponent(target)) throw new Error('Links are not claim targets.');
	const identity = await canonicalPath(target);
	if (!inside(base, identity) || forbidden.test(identity))
		throw new Error('Target must be inside the owner working directory.');
	return target;
}

function command(file: string, args: string[]): string {
	const env = Object.fromEntries(
		Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')),
	);
	return execFileSync(requireExecutable(file), args, {
		env: {
			...env,
			GIT_NO_LAZY_FETCH: '1',
			GIT_TERMINAL_PROMPT: '0',
			GIT_CONFIG_NOSYSTEM: '1',
			GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
		},
		encoding: 'utf8',
		timeout: 3000,
		maxBuffer: 8192,
		windowsHide: true,
		stdio: ['ignore', 'pipe', 'pipe'],
	}).trim();
}

type Outcome = Pick<ClaimResult, 'state' | 'reason'>;

const invalidArguments: Outcome = {
	state: 'UNVERIFIABLE',
	reason: 'Unsupported predicate, unsafe environment name or invalid arguments.',
};

function matched(matches: boolean): Outcome {
	return matches
		? { state: 'NOT-CONTRADICTED', reason: 'Declared predicate matched.' }
		: { state: 'DISPUTED', reason: 'Declared predicate did not match.' };
}

async function checkArtifactAge(args: unknown[], root: string): Promise<Outcome> {
	const [, path, days] = args;
	if (
		args.length !== 3 ||
		typeof days !== 'number' ||
		!Number.isFinite(days) ||
		days <= 0 ||
		days > 365
	)
		return invalidArguments;
	const stat = await lstat(await claimPath(path, root));
	const age = Date.now() - stat.mtimeMs;
	if (!stat.isFile() || age < 0)
		return {
			state: 'UNVERIFIABLE',
			reason: 'Artifact must be a regular file without a future timestamp.',
		};
	return {
		state: age <= days * 86400000 ? 'NOT-CONTRADICTED' : 'DISPUTED',
		reason: 'Checks artifact modification time only; it does not establish that the duty was performed.',
	};
}

async function checkRoomMessage(args: unknown[]): Promise<Outcome> {
	const [, id, text] = args;
	if (args.length !== 3 || !Number.isSafeInteger(id) || typeof text !== 'string' || !text.length)
		return invalidArguments;
	const event = (await localEvents()).find((item) => item.id === id);
	return matched(event?.sender.kind === 'user' && event.text.includes(text));
}

async function checkFileExists(args: unknown[], root: string): Promise<Outcome> {
	if (args.length !== 2) return invalidArguments;
	const path = await claimPath(args[1], root);
	try {
		await lstat(path);
	} catch (error: unknown) {
		if (error instanceof Error && 'code' in error && error.code === 'ENOENT')
			return { state: 'DISPUTED', reason: 'Declared path does not exist.' };
		throw error;
	}
	return {
		state: 'WEAK',
		reason: 'Existence alone does not establish identity, current configuration or behavior.',
	};
}

async function checkText(args: unknown[], root: string): Promise<Outcome> {
	const [kind, target, value, literal] = args;
	if (args.length !== (kind === 'file-contains' ? 3 : 4)) return invalidArguments;
	const path = await claimPath(target, root);
	const stat = await lstat(path);
	if (!stat.isFile() || stat.size > 512000)
		return { state: 'UNVERIFIABLE', reason: 'Target is not a bounded text file.' };
	const text = await readFile(path, 'utf8');
	if (text.includes('\0')) return { state: 'UNVERIFIABLE', reason: 'Binary target refused.' };
	if (kind === 'file-contains' && typeof value === 'string' && value.length > 0)
		return matched(text.includes(value));
	if (
		kind === 'file-line-equals' &&
		Number.isSafeInteger(value) &&
		Number(value) > 0 &&
		typeof literal === 'string'
	)
		return matched(text.split(/\r?\n/)[Number(value) - 1] === literal);
	return { state: 'UNVERIFIABLE', reason: 'Invalid literal or line number.' };
}

async function checkGitCommit(args: unknown[], root: string): Promise<Outcome> {
	const [, target, hash] = args;
	if (args.length !== 3 || typeof hash !== 'string' || !/^[a-f0-9]{40}$/i.test(hash))
		return invalidArguments;
	const path = await claimPath(target, root);
	try {
		command('git', [
			'--no-pager',
			'-c',
			'protocol.allow=never',
			'-c',
			'core.fsmonitor=false',
			'-C',
			path,
			'cat-file',
			'-e',
			hash + '^{commit}',
		]);
		return matched(true);
	} catch {
		return {
			state: 'UNVERIFIABLE',
			reason: 'Git could not confirm this commit; unavailable repository and missing commit are not distinguished.',
		};
	}
}

function checkToolVersion(args: unknown[]): Outcome {
	const [, tool, required] = args;
	if (
		args.length !== 3 ||
		(tool !== 'bun' && tool !== 'git') ||
		typeof required !== 'string' ||
		!/^\d+\.\d+\.\d+$/.test(required)
	)
		return invalidArguments;
	const version = tool === 'bun' ? Bun.version : command('git', ['--version']);
	const actual = /\d+\.\d+\.\d+/.exec(version)?.[0];
	if (!actual)
		return { state: 'UNVERIFIABLE', reason: 'Tool did not provide a numeric version.' };
	const parts = actual.split('.').map(Number);
	const minimum = required.split('.').map(Number);
	const difference =
		parts.map((part, i) => part - (minimum[i] ?? 0)).find((part) => part !== 0) ?? 0;
	return matched(difference >= 0);
}

function checkEnvironment(args: unknown[]): Outcome {
	const [, name, value] = args;
	if (
		args.length !== 3 ||
		typeof name !== 'string' ||
		!['LANG', 'TZ', 'NODE_ENV', 'BUN_ENV', 'XDG_CONFIG_HOME'].includes(name) ||
		typeof value !== 'string'
	)
		return invalidArguments;
	if (process.platform !== 'win32')
		return { state: 'UNVERIFIABLE', reason: 'HKCU environment is available only on Windows.' };
	const output = command(resolve(process.env.SystemRoot ?? 'C:/Windows', 'System32/reg.exe'), [
		'query',
		'HKCU\\Environment',
		'/v',
		name,
	]);
	const stored = /REG_(?:EXPAND_)?SZ\s+(.*)/.exec(output)?.[1];
	return matched(stored === value);
}

function checkPredicate(args: unknown[], root: string): Outcome | Promise<Outcome> {
	switch (args[0]) {
		case 'artifact-newer-than':
			return checkArtifactAge(args, root);
		case 'room-message-says':
			return checkRoomMessage(args);
		case 'file-exists':
			return checkFileExists(args, root);
		case 'file-contains':
		case 'file-line-equals':
			return checkText(args, root);
		case 'git-has-commit':
			return checkGitCommit(args, root);
		case 'tool-version':
			return checkToolVersion(args);
		case 'env-equals':
			return checkEnvironment(args);
		default:
			return invalidArguments;
	}
}

export async function checkClaim(claim: Claim, root: string): Promise<ClaimResult> {
	let outcome: Outcome;
	try {
		outcome =
			claim.duty && claim.check[0] !== 'artifact-newer-than'
				? {
						state: 'UNVERIFIABLE',
						reason: 'Duties require an artifact-newer-than predicate.',
					}
				: await checkPredicate(claim.check, root);
	} catch {
		outcome = {
			state: 'UNVERIFIABLE',
			reason: 'Target inaccessible, outside scope, or check failed; no file contents or command output retained.',
		};
	}
	return {
		id: claim.id,
		text: claim.text,
		...outcome,
		checkedAt: new Date().toISOString(),
	};
}
