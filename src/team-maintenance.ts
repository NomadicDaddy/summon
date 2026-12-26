import { createHash } from 'node:crypto';
import { lstat, readFile } from 'node:fs/promises';
import { join } from 'node:path';

import type { AgentRecord } from './store.ts';
import type { TeamProfile } from './team-maintenance-profile.ts';

import { applyClaudeConfig, claudeConfigDirectory, directoryKey } from './claude-config.ts';
import {
	applyModelSettings,
	assertKiloSettingsCurrent,
	kiloSettingsRevision,
} from './kilo-settings-revision.ts';
import { atomicWrite, locked, missing, optionalText } from './mail-files.ts';
import { operatorOnly } from './mail-identity.ts';
import { runtimePath } from './mail-session.ts';
import { applyFormText, editableProfileText, profileTextRevision } from './profile-text.ts';
import { acquireSessionLock } from './session-lock.ts';
import {
	latestSession,
	loadAgent,
	newRecord,
	notesPath,
	rememberSession,
	saveAgent,
	slugFor,
	storageRoot,
	updateAgentRecord,
} from './store.ts';
import {
	resolveProfileCoverer,
	validateMaintenanceProfile,
} from './team-maintenance-validation.ts';

export type { TeamProfile } from './team-maintenance-profile.ts';

const notesRevision = (text: string): string => createHash('sha256').update(text).digest('hex');

export async function profileFor(name: string): Promise<TeamProfile> {
	operatorOnly();
	const slug = slugFor(name);
	const record = await loadAgent(slug);
	if (!record) throw new Error('Agent no longer exists.');
	const text = editableProfileText(record);
	const notes = await readFile(join(storageRoot(), `${slug}.md`), 'utf8').catch(
		(error: unknown) => {
			if (missing(error)) return '';
			throw error;
		},
	);
	return {
		memberType: record.memberType ?? 'teammate',
		displayName: record.displayName ?? record.name,
		canStopResting: record.canStopResting ?? false,
		name: record.name,
		provider: record.provider,
		...(record.claudeConfigDir ? { claudeConfigDir: record.claudeConfigDir } : {}),
		...(record.model ? { model: record.model } : {}),
		...(record.variant ? { variant: record.variant } : {}),
		...(record.lmStudioUrl ? { lmStudioUrl: record.lmStudioUrl } : {}),
		cwd: record.cwd,
		...text,
		backup: record.backup ?? '',
		notes,
		notesRevision: notesRevision(notes),
		profileRevision: profileTextRevision(text),
		kiloSettingsRevision: kiloSettingsRevision(record),
		sessionId: latestSession(record)?.id ?? '',
	};
}

interface ProfileEdit extends Awaited<ReturnType<typeof validateMaintenanceProfile>> {
	existing: string | null;
	bound: AgentRecord | undefined;
	backupName: string;
	changesBinding: boolean;
	changesProvider: boolean;
	changesClaudeConfig: boolean;
}

function editProfile(profile: AgentRecord, edit: ProfileEdit): void {
	const {
		input,
		existing,
		bound,
		backupName,
		provider,
		claudeConfigDir,
		changesBinding,
		changesProvider,
		changesClaudeConfig,
	} = edit;
	assertKiloSettingsCurrent(profile, input, existing === null);
	if (
		bound &&
		provider === 'claude' &&
		directoryKey(claudeConfigDirectory(profile)) !== directoryKey(claudeConfigDirectory(bound))
	)
		throw new Error('Claude account changed while this form was open. Reload the profile.');
	if (profile.provider !== provider && profile.memberType !== 'pm')
		throw new Error('Agent registration changed.');
	if (profile.provider !== provider) {
		profile.sessions = [];
		delete profile.modelInfo;
		delete profile.launchChoice;
	}
	applyClaudeConfig(profile, claudeConfigDir);
	profile.provider = provider;
	profile.memberType = input.memberType ?? 'teammate';
	if (profile.memberType === 'pm')
		profile.displayName = input.displayName?.trim() || profile.name;
	profile.canStopResting = input.canStopResting ?? false;
	profile.cwd = input.cwd;
	applyModelSettings(profile, input);
	applyFormText(profile, input, existing === null);
	if (backupName) profile.backup = backupName;
	else delete profile.backup;
	if (changesBinding || existing === null) {
		if (input.sessionId && !changesProvider) rememberSession(profile, input.sessionId);
		else if (!changesClaudeConfig && latestSession(profile))
			throw new Error('Keep the saved session ID or supply another known ID.');
	}
}

