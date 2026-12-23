import { randomUUID } from 'node:crypto';
import { z } from 'zod';

import { readActivity, withActiveSeatWrite, withSeatActivityLock } from './agent-activity.ts';
import { inspectHeadDown } from './head-down-model.ts';
import { interruptedHooks } from './interrupted-hooks.ts';
import { atomicWrite, locked, optionalText } from './mail-files.ts';
import { currentAgent, operatorOnly } from './mail-identity.ts';
import { processAlive } from './process-owner.ts';
import { assertSlotSteward, withSlotGrantQueue } from './slot-grant-queue.ts';
import { currentSlotRequest, slotGrantTiming, wyrdSlot } from './slot-grant.ts';
import { slotLeaseSettled, slotLeaseStatus, withSlotLeaseLock } from './slot-lease.ts';
import { slugFor } from './store.ts';
import { teamWindowRuntime } from './team-startup.ts';

const timestamp = z.number().int().nonnegative();
const drainRecord = z.strictObject({
	id: z.uuid(),
	requestedAt: timestamp,
	acknowledgedAt: timestamp.optional(),
});
const quietRecord = z.strictObject({
	id: z.uuid(),
	seat: z.string().min(1),
	nonce: z.string().min(1),
	slot: wyrdSlot,
	run: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/),
	requestedAt: timestamp,
	grantedAt: timestamp,
	start: z.strictObject({ lease: z.uuid(), at: timestamp }).optional(),
});
const boundaryRecord = z.strictObject({
	kind: z.enum(['schedule', 'hook']),
	seat: z.string().min(1),
	nonce: z.string().min(1).optional(),
	at: timestamp,
	workId: z.string().min(1).optional(),
	reason: z.enum(['team-drain', 'quiet-window', 'unverified']),
	windowId: z.uuid().optional(),
});
const inFlightRecord = z.strictObject({
	id: z.uuid(),
	kind: z.enum(['schedule', 'hook']),
	seat: z.string().min(1),
	nonce: z.string().min(1).optional(),
	workId: z.string().min(1).optional(),
	pid: z.number().int().positive(),
	beganAt: timestamp,
	quiet: z.uuid().optional(),
});
const stateSchema = z.strictObject({
	version: z.literal(1),
	drain: drainRecord.optional(),
	quiet: quietRecord.optional(),
	waiting: z.array(boundaryRecord).max(128),
	inFlight: z.array(inFlightRecord).default([]),
	drains: z.array(drainRecord).max(128).default([]),
	quietWindows: z.array(quietRecord).max(128).default([]),
	overlaps: z
		.array(
			z.strictObject({
				window: z.uuid(),
				work: z.uuid(),
				firstObservedAt: timestamp,
				lastObservedAt: timestamp,
			}),
		)
		.max(128)
		.default([]),
});
type AdmissionState = z.infer<typeof stateSchema>;
export type WorkBoundary = Pick<
	z.infer<typeof boundaryRecord>,
	'kind' | 'seat' | 'nonce' | 'workId'
> & {
	hookPid?: number;
	leaseId?: string;
};
type QuietWindow = z.infer<typeof quietRecord>;
type DrainStatus = z.infer<typeof drainRecord> & {
	cleared?: boolean;
	requestToAcknowledgementMs?: number;
};
export type WorkAdmissionBlock = Pick<z.infer<typeof boundaryRecord>, 'reason' | 'windowId'>;
export function workAdmissionMessage(block: WorkAdmissionBlock): string {
	if (block.reason === 'unverified')
		return `Cannot verify Summon work admission${block.windowId ? ` for window ${block.windowId}` : ''}. Inspect summon --admission status.`;
	const window = block.reason === 'team-drain' ? 'team drain' : 'quiet window';
	return `Waiting for Summon ${window} ${block.windowId}. Inspect summon --admission status.`;
}

const admissionPath = () => teamWindowRuntime('work-admission.json');
const enabledPath = () => teamWindowRuntime('work-admission-enabled');
async function readAdmission(): Promise<AdmissionState> {
	const raw = await optionalText(admissionPath());
	if (raw !== undefined) return stateSchema.parse(JSON.parse(raw) as unknown);
	if ((await optionalText(enabledPath())) !== undefined)
		throw new Error('The selected team is missing its work-admission state.');
	return { version: 1, waiting: [], inFlight: [], overlaps: [], drains: [], quietWindows: [] };
}

