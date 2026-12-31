import { join } from 'node:path';
import { z } from 'zod';

import { optionalText } from './mail-files.ts';
import { runtimePath } from './mail-session.ts';

const heartbeatSchema = z.object({
	nonce: z.string(),
	pid: z.number().int().positive(),
	at: z.number(),
});
export type SessionHeartbeat = z.infer<typeof heartbeatSchema>;
export const heartbeatPath = (name: string): string =>
	join(runtimePath(name), 'session-heartbeat.json');

/** The newest sign of life from a seat's wrapper, whichever launch wrote it. Damaged means none. */
export async function readHeartbeat(name: string): Promise<SessionHeartbeat | undefined> {
	const raw = await optionalText(heartbeatPath(name));
	if (!raw) return undefined;
	try {
		return heartbeatSchema.parse(JSON.parse(raw) as unknown);
	} catch {
		return undefined;
	}
}
