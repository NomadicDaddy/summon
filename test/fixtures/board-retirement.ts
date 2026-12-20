import { expect } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import type { BoardChange, BoardItem } from '../../src/board-model.ts';

import { boardSnapshotSchema } from '../../src/board-model.ts';
import { mailHarness } from './mail-harness.ts';

const at = '2026-10-18T17:00:00.000Z';
const actor = { kind: 'operator', id: 'operator' } as const;
export const card = (index: number): BoardItem => ({
	id: `00000000-0000-4000-8000-${index.toString(16).padStart(12, '0')}`,
	owner: 'alpha',
	partner: '',
	project: 'summon',
	revision: 1,
	archived: true,
	state: 'done',
	blockedOn: null,
	createdAt: at,
	updatedAt: at,
	title: `Completed task ${index}`,
	evidence: ['Checked'],
	description: '',
	comments: [{ actor, at, revision: 1, body: 'Preserve this comment.' }],
});
export const historyFor = (item: BoardItem): BoardChange => ({
	actor,
	at,
	itemId: item.id,
	before: null,
	after: boardSnapshotSchema.strip().parse(item),
});

export async function retirementFixture() {
	const h = await mailHarness();
	const board = join(h.records, 'board');
	const backup = join(h.root, 'backup');
	const capability = join(board, 'capability', 'window');
	await mkdir(capability, { recursive: true });
	await mkdir(backup);
	const window = join(h.records, 'runtime', 'team-window');
	await mkdir(window, { recursive: true });
	await writeFile(join(window, 'started-at.txt'), at);
	return {
		...h,
		board,
		backup,
		async report(pid = 4242) {
			await writeFile(
				join(capability, 'current.json'),
				JSON.stringify({
					startedAt: at,
					launchReceipt: 'fixture-launch.json',
					version: 2,
					pid,
				}),
			);
		},
		async command(args: string[], agent = '') {
			const env: NodeJS.ProcessEnv = {
				...process.env,
				SUMMON_HOME: h.records,
				SUMMON_AGENT: agent,
				SUMMON_NONCE: agent ? 'test-launch' : '',
			};
			delete env.SUMMON_TEAMS_HOME;
			const child = Bun.spawn({
				cmd: [process.execPath, join(import.meta.dir, 'board-retirement-cli.ts'), ...args],
				cwd: h.root,
				env,
				stdin: 'ignore',
				stdout: 'pipe',
				stderr: 'pipe',
				windowsHide: true,
			});
			const [out, error, code] = await Promise.all([
				new Response(child.stdout).text(),
				new Response(child.stderr).text(),
				child.exited,
			]);
			return { out, error, code };
		},
		async seed(items: BoardItem[], history: BoardChange[]) {
			const raw = JSON.stringify({ version: 1, revision: 7, items, history });
			await writeFile(join(board, 'state.json'), raw);
			await writeFile(join(backup, 'state.json'), raw);
			return raw;
		},
	};
}

type Fixture = Awaited<ReturnType<typeof retirementFixture>>;
export async function preview(h: Fixture, ...ids: string[]): Promise<string> {
	const result = await h.command(['--board', 'retire', 'preview', ...ids]);
	expect(result.code).toBe(0);
	const { plan } = JSON.parse(result.out) as { plan: string };
	expect(typeof plan).toBe('string');
	return plan;
}
