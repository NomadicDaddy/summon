import { z } from 'zod';

export const processIdentity = z.strictObject({
	pid: z.number().int().positive().max(0xffffffff),
	creationFileTime: z.string().regex(/^[1-9][0-9]{0,18}$/),
});

export const exitProofSchema = z.strictObject({
	root: processIdentity,
	exited: z.array(processIdentity),
	lifetimeCount: z.number().int().nonnegative(),
	activeCount: z.number().int().nonnegative(),
	rootExitCode: z.number().int().nonnegative().max(0xffffffff),
});

export const supervisionSchema = z.strictObject({
	attemptId: z.uuid(),
	reservedAt: z.iso.datetime(),
	supervisorPid: z.number().int().positive().max(0xffffffff).optional(),
	root: processIdentity.optional(),
	observed: z.array(processIdentity).optional(),
	startupAbort: z
		.strictObject({ at: z.iso.datetime(), reason: z.string().min(1).max(500) })
		.optional(),
	proof: exitProofSchema.optional(),
});

export type ProcessIdentity = z.infer<typeof processIdentity>;
type ExitProof = z.infer<typeof exitProofSchema>;
type Supervision = z.infer<typeof supervisionSchema>;

const settledShape = supervisionSchema.extend({
	observed: z.number().int().nonnegative().optional(),
	proof: exitProofSchema.extend({ exited: z.number().int().nonnegative() }).optional(),
	unverified: z.array(processIdentity).optional(),
});

/** What a settled run keeps. Entries written with full lists are reduced when they are read. */
export const settledSupervisionSchema = z.union([
	supervisionSchema.transform(settledSupervision),
	settledShape,
]);

export function identityKey(identity: ProcessIdentity): string {
	return `${identity.pid}:${identity.creationFileTime}`;
}

/**
 * A full gate records tens of thousands of processes, and only an active lease needs their
 * identities. Without an accepted proof, those with no verified exit stay as the trace of it.
 */
export function settledSupervision(supervision: Supervision): z.infer<typeof settledShape> {
	const { observed, proof, ...kept } = supervision;
	const missing = new Map(
		[...(kept.root ? [kept.root] : []), ...(observed ?? [])].map((identity) => [
			identityKey(identity),
			identity,
		]),
	);
	for (const identity of proof?.exited ?? []) missing.delete(identityKey(identity));
	return {
		...kept,
		...(observed && { observed: observed.length }),
		...(proof && { proof: { ...proof, exited: proof.exited.length } }),
		...(missing.size > 0 && { unverified: [...missing.values()] }),
	};
}

/**
 * Windows reports a new process by PID only, so one that ends before it can be opened leaves no
 * identity. The job's own active count covers those: no process can leave the job, and with none
 * active nothing is left to start another. Every process that was recorded still needs its exit.
 */
export function exitProofProblem(
	root: ProcessIdentity,
	observed: readonly ProcessIdentity[],
	proof: ExitProof,
): string | undefined {
	const key = identityKey(root);
	if (identityKey(proof.root) !== key) return 'The proof identifies a different root process.';
	if (proof.activeCount !== 0) return `The job still has ${proof.activeCount} active processes.`;
	const exited = new Set(proof.exited.map(identityKey));
	if (!exited.has(key)) return 'The reserved root process has no verified exit.';
	if (exited.size !== proof.exited.length) return 'The proof repeats a process identity.';
	if (exited.size > proof.lifetimeCount)
		return `The proof lists ${exited.size} exits for ${proof.lifetimeCount} job processes.`;
	const missing = observed.filter((identity) => !exited.has(identityKey(identity))).length;
	if (missing > 0) return `${missing} recorded job processes have no verified exit.`;
	return undefined;
}
