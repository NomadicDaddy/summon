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
interface Message {
	id?: number;
	method?: string;
	result?: unknown;
	error?: { message: string };
	params?: { data: string; sessionId: number; metadata: { timestamp: number } };
}

export class Cdp {
	private nextId = 1;
	private readonly pending = new Map<
		number,
		{ resolve: (value: unknown) => void; reject: (error: Error) => void }
	>();

	private readonly socket: WebSocket;

	private constructor(socket: WebSocket, onFrame: (frame: Frame) => void) {
		this.socket = socket;
		socket.onmessage = (event) => {
			const message = JSON.parse(String(event.data)) as Message;
			if (message.id !== undefined) {
				const waiter = this.pending.get(message.id);
				this.pending.delete(message.id);
				if (message.error) waiter?.reject(new Error(message.error.message));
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
			this.pending.set(id, { resolve, reject });
		});
		this.socket.send(JSON.stringify({ id, method, params }));
		return reply;
	}

	/** The node of the first element matching a fixed selector, or 0 when none matches. */
	private async find(selector: string): Promise<number> {
		const { root } = (await this.send('DOM.getDocument', { depth: 0 })) as {
			root: { nodeId: number };
		};
		const { nodeId } = (await this.send('DOM.querySelector', {
			nodeId: root.nodeId,
			selector,
		})) as { nodeId: number };
		return nodeId;
	}

	/** Whether any element matches, shown or not; live state such as `:checked` counts. */
	async matches(selector: string): Promise<boolean> {
		return (await this.find(selector)) !== 0;
	}

	/** The markup of the first element matching a fixed selector, or null when none matches. */
	async markup(selector: string): Promise<string | null> {
		const nodeId = await this.find(selector);
		if (!nodeId) return null;
		const { outerHTML } = (await this.send('DOM.getOuterHTML', { nodeId })) as {
			outerHTML: string;
		};
		return outerHTML;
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

	/** The centre of the first element matching a fixed selector, or null when none is shown. */
	async centre(selector: string): Promise<Point | null> {
		const nodeId = await this.find(selector);
		if (!nodeId) return null;
		const model = await this.send('DOM.getBoxModel', { nodeId }).catch(() => null);
		const quad = (
			model as { model?: { content: number[]; width: number; height: number } } | null
		)?.model;
		if (!quad || quad.width <= 0 || quad.height <= 0) return null;
		const [x1 = 0, y1 = 0, , , x3 = 0, y3 = 0] = quad.content;
		return { x: (x1 + x3) / 2, y: (y1 + y3) / 2 };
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
