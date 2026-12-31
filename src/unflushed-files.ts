import { basename } from 'node:path';

/**
 * Files saved without waiting for the disk, because losing one in a power cut costs nothing.
 * Never add a file with a post, message, card, schedule, setting, read position, note or decision.
 */
const NAMES: ReadonlySet<string> = new Set([
	// Written again within seconds by whoever runs, and only read as a sign of life.
	'launch-status.json',
	'session-heartbeat.json',
	// Diagnostics: a damaged wake history is set aside and begun anew.
	'mention-scan-timings.json',
	'wake-decisions.json',
]);

/** A turn's state means nothing once the launch it belongs to has ended. */
const TURN_STATE = /\.(?:claude|grok|kilo)-turn$/;

export function savedWithoutFlush(path: string): boolean {
	const name = basename(path);
	return NAMES.has(name) || TURN_STATE.test(name);
}
