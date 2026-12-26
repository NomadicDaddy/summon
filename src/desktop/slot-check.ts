import { freeEndedRuns } from '../slot-free.ts';

const CHECK_MS = 30_000;

/** An open window frees a slot whose run was cut off, so nobody has to ask for it. */
export function startSlotCheck(
	closing: () => boolean,
	report: (error: unknown) => void,
	free: typeof freeEndedRuns = freeEndedRuns,
	everyMs = CHECK_MS,
): () => void {
	let checking = false;
	// After a restart of the computer, other programs can have the numbers of the old run.
	let reused = true;
	let problem = '';
	const check = async (): Promise<void> => {
		if (checking || closing()) return;
		checking = true;
		try {
			await free({ reused });
			reused = false;
			problem = '';
		} catch (error: unknown) {
			const text = String(error);
			if (text !== problem) report(error);
			problem = text;
		} finally {
			checking = false;
		}
	};
	void check();
	const timer = setInterval(() => void check(), everyMs);
	return () => clearInterval(timer);
}
