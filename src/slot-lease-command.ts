import { wyrdSlot } from './slot-grant.ts';
import { runSupervisedSlot } from './slot-lease-run.ts';
import { acquireSlotLease, settleSlotLease, slotLeaseStatus } from './slot-lease.ts';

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
	if (action === 'status' && args.length === 1) {
		printLease(await slotLeaseStatus());
		return;
	}
	if (args.length === 4 && slot && id && detail) {
		if (action === 'acquire') {
			printLease(await acquireSlotLease(wyrdSlot.parse(slot), id, detail));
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
		'Usage: --slot status | acquire <A|B|C> <run-id> <source-pin> | run <A|B|C> <lease-id> --local-process-tree -- <executable> [args...] | release|override <A|B|C> <lease-id> <settlement-evidence>',
	);
}