function saveAdmission(state: AdmissionState): Promise<void> {
	return atomicWrite(admissionPath(), JSON.stringify(stateSchema.parse(state)));
}

/** Work still in flight. A hook whose shell is gone counts until the checks it started exit. */
async function stillInFlight(state: AdmissionState) {
	const alive = new Set(
		state.inFlight.filter(({ pid }) => processAlive(pid)).map(({ id }) => id),
	);
	const interrupted = await interruptedHooks(
		state.inFlight.filter(({ id, kind }) => kind === 'hook' && !alive.has(id)),
	);
	return {
		entries: state.inFlight.filter(({ id }) => alive.has(id) || interrupted.has(id)),
		unverified: new Set(
			[...interrupted].filter(([, seen]) => seen === 'unverified').map(([id]) => id),
		),
	};
}

export async function workAdmissionStatus() {
	const state = await readAdmission();
	const { entries } = await stillInFlight(state);
	return {
		...state,
		inFlight: entries,
		drainTimings: [...state.drains, ...(state.drain ? [state.drain] : [])].map((entry) => ({
			id: entry.id,
			requestToAcknowledgementMs:
				entry.acknowledgedAt === undefined
					? null
					: entry.acknowledgedAt - entry.requestedAt,
		})),
		quietTimings: [...state.quietWindows, ...(state.quiet ? [state.quiet] : [])].map(
			(entry) => ({
				id: entry.id,
				requestToGrantMs: entry.grantedAt - entry.requestedAt,
				grantToStartMs: entry.start ? entry.start.at - entry.grantedAt : null,
			}),
		),
		overlaps: state.overlaps.map((entry) => ({
			...entry,
			observedOverlapMs: entry.lastObservedAt - entry.firstObservedAt,
		})),
	};
}

/** A sample counts only while the recorded process, or a check it left behind, is observable. */
async function observeOverlap(state: AdmissionState): Promise<Set<string>> {
	const { entries, unverified } = await stillInFlight(state);
	state.inFlight = entries;
	const window = state.drain?.id ?? state.quiet?.id;
	if (!window) return unverified;
	const at = Date.now();
	for (const entry of state.inFlight) {
		if (entry.quiet === window || unverified.has(entry.id)) continue;
		const previous = state.overlaps.find(
			(item) => item.window === window && item.work === entry.id,
		);
		if (previous) previous.lastObservedAt = at;
		else
			state.overlaps.push({
				window,
				work: entry.id,
				firstObservedAt: at,
				lastObservedAt: at,
			});
	}
	state.overlaps = state.overlaps.slice(-128);
	return unverified;
}

function inFlightError(state: AdmissionState, unverified: Set<string>): Error {
	return new Error(
		state.inFlight.every(({ id }) => unverified.has(id))
			? "Cannot verify that an ended hook's checks have exited. Try again."
			: 'Wait for in-flight work to reach its next boundary.',
	);
}

async function quietManager(): Promise<void> {
	if (process.env.SUMMON_AGENT) await assertSlotSteward();
}

function changeQuietAdmission<T>(mutate: () => Promise<T>): Promise<T> {
	// Queue, seat activity, lease inventory, admission. Lease writers use the same order.
	return withSlotGrantQueue(() =>
		withActiveSeatWrite(() =>
			withSlotLeaseLock(() => locked(`${admissionPath()}.lock`, mutate)),
		),
	);
}

async function currentQuietHeadDown(seat: string, id?: string): Promise<boolean> {
	const current = await inspectHeadDown(seat);
	return current?.phase === 'active' && !current.overdue && current.id === id;
}

