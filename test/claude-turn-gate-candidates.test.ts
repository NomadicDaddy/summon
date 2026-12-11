import { afterEach, beforeEach, expect, test } from 'bun:test';

import { initializeActivity } from '../src/agent-activity.ts';
import { startClaudeTurnBridge } from '../src/claude-turn-bridge.ts';
import { claudeTurnModule } from '../src/claude-turn-module.ts';
import { claudeInputSubmitted, claudeNoticeAllowed, claudeTurn } from '../src/claude-turn-state.ts';
import { appendLocalEvent } from '../src/local-room.ts';
import { acquireReceiver, markReady, saveDelivery } from '../src/mail-session.ts';
import { createWakeCoordinator } from '../src/wake-coordinator.ts';
import { mailHarness } from './fixtures/mail-harness.ts';

// remediation-20261029-native-turn-gate-holds-addressed-wakes, spec 1: source candidates for a
// stuck native turn gate, driven through the generated hook module and a real turn bridge. Each
// test asserts what the source does today. A passing "stays shut" test proves a reproducible
// source candidate only, never the historical trigger on any seat (Morgan 0e17fa27). Found:
//  (a) a native submission with no open turn: the record is busy with no turn, and idle can't open it;
//  (b) a completion for another turn id: the hook keeps its open turn and never reports idle;
//  (c) a non-answer completion: the record needs an idle observation, and one the hook ignores
//      (text in the prompt) is never re-reported. An answered completion opens the gate by itself.
// The receiver-side form of (a), a human Enter during a running turn, is in claude-turn-trace.test.ts.

type Metadata = Record<string, unknown>;
type Api = {
	env: { get: (name: string) => Promise<string | undefined> };
	session: { id: () => Promise<string> };
	prompt: { read: () => Promise<{ text: string }> };
	http: { fetch: (url: string, init: RequestInit) => Promise<{ ok: boolean; text: string }> };
};
type Handler = (
	api: Api,
	event: Metadata,
	next: (event: Metadata) => Promise<Metadata>,
) => Promise<unknown>;
type Module = { register: (on: (kind: string, handler: Handler) => void) => void };

const nonce = 'gate-candidates';
const session = 'exact';
const oldHome = process.env.SUMMON_HOME;
const oldNonce = process.env.SUMMON_NONCE;
const oldQuiet = process.env.SUMMON_ROOM_WAKE_QUIET_MS;
let fixture: Awaited<ReturnType<typeof mailHarness>>;
let bridge: Awaited<ReturnType<typeof startClaudeTurnBridge>>;
let emit: (
	kind: string,
	event?: Metadata,
	next?: (event: Metadata) => Promise<Metadata>,
) => Promise<unknown>;
let draft = '';
let intercept: (url: string, body: Metadata, deliver: () => Promise<Response>) => Promise<Response>;

beforeEach(async () => {
	fixture = await mailHarness();
	process.env.SUMMON_HOME = fixture.records;
	process.env.SUMMON_NONCE = nonce;
	process.env.SUMMON_ROOM_WAKE_QUIET_MS = '0';
	await initializeActivity('alpha', nonce);
	bridge = await startClaudeTurnBridge('alpha', nonce, session);
	await saveDelivery('alpha', {
		nonce,
		thread: session,
		pid: process.pid,
		state: 'unconfirmed',
		reason: '',
	});
	await markReady('alpha', nonce);
	const generated = (await import(
		'data:text/javascript;base64,' + Buffer.from(claudeTurnModule).toString('base64')
	)) as Module;
	const handlers = new Map<string, Handler>();
	generated.register((kind, handler) => handlers.set(kind, handler));
	const api: Api = {
		env: { get: (name) => Promise.resolve(bridge.env[name as keyof typeof bridge.env]) },
		session: { id: () => Promise.resolve(session) },
		prompt: { read: () => Promise.resolve({ text: draft }) },
		http: {
			fetch: async (url, init) => {
				const body =
					typeof init.body === 'string' ? (JSON.parse(init.body) as Metadata) : {};
				const response = await intercept(url, body, () => fetch(url, init));
				return { ok: response.ok, text: await response.text() };
			},
		},
	};
	emit = async (kind, event = {}, next = (input) => Promise.resolve(input)) => {
		const handler = handlers.get(kind);
		if (!handler) throw new Error(`Missing generated handler ${kind}.`);
		return handler(api, event, next);
	};
	draft = '';
	intercept = (_url, _body, deliver) => deliver();
	await emit('session.start');
});
afterEach(async () => {
	await bridge.stop();
	if (oldHome === undefined) delete process.env.SUMMON_HOME;
	else process.env.SUMMON_HOME = oldHome;
	if (oldNonce === undefined) delete process.env.SUMMON_NONCE;
	else process.env.SUMMON_NONCE = oldNonce;
	if (oldQuiet === undefined) delete process.env.SUMMON_ROOM_WAKE_QUIET_MS;
	else process.env.SUMMON_ROOM_WAKE_QUIET_MS = oldQuiet;
	await fixture.dispose();
});

