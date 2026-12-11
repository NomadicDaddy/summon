import { join } from 'node:path';
import { z } from 'zod';

import type { AgentRecord } from './store.ts';

import { readActivity } from './agent-activity.ts';
import { readCodexChildEvidence } from './codex-child-evidence.ts';
import { assertAwake } from './hibernation.ts';
import { optionalText } from './mail-files.ts';
import { runtimePath } from './mail-session.ts';
import { readRest } from './rest.ts';
import { latestSession, sessionIdPattern } from './store.ts';

export const codexRecoveryWindowMs = 60_000;
export const codexHealthyWindowMs = 15 * 60_000;
const schema = z
	.object({
		fromNonce: z.uuid(),
		thread: z.string().regex(sessionIdPattern),
		expiresAt: z.number().int().positive(),
	})
	.strict();
export type CodexRecoveryBinding = z.infer<typeof schema>;

export function parseCodexRecoveryBinding(raw: string): CodexRecoveryBinding {
	return schema.parse(JSON.parse(raw) as unknown);
}

export async function codexLaunchBinding(slug: string, nonce: string): Promise<string | undefined> {
	const value = await optionalText(join(runtimePath(slug), `${z.uuid().parse(nonce)}.binding`));
	return value && sessionIdPattern.test(value) ? value : undefined;
}

/** Recheck the native binding after the session wrapper acquires its normal exclusive lock. */
export async function claimCodexRecoveryBinding(
	slug: string,
	record: AgentRecord,
	nextNonce: string,
	binding: CodexRecoveryBinding,
	expectedActivityNonce = binding.fromNonce,
): Promise<void> {
	const [activity, thread, observation, rest] = await Promise.all([
		readActivity(slug),
		codexLaunchBinding(slug, binding.fromNonce),
		readCodexChildEvidence(slug, binding.fromNonce),
		readRest(slug),
	]);
	await assertAwake(slug);
	const exit = observation?.exit;
	if (
		record.provider !== 'codex' ||
		!exit ||
		(exit.code === 0 && exit.signal === null) ||
		binding.fromNonce === nextNonce ||
		activity?.nonce !== expectedActivityNonce ||
		(rest !== undefined && rest.mode !== 'awake') ||
		thread !== binding.thread ||
		latestSession(record)?.id !== binding.thread ||
		binding.expiresAt !== Date.parse(exit.at) + codexRecoveryWindowMs ||
		Date.now() >= binding.expiresAt
	)
		throw new Error('Codex recovery refused because the previous launch binding changed.');
}