/** Mark an existing current grant as quiet before its owning launch can begin work. */
export async function beginQuietWindow(seat: string, id: string, run: string) {
	return changeQuietAdmission(async () => {
		await quietManager();
		const state = await readAdmission();
		if (state.quiet) throw new Error('A quiet window is already recorded for this team.');
		const name = slugFor(seat);
		const request = await currentSlotRequest(name);
		if (request?.id !== id || !request.grant || request.grant.state === 'withdrawn')
			throw new Error('Quiet admission requires the exact current slot grant.');
		if (!(await currentQuietHeadDown(name, request.grant.headDownId)))
			throw new Error('The grant does not have current approved head-down.');
		const timing = await slotGrantTiming(request);
		if (timing?.grantedAt === undefined)
			throw new Error(
				'Request a fresh slot grant with durable timing before declaring quiet.',
			);
		const slot = request.grant.slot;
		if ((await slotLeaseStatus()).some((row) => row.slot === slot && row.lease))
			throw new Error('Declare quiet before the workload acquires this slot.');
		const quiet = quietRecord.parse({
			id,
			seat: name,
			nonce: request.nonce,
			slot,
			run,
			requestedAt: timing.requestedAt,
			grantedAt: timing.grantedAt,
		});
		state.quiet = quiet;
		await observeOverlap(state);
		await atomicWrite(enabledPath(), '1\n');
		await saveAdmission(state);
		return { ...quiet, requestToGrantMs: quiet.grantedAt - quiet.requestedAt };
	});
}

async function currentQuietGrant(window: QuietWindow): Promise<boolean> {
	const request = await currentSlotRequest(window.seat, window.nonce);
	return (
		request?.id === window.id &&
		request.grant?.slot === window.slot &&
		request.grant.state !== 'withdrawn' &&
		(await currentQuietHeadDown(window.seat, request.grant.headDownId))
	);
}

export async function startQuietWindow(id: string, leaseId: string) {
	const seat = currentAgent();
	return changeQuietAdmission(async () => {
		const state = await readAdmission();
		const quiet = state.quiet;
		if (quiet?.id !== id || quiet.seat !== seat || quiet.nonce !== process.env.SUMMON_NONCE)
			throw new Error('Only the owning launch may start this quiet window.');
		if (state.drain) throw new Error('Clear the team drain before starting quiet work.');
		if (!(await currentQuietGrant(quiet))) throw new Error('The quiet-window grant changed.');
		const lease = (await slotLeaseStatus()).find((row) => row.slot === quiet.slot)?.lease;
		if (
			lease?.id !== leaseId ||
			lease.run !== quiet.run ||
			lease.owner.seat !== quiet.seat ||
			lease.owner.nonce !== quiet.nonce
		)
			throw new Error('The exact quiet-window workload lease is required.');
		if (quiet.start && quiet.start.lease !== leaseId)
			throw new Error('A different lease has already started this quiet window.');
		const unverified = await observeOverlap(state);
		if (state.inFlight.length && !quiet.start) {
			await saveAdmission(state);
			throw inFlightError(state, unverified);
		}
		quiet.start ??= { lease: leaseId, at: Date.now() };
		await saveAdmission(state);
		return { ...quiet, grantToStartMs: quiet.start.at - quiet.grantedAt };
	});
}

export async function clearQuietWindow(id: string) {
	return changeQuietAdmission(async () => {
		await quietManager();
		const state = await readAdmission();
		const quiet = state.quiet;
		if (quiet?.id !== id) throw new Error('No matching quiet window.');
		const slot = (await slotLeaseStatus()).find((row) => row.slot === quiet.slot);
		if (slot?.lease) throw new Error('Settle the held slot lease before clearing quiet.');
		if (quiet.start && !(await slotLeaseSettled(quiet.slot, quiet.start.lease)))
			throw new Error('The quiet lease exit is not verified.');
		await observeOverlap(state);
		delete state.quiet;
		state.quietWindows = [...state.quietWindows, quiet].slice(-128);
		state.waiting = state.waiting.filter((entry) => entry.windowId !== id);
		await saveAdmission(state);
		return { ...quiet, clearedAt: Date.now() };
	});
}