const idlePrompt = () =>
	emit('classic.Notification', { notification_type: 'idle_prompt', session_id: session });

async function gap(
	afterDrop = () => emit('prompt.edit', { text: 'observed draft' }),
): Promise<void> {
	intercept = async (_url, body, deliver) => {
		if (body.kind !== 'draft') return deliver();
		intercept = (_url, _body, next) => next();
		return new Response(null, { status: 204 });
	};
	await emit('prompt.edit', { text: 'unobserved draft' });
	await afterDrop();
}

for (const [name, detach] of [
	['a sequence gap', gap],
	['an incomplete native end', () => emit('session.end')],
] as const) {
	test(`an addressed wake waits for fresh native idle after ${name}`, async () => {
		const oldEpoch = (await claudeTurn('alpha', nonce))?.epoch ?? 0;
		await detach();
		expect((await claudeTurn('alpha', nonce))?.attached).toBe(false);
		await appendLocalEvent({
			sender: { kind: 'agent', id: 'beta' },
			text: '@alpha pending Room work',
			replyTo: null,
			source: 'local',
		});
		const lease = await acquireReceiver('alpha', nonce);
		if (!lease) throw new Error('Fixture receiver lease missing.');
		try {
			const submissions: string[] = [];
			const check = createWakeCoordinator(
				'alpha',
				nonce,
				(text) => {
					submissions.push(text);
					return Promise.resolve();
				},
				() => true,
				lease.owns,
				{ noticeAllowed: () => claudeNoticeAllowed('alpha', nonce) },
			);
			await check();
			expect(submissions).toHaveLength(0);
			await idlePrompt();
			expect(await claudeTurn('alpha', nonce)).toMatchObject({
				attached: true,
				epoch: oldEpoch + 1,
				nonce,
				thread: session,
				phase: 'idle',
			});
			await check();
			await check();
			expect(submissions).toHaveLength(1);
			expect(submissions[0]).toContain('summon room through 1');
			expect(await Bun.file(`${fixture.records}/runtime/alpha/room.cursor`).exists()).toBe(
				false,
			);
		} finally {
			await lease();
		}
	});
}

test('an uncertain Room submission cannot be replayed after a recovery epoch', async () => {
	await appendLocalEvent({
		sender: { kind: 'agent', id: 'beta' },
		text: '@alpha wake',
		replyTo: null,
		source: 'local',
	});
	await idlePrompt();
	const epoch = (await claudeTurn('alpha', nonce))?.epoch ?? 0;
	let attempts = 0;
	const check = createWakeCoordinator(
		'alpha',
		nonce,
		() => {
			attempts++;
			return Promise.reject(new Error('fixture loses the submission response'));
		},
		() => true,
		() => Promise.resolve(true),
		{ noticeAllowed: () => claudeNoticeAllowed('alpha', nonce) },
	);
	await check();
	expect(attempts).toBe(1);
	await gap();
	await idlePrompt();
	expect(await claudeTurn('alpha', nonce)).toMatchObject({ phase: 'idle', epoch: epoch + 1 });
	await check();
	expect(attempts).toBe(1);
});

test('manual input alone cannot reattach a detached observer', async () => {
	await gap();
	const epoch = (await claudeTurn('alpha', nonce))?.epoch;
	await emit('prompt.edit', { text: '' });
	await emit('prompt.submit');
	await idlePrompt();
	expect(await claudeTurn('alpha', nonce)).toMatchObject({ attached: false, epoch });
	expect(await claudeNoticeAllowed('alpha', nonce)).toBe(false);
	await emit('turn.start', { turnId: 'new' });
	await emit('turn.complete', { turnId: 'new', reason: 'answer', isAborted: false });
	expect(await claudeNoticeAllowed('alpha', nonce)).toBe(false);
	await idlePrompt();
	expect(await claudeNoticeAllowed('alpha', nonce)).toBe(true);
});

