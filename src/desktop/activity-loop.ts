import { tidyActivityHistory } from '../activity-history.ts';

/** Well inside the hour that expired text may stay, and soon enough to notice a crash outside. */
const TIDY_MS = 5 * 60 * 1000;

/** An open window with a quiet team still deletes on time, starting with what expired before. */
export function startActivityTidy(closing: () => boolean, everyMs = TIDY_MS): () => void {
	const tidy = (): void => {
		// Each seat reports its own problem; only listing the team can fail here, and that repeats.
		if (!closing()) void tidyActivityHistory().catch(() => undefined);
	};
	tidy();
	const timer = setInterval(tidy, everyMs);
	return () => clearInterval(timer);
}
