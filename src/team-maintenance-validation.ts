import { stat } from 'node:fs/promises';
import { isAbsolute } from 'node:path';

import type { Provider } from './store.ts';
import type { TeamProfile } from './team-maintenance-profile.ts';

import { selectedClaudeConfig } from './claude-config.ts';
import { validKiloOptions } from './kilo-config.ts';
import { checkFormKiloVariant } from './kilo-variant-check.ts';
import { assertNotesLimit } from './notes-limit.ts';
import { validFormRevision } from './profile-text.ts';
import { isProvider, loadAgent, sessionIdPattern, slugFor } from './store.ts';

export async function validateMaintenanceProfile(
	value: unknown,
	existing: string | null,
	report?: (note: string) => void,
) {
	if (!value || typeof value !== 'object') throw new Error('Invalid teammate profile.');
	const record = value as Record<string, unknown>;
	for (const key of [
		'name',
		'provider',
		'cwd',
		'expertise',
		'domain',
		'backup',
		'notes',
		'sessionId',
	])
		if (typeof record[key] !== 'string') throw new Error(`Invalid ${key}.`);
	const input = value as TeamProfile;
	if (
		input.displayName !== undefined &&
		(typeof input.displayName !== 'string' ||
			!input.displayName.trim() ||
			input.displayName.trim().length > 64)
	)
		throw new Error('Display name must contain 1 to 64 characters.');
	if (input.memberType !== undefined && !['teammate', 'pm'].includes(input.memberType))
		throw new Error('Invalid member type.');
	if (input.canStopResting !== undefined && typeof input.canStopResting !== 'boolean')
		throw new Error('Invalid rest-stop permission.');
	if (
		existing === null
			? input.notesRevision !== null
			: typeof input.notesRevision !== 'string' || !/^[a-f0-9]{64}$/.test(input.notesRevision)
	)
		throw new Error('Invalid notes revision; reload this profile.');
	if (!validFormRevision(input.profileRevision, existing === null))
		throw new Error('Invalid profile text revision; reload this profile.');
	for (const key of ['model', 'variant', 'lmStudioUrl'])
		if (record[key] !== undefined && typeof record[key] !== 'string')
			throw new Error(`Invalid ${key}.`);
	const slug = slugFor(input.name);
	if (!isProvider(input.provider)) throw new Error('Choose a supported CLI.');
	const provider = input.provider;
	const claudeConfigDir = await selectedClaudeConfig(provider, input.claudeConfigDir);
	if (!validKiloOptions(input.provider, input.model || undefined, input.lmStudioUrl || undefined))
		throw new Error(
			'Model options require Kilo; LM Studio URL requires an lmstudio/model and an HTTP(S) URL without credentials.',
		);
	await checkFormKiloVariant(input, existing, report);
	if (!isAbsolute(input.cwd) || !(await stat(input.cwd).catch(() => null))?.isDirectory())
		throw new Error('Working directory must be an existing absolute directory.');
	assertNotesLimit(input.notes);
	if (input.expertise.length > 8000 || input.domain.length > 8000)
		throw new Error('Profile text is too long.');
	if (input.sessionId && !sessionIdPattern.test(input.sessionId))
		throw new Error('Session ID must be a plain provider identifier, not a path or command.');
	return { input, slug, provider, claudeConfigDir };
}

export async function resolveProfileCoverer(
	backup: string,
	slug: string,
	provider: Provider,
): Promise<string> {
	// A coverer is only cover if the name resolves to somebody. Resolve it to the registered
	// spelling rather than trusting what was typed, so the stored name is always one that loads.
	const coverer = backup.trim();
	if (!coverer) return '';
	const covererSlug = slugFor(coverer);
	if (covererSlug === slug) throw new Error('A teammate cannot cover itself.');
	const registered = await loadAgent(covererSlug).catch(() => undefined);
	if (!registered) throw new Error('Only another registered teammate can cover this one.');
	let matchesFile = false;
	try {
		matchesFile = slugFor(registered.name) === covererSlug;
	} catch {
		// Existing malformed records remain readable, but cannot create broken cover links.
	}
	if (!matchesFile)
		throw new Error(
			`Cover record ${covererSlug}.json has a name that does not match its file name; correct it before assigning cover.`,
		);
	// Cover exists to survive a provider outage, so a coverer on the same CLI is no cover at
	// all: the one failure most likely to take a teammate out takes the coverer with it.
	if (registered.provider === provider)
		throw new Error(
			`Whoever covers this one must run a different CLI. ${registered.name} also runs ${provider}, so one provider outage would take both.`,
		);
	return registered.name;
}