test('a gap after terminal Enter cannot erase a submission that has no native start yet', async () => {
	await claudeInputSubmitted('alpha', nonce, () => false);
	await gap();
	const epoch = (await claudeTurn('alpha', nonce))?.epoch;
	await idlePrompt();
	expect(await claudeTurn('alpha', nonce)).toMatchObject({
		attached: false,
		phase: 'busy',
		epoch,
	});
	await emit('turn.start', { turnId: 'submitted' });
	await emit('turn.complete', { turnId: 'submitted', reason: 'answer', isAborted: false });
	await idlePrompt();
	expect(await claudeNoticeAllowed('alpha', nonce)).toBe(true);
});

test('a native start that exposes a gap remains busy until its matched completion', async () => {
	await claudeInputSubmitted('alpha', nonce, () => false);
	await gap(() => emit('turn.start', { turnId: 'gap-start' }));
	expect(await claudeTurn('alpha', nonce)).toMatchObject({
		attached: false,
		phase: 'busy',
		turn: 'gap-start',
	});
	await emit('turn.complete', { turnId: 'gap-start', reason: 'answer', isAborted: false });
	expect(await claudeNoticeAllowed('alpha', nonce)).toBe(false);
	await idlePrompt();
	expect(await claudeNoticeAllowed('alpha', nonce)).toBe(true);
});

test('idle emitted during compaction cannot reattach after the compaction finishes', async () => {
	await gap();
	const compacting = Promise.withResolvers<undefined>();
	const finishCompaction = Promise.withResolvers<undefined>();
	const compact = emit('session.compact', {}, async (event) => {
		compacting.resolve(undefined);
		await finishCompaction.promise;
		return event;
	});
	await Promise.race([compacting.promise, compact]);
	const finishNotification = Promise.withResolvers<undefined>();
	const stale = emit(
		'classic.Notification',
		{ notification_type: 'idle_prompt', session_id: session },
		async (event) => {
			await finishNotification.promise;
			return event;
		},
	);
	finishCompaction.resolve(undefined);
	await compact;
	finishNotification.resolve(undefined);
	await stale;
	expect(await claudeNoticeAllowed('alpha', nonce)).toBe(false);
	await idlePrompt();
	expect(await claudeNoticeAllowed('alpha', nonce)).toBe(true);
});

for (const failure of ['refused', 'lost'] as const) {
	test(`a ${failure} recovery response leaves the gate closed until fresh idle`, async () => {
		await gap();
		const epoch = (await claudeTurn('alpha', nonce))?.epoch ?? 0;
		intercept = async (url, body, deliver) => {
			if (!url.endsWith('/attach') || body.recoverFrom !== epoch) return deliver();
			intercept = (_url, _body, next) => next();
			if (failure === 'refused') return new Response(null, { status: 409 });
			expect((await deliver()).ok).toBe(true);
			throw new Error('fixture drops the committed attach response');
		};
		await idlePrompt();
		expect(await claudeNoticeAllowed('alpha', nonce)).toBe(false);
		if (failure === 'lost')
			expect(await claudeTurn('alpha', nonce)).toMatchObject({
				phase: 'unknown',
				epoch: epoch + 1,
			});
		await idlePrompt();
		expect(await claudeTurn('alpha', nonce)).toMatchObject({ phase: 'idle', epoch: epoch + 1 });
	});
}

test('loss of the detach response is discovered by the next native idle', async () => {
	const epoch = (await claudeTurn('alpha', nonce))?.epoch ?? 0;
	intercept = async (_url, body, deliver) => {
		const response = await deliver();
		if (body.kind === 'end') throw new Error('fixture drops the detach response');
		return response;
	};
	await emit('session.end');
	expect(await claudeNoticeAllowed('alpha', nonce)).toBe(false);
	await idlePrompt();
	expect(await claudeTurn('alpha', nonce)).toMatchObject({ phase: 'idle', epoch: epoch + 1 });
});

test('new native activity while attach is pending retires its queued idle evidence', async () => {
	await gap();
	const attaching = Promise.withResolvers<undefined>();
	const resume = Promise.withResolvers<undefined>();
	intercept = async (url, body, deliver) => {
		const response = await deliver();
		if (url.endsWith('/attach') && body.recoverFrom !== undefined) {
			attaching.resolve(undefined);
			await resume.promise;
		}
		return response;
	};
	const idle = idlePrompt();
	await Promise.race([attaching.promise, idle]);
	const start = emit('turn.start', { turnId: 'newer' });
	resume.resolve(undefined);
	await Promise.all([idle, start]);
	expect(await claudeTurn('alpha', nonce)).toMatchObject({ phase: 'busy', turn: 'newer' });
	expect(await claudeNoticeAllowed('alpha', nonce)).toBe(false);
});

