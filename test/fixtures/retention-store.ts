import { mkdir, readdir, readFile, stat, unlink, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import type { WakeTarget } from '../../src/wake-part.ts';

import { initializeActivity } from '../../src/agent-activity.ts';
import { checkpointHash } from '../../src/checkpoint-package-model.ts';
import { runRetention } from '../../src/retention-run.ts';
import { normalized } from '../../src/wake-delivery-store.ts';
import { mailHarness } from './mail-harness.ts';

export const DAY = 86_400_000;
/** Files made now are this much older than the pass, because a change time can't be set. */
export const LATER = Date.now() + 8 * DAY;

export const id = (number: number): string =>
	`00000000-0000-4000-8000-${number.toString(16).padStart(12, '0')}`;

/** Two seats, alpha and beta, in a disposable store that this process also reads as operator. */
export async function retentionStore() {
	const harness = await mailHarness();
	const saved = { home: process.env.SUMMON_HOME, agent: process.env.SUMMON_AGENT };
	process.env.SUMMON_HOME = harness.records;
	delete process.env.SUMMON_AGENT;
	const at = (...parts: string[]): string => join(harness.records, ...parts);
	const box = (name: string, ...parts: string[]): string => at('mailboxes', name, ...parts);
	const put = async (path: string, text: string): Promise<void> => {
		await mkdir(join(path, '..'), { recursive: true });
		await writeFile(path, text);
	};
	const message = (key: string, extra = '', text = 'Fixture text'): string =>
		`From: beta\nTo: alpha\nSent: 2026-10-01T00:00:00.000Z\nID: ${key}\nKind: request\n${extra}\n${text}\n`;
	return {
		...harness,
		at,
		box,
		put,
		message,
		/** A message alpha has read and archived, with every record a real one leaves. */
		async handled(key: string, extra = ''): Promise<string> {
			await put(box('alpha', 'archive', `${key}.md`), message(key, extra));
			await put(box('alpha', 'delivery', `${key}.read`), '2026-10-02T00:00:00.000Z');
			await put(box('alpha', 'delivery', `${key}.confirmed`), id(0xfff));
			await put(box('alpha', 'delivery', `${key}.offset`), '10');
			const status = {
				id: key,
				to: 'alpha',
				published: true,
				readAt: '2026-10-02T00:00:00Z',
			};
			await put(box('beta', 'sent-status', `${key}.json`), JSON.stringify(status));
			return key;
		},
		/** A handled message in either mailbox, sent by the other seat, optionally answering one. */
		async handledBy(owner: 'alpha' | 'beta', key: string, answers?: string): Promise<void> {
			await put(box(owner, 'archive', `${key}.md`), this.sent(owner, key, answers));
			await put(box(owner, 'delivery', `${key}.read`), '2026-10-02T00:00:00.000Z');
		},
		sent(to: 'alpha' | 'beta', key: string, answers?: string): string {
			const from = to === 'alpha' ? 'beta' : 'alpha';
			const reply = answers ? `In-Reply-To: ${answers}\n` : '';
			return `From: ${from}\nTo: ${to}\nSent: 2026-10-01T00:00:00.000Z\nID: ${key}\nKind: request\n${reply}\nFixture text\n`;
		},
		/** A finished wake record for alpha whose target alpha has read. */
		async wake(
			target: WakeTarget,
			changes: Record<string, unknown> = {},
			nonce = 'old-launch',
		): Promise<string> {
			const key = checkpointHash(['alpha', nonce, normalized([target])]);
			const time = '2026-10-02T00:00:00.000Z';
			const record = {
				version: 1,
				id: key,
				owner: 'alpha',
				nonce,
				stage: 'notification delivery',
				targets: [target],
				state: 'provider-submitted',
				attempts: 1,
				retryAt: 0,
				createdAt: time,
				updatedAt: time,
				...changes,
			};
			await put(
				at('runtime', 'alpha', 'wake-deliveries', `${key}.json`),
				JSON.stringify(record),
			);
			return key;
		},
		release: (protectedList: 'none' | 'required' = 'none') =>
			put(
				at('settings', 'retention.json'),
				JSON.stringify({ version: 1, releasedAt: '2026-12-01T00:00:00Z', protectedList }),
			),
		async pass(mode: 'count' | 'delete' = 'delete', now = LATER, stopped = () => false) {
			const report = await runRetention(mode, { stopped, pauseMs: 0, recheckMs: 0 }, now);
			const seat = report?.seats.alpha;
			if (!seat) throw new Error('Alpha was not visited.');
			return seat;
		},
		/** Run one in-process step as a named seat. */
		async as<T>(name: string, step: () => Promise<T>): Promise<T> {
			process.env.SUMMON_AGENT = name;
			process.env.SUMMON_NONCE = 'test-launch';
			try {
				return await step();
			} finally {
				delete process.env.SUMMON_AGENT;
				delete process.env.SUMMON_NONCE;
			}
		},
		names: (...parts: string[]): Promise<string[]> =>
			readdir(at(...parts)).then(
				(entries) => entries.sort(),
				() => [],
			),
		/**
		 * Every file in the store with its bytes and last-write time. A running clean-up renames its
		 * temporary files, so one that is gone since the listing is left out.
		 */
		async snapshot(): Promise<Record<string, string>> {
			const files: Record<string, string> = {};
			for (const name of await readdir(harness.records, { recursive: true })) {
				try {
					const info = await stat(at(name));
					if (info.isFile())
						files[name.replaceAll('\\', '/')] =
							`${info.mtimeMs} ${await readFile(at(name), 'base64')}`;
				} catch (error) {
					if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
				}
			}
			return files;
		},
		activity: () => initializeActivity('alpha', 'test-launch', 'claude'),
		remove: (path: string) => unlink(path),
		age: (path: string, when: number) => utimes(path, new Date(when), new Date(when)),
		async dispose(): Promise<void> {
			if (saved.home === undefined) delete process.env.SUMMON_HOME;
			else process.env.SUMMON_HOME = saved.home;
			if (saved.agent !== undefined) process.env.SUMMON_AGENT = saved.agent;
			await harness.dispose();
		},
	};
}