export async function changeTeamDrain(
	action: 'begin' | 'ack' | 'clear',
	id?: string,
): Promise<DrainStatus> {
	operatorOnly();
	return locked(`${admissionPath()}.lock`, async () => {
		const state = await readAdmission();
		if (action === 'begin') {
			if (state.drain) return state.drain;
			const drain = { id: randomUUID(), requestedAt: Date.now() };
			state.drain = drain;
			await observeOverlap(state);
			await atomicWrite(enabledPath(), '1\n');
			await saveAdmission(state);
			return drain;
		}
		const drain = state.drain;
		if (!drain || drain.id !== id) throw new Error('No matching active team drain.');
		const unverified = await observeOverlap(state);
		if (action === 'ack') {
			if (state.inFlight.length) {
				await saveAdmission(state);
				throw inFlightError(state, unverified);
			}
			drain.acknowledgedAt ??= Date.now();
		} else {
			delete state.drain;
			state.drains = [...state.drains, drain].slice(-128);
			state.waiting = state.waiting.filter((entry) => entry.windowId !== id);
		}
		await saveAdmission(state);
		return {
			...drain,
			...(drain.acknowledgedAt === undefined
				? {}
				: { requestToAcknowledgementMs: drain.acknowledgedAt - drain.requestedAt }),
			cleared: action === 'clear',
		};
	});
}

/** The scheduler holds the decision through its durable claim. */
export async function admitWork<T>(
	boundary: WorkBoundary,
	finish: (block?: WorkAdmissionBlock, running?: string) => Promise<T>,
): Promise<T> {
	const check = () =>
		locked(`${admissionPath()}.lock`, async () => {
			const state = await readAdmission().catch(() => undefined);
			if (!state) return finish({ reason: 'unverified' });
			const { hookPid, leaseId, ...identity } = boundary;
			const activity = await readActivity(boundary.seat).catch(() => undefined);
			const currentLaunch = !!boundary.nonce && activity?.nonce === boundary.nonce;
			if (hookPid && !state.drain && !state.quiet && !currentLaunch) return finish();
			let block: WorkAdmissionBlock | undefined;
			let ownQuiet: string | undefined;
			if (state.drain) block = { reason: 'team-drain', windowId: state.drain.id };
			else if (state.quiet) {
				const quiet = state.quiet;
				const current = await currentQuietGrant(quiet).catch(() => false);
				const verified = current && currentLaunch;
				if (
					verified &&
					leaseId &&
					quiet.start?.lease === leaseId &&
					quiet.seat === boundary.seat &&
					quiet.nonce === boundary.nonce &&
					(await slotLeaseStatus().catch(() => [])).some(
						({ lease }) => lease?.id === leaseId && lease.run === quiet.run,
					)
				)
					ownQuiet = quiet.id;
				else
					block = {
						reason: verified ? 'quiet-window' : 'unverified',
						windowId: quiet.id,
					};
			}
			const matches = (row: (typeof state.waiting)[number]) =>
				row.kind === identity.kind &&
				row.seat === identity.seat &&
				row.nonce === identity.nonce &&
				row.workId === identity.workId;
			const previous = state.waiting.find(matches);
			if (previous?.windowId !== block?.windowId || previous?.reason !== block?.reason) {
				state.waiting = state.waiting.filter((row) => !matches(row));
				if (block) state.waiting.push({ ...identity, ...block, at: Date.now() });
				state.waiting = state.waiting.slice(-128);
				await saveAdmission(state);
			}
			if (block) return finish(block);
			await observeOverlap(state);
			const running = randomUUID();
			state.inFlight.push({
				...identity,
				id: running,
				beganAt: Date.now(),
				pid: hookPid ?? process.pid,
				quiet: ownQuiet,
			});
			await saveAdmission(state);
			try {
				return await finish(undefined, running);
			} catch (error: unknown) {
				state.inFlight = state.inFlight.filter(({ id }) => id !== running);
				await saveAdmission(state);
				throw error;
			}
		});
	return withSlotGrantQueue(() =>
		boundary.kind === 'hook'
			? withSeatActivityLock(boundary.seat, () => withSlotLeaseLock(check))
			: withSlotLeaseLock(check),
	);
}

export async function finishAdmittedWork(id: string): Promise<void> {
	await locked(`${admissionPath()}.lock`, async () => {
		const state = await readAdmission();
		await observeOverlap(state);
		state.inFlight = state.inFlight.filter((entry) => entry.id !== id);
		await saveAdmission(state);
	});
}
