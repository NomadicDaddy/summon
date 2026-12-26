import type { Settlement, Slot } from './slot-lease-model.ts';

import { atomicWrite } from './mail-files.ts';
import { processAlive } from './process-owner.ts';
import { endedRunEvidence, runningProcesses } from './slot-ended-run.ts';
import { wyrdSlot } from './slot-grant.ts';
import { leasePath, readSlotLeases, settledLease, withSlotLeaseLock } from './slot-lease.ts';
import { readRunMembers, removeRunMembers } from './slot-run-members.ts';

/**
 * Frees each slot whose supervised run has provably ended without anyone left to report it, for
 * example because the terminal was closed or the computer restarted. Asking Windows takes about a
 * second, so by default it happens only when the numbers of the supervisor and its caller are free.
 * `reused` asks in any case: after a restart, other programs can have those numbers.
 */
export async function freeEndedRuns({ reused = false } = {}): Promise<Slot[]> {
	if (process.platform !== 'win32') return [];
	const { slots } = await readSlotLeases();
	const ended: { slot: Slot; id: string; evidence: string; started: boolean }[] = [];
	let running: ReturnType<typeof runningProcesses> | undefined;
	for (const slot of wyrdSlot.options) {
		const active = slots[slot]?.active;
		if (!active?.supervision) continue;
		const { root, supervisor, runner } = active.supervision;
		if (root) {
			if (!supervisor || !runner) continue;
			if (!reused && (processAlive(supervisor.pid) || processAlive(runner.pid))) continue;
		}
		const evidence = endedRunEvidence(
			active.supervision,
			root ? await readRunMembers(active.id, true) : [],
			root ? await (running ??= runningProcesses()) : new Map(),
		);
		if (evidence) ended.push({ slot, id: active.id, evidence, started: !!root });
	}
	const freed: Slot[] = [];
	for (const { slot, id, evidence, started } of ended)
		if (await settleEndedRun(slot, id, evidence, started)) freed.push(slot);
	return freed;
}

async function settleEndedRun(
	slot: Slot,
	id: string,
	evidence: string,
	started: boolean,
): Promise<boolean> {
	return withSlotLeaseLock(async () => {
		const state = await readSlotLeases();
		const record = state.slots[slot];
		const active = record?.active;
		if (!record || active?.id !== id || !active.supervision) return false;
		// A start that came through at the last moment wins.
		if (active.supervision.root && !started) return false;
		const members = await readRunMembers(id, true);
		if (members.length) active.supervision.observed = members;
		const settlement: Settlement = {
			lease: settledLease(active, true),
			actor: { kind: 'summon' },
			evidence,
			settledAt: new Date().toISOString(),
		};
		state.slots[slot] = { settlements: [...record.settlements, settlement] };
		await atomicWrite(leasePath(), JSON.stringify(state));
		await removeRunMembers(id);
		return true;
	});
}
