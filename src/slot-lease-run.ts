import type { Socket } from 'node:net';
import type { z } from 'zod';

import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:net';
import { extname } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

import type { wyrdSlot } from './slot-grant.ts';

import { requireExecutable } from './executable.ts';
import {
	completeSlotSupervisor,
	recordSlotSupervisorRoot,
	reserveSlotSupervisor,
} from './slot-lease.ts';
import { scrubSummonEnvironment } from './unowned-command.ts';

const helper = fileURLToPath(new URL('../scripts/slot-exit-supervisor.ps1', import.meta.url));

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
		const timer = setTimeout(
			() => connected.reject(new Error('Slot supervisor did not connect.')),
			30_000,
		);
		const connection = await Promise.race([
			connected.promise,
			child.exited.then(() => {
				throw new Error('Slot supervisor exited before connecting.');
			}),
		]).finally(() => clearTimeout(timer));
		const reader = createInterface({ input: connection, crlfDelay: Infinity });
		connection.setTimeout(30_000, () =>
			connection.destroy(new Error('Slot supervisor authentication timed out.')),
		);
		const messages = reader[Symbol.asyncIterator]();
		const readMessage = async (): Promise<unknown> => {
			const message = await messages.next();
			if (message.done) throw new Error('Slot supervisor closed its control channel early.');
			return JSON.parse(message.value);
		};
		const authentication = await readMessage();
		if (
			typeof authentication !== 'string' ||
			!/^[0-9a-f]{64}$/.test(authentication) ||
			!timingSafeEqual(Buffer.from(key), Buffer.from(authentication))
		)
			throw new Error('Slot supervisor did not authenticate its control channel.');
		connection.setTimeout(0);
		connection.write(
			`${JSON.stringify({ executable, arguments: args, cwd: process.cwd() })}\n`,
		);
		commandSent = true;
		await recordSlotSupervisorRoot(
			slot,
			leaseId,
			attemptId,
			child.pid,
			await readMessage(),
			() =>
				new Promise<void>((resolve, reject) =>
					connection.write('resume\n', (error) => (error ? reject(error) : resolve())),
				),
		);
		const proof = await readMessage();
		if ((await child.exited) !== 0)
			throw new Error('Slot supervisor did not exit successfully.');
		const result = await completeSlotSupervisor(slot, leaseId, attemptId, proof);
		if ('problem' in result) throw new Error(result.problem);
		console.error(result.settlement.evidence);
		return result.exitCode;
	} finally {
		socket?.destroy();
		if (server.listening) server.close();
		if (!commandSent && child?.exitCode === null) child.kill();
	}
}
