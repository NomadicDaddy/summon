import { messageBodyArgs } from './message-body-file.ts';
import { summarizeSchedules } from './schedule-summary.ts';
import {
	createSchedule,
	deferScheduledRun,
	deleteSchedule,
	enableSchedule,
	finishScheduledRun,
	listSchedules,
	requestScheduledRunDeferral,
	updateSchedulePrompt,
} from './schedules.ts';

export async function scheduleCommand(args: string[]): Promise<void> {
	if (args[0] === 'update-prompt') args = await messageBodyArgs(args, 2);
	const [action, id, result] = args;
	if (action === 'list' && args.length === 1) console.log(JSON.stringify(await listSchedules()));
	else if (action === 'summary' && args.length === 1)
		console.log(
			JSON.stringify({ readOnly: true, ...summarizeSchedules(await listSchedules()) }),
		);
	else if (action === 'create' && id && args.length === 2)
		console.log(JSON.stringify(await createSchedule(JSON.parse(id) as unknown)));
	else if (action === 'run' && id && args.length === 2) {
		const run = (await listSchedules()).runs.find((run) => run.id === id);
		if (!run) throw new Error('Unknown scheduled run or not its owner.');
		console.log(JSON.stringify(run));
	} else if (action === 'update-prompt' && id && result && args.length === 3) {
		await updateSchedulePrompt(id, JSON.parse(result) as unknown);
		console.log('Schedule prompt updated. Existing runs are unchanged.');
	} else if ((action === 'pause' || action === 'resume') && id && args.length === 2) {
		await enableSchedule(id, action === 'resume');
		console.log('Schedule updated. Pending runs are not cancelled.');
	} else if (action === 'delete' && id && args.length === 2) {
		await deleteSchedule(id);
		console.log('Schedule deleted. Its runs were kept.');
	} else if (action === 'request-deferral' && id && result && args.length === 3) {
		console.log(JSON.stringify(await requestScheduledRunDeferral(id, result)));
	} else if (action === 'defer' && id && result && (args.length === 3 || args.length === 4)) {
		const reference = args[3];
		if (reference !== undefined && !/^#?[1-9]\d*$/.test(reference))
			throw new Error('Supply a Room decision ID.');
		console.log(
			JSON.stringify(
				await deferScheduledRun(
					id,
					result,
					reference === undefined ? undefined : Number(reference.replace(/^#/, '')),
				),
			),
		);
		console.error(
			'Rest uses the new time after the Team Window loads a version with delivered-run deferral support. Restart an older running Window first.',
		);
	} else if ((action === 'complete' || action === 'fail') && id && result && args.length === 3) {
		await finishScheduledRun(id, action === 'complete' ? 'complete' : 'failed', result);
		console.log('Scheduled run resolved.');
	} else
		throw new Error(
			'Usage: summon --schedule list|summary | create <json> | update-prompt <id> <json>|--body-file <UTF-8-json-path> | run <id> | pause|resume|delete <id> | request-deferral <run-id> <ISO-date-with-offset> | defer <run-id> <ISO-date-with-offset> [room-decision-id] | complete|fail <run-id> <evidence>',
		);
}
