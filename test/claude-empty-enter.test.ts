import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

import type { TerminalProcess } from '../src/desktop/team.ts';

import { initializeActivity } from '../src/agent-activity.ts';
import {
	claudeNoticeAllowed,
	initializeClaudeTurn,
	observeClaudeTurn,
	pathFor,
	reserveClaudeNotice,
} from '../src/claude-turn-state.ts';
import { captureReceiverLaunch } from '../src/desktop/claude-receiver-launch.ts';
import { inputToOwnedTerminal } from '../src/desktop/owned-terminal-input.ts';
import { saveTerminalDraft, terminalDraft } from '../src/desktop/terminal-draft.ts';
import { mailHarness } from './fixtures/mail-harness.ts';

test.each([
	'empty',
	'draft',
	'native-draft',
	'notice',
	'write-failed',
	'draft-during-write',
	'notice-then-enter',
	'coalesced-after-empty',
	'idle-during-write',
	'empty-draft-then-idle',
	'new-draft-then-idle',
	'unmatched-completion-then-idle',
] as const)('idle after %s', async (mode) => {
	const fixture = await mailHarness();
	const owner = 'alpha';
	const nonce = 'empty-enter-fixture';
	const previousHome = process.env.SUMMON_HOME;
	process.env.SUMMON_HOME = fixture.records;
	try {
		await initializeActivity(owner, nonce);
		await initializeClaudeTurn(owner, nonce, 'fixture-thread', 'fixture-observer');
		let sequence = 0;
		const event = (kind: string, turn: string | null = null, draft = false) =>
			observeClaudeTurn(owner, nonce, 'fixture-observer', {
				session: 'fixture-thread',
				epoch: 1,
				sequence: ++sequence,
				kind,
				turn,
				draft,
				completed: kind === 'complete',
			});
		await event('attach');
		await event('idle');
		expect(await claudeNoticeAllowed(owner, nonce)).toBe(true);
		let concurrentIdle: ReturnType<typeof event> | undefined;
		const pty: TerminalProcess = {
			pid: process.pid,
			write: (data) => {
				if (data !== '\r') return;
				const state = JSON.parse(readFileSync(pathFor(owner, nonce), 'utf8')) as {
					phase: string;
					turn: string | null;
				};
				expect(state.phase).toBe('busy');
				expect(state.turn).toBeNull();
				expect(terminalDraft(pty).draft).toBe(true);
				if (mode === 'write-failed') throw new Error('Synthetic ambiguous write');
				if (mode === 'draft-during-write')
					saveTerminalDraft(pty, terminalDraft(pty).version + 1, true);
				if (mode === 'idle-during-write') concurrentIdle = event('idle');
			},
			onData: () => ({ dispose: () => {} }),
			onExit: () => ({ dispose: () => {} }),
			resize: () => {},
			kill: () => {},
		};
		const session = {
			agent: {
				slug: owner,
				name: 'Alpha',
				cwd: fixture.root,
				status: 'running' as const,
				provider: 'claude' as const,
			},
			pty,
			terminalNotices: true,
		};
		captureReceiverLaunch(pty, nonce);
		if (mode === 'draft') await inputToOwnedTerminal(owner, 'draft', true, () => session);
		if (mode === 'native-draft') await event('draft', null, true);
		if (mode === 'notice' || mode === 'notice-then-enter')
			await reserveClaudeNotice(owner, nonce, true);
		if (mode !== 'notice') {
			const submit = inputToOwnedTerminal(owner, '\r', true, () => session);
			if (mode === 'write-failed')
				expect(await submit.catch((error: unknown) => error)).toEqual(
					new Error('Synthetic ambiguous write'),
				);
			else await submit;
		}
		if (mode !== 'idle-during-write')
			expect(await claudeNoticeAllowed(owner, nonce)).toBe(false);
		if (mode === 'coalesced-after-empty')
			await inputToOwnedTerminal(owner, 'a real submission\r', true, () => session);
		if (mode === 'new-draft-then-idle') await event('draft', null, true);
		if (mode === 'unmatched-completion-then-idle') await event('complete', 'earlier-turn');
		if (mode === 'empty-draft-then-idle' || mode === 'new-draft-then-idle') {
			await event('draft');
			expect(await claudeNoticeAllowed(owner, nonce)).toBe(false);
		}
		if (mode === 'empty') {
			sequence--;
			await event('idle');
			expect(await claudeNoticeAllowed(owner, nonce)).toBe(false);
		}
		await (concurrentIdle ?? event('idle'));
		expect(await claudeNoticeAllowed(owner, nonce)).toBe(
			['empty', 'idle-during-write', 'empty-draft-then-idle'].includes(mode),
		);
		await event('start', 'next-turn');
		await event('complete', 'next-turn');
		expect(await claudeNoticeAllowed(owner, nonce)).toBe(true);
	} finally {
		if (previousHome === undefined) delete process.env.SUMMON_HOME;
		else process.env.SUMMON_HOME = previousHome;
		await fixture.dispose();
	}
});
