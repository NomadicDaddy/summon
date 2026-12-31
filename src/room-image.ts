import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { atomicWrite, missing } from './mail-files.ts';
import { storageRoot } from './store.ts';

export const MAX_ROOM_IMAGE = 8 * 1024 * 1024;
export function roomImagePath(id: string): string {
	if (!/^[a-f0-9]{64}$/.test(id)) throw new Error('Invalid room image.');
	return join(storageRoot(), 'room', 'images', `${id}.png`);
}

export async function saveRoomImage(png: Buffer): Promise<string> {
	if (!png.length || png.length > MAX_ROOM_IMAGE)
		throw new Error('Room images must be at most 8 MiB.');
	const id = createHash('sha256').update(png).digest('hex');
	const path = roomImagePath(id);
	const saved = await readFile(path).catch((error: unknown) => {
		if (missing(error)) return undefined;
		throw error;
	});
	// The name only promises these bytes: a file that was cut off or zeroed is replaced.
	if (!saved?.equals(png)) await atomicWrite(path, png);
	return id;
}

export async function roomImageData(id: string): Promise<string> {
	const png = await readFile(roomImagePath(id));
	if (png.length > MAX_ROOM_IMAGE) throw new Error('Room image exceeds 8 MiB.');
	return `data:image/png;base64,${png.toString('base64')}`;
}
