import { join } from 'node:path';

import { readActivity } from './agent-activity.ts';
import { atomicWrite, locked, optionalText } from './mail-files.ts';
import { ownMailbox } from './mail-identity.ts';
import { runtimePath } from './mail-session.ts';
import { roomCursor } from './room-cursor.ts';

interface LocalNotice {
	through: number;
	state: 'attempted' | 'queued' | 'failed' | 'deferred';
	queuedAt?: number;
	waitingFrom?: number;
	holdThrough?: number;
	packageId?: string;
	submission?: string;
}

export function noticePath(name: string, nonce: string): string {
	ownMailbox(name);
	if (!/^[a-z0-9-]+$/i.test(nonce)) throw new Error('Invalid launch nonce.');
	return join(runtimePath(name), `${nonce}-room.notice`);
}

export async function localNotice(path: string): Promise<LocalNotice> {
	const raw = await optionalText(path);
	if (raw === undefined) return { through: 0, state: 'attempted' };
	// The old writer persisted a bare cursor before calling send(), so delivery is uncertain.
	if (/^\d+$/.test(raw)) return { through: roomCursor(raw), state: 'attempted' };
	let value: unknown;
	try {
		value = JSON.parse(raw);
	} catch {
		throw new Error('Invalid local room notification state.');
	}
	if (
		!value ||
		typeof value !== 'object' ||
		!('through' in value) ||
		!Number.isSafeInteger(value.through) ||
		Number(value.through) < 0 ||
		!('state' in value) ||
		!['attempted', 'queued', 'failed', 'deferred'].includes(String(value.state)) ||
		('queuedAt' in value &&
			(typeof value.queuedAt !== 'number' ||
				!Number.isFinite(value.queuedAt) ||
				value.queuedAt < 0)) ||
		('holdThrough' in value &&
			(!Number.isSafeInteger(value.holdThrough) ||
				Number(value.holdThrough) < 0 ||
				Number(value.holdThrough) > Number(value.through))) ||
		('packageId' in value && typeof value.packageId !== 'string') ||
		('submission' in value && typeof value.submission !== 'string') ||
		('waitingFrom' in value &&
			(value.state !== 'queued' ||
				!Number.isSafeInteger(value.waitingFrom) ||
				Number(value.waitingFrom) <= Number(value.through)))
	)
		throw new Error('Invalid local room notification state.');
	return value as LocalNotice;
}

export const holdBound = (notice: LocalNotice): number => notice.holdThrough ?? notice.through;

export async function roomNoticeEvidence(name: string, nonce: string) {
	const { state, through, queuedAt, submission } = await localNotice(noticePath(name, nonce));
	return { state, through, queuedAt, submission };
}

export async function updateNotice(
	path: string,
	update: (previous: LocalNotice) => LocalNotice | undefined | Promise<LocalNotice | undefined>,
): Promise<boolean> {
	return locked(`${path}.lock`, async () => {
		const next = await update(await localNotice(path));
		if (!next) return false;
		await atomicWrite(path, JSON.stringify(next));
		return true;
	});
}

/** Catch-up changes only the local hold for a notice admitted against the superseded package. */
export async function reconcileSkippedRoomNotice(
	name: string,
	nonce: string,
	packageId: string,
	through: number,
): Promise<void> {
	const path = noticePath(name, nonce);
	await updateNotice(path, async (previous) => {
		if (
			previous.packageId !== packageId ||
			!previous.submission ||
			!['attempted', 'queued'].includes(previous.state) ||
			(await readActivity(name))?.nonce !== nonce
		)
			return;
		const retained = { ...previous, holdThrough: Math.min(holdBound(previous), through) };
		delete retained.waitingFrom;
		return retained;
	});
}
