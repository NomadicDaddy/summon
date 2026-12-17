import { currentAgent } from '../src/mail-identity.ts';
import { admitWork, workAdmissionMessage } from '../src/work-admission.ts';

try {
	if (!process.env.SUMMON_HOME) throw new Error('Cannot verify the selected Summon team.');
	const leaseId = process.env.SUMMON_WORK_LEASE;
	const boundary = {
		kind: 'hook' as const,
		seat: currentAgent(),
		nonce: process.env.SUMMON_NONCE,
		hookPid: Number(process.argv[2]),
		...(leaseId === undefined ? {} : { leaseId }),
	};
	if (!Number.isSafeInteger(boundary.hookPid) || boundary.hookPid <= 0)
		throw new Error('Cannot verify the Summon-managed Git hook process.');
	await admitWork(boundary, (block) => {
		if (block) throw new Error(workAdmissionMessage(block));
		return Promise.resolve();
	});
} catch (error: unknown) {
	console.error(error instanceof Error ? error.message : 'Cannot verify Summon work admission.');
	process.exitCode = 1;
}