export async function saveProfile(
	value: unknown,
	existing: string | null,
	report?: (note: string) => void,
): Promise<string> {
	operatorOnly();
	const validated = await validateMaintenanceProfile(value, existing, report);
	const { input, slug, provider, claudeConfigDir } = validated;
	const backupName = await resolveProfileCoverer(input.backup, slug, provider);
	if (existing !== null && slugFor(existing) !== slug)
		throw new Error('Registered names cannot be renamed.');
	for (const extension of ['json', 'md']) {
		const info = await lstat(join(storageRoot(), `${slug}.${extension}`)).catch(
			(error: unknown) => {
				if (missing(error)) return undefined;
				throw error;
			},
		);
		if (info?.isSymbolicLink()) throw new Error('Refusing redirected profile storage.');
	}
	// A live session writes exactly one field of its own record: the session list, through
	// rememberSession and forgetSession. Everything else here — cwd, model, expertise, domain,
	// backup and the notes file — is read when a session launches and never written by it, so
	// refusing those edits while a teammate runs bought nothing and cost the operator a restart.
	// Binding changes take the session lock. Existing fields merge under updateAgentRecord's
	// record write lock, shared with session writers; profile.lock serializes form saves only.
	const bound = await loadAgent(slug).catch(() => undefined);
	const changesProvider = !!bound && bound.provider !== provider;
	const changesClaudeConfig =
		!!bound &&
		provider === 'claude' &&
		directoryKey(claudeConfigDirectory(bound)) !==
			directoryKey(
				claudeConfigDirectory({
					...(claudeConfigDir ? { claudeConfigDir } : {}),
				}),
			);
	if (changesClaudeConfig && input.sessionId)
		throw new Error(
			'Clear the session ID when switching Claude accounts. Each account keeps its own saved conversations.',
		);
	const changesBinding =
		changesProvider ||
		changesClaudeConfig ||
		input.sessionId !== (bound ? (latestSession(bound)?.id ?? '') : '');
	// An add always holds the name's lock: a session left running under a reused name refuses it
	// before registration seeds that name's cursors.
	const needsLock = changesBinding || existing === null;
	const lock = needsLock ? await acquireSessionLock(slug) : undefined;
	if (needsLock && !lock)
		throw new Error(
			existing === null
				? `A session is still running under the name ${slug}; stop it before registering the name again.`
				: 'Stop this teammate before changing its session ID or Claude account.',
		);
	try {
		return await locked(join(runtimePath(slug), 'profile.lock'), () =>
			locked(`${notesPath(slug)}.lock`, async () => {
				const unchangedNotes = input.notesRevision === notesRevision(input.notes);
				if (
					!unchangedNotes &&
					existing !== null &&
					notesRevision((await optionalText(notesPath(slug))) ?? '') !==
						input.notesRevision
				)
					throw new Error(
						'Notes changed while this form was open. Your text is still here; copy your edits, then reload.',
					);
				const previous = await loadAgent(slug);
				if (existing === null && previous) throw new Error('That teammate already exists.');
				if (existing !== null && !previous) throw new Error('Agent no longer exists.');
				if (
					previous &&
					(previous.memberType ?? 'teammate') !== (input.memberType ?? 'teammate')
				)
					throw new Error('Existing member type cannot be changed.');
				if (
					previous &&
					previous.provider !== input.provider &&
					previous.memberType !== 'pm'
				)
					throw new Error(
						'An existing teammate keeps its registered CLI. Create another name to change CLI.',
					);
				const edit = (profile: AgentRecord): void => {
					editProfile(profile, {
						...validated,
						existing,
						bound,
						backupName,
						changesBinding,
						changesProvider,
						changesClaudeConfig,
					});
				};
				if (existing !== null) await updateAgentRecord(slug, edit);
				else {
					const profile = newRecord(input.name.trim(), input.cwd, provider);
					edit(profile);
					await saveAgent(slug, profile, true);
				}
				if (!unchangedNotes) await atomicWrite(notesPath(slug), input.notes);
				return slug;
			}),
		);
	} finally {
		await lock?.release();
	}
}
