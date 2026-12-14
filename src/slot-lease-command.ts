import { wyrdSlot } from './slot-grant.ts';
import { acquireSlotLease, settleSlotLease, slotLeaseStatus } from './slot-lease.ts';

export async function slotLeaseCommand(args: string[]): Promise<void> {
	const [action, slot, id, detail] = args;
	if (action === 'status' && args.length === 1) {
		console.log(JSON.stringify(await slotLeaseStatus()));
		return;
	}
	if (args.length === 4 && slot && id && detail) {
		if (action === 'acquire') {
			console.log(JSON.stringify(await acquireSlotLease(wyrdSlot.parse(slot), id, detail)));
			return;
		}
		if (action === 'release' || action === 'override') {
			console.log(
				JSON.stringify(
					await settleSlotLease(wyrdSlot.parse(slot), id, detail, action === 'override'),
				),
			);
			return;
		}
	}
	throw new Error(
		'Usage: --slot status | acquire <A|B|C> <run-id> <source-pin> | release|override <A|B|C> <lease-id> <settlement-evidence>',
	);
}
