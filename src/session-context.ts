import { resolve } from 'node:path';

import type { AgentRecord } from './store.ts';

import { kiloInstructions } from './kilo-config.ts';
import { atomicWrite } from './mail-files.ts';
import { runtimePath } from './mail-session.ts';
import { mailboxPrompt } from './mailbox.ts';
import { sessionPrompt } from './providers.ts';
import { skillContext } from './skills.ts';
import { listAgentDomains, readNotes } from './store.ts';

export async function prepareSessionContext(
	record: AgentRecord,
	slug: string,
	nonce: string,
	launchMode: 'fresh' | 'resume',
	providerEnv: NodeJS.ProcessEnv,
) {
	// Resolve the roster at launch so domain changes are visible to the next session.
	const notes = await readNotes(slug);
	const roster = await listAgentDomains(slug);
	const mailbox = `${await mailboxPrompt(slug)}\n\n${await skillContext(launchMode)}${record.provider === 'codex' ? '\nCodex live delivery: run summon --mail bind at startup to bind the thread ID supplied by Codex. Never invent or override that ID.' : ''}`;
	const promptFile = resolve(runtimePath(slug), 'session-prompt.md');
	const prompt = sessionPrompt(record, slug, notes, roster, mailbox, launchMode, nonce);
	if (record.provider === 'kilo')
		providerEnv = await kiloInstructions(
			providerEnv,
			resolve(runtimePath(slug), 'kilo-instructions.md'),
			prompt,
		);
	else await atomicWrite(promptFile, prompt);
	return { notes, roster, mailbox, promptFile, providerEnv };
}
