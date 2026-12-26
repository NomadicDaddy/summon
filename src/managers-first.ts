import { loadAgent } from './store.ts';

/** The PMs among `slugs` and everyone else, each in the order given. An unreadable record is no PM. */
export async function splitManagers(
	slugs: Iterable<string>,
): Promise<{ managers: string[]; others: string[] }> {
	const managers: string[] = [];
	const others: string[] = [];
	const members = await Promise.all(
		[...slugs].map(async (slug) => ({
			slug,
			record: await loadAgent(slug).catch(() => undefined),
		})),
	);
	for (const { slug, record } of members)
		(record?.memberType === 'pm' ? managers : others).push(slug);
	return { managers, others };
}
