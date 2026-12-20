import { loadAgent, slugFor } from '../store.ts';

interface SelectionTeam {
	selected: string;
	sessions: ReadonlyMap<string, { agent: { status: string } }>;
	publish: (current: () => boolean) => Promise<void>;
}

/** Lookup and snapshot completion must not undo a newer operator selection. */
export function teamSelection(
	team: SelectionTeam,
): (name: string, publish?: boolean) => Promise<void> {
	let latest = 0;
	return async (name, publish = true) => {
		const slug = slugFor(name);
		const request = ++latest;
		const exists =
			team.sessions.get(slug)?.agent.status === 'running' || !!(await loadAgent(slug));
		if (request !== latest) return;
		if (!exists) throw new Error('Agent no longer exists.');
		team.selected = slug;
		if (publish) await team.publish(() => request === latest);
	};
}
