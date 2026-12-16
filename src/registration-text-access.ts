import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { z } from 'zod';

import { withActiveSeatWrite } from './agent-activity.ts';
import { atomicWrite, locked, optionalText, type WriteProgress } from './mail-files.ts';
import { operatorOnly } from './mail-identity.ts';
import { textEditor } from './registration-input.ts';
import { loadAgent, slugFor, storageRoot } from './store.ts';

const grantPath = (): string => join(storageRoot(), 'runtime', 'registration-text-grants.json');
const grantSchema = z.record(z.string(), z.uuid());

async function readGrants(): Promise<Map<string, string>> {
	const raw = await optionalText(grantPath());
	return new Map(raw === undefined ? [] : Object.entries(grantSchema.parse(JSON.parse(raw))));
}

const lockGrants = <T>(action: () => Promise<T>): Promise<T> =>
	locked(`${grantPath()}.lock`, action);

async function requirePm(slug: string): Promise<void> {
	if ((await loadAgent(slug))?.memberType !== 'pm')
		throw new Error('Registration text delegation requires a registered project manager.');
}

export async function registrationTextDelegated(name: string): Promise<boolean> {
	operatorOnly();
	const slug = slugFor(name);
	return lockGrants(async () => {
		await requirePm(slug);
		return (await readGrants()).has(slug);
	});
}

export async function setRegistrationTextDelegation(
	name: string,
	enabled: boolean,
): Promise<boolean> {
	operatorOnly();
	const slug = slugFor(name);
	return lockGrants(async () => {
		await requirePm(slug);
		const grants = await readGrants();
		if (grants.has(slug) === enabled) return enabled;
		if (enabled) grants.set(slug, randomUUID());
		else grants.delete(slug);
		await atomicWrite(grantPath(), JSON.stringify(Object.fromEntries(grants)));
		return enabled;
	});
}

export async function removeRegistrationTextDelegate(
	slug: string,
	remove: () => Promise<void>,
): Promise<void> {
	operatorOnly();
	await lockGrants(async () => {
		const grants = await readGrants();
		if (grants.delete(slug))
			await atomicWrite(grantPath(), JSON.stringify(Object.fromEntries(grants)));
		await remove();
	});
}

export async function authorizedRegistrationEdit<T>(
	actor: string,
	decision: string | undefined,
	edit: (grant?: string) => Promise<T>,
): Promise<T> {
	return lockGrants(async () => {
		if (actor === 'operator' || decision !== undefined) return edit();
		const grant = (await readGrants()).get(actor);
		if (!grant)
			throw new Error(
				'A PM edit needs --decision <room-id> (the operator’s Yes to the exact edit) or an active registration-text grant.',
			);
		return edit(grant);
	});
}

/** A launch change after the audit intent, but before the write, leaves the record untouched. */
export async function commitRegistrationEdit(
	actor: string,
	progress: WriteProgress,
	write: () => Promise<void>,
): Promise<void> {
	const state = { started: false };
	try {
		await withActiveSeatWrite(async () => {
			if ((await textEditor()) !== actor) throw new Error('Registration edit actor changed.');
			state.started = true;
			await write();
		});
	} catch (error: unknown) {
		if (!state.started) progress.failed = true;
		throw error;
	}
}
