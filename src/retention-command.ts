import type { RetentionCount } from './retention-tally.ts';

import { operatorOnly } from './mail-identity.ts';
import { releaseRetention, stopRetention } from './retention-release.ts';
import { type RetentionReport, runRetention, type SeatReport } from './retention-run.ts';

const USAGE = 'Usage: summon --retention count | release --protected-list required|none | stop';

function counted({ remove, keep }: RetentionCount): string {
	const reasons = Object.entries(keep)
		.sort(([, left], [, right]) => right - left)
		.map(([reason, files]) => `${reason} ${files}`);
	const kept = Object.values(keep).reduce((total, files) => total + files, 0);
	return `${remove} would go, ${kept} stay${reasons.length ? ` (${reasons.join(', ')})` : ''}`;
}

/** Totals and reasons only: no IDs, senders, file names or message text. */
function seatText(name: string, { mail, wake, problem }: SeatReport): string {
	return [
		name,
		`  mail: ${counted(mail)}`,
		`  wake records: ${counted(wake)}`,
		...(problem ? [`  incomplete: ${problem}`] : []),
	].join('\n');
}

function totalText(report: RetentionReport): string {
	const seats = Object.values(report.seats);
	const total = (family: 'mail' | 'wake'): number =>
		seats.reduce((sum, seat) => sum + seat[family].remove, 0);
	return [
		`All teammates: ${total('mail')} messages and ${total('wake')} wake records would go.`,
		`Protected list: ${report.protectedList}. Nothing was changed.`,
	].join('\n');
}

/** Route before store initialization, so counting never rewrites startup instructions. */
export async function retentionRouted(args: string[]): Promise<boolean> {
	if (args[0] !== '--retention') return false;
	operatorOnly();
	const [, action, option, value] = args;
	if (action === 'count' && args.length === 2) {
		console.log(
			'Counting handled mail and finished wake records older than 7 days. This changes nothing.\nA large store takes many minutes. Each teammate appears as soon as they are counted.',
		);
		const report = await runRetention(
			'count',
			{ stopped: () => false, pauseMs: 0 },
			Date.now(),
			(name, seat) => {
				console.log(seatText(name, seat));
			},
		);
		if (report) console.log(totalText(report));
	} else if (
		action === 'release' &&
		option === '--protected-list' &&
		(value === 'required' || value === 'none') &&
		args.length === 4
	) {
		await releaseRetention(value);
		console.log(
			'Released. Each Team Window start now deletes handled mail and finished wake records older than 7 days. Turn it off with summon --retention stop. Deleted mail cannot be brought back.',
		);
	} else if (action === 'stop' && args.length === 2) {
		await stopRetention();
		console.log(
			'Stopped. A clean-up that is running ends within a few seconds, and later Team Window starts delete nothing.',
		);
	} else throw new Error(USAGE);
	return true;
}
