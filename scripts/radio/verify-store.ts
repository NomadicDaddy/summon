// Read-only check of a fabricated store through Summon's own readers (plan r9, 5Q-7). The player
// runs this as a child whose environment has no SUMMON_* variable except SUMMON_HOME, which names
// the temp store. localEvents() validates the whole room history and throws on any bad event;
// listAgentSlugs() and loadAgent() check each seat record. It prints what it read and writes nothing.
import { homedir } from 'node:os';

import { localEvents } from '../../src/local-room.ts';
import { teamsBaseRoot } from '../../src/storage-root.ts';
import { listAgentSlugs, loadAgent } from '../../src/store.ts';

const home = process.env.SUMMON_HOME;
const identity = Object.keys(process.env).filter(
	(key) => key.startsWith('SUMMON_') && key !== 'SUMMON_HOME',
);
if (!home) throw new Error('verify-store needs SUMMON_HOME set to the fabricated store.');
if (identity.length)
	throw new Error(`verify-store refuses identity variables: ${identity.join(', ')}`);

const events = (await localEvents()).map(({ id, sender }) => ({ id, sender }));
const seats = await listAgentSlugs();
for (const slug of seats) {
	const record = await loadAgent(slug);
	if (!record) throw new Error(`Seat ${slug} has no readable record.`);
	if (record.hibernation?.active !== true) throw new Error(`Seat ${slug} is not hibernated.`);
}
// Evidence for the canary (plan r10): where this process's home and teams base resolved.
const resolved = { home: homedir(), teamsBase: teamsBaseRoot() };
console.log(JSON.stringify({ events, seats, resolved }));
