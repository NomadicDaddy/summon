// Opening the Team Room before a stand-in take records (stand-in plan r5.6; Morticia #92749,
// #92761): step 0 runs before the screencast, the player waits for the settled read status, and the
// record says it ran before recording.
import { expect, test } from 'bun:test';

import type { Step } from '../scripts/radio/script.ts';

import { Cdp } from '../scripts/radio/cdp.ts';
import { openBeforeRecording, opensBeforeRecording } from '../scripts/radio/prerecord.ts';

const BOX = { model: { content: [10, 20, 30, 20, 30, 40, 10, 40], width: 20, height: 20 } };
const NODES: Record<string, number> = { '#room': 2, '#room-toggle': 3, '#room-read-status': 4 };
const OPEN: Step = { at: 0, do: 'open', screen: 'teamRoom' };

/** A Team Window stand-in: the Room shows once its toggle is clicked; `statuses` are read in turn. */
async function fakeWindow(statuses: readonly string[]) {
	let clicked = false;
	let reads = 0;
	const server = Bun.serve({
		port: 0,
		fetch: (request, bun) =>
			bun.upgrade(request) ? undefined : new Response('', { status: 400 }),
		websocket: {
			message(socket, data) {
				const { id, method, params } = JSON.parse(String(data)) as {
					id: number;
					method: string;
					params: { selector?: string; nodeId?: number; type?: string };
				};
				let result: unknown = {};
				if (method === 'DOM.getDocument') result = { root: { nodeId: 1 } };
				if (method === 'DOM.querySelector')
					result = { nodeId: NODES[params.selector ?? ''] ?? 0 };
				if (method === 'DOM.getBoxModel')
					result = params.nodeId === NODES['#room'] && !clicked ? { model: null } : BOX;
				if (method === 'Input.dispatchMouseEvent' && params.type === 'mouseReleased')
					clicked = true;
				if (method === 'DOM.getOuterHTML') {
					const text = statuses[Math.min(reads, statuses.length - 1)] ?? '';
					reads++;
					result = {
						outerHTML: `<span id="room-read-status" role="status">${text}</span>`,
					};
				}
				socket.send(JSON.stringify({ id, result }));
			},
		},
	});
	const cdp = await Cdp.connect(`ws://127.0.0.1:${String(server.port)}`, () => undefined);
	return {
		cdp,
		reads: () => reads,
		stop: async () => {
			cdp.close();
			await server.stop(true);
		},
	};
}

const live = {
	run: { runRoot: '', store: '', home: '' },
	expected: undefined,
};

test('only a take that opens the Team Room at 0 s opens it before recording', () => {
	expect(opensBeforeRecording([OPEN])).toBe(true);
	expect(opensBeforeRecording([{ ...OPEN, at: 1 }])).toBe(false);
	expect(opensBeforeRecording([{ at: 0, do: 'open', screen: 'board' }])).toBe(false);
	expect(opensBeforeRecording([])).toBe(false);
});

test('the not-yet-rendered status and the race both keep it waiting until it settles', async () => {
	const page = await fakeWindow([
		'No read marker yet.',
		'Saved read marker #2 is outside readable history; place unknown.',
		'Read through #2 · 0 unread posts',
	]);
	try {
		const record = await openBeforeRecording(page.cdp, OPEN, live);
		expect(record).toMatchObject({
			index: 0,
			do: 'open',
			selector: '#room-toggle',
			prerecord: true,
		});
		expect(page.reads()).toBe(3);
	} finally {
		await page.stop();
	}
});

test('a status that never settles stops the take, naming what it read', async () => {
	const race = 'Saved read marker #2 is outside readable history; place unknown.';
	const page = await fakeWindow([race]);
	try {
		const failure = await openBeforeRecording(page.cdp, OPEN, live, 300).then(
			() => 'resolved',
			(error: unknown) => String(error),
		);
		expect(failure).toContain("the Room's read status didn't settle in 0.3 s");
		expect(failure).toContain(`it read "${race}"`);
	} finally {
		await page.stop();
	}
});
