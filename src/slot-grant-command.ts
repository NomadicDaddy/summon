import { withActiveSeatWrite } from './agent-activity.ts';
import { currentAgent, messageId } from './mail-identity.ts';
import { currentSlotRequest, decideSlotGrant, requestSlot, wyrdSlot } from './slot-grant.ts';

export async function slotGrantCommand(args: string[]): Promise<void> {
	const [action, target, id, slot] = args;
	if (action === 'request' && target && args.length === 2) {
		console.log(JSON.stringify(await requestSlot(target)));
		return;
	}
	if (action === 'status' && args.length === 1) {
		const name = currentAgent();
		const nonce = process.env.SUMMON_NONCE;
		await withActiveSeatWrite(async () => {
			console.log(JSON.stringify((await currentSlotRequest(name, nonce)) ?? null));
		});
		return;
	}
	if (target && id && action === 'issue' && args.length === 4) {
		console.log(
			JSON.stringify(await decideSlotGrant(target, messageId(id), wyrdSlot.parse(slot))),
		);
		return;
	}
	if (target && id && action === 'withdraw' && args.length === 3) {
		console.log(JSON.stringify(await decideSlotGrant(target, messageId(id))));
		return;
	}
	throw new Error(
		'Usage: --slot-grant request <work> | status | issue <name> <request-id> <A|B|C> | withdraw <name> <request-id>',
	);
}
