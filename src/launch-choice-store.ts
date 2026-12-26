import { isDeepStrictEqual } from 'node:util';

import type { LaunchChoice } from './launch-choice.ts';

import { operatorOnly } from './mail-identity.ts';
import { updateAgentRecord } from './store.ts';

/** Save the operator's choice and answer with the one it replaces. */
export async function saveLaunchChoice(
	slug: string,
	choice: LaunchChoice | undefined,
): Promise<LaunchChoice | undefined> {
	operatorOnly();
	let previous: LaunchChoice | undefined;
	await updateAgentRecord(slug, (record) => {
		previous = record.launchChoice;
		if (choice) record.launchChoice = choice;
		else delete record.launchChoice;
	});
	return previous;
}

/** Undo a save, unless somebody has changed the choice since. */
export async function restoreLaunchChoice(
	slug: string,
	written: LaunchChoice | undefined,
	previous: LaunchChoice | undefined,
): Promise<void> {
	operatorOnly();
	await updateAgentRecord(slug, (record) => {
		if (!isDeepStrictEqual(record.launchChoice, written)) return;
		if (previous) record.launchChoice = previous;
		else delete record.launchChoice;
	});
}
