// The player's DevTools reads when the live window re-renders under them (stand-in plan r5.5):
// a node gone mid-read is read again from a fresh document, a bounded number of times, and
// nothing else is retried or treated as "not shown".
import { expect, test } from 'bun:test';

import { Cdp, NO_BOX, NODE_GONE, NODE_READS } from '../scripts/radio/cdp.ts';

type Answer = { result: unknown } | { error: { code: number; message: string } };

/** A DevTools page stand-in answering each call from `answer(method, nth call of that method)`. */
async function fakePage(answer: (method: string, nth: number) => Answer) {
	const received: string[] = [];
	const server = Bun.serve({
		port: 0,
		fetch: (request, bun) =>
			bun.upgrade(request) ? undefined : new Response('', { status: 400 }),
		websocket: {
			message(socket, data) {
				const { id, method } = JSON.parse(String(data)) as { id: number; method: string };
				received.push(method);
				const nth = received.filter((name) => name === method).length;
				socket.send(JSON.stringify({ id, ...answer(method, nth) }));
			},
		},
	});
	const cdp = await Cdp.connect(`ws://127.0.0.1:${String(server.port)}`, () => undefined);
	return {
		cdp,
		received,
		stop: async () => {
			cdp.close();
			await server.stop(true);
		},
	};
}

/** The document and a match, unless `read` answers the method itself. */
function page(read: (method: string, nth: number) => Answer | undefined) {
	return (method: string, nth: number): Answer =>
		read(method, nth) ??
		(method === 'DOM.getDocument'
			? { result: { root: { nodeId: 1 } } }
			: { result: { nodeId: 7 } });
}

const BOX = { model: { content: [10, 20, 30, 20, 30, 40, 10, 40], width: 20, height: 20 } };

async function failure(read: Promise<unknown>): Promise<string> {
	return read.then(
		() => 'resolved',
		(error: unknown) => String(error),
	);
}

test('the two handled answers are pinned as Electron 45.6.1 gives them', () => {
	// Probed on the bundled Electron (plan r5.5): a stale node id and a display:none element.
	expect(NODE_GONE).toEqual({ code: -32000, message: 'Could not find node with given id' });
	expect(NO_BOX).toEqual({ code: -32000, message: 'Could not compute box model.' });
	expect(NODE_READS).toBe(3);
});

test('a node gone mid-read is read again from a fresh document', async () => {
	const fake = await fakePage(
		page((method, nth) => {
			if (method === 'DOM.getOuterHTML')
				return nth === 1
					? { error: NODE_GONE }
					: { result: { outerHTML: '<html></html>' } };
			return undefined;
		}),
	);
	try {
		expect(await fake.cdp.markup('html')).toBe('<html></html>');
		expect(fake.received.filter((method) => method === 'DOM.getDocument')).toHaveLength(2);
	} finally {
		await fake.stop();
	}
});

test('a query whose document went away is retried the same way', async () => {
	const fake = await fakePage(
		page((method, nth) =>
			method === 'DOM.querySelector' && nth === 1 ? { error: NODE_GONE } : undefined,
		),
	);
	try {
		expect(await fake.cdp.matches('#name')).toBe(true);
		expect(fake.received.filter((method) => method === 'DOM.getDocument')).toHaveLength(2);
	} finally {
		await fake.stop();
	}
});

test('three gone reads in a row stop the take, naming the selector', async () => {
	const fake = await fakePage(
		page((method) => (method === 'DOM.getOuterHTML' ? { error: NODE_GONE } : undefined)),
	);
	try {
		expect(await failure(fake.cdp.markup('html'))).toContain(
			'html: the node went away on 3 reads in a row.',
		);
		expect(fake.received.filter((method) => method === 'DOM.getOuterHTML')).toHaveLength(3);
	} finally {
		await fake.stop();
	}
});

test('any other protocol error is thrown at once, naming its method and code', async () => {
	const other = { code: -32000, message: 'Could not find node with given id.' };
	const fake = await fakePage(
		page((method) => (method === 'DOM.getOuterHTML' ? { error: other } : undefined)),
	);
	try {
		expect(await failure(fake.cdp.markup('html'))).toContain(
			'DOM.getOuterHTML: Could not find node with given id. (-32000)',
		);
		expect(fake.received).toEqual(['DOM.getDocument', 'DOM.querySelector', 'DOM.getOuterHTML']);
	} finally {
		await fake.stop();
	}
});

test("centre retries a gone node, and gives null only for Chromium's no-box answer", async () => {
	const gone = await fakePage(
		page((method, nth) => {
			if (method !== 'DOM.getBoxModel') return undefined;
			return nth === 1 ? { error: NODE_GONE } : { result: BOX };
		}),
	);
	try {
		expect(await gone.cdp.centre('#card')).toEqual({ x: 20, y: 30 });
		expect(gone.received.filter((method) => method === 'DOM.getBoxModel')).toHaveLength(2);
	} finally {
		await gone.stop();
	}
	const hidden = await fakePage(
		page((method) => (method === 'DOM.getBoxModel' ? { error: NO_BOX } : undefined)),
	);
	try {
		expect(await hidden.cdp.centre('#card')).toBeNull();
		expect(hidden.received.filter((method) => method === 'DOM.getBoxModel')).toHaveLength(1);
	} finally {
		await hidden.stop();
	}
	const broken = await fakePage(
		page((method) =>
			method === 'DOM.getBoxModel' ? { error: { code: -32601, message: 'nope' } } : undefined,
		),
	);
	try {
		expect(await failure(broken.cdp.centre('#card'))).toContain(
			'DOM.getBoxModel: nope (-32601)',
		);
	} finally {
		await broken.stop();
	}
});

test('no match is "none" with no retry, and input is never retried', async () => {
	// No element matches; any node read, or input, would be answered as gone.
	const fake = await fakePage(
		page((method) => {
			if (method === 'DOM.querySelector') return { result: { nodeId: 0 } };
			if (method === 'DOM.getDocument') return undefined;
			return { error: NODE_GONE };
		}),
	);
	try {
		expect(await fake.cdp.centre('#none')).toBeNull();
		expect(await fake.cdp.matches('#none')).toBe(false);
		expect(await fake.cdp.markup('#none')).toBeNull();
		expect(fake.received.filter((method) => method === 'DOM.getDocument')).toHaveLength(3);
		expect(await failure(fake.cdp.click({ x: 1, y: 1 }))).toContain(
			'Input.dispatchMouseEvent: Could not find node with given id (-32000)',
		);
		expect(
			fake.received.filter((method) => method === 'Input.dispatchMouseEvent'),
		).toHaveLength(1);
	} finally {
		await fake.stop();
	}
});
