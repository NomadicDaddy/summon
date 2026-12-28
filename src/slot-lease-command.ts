import { freeEndedRuns } from './slot-free.ts';
import { wyrdSlot } from './slot-grant.ts';
import { runSupervisedSlot } from './slot-lease-run.ts';
import { acquireSlotLease, settleSlotLease, slotLeaseStatus } from './slot-lease.ts';
import { setSlotNext } from './slot-next.ts';

/** An active run can hold tens of thousands of process identities; print their counts. */
function printLease(value: unknown): void {
	console.log(
		JSON.stringify(value, (key, item: unknown) =>
			['observed', 'exited', 'unverified'].includes(key) && Array.isArray(item)
				? item.length
				: item,
		),
	);
}

/** A look that fails leaves the slots as they are and doesn't stop the command. */
async function tryToFree(reused: boolean): Promise<void> {
	await freeEndedRuns({ reused }).catch((error: unknown) =>
		console.error(
			`Ended runs could not be checked: ${error instanceof Error ? error.message : String(error)}`,
		),
	);
}

export async function slotLeaseCommand(args: string[]): Promise<void> {
	const [action, slot, id, detail] = args;
	if (
		action === 'run' &&
		slot &&
		id &&
		detail === '--local-process-tree' &&
		args[4] === '--' &&
		args[5]
	) {
		process.exitCode = await runSupervisedSlot(wyrdSlot.parse(slot), id, args.slice(5));
		return;
	}
	if (action === 'next' && slot) {
		printLease(await setSlotNext(slot, args.slice(2)));
		return;
	}
	if (action === 'status' && args.length === 1) {
		await tryToFree(false);
		printLease(await slotLeaseStatus());
		return;
	}
	if (args.length === 4 && slot && id && detail) {
		if (action === 'acquire') {
			const wanted = wyrdSlot.parse(slot);
			if ((await slotLeaseStatus()).some((row) => row.slot === wanted && row.lease))
				await tryToFree(true);
			printLease(await acquireSlotLease(wanted, id, detail));
			return;
		}
		if (action === 'release' || action === 'override') {
			printLease(
				await settleSlotLease(wyrdSlot.parse(slot), id, detail, action === 'override'),
			);
			return;
		}
	}
	throw new Error(
		'Usage: --slot status | next <A|B|C> [<name>...] | acquire <A|B|C> <run-id> <source-pin> | run <A|B|C> <lease-id> --local-process-tree -- <executable> [args...] | release|override <A|B|C> <lease-id> <settlement-evidence>',
	);
}
