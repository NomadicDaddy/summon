import { stat } from 'node:fs/promises';
import { join } from 'node:path';

import { readActivity } from './agent-activity.ts';
import { optionalText } from './mail-files.ts';
import { ownMailbox } from './mail-identity.ts';
import { runtimePath } from './mail-session.ts';
import { sessionIdPattern } from './store.ts';

export interface OwnedCodexLaunch {
	name: string;
	nonce: string;
}

function bindingPath({ name, nonce }: OwnedCodexLaunch): string {
	return join(runtimePath(name), `${nonce}.binding`);
}

/** The thread this exact launch is bound to, if it is still the current one. */
export async function codexBinding(launch: OwnedCodexLaunch): Promise<string | undefined> {
	ownMailbox(launch.name);
	if (!/^[a-z0-9-]+$/i.test(launch.nonce)) return;
	const activity = await readActivity(launch.name);
	if (
		activity?.nonce !== launch.nonce ||
		(activity.launch && activity.launch.provider !== 'codex')
	)
		return;
	const thread = await optionalText(bindingPath(launch));
	return thread && sessionIdPattern.test(thread) ? thread : undefined;
}

/** When this launch was bound to its thread: whatever the thread did earlier belongs to another. */
export async function codexBoundAt(launch: OwnedCodexLaunch): Promise<number> {
	return (await stat(bindingPath(launch))).mtimeMs;
}
