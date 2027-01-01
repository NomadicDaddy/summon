// The player's only route into the Team Window: a DevTools page connection whose every call goes
// through one allowlist (plan r4 constraint 2). There is no evaluate method, so the player can
// look up and click elements, type and read markup, but never run code in the page.
// DOM.getOuterHTML (stand-in plan r5) returns markup and runs nothing.
export const ALLOWED: ReadonlySet<string> = new Set([
	'DOM.getBoxModel',
	'DOM.getDocument',
	'DOM.getOuterHTML',
	'DOM.querySelector',
	'Input.dispatchMouseEvent',
	'Input.insertText',
	'Page.getLayoutMetrics',
	'Page.screencastFrameAck',
	'Page.startScreencast',
	'Page.stopScreencast',
]);

export interface Frame {
	/** Compositor time, in seconds since the epoch. */
	at: number;
	data: string;
}
export interface Point {
	x: number;
	y: number;
}
/** The edges of an element's content, in page coordinates. */
export interface Box {
	left: number;
	top: number;
	right: number;
	bottom: number;
}

export function centreOf(box: Box): Point {
	return { x: (box.left + box.right) / 2, y: (box.top + box.bottom) / 2 };
}

interface Message {
	id?: number;
	method?: string;
	result?: unknown;
	error?: { code: number; message: string };
	params?: { data: string; sessionId: number; metadata: { timestamp: number } };
}

/** A protocol error naming the method that drew it, with Chromium's code and message kept apart. */
class CdpError extends Error {
	readonly code: number;
	readonly reason: string;

	constructor(method: string, code: number, reason: string) {
		super(`${method}: ${reason} (${String(code)})`);
		this.code = code;
		this.reason = reason;
	}
}

/**
 * The two DOM answers the player handles, matched on code and message together (Morticia #92665),
 * so a reworded message fails the take loudly instead of quietly changing what is retried. Both
 * were probed on the bundled Electron 45.6.1 (plan r5.5); the first is the one take6 stopped on.
 */
export const NODE_GONE = { code: -32000, message: 'Could not find node with given id' };
export const NO_BOX = { code: -32000, message: 'Could not compute box model.' };
/** Reads of one selector, each from a fresh document, before a vanishing node stops the take. */
export const NODE_READS = 3;

function isAnswer(error: unknown, answer: { code: number; message: string }): boolean {
	return (
		error instanceof CdpError && error.code === answer.code && error.reason === answer.message
	);
}

export class Cdp {
	private nextId = 1;
	private readonly pending = new Map<
		number,
		{ method: string; resolve: (value: unknown) => void; reject: (error: Error) => void }
	>();

	private readonly socket: WebSocket;

	private constructor(socket: WebSocket, onFrame: (frame: Frame) => void) {
		this.socket = socket;
		socket.onmessage = (event) => {
			const message = JSON.parse(String(event.data)) as Message;
			if (message.id !== undefined) {
				const waiter = this.pending.get(message.id);
				this.pending.delete(message.id);
				if (message.error && waiter)
					waiter.reject(
						new CdpError(waiter.method, message.error.code, message.error.message),
					);
				else waiter?.resolve(message.result);
			}
			if (message.method === 'Page.screencastFrame' && message.params) {
				onFrame({ at: message.params.metadata.timestamp, data: message.params.data });
				void this.send('Page.screencastFrameAck', { sessionId: message.params.sessionId });
			}
		};
	}

	static async connect(url: string, onFrame: (frame: Frame) => void): Promise<Cdp> {
		const socket = new WebSocket(url);
		await new Promise((resolve, reject) => {
			socket.onopen = resolve;
			socket.onerror = () => reject(new Error('Could not connect to the Team Window page.'));
		});
		return new Cdp(socket, onFrame);
	}

	send(method: string, params: object = {}): Promise<unknown> {
		if (!ALLOWED.has(method)) throw new Error(`CDP method not allowed: ${method}`);
		const id = this.nextId++;
		const reply = new Promise<unknown>((resolve, reject) => {
			this.pending.set(id, { method, resolve, reject });
		});
		this.socket.send(JSON.stringify({ id, method, params }));
		return reply;
	}

	/**
	 * Find the first element matching a fixed selector and `read` its node, or give `none` when
	 * nothing matches. The live window re-renders between round trips, so a node gone mid-read
	 * starts the whole read again from a fresh document, up to NODE_READS times, then stops the take
	 * naming the selector (plan r5.5). Any other error is thrown at once. Only reads come through
	 * here: input is never retried.
	 */
	private async withNode<T>(
		selector: string,
		none: T,
		read: (nodeId: number) => Promise<T>,
	): Promise<T> {
		for (let attempt = 1; attempt <= NODE_READS; attempt++) {
			try {
				const { root } = (await this.send('DOM.getDocument', { depth: 0 })) as {
					root: { nodeId: number };
				};
				const { nodeId } = (await this.send('DOM.querySelector', {
					nodeId: root.nodeId,
					selector,
				})) as { nodeId: number };
				return nodeId ? await read(nodeId) : none;
			} catch (error: unknown) {
				if (!isAnswer(error, NODE_GONE)) throw error;
			}
		}
		throw new Error(`${selector}: the node went away on ${String(NODE_READS)} reads in a row.`);
	}

	/** Whether any element matches, shown or not; live state such as `:checked` counts. */
	async matches(selector: string): Promise<boolean> {
		return this.withNode(selector, false, () => Promise.resolve(true));
	}

	/** The markup of the first element matching a fixed selector, or null when none matches. */
	async markup(selector: string): Promise<string | null> {
		return this.withNode(selector, null, async (nodeId) => {
			const { outerHTML } = (await this.send('DOM.getOuterHTML', { nodeId })) as {
				outerHTML: string;
			};
			return outerHTML;
		});
	}

	/** Turn the mouse wheel over a point, so a scrolled-away control comes into view. */
	async wheel(point: Point, deltaY: number): Promise<void> {
		await this.send('Input.dispatchMouseEvent', {
			type: 'mouseWheel',
			...point,
			deltaX: 0,
			deltaY,
		});
	}

	/**
	 * The box of the first element matching a fixed selector, or null when none is shown: no
	 * match, Chromium's no-box answer, or a missing or zero-size box. Any other error, a node gone
	 * mid-read included, is not "not shown" (Roger #92666).
	 */
	async box(selector: string): Promise<Box | null> {
		return this.withNode<Box | null>(selector, null, async (nodeId) => {
			const model = await this.send('DOM.getBoxModel', { nodeId }).catch((error: unknown) => {
				if (isAnswer(error, NO_BOX)) return null;
				throw error;
			});
			const quad = (
				model as { model?: { content: number[]; width: number; height: number } } | null
			)?.model;
			if (!quad || quad.width <= 0 || quad.height <= 0) return null;
			const [x1 = 0, y1 = 0, , , x3 = 0, y3 = 0] = quad.content;
			return { left: x1, top: y1, right: x3, bottom: y3 };
		});
	}

	/** The centre of that box, or null when the element isn't shown. */
	async centre(selector: string): Promise<Point | null> {
		const box = await this.box(selector);
		return box && centreOf(box);
	}

	async move(point: Point): Promise<void> {
		await this.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point });
	}

	async click(point: Point, button: 'left' | 'right' = 'left'): Promise<void> {
		await this.move(point);
		for (const type of ['mousePressed', 'mouseReleased'])
			await this.send('Input.dispatchMouseEvent', {
				type,
				...point,
				button,
				clickCount: 1,
			});
	}

	close(): void {
		this.socket.close();
	}
}
