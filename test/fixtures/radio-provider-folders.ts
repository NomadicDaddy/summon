// Run as a child with a stand-in window's environment (stand-in plan r4, Morticia #92241 finding
// 1): prints where Summon's own lookups put the provider folders, and what a roster row's model
// lookup finds for a fixture seat, which must be nothing.
import { homedir } from 'node:os';
import { join } from 'node:path';

import { claudeConfigDirectory } from '../../src/claude-config.ts';
import { readProviderModel } from '../../src/provider-model-info.ts';
import { newRecord } from '../../src/store.ts';

const [cwd = ''] = process.argv.slice(2);
const now = new Date().toISOString();
const session = () => ({ id: crypto.randomUUID(), createdAt: now, lastUsedAt: now });
const claude = newRecord('Mara', cwd, 'claude');
claude.sessions = [session()];
const codex = newRecord('Dex', cwd, 'codex');
codex.sessions = [session()];
/** The lookup's result, or the folder it failed to read: either way, where it looked. */
async function model(record: typeof claude): Promise<unknown> {
	try {
		return (await readProviderModel(record)) ?? null;
	} catch (error: unknown) {
		const { code, path } = error as { code?: unknown; path?: unknown };
		return { code, path };
	}
}
console.log(
	JSON.stringify({
		home: homedir(),
		claudeConfig: claudeConfigDirectory(claude),
		codexRoot: process.env.CODEX_HOME ?? join(homedir(), '.codex'),
		claudeModel: await model(claude),
		codexModel: await model(codex),
	}),
);