test('a superseded main completion leaves metadata and preserves the newer busy turn', async () => {
	await emit('turn.start', { turnId: 'prior' });
	await emit('turn.start', { turnId: 'newer' });
	draft = 'PRIVATE_SENTINEL';
	await emit('turn.complete', { turnId: 'prior', reason: 'answer', isAborted: false });
	expect(await claudeTurn('alpha', nonce)).toMatchObject({ phase: 'busy', turn: 'newer' });
	expect(await claudeNoticeAllowed('alpha', nonce)).toBe(false);
	const trace = await fixture.read(`runtime/alpha/${nonce}.claude-turn.trace`);
	expect(trace).toContain('"turn":"prior","completed":true');
	expect(trace).toContain('ignored: superseded completion');
	expect(trace).not.toContain('PRIVATE_SENTINEL');
});

test('an out-of-order superseded completion keeps the newer busy turn through detachment', async () => {
	await emit('turn.start', { turnId: 'prior' });
	await emit('turn.start', { turnId: 'newer' });
	await gap(() => emit('turn.complete', { turnId: 'prior', reason: 'answer', isAborted: false }));
	expect(await claudeTurn('alpha', nonce)).toMatchObject({
		attached: false,
		phase: 'busy',
		turn: 'newer',
	});
	await idlePrompt();
	expect(await claudeNoticeAllowed('alpha', nonce)).toBe(false);
	await emit('turn.complete', { turnId: 'newer', reason: 'answer', isAborted: false });
	expect(await claudeNoticeAllowed('alpha', nonce)).toBe(false);
	await idlePrompt();
	expect(await claudeNoticeAllowed('alpha', nonce)).toBe(true);
});

test('candidate (a): a native submission with no open turn, then an idle prompt', async () => {
	await emit('turn.start', { turnId: 'turn-1' });
	await emit('turn.complete', { turnId: 'turn-1', reason: 'answer', isAborted: false });
	await idlePrompt();
	const openBefore = await claudeNoticeAllowed('alpha', nonce);
	// Submitted while no turn is open: the hook reports it with turn null, and no turn.start follows.
	await emit('prompt.submit', { text: 'private fixture message' });
	await idlePrompt();
	expect(openBefore).toBe(true);
	expect(await claudeNoticeAllowed('alpha', nonce)).toBe(false);
	expect((await claudeTurn('alpha', nonce))?.turn).toBeNull();
});

test('control: a matched answered turn and its idle prompt open the gate', async () => {
	await emit('turn.start', { turnId: 'turn-1' });
	await emit('turn.complete', { turnId: 'turn-1', reason: 'answer', isAborted: false });
	await idlePrompt();
	expect(await claudeNoticeAllowed('alpha', nonce)).toBe(true);
});

test('candidate (b): a completion for another turn id leaves the hook holding its open turn', async () => {
	await emit('turn.start', { turnId: 'turn-1' });
	await emit('turn.complete', { turnId: 'turn-2', reason: 'answer', isAborted: false });
	await idlePrompt();
	// The hook still holds turn-1, so it never reports the idle prompt and the gate stays shut.
	expect(await claudeNoticeAllowed('alpha', nonce)).toBe(false);
	expect((await claudeTurn('alpha', nonce))?.turn).toBe('turn-1');
});

/**
 * An idle prompt the hook ignores: it arrives while text sits in the prompt, so the hook reports
 * nothing. The person then clears the prompt (a draft event, not an idle one) and Claude sends no
 * further idle prompt, because it sends one per idle period.
 */
async function idleIgnoredThenDraftCleared(reason: string): Promise<void> {
	await emit('turn.start', { turnId: 'turn-1' });
	await emit('turn.complete', { turnId: 'turn-1', reason, isAborted: false });
	draft = 'half-typed';
	await idlePrompt();
	draft = '';
	await emit('prompt.edit', { text: '' });
}

test('candidate (c): a non-answer completion, then an idle prompt the hook ignores, keeps the gate shut', async () => {
	await idleIgnoredThenDraftCleared('interrupted');
	expect(await claudeNoticeAllowed('alpha', nonce)).toBe(false);
});

test('candidate (c) twin: the same sequence after an answered completion', async () => {
	await idleIgnoredThenDraftCleared('answer');
	// The contrast that makes (c) specific: an answered completion opens the gate by itself, so the
	// ignored idle prompt does not matter. Only a non-answer completion depends on that idle prompt.
	expect(await claudeNoticeAllowed('alpha', nonce)).toBe(true);
});
