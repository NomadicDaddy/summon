import type { Socket } from 'node:net';

import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:net';
import { extname, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { z } from 'zod';

import type { wyrdSlot } from './slot-grant.ts';

import { requireExecutable } from './executable.ts';
import { applicationRoot } from './runtime-paths.ts';
import { exitProofSchema, processIdentity, startedRun } from './slot-exit-proof.ts';
import {
	completeSlotSupervisor,
	recordSlotStartupAbort,
	recordSlotSupervisorMembers,
	recordSlotSupervisorRoot,
	reserveSlotSupervisor,
} from './slot-lease.ts';
import { scrubSummonEnvironment } from './unowned-command.ts';

const helper = resolve(applicationRoot, 'scripts/slot-exit-supervisor.ps1');
const startupMessage = z.discriminatedUnion('kind', [
	z.strictObject({ kind: z.literal('started'), started: startedRun }),
	z.strictObject({ kind: z.literal('aborted') }),
]);
const runningMessage = z.discriminatedUnion('kind', [
	z.strictObject({ kind: z.literal('observed'), members: z.array(processIdentity) }),
	z.strictObject({ kind: z.literal('proof'), proof: exitProofSchema }),
]);

function duringStartup<T>(read: Promise<T>, message: string): Promise<T> {
	const deadline = Promise.withResolvers<never>();
	const timer = setTimeout(() => deadline.reject(new Error(message)), 30_000);
	return Promise.race([read, deadline.promise]).finally(() => clearTimeout(timer));
}

export async function runSupervisedSlot(
	slot: z.infer<typeof wyrdSlot>,
	leaseId: string,
	command: string[],
): Promise<number> {
	if (process.platform !== 'win32') throw new Error('Supervised slot runs require Windows.');
	const [name, ...args] = command;
	if (!name || command.some((argument) => argument.includes('\0')))
		throw new Error('Supply a local executable and arguments without NUL characters.');
	const env = scrubSummonEnvironment(process.env);
	const executable = requireExecutable(name, env);
	if (extname(executable).toLowerCase() !== '.exe')
		throw new Error('Supervised slot runs require a local Windows .exe.');
	const shell = requireExecutable('pwsh', env);
	const attemptId = await reserveSlotSupervisor(slot, leaseId);
	const key = randomBytes(32).toString('hex');
	const path = `\\\\.\\pipe\\summon-slot-${attemptId}`;
	const server = createServer();
	let socket: Socket | undefined;
	let child: ReturnType<typeof Bun.spawn> | undefined;
	let commandSent = false;
	const launchState = { resumeMayHaveBeenSent: false };
	try {
		const connected = Promise.withResolvers<Socket>();
		server.once('connection', (connection) => {
			socket = connection;
			server.close();
			connected.resolve(connection);
		});
		await new Promise<void>((resolve, reject) => {
			server.once('error', reject);
			server.listen(path, resolve);
		});
		child = Bun.spawn(
			[shell, '-NoLogo', '-NoProfile', '-File', helper, '-Attempt', attemptId],
			{
				cwd: process.cwd(),
				env: { ...env, SUMMON_SLOT_PIPE_KEY: key },
				stdin: 'inherit',
				stdout: 'inherit',
				stderr: 'inherit',
				windowsHide: true,
			},
		);
		const connection = await duringStartup(
			Promise.race([
				connected.promise,
				child.exited.then(() => {
					throw new Error('Slot supervisor exited before connecting.');
				}),
			]),
			'Slot supervisor did not connect.',
		);
		const reader = createInterface({ input: connection, crlfDelay: Infinity });
		const messages = reader[Symbol.asyncIterator]();
		const readMessage = async (): Promise<unknown> => {
			const message = await messages.next();
			if (message.done) throw new Error('Slot supervisor closed its control channel early.');
			return JSON.parse(message.value);
		};
		const authentication = await duringStartup(
			readMessage(),
			'Slot supervisor authentication timed out.',
		);
		if (
			typeof authentication !== 'string' ||
			!/^[0-9a-f]{64}$/.test(authentication) ||
			!timingSafeEqual(Buffer.from(key), Buffer.from(authentication))
		)
			throw new Error('Slot supervisor did not authenticate its control channel.');
		commandSent = true;
		connection.write(
			`${JSON.stringify({ executable, arguments: args, cwd: process.cwd() })}\n`,
		);
		const startup = startupMessage.parse(
			await duringStartup(
				readMessage(),
				'Slot supervisor did not report its root before the startup deadline.',
			),
		);
		if (startup.kind === 'aborted') {
			if (
				(await duringStartup(child.exited, 'The aborted slot supervisor did not exit.')) !==
				0
			)
				throw new Error('Slot supervisor exit did not confirm its startup abort.');
			await recordSlotStartupAbort(
				slot,
				leaseId,
				attemptId,
				'The supervisor verified cleanup before resuming a workload.',
			);
			throw new Error(
				'Slot startup was aborted before resume. The owning launch may release the lease.',
			);
		}
		const { started } = startup;
		if (started.supervisor.pid !== child.pid || started.runner.pid !== process.pid)
			throw new Error('Slot supervisor did not name itself and this program.');
		await recordSlotSupervisorRoot(slot, leaseId, attemptId, started, () => {
			launchState.resumeMayHaveBeenSent = true;
			return new Promise<void>((resolve, reject) =>
				connection.write('resume\n', (error) => (error ? reject(error) : resolve())),
			);
		});
		let resultMessage = runningMessage.parse(await readMessage());
		while (resultMessage.kind === 'observed') {
			await recordSlotSupervisorMembers(slot, leaseId, attemptId, resultMessage.members);
			resultMessage = runningMessage.parse(await readMessage());
		}
		if ((await child.exited) !== 0)
			throw new Error('Slot supervisor did not exit successfully.');
		const result = await completeSlotSupervisor(slot, leaseId, attemptId, resultMessage.proof);
		if ('problem' in result) throw new Error(result.problem);
		console.error(result.settlement.evidence);
		return result.exitCode;
	} catch (error: unknown) {
		if (!commandSent)
			await recordSlotStartupAbort(
				slot,
				leaseId,
				attemptId,
				'The workload command was not submitted.',
			);
		throw error;
	} finally {
		socket?.destroy();
		if (server.listening) server.close();
		if (!launchState.resumeMayHaveBeenSent && child?.exitCode === null) child.kill();
	}
}
