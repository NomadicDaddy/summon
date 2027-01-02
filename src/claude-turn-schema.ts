import { z } from 'zod';

import { paneEnterSchema } from './claude-pane-enter.ts';
import { releaseTokenSchema } from './claude-release-token.ts';

export const claudeTurnRecordSchema = z
	.object({
		version: z.literal(2),
		nonce: z.string().regex(/^[a-z0-9-]+$/i),
		thread: z.string().min(1).max(128),
		observer: z.string().min(1).max(128),
		epoch: z.number().int().positive(),
		sequence: z.number().int().nonnegative(),
		generation: z.number().int().nonnegative(),
		phase: z.enum(['unknown', 'busy', 'idle']),
		turn: z.string().min(1).max(128).nullable(),
		draft: z.boolean(),
		attached: z.boolean(),
		recoveredFrom: z.number().int().positive().optional(),
		compactions: z.number().int().nonnegative(),
		release: releaseTokenSchema.optional(),
		emptyEnter: z.literal(true).optional(),
		paneEnter: paneEnterSchema.optional(),
		pendingPaneInput: z
			.object({
				since: z.iso.datetime(),
				predecessor: z.string().min(1).max(128).nullable(),
				episode: z.discriminatedUnion('when', [
					z.object({ when: z.literal('current'), id: z.uuid() }).strict(),
					z.object({ when: z.literal('next'), after: z.uuid().nullable() }).strict(),
				]),
			})
			.strict()
			.optional(),
	})
	.strict();

export const claudeTurnEventSchema = z
	.object({
		session: z.string().min(1).max(128),
		epoch: z.number().int().positive(),
		sequence: z.number().int().positive(),
		kind: z.enum([
			'attach',
			'start',
			'complete',
			'draft',
			'submit',
			'compact-start',
			'compact-end',
			'end',
			'unknown',
			'idle',
		]),
		turn: z.string().min(1).max(128).nullable(),
		draft: z.boolean(),
		completed: z.boolean(),
		superseded: z.literal(true).optional(),
	})
	.strict();
