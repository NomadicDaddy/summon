import { expect, mock, test } from 'bun:test';

import type { TerminalProcess } from '../src/desktop/team.ts';
import type { TeamAgent } from '../src/desktop/types.ts';

import { terminalDraft } from '../src/desktop/terminal-draft.ts';

let entered = Promise.withResolvers<undefined>();
let release = Promise.withResolvers<undefined>();
const submitting = () => {
	entered.resolve(undefined);
	return release.promise;
};
await mock.module('../src/agent-activity.ts', () => ({
	readActivity: () => Promise.resolve({ nonce: 'fixture' }),
}));
await mock.module('../src/hibernation.ts', () => ({ isHibernated: () => Promise.resolve(false) }));
await mock.module('../src/claude-turn-state.ts', () => ({
	claudeInputSubmitted: submitting,
	claudeTurn: () =>
		Promise.resolve({
			attached: true,
			phase: 'idle',
			draft: false,
			compactions: 0,
			epoch: 1,
			generation: 1,
		}),
}));
await mock.module('../src/claude-notice-release.ts', () => ({
	spendClaudeRelease: () => Promise.resolve(),
}));
await mock.module('../src/grok-turn-state.ts', () => ({ grokInputSubmitted: submitting }));
await mock.module('../src/kilo-turn-state.ts', () => ({ kiloInputSubmitted: submitting }));
const { inputToOwnedTerminal } = await import('../src/desktop/owned-terminal-input.ts');
const { observeClaudeDraftHold } = await import('../src/desktop/claude-draft-observation.ts');

function pane(provider: TeamAgent['provider']) {
	entered = Promise.withResolvers<undefined>();
	release = Promise.withResolvers<undefined>();
	const writes: string[] = [];
	const pty: TerminalProcess = {
		pid: 1,
		onData: () => ({ dispose: () => {} }),
		onExit: () => ({ dispose: () => {} }),
		write: (data) => {
			writes.push(String(data));
		},
		resize: () => {},
		kill: () => {},
	};
	const agent: TeamAgent = {
		slug: 'alpha',
		name: 'Alpha',
		cwd: '.',
		provider,
		status: 'running',
	};
	return { writes, pty, session: { agent, pty, terminalNotices: true, stopRequested: false } };
}

for (const provider of ['claude', 'grok', 'kilo'] as const) {
	test(`${provider}: a pending human Enter cannot write after Stop starts`, async () => {
		const { writes, session } = pane(provider);
		const input = inputToOwnedTerminal('alpha', '\r', true, () => session);
		await entered.promise;
		session.stopRequested = true;
		release.resolve(undefined);
		await input;
		expect(writes).toEqual([]);
	});
}

test('a refused Claude Enter retains the draft until the idle observer can recover', async () => {
	const { writes, session, pty } = pane('claude');
	await inputToOwnedTerminal('alpha', 'original text', true, () => session);
	const submission = inputToOwnedTerminal('alpha', '\r', true, () => session);
	await entered.promise;
	release.reject(new Error('turn lock refused'));
	await expect(submission).rejects.toThrow('turn lock refused');
	expect(terminalDraft(pty).draft).toBe(true);
	expect(terminalDraft(pty).submitting).toBeUndefined();
	const observe = observeClaudeDraftHold(pty, 'alpha', 'fixture', () => true);
	for (let now = 0; now <= 60_000; now += 10_000) await observe(now);
	expect(terminalDraft(pty).draft).toBe(false);
	expect(writes).toEqual(['original text']);
});

test('a failed Enter leaves newer human typing and its version intact', async () => {
	const { writes, session, pty } = pane('claude');
	await inputToOwnedTerminal('alpha', 'original text', true, () => session);
	const submission = inputToOwnedTerminal('alpha', '\r', true, () => session);
	await entered.promise;
	await inputToOwnedTerminal('alpha', 'newer text', true, () => session);
	const newer = terminalDraft(pty);
	release.reject(new Error('turn lock refused'));
	await expect(submission).rejects.toThrow('turn lock refused');
	expect(terminalDraft(pty)).toBe(newer);
	expect(writes).toEqual(['original text', 'newer text']);
});
