// Text and name rules shared by the script check (script.ts) and the write child (store-write.ts),
// so a post the script check would refuse is refused by the child too. This module imports no
// Summon code: the child loads it before its guard runs.
import { z } from 'zod';

// No text may wake or command a seat: an @ mention starts a session (team-wakes.ts), and
// `--hibernate` / `--unhibernate` are operator commands (hibernation.ts).
export function safeText(max: number) {
	return z
		.string()
		.trim()
		.min(1)
		.max(max)
		.refine((value) => !value.includes('@') && !value.includes('--'), {
			error: 'text may not contain "@" or "--"',
		});
}

export const seatName = z.string().regex(/^[A-Za-z][A-Za-z0-9_-]{0,31}$/);
/** A Room post's text, in the store's fixtures and in a live `post` step. */
export const postText = safeText(2000);
/** A board card's title, in the store's fixtures and in a live `move` step. */
export const cardTitle = safeText(200);
