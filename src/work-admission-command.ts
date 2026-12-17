import {
	beginQuietWindow,
	changeTeamDrain,
	clearQuietWindow,
	startQuietWindow,
	workAdmissionStatus,
} from './work-admission.ts';

export async function workAdmissionCommand(args: string[]): Promise<void> {
	const [action, operation, id, reference, run] = args;
	if (action === 'status' && args.length === 1) {
		console.log(JSON.stringify(await workAdmissionStatus()));
		return;
	}
	if (action === 'drain' && operation === 'begin' && args.length === 2) {
		console.log(JSON.stringify(await changeTeamDrain(operation)));
		return;
	}
	if (
		action === 'drain' &&
		(operation === 'ack' || operation === 'clear') &&
		id &&
		args.length === 3
	) {
		console.log(JSON.stringify(await changeTeamDrain(operation, id)));
		return;
	}
	if (
		action === 'quiet' &&
		operation === 'begin' &&
		id &&
		reference &&
		run &&
		args.length === 5
	) {
		console.log(JSON.stringify(await beginQuietWindow(id, reference, run)));
		return;
	}
	if (action === 'quiet' && operation === 'start' && id && reference && args.length === 4) {
		console.log(JSON.stringify(await startQuietWindow(id, reference)));
		return;
	}
	if (action === 'quiet' && operation === 'clear' && id && args.length === 3) {
		console.log(JSON.stringify(await clearQuietWindow(id)));
		return;
	}
	throw new Error(
		'Usage: summon --admission status | drain begin | drain ack|clear <drain-id> | quiet begin <seat> <grant-id> <run-id> | quiet start <grant-id> <lease-id> | quiet clear <grant-id>',
	);
}
