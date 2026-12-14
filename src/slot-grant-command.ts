import { withActiveSeatWrite } from './agent-activity.ts';
import { currentAgent, messageId } from './mail-identity.ts';
import { setSlotGrantOrder } from './slot-grant-queue.ts';
import {
	activeSlotHeadDown,
	currentSlotRequest,
	decideSlotGrant,
	requestSlot,
	slotGrantQueue,
	wyrdSlot,
} from './slot-grant.ts';

export async function slotGrantCommand(args: string[]): Promise<void> {
	const [action, target, id, slot, flag, reason] = args;
	if (
		action === 'request' &&
		target &&
		(args.length === 2 || (args.length === 4 && id === '--card' && slot))
	) {
		console.log(JSON.stringify(await requestSlot(target, slot && messageId(slot))));
		return;
	}
	if (action === 'queue' && args.length === 1) {
		console.log(JSON.stringify(await slotGrantQueue()));
		return;
	}
	if (action === 'order' && target && args.length === 2) {
		console.log(JSON.stringify(await setSlotGrantOrder(JSON.parse(target) as unknown)));
		return;
	}
	if (action === 'status' && args.length === 1) {
		const name = currentAgent();
		const nonce = process.env.SUMMON_NONCE;
		await withActiveSeatWrite(async () => {
			const request = await currentSlotRequest(name, nonce);
			const current =
				request?.grant?.state !== 'withdrawn' &&
				request?.headDownId !== undefined &&
				request.headDownId === (await activeSlotHeadDown(name));
			console.log(
				JSON.stringify(
					request?.cardId && request.grant
						? {
								...request,
								current,
								startRequires: current
									? `Acquire slot ${request.grant.slot} for the run and pin before START or heavy work.`
									: 'This grant is no longer current. Stay stopped and check with Steward.',
							}
						: (request ?? null),
				),
			);
		});
		return;
	}
	if (
		target &&
		id &&
		action === 'issue' &&
		(args.length === 4 || (args.length === 6 && flag === '--override' && reason))
	) {
		console.log(
			JSON.stringify(
				await decideSlotGrant(target, messageId(id), wyrdSlot.parse(slot), reason),
			),
		);
		return;
	}
	if (target && id && action === 'withdraw' && args.length === 3) {
		console.log(JSON.stringify(await decideSlotGrant(target, messageId(id))));
		return;
	}
	throw new Error(
		'Usage: --slot-grant request <work> [--card <card-id>] | status | queue | order <json> | issue <name> <request-id> <A|B|C> [--override <reason>] | withdraw <name> <request-id>',
	);
}
