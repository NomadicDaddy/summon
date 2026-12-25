import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';

import { atomicWrite, optionalText } from './mail-files.ts';
import { operatorOnly } from './mail-identity.ts';
import { RetentionProblem } from './retention-files.ts';
import { storageRoot } from './store.ts';

const releaseSchema = z
	.object({
		version: z.literal(1),
		releasedAt: z.iso.datetime(),
		protectedList: z.enum(['required', 'none']),
	})
	.strict();
type Release = z.infer<typeof releaseSchema>;
const protectedSchema = z
	.object({
		version: z.literal(1),
		ids: z
			.array(z.string().regex(/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/))
			.min(1)
			.max(10_000),
	})
	.strict();

const releasePath = (): string => join(storageRoot(), 'settings', 'retention.json');
const protectedPath = (): string => join(storageRoot(), 'settings', 'retention-protected.json');

/** A store deletes nothing until its operator has released it. */
export async function retentionRelease(): Promise<Release | undefined> {
	const text = await optionalText(releasePath());
	if (text === undefined) return undefined;
	try {
		return releaseSchema.parse(JSON.parse(text) as unknown);
	} catch {
		throw new RetentionProblem(
			'The saved retention release is unreadable, so the clean-up has stopped.',
		);
	}
}

/** Message IDs that are never deleted; `undefined` when this store has no list. */
export async function protectedMail(): Promise<Set<string> | undefined> {
	const text = await optionalText(protectedPath());
	if (text === undefined) return undefined;
	try {
		return new Set(protectedSchema.parse(JSON.parse(text) as unknown).ids);
	} catch {
		throw new RetentionProblem(
			'The protected mail list is unreadable, so the clean-up has stopped.',
		);
	}
}

export async function releaseRetention(protectedList: Release['protectedList']): Promise<Release> {
	operatorOnly();
	if (protectedList === 'required' && !(await protectedMail()))
		throw new Error(`A protected list is required, but there is none at ${protectedPath()}.`);
	const release: Release = { version: 1, releasedAt: new Date().toISOString(), protectedList };
	await atomicWrite(releasePath(), `${JSON.stringify(release)}\n`);
	return release;
}

export async function stopRetention(): Promise<void> {
	operatorOnly();
	await rm(releasePath(), { force: true });
}
