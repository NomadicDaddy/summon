import { plainProblem, RetentionProblem } from './retention-files.ts';
import { protectedMail, retentionRelease } from './retention-release.ts';

const RECHECK_MS = 1000;

export interface RetentionPermission {
	/** The current list; a change takes effect during the pass. */
	protectedIds: ReadonlySet<string>;
	protectedList: 'present' | 'absent';
	/**
	 * Ask before every deletion. Once it answers no, the pass deletes nothing more. `fresh` reads the
	 * release again, for one write that deletes many things.
	 */
	allowed: (fresh?: boolean) => Promise<boolean>;
	/** Why it ended, unless the window closed or the operator stopped it. */
	problem: () => string | undefined;
}

/** The operator's release and protected list, read again about once a second during a pass. */
export async function retentionPermission(
	apply: boolean,
	stopped: () => boolean,
	recheckMs = RECHECK_MS,
): Promise<RetentionPermission | undefined> {
	const protectedIds = new Set<string>();
	let present = false;
	let ended = false;
	let problem: string | undefined;
	let checkedAt = 0;

	const released = async (): Promise<boolean> => {
		const release = await retentionRelease();
		if (apply && !release) return false;
		const list = await protectedMail();
		if (apply && release?.protectedList === 'required' && !list)
			throw new RetentionProblem(
				'The protected mail list is missing, so the clean-up has stopped.',
			);
		present = list !== undefined;
		protectedIds.clear();
		for (const id of list ?? []) protectedIds.add(id);
		checkedAt = performance.now();
		return true;
	};

	if (!(await released())) return undefined;
	return {
		protectedIds,
		get protectedList() {
			return present ? 'present' : 'absent';
		},
		problem: () => problem,
		allowed: async (fresh = false) => {
			if (ended || stopped()) return false;
			if (!fresh && performance.now() - checkedAt < recheckMs) return true;
			try {
				ended = !(await released());
			} catch (error: unknown) {
				ended = true;
				problem = plainProblem(error);
			}
			return !ended;
		},
	};
}
