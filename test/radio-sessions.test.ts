// The stand-in take's reads (stand-in plan r5, r5.1): roster rows and the path check from markup,
// the DevTools allowlist, the script's sessions field and the runtime exemption for seat writes.
import { afterAll, expect, test } from 'bun:test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ALLOWED, Cdp } from '../scripts/radio/cdp.ts';
import { checkNoPath, leaks } from '../scripts/radio/path-check.ts';
import { parseScript } from '../scripts/radio/script.ts';
import { pathForms, rowState } from '../scripts/radio/sessions.ts';
import { unexpectedChanges } from '../scripts/radio/store-guard.ts';

const made: string[] = [];
afterAll(async () => {
	for (const folder of made) await rm(folder, { recursive: true, force: true });
});

/** A roster row as Chrome serializes memberRow's output, attributes in the order it sets them. */
function row(status: string, label: string, line: string): string {
	return (
		`<button class="member ${status}" data-slug="mara" data-provider="claude" ` +
		`title="Expertise: plans -> ships &quot;fast&quot;" aria-current="false">` +
		`<span><strong>Mara</strong><small class="member-state" data-tone="ready" ` +
		`title="a > b">${label}</small><small class="launch-elapsed"></small>` +
		`<small class="working-on" title="x">${line}</small></span></button>`
	);
}

test('a row reads running, its label and its line, past tooltips holding ">" and quotes', () => {
	expect(rowState(row('running', 'Ready', 'Coordinating today&#39;s board'))).toEqual({
		running: true,
		label: 'Ready',
		line: "Coordinating today's board",
	});
	expect(rowState(row('stopped', '<span>Connecting…</span>', ''))).toEqual({
		running: false,
		label: 'Connecting…',
		line: '',
	});
	expect(rowState('<div class="member running"></div>').running).toBe(false);
});

test('the path check fails on text, hidden elements and attributes, and counts only tooltips', async () => {
	const root = await mkdtemp(join(tmpdir(), 'summon-radio-forms-'));
	made.push(root);
	const forms = pathForms([root]);
	expect(forms).toContain(root.toLowerCase());
	expect(forms).toContain(root.replaceAll('\\', '/').toLowerCase());
	const upper = root.toUpperCase();
	expect(leaks(`<p>${upper}\\x</p>`, forms)).toEqual({ shown: [root.toLowerCase()], titles: 0 });
	expect(leaks(`<p hidden="">${root}</p>`, forms).shown).toHaveLength(1);
	expect(leaks(`<p data-cwd="${root}"></p>`, forms).shown).toHaveLength(1);
	expect(leaks(`<input placeholder="${root.replaceAll('\\', '/')}">`, forms).shown).toHaveLength(
		1,
	);
	const tooltip = `<small class="member-account" title="Claude configuration directory: ${root}\\home\\.claude.">Account: Default</small>`;
	expect(leaks(tooltip, forms)).toEqual({ shown: [], titles: 1 });
	expect(leaks(`${tooltip}<p>${root}</p>`, forms)).toEqual({
		shown: [root.toLowerCase()],
		titles: 1,
	});
	expect(leaks('<p>nothing private</p>', forms)).toEqual({ shown: [], titles: 0 });
	// Only a real attribute of a start tag is exempt (Roger #92330): text shaped like one, or a
	// title-like string inside another attribute's escaped value, still fails.
	expect(leaks(`<p> title="${root}"</p>`, forms)).toEqual({
		shown: [root.toLowerCase()],
		titles: 0,
	});
	expect(leaks(`<p data-note="a title=&quot;${root}&quot;"></p>`, forms).shown).toHaveLength(1);
	expect(leaks(`<!-- <b title="${root}"> -->`, forms).shown).toHaveLength(1);
	expect(leaks(`<script>x = '<b title="${root}">';</script>`, forms).shown).toHaveLength(1);
	expect(leaks(`<P TITLE="${root}">x</P>`, forms)).toEqual({ shown: [], titles: 1 });
});

test('only the provider pill may copy its title into aria-label (plan r5.3)', async () => {
	const root = await mkdtemp(join(tmpdir(), 'summon-radio-pill-'));
	made.push(root);
	const forms = pathForms([root]);
	const facts = `claude\nSonnet\n${root}\\projects\\simulated-app`;
	const pill = (tag: string, cls: string, title: string | null, label: string | null) =>
		`<${tag} class="${cls}"${title === null ? '' : ` title="${title}"`}${
			label === null ? '' : ` aria-label="${label}"`
		}>claude</${tag}>`;
	// member-heading.ts's pill, as Chrome serializes it: title, then the same text as aria-label.
	expect(leaks(pill('small', 'member-provider', facts, facts), forms)).toEqual({
		shown: [],
		titles: 2,
	});
	expect(leaks(pill('SMALL', 'x member-provider', facts, facts), forms).shown).toHaveLength(0);
	// Anything else still fails: no title, a different value, another element (Roger #92414),
	// or text shaped like the attribute.
	expect(leaks(pill('small', 'member-provider', null, facts), forms).shown).toHaveLength(1);
	expect(leaks(pill('small', 'member-provider', 'claude', facts), forms).shown).toHaveLength(1);
	expect(leaks(pill('small', 'member-account', facts, facts), forms).shown).toHaveLength(1);
	expect(leaks(pill('span', 'member-provider', facts, facts), forms).shown).toHaveLength(1);
	expect(
		leaks(`<small class="member-provider">aria-label="${facts}"</small>`, forms).shown,
	).toHaveLength(1);
});

/** A DevTools page stand-in on a local socket, answering each call with `reply(method)`. */
async function fakePage(
	reply: (method: string) => unknown,
): Promise<{ cdp: Cdp; received: string[]; stop: () => Promise<void> }> {
	const received: string[] = [];
	const server = Bun.serve({
		port: 0,
		fetch: (request, bun) =>
			bun.upgrade(request) ? undefined : new Response('', { status: 400 }),
		websocket: {
			message(socket, data) {
				const { id, method } = JSON.parse(String(data)) as { id: number; method: string };
				received.push(method);
				socket.send(JSON.stringify({ id, result: reply(method) }));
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

test('the path check fails when the document markup cannot be read', async () => {
	const page = await fakePage((method) =>
		method === 'DOM.getDocument' ? { root: { nodeId: 1 } } : { nodeId: 0 },
	);
	try {
		const failure = await checkNoPath(page.cdp, ['c:\\private'], 'step 3').then(
			() => '',
			(error: unknown) => (error instanceof Error ? error.message : String(error)),
		);
		expect(failure).toBe("step 3: the window's markup could not be read for the path check.");
		expect(page.received).toEqual(['DOM.getDocument', 'DOM.querySelector']);
	} finally {
		await page.stop();
	}
});

test('the path check failure names the form and the element, never a private value', async () => {
	const forms = [
		'c:\\users\\someone\\appdata\\local\\temp\\summon-radio-ab',
		'c:\\users\\someone',
	];
	const markup = `<html><body><p id="detail" class="a b">Mara · ${forms[0] ?? ''}\\x</p></body></html>`;
	const page = await fakePage((method) => {
		switch (method) {
			case 'DOM.getDocument':
				return { root: { nodeId: 1 } };
			case 'DOM.querySelector':
				return { nodeId: 2 };
			default:
				return { outerHTML: markup };
		}
	});
	try {
		const failure = await checkNoPath(page.cdp, forms, 'before recording').then(
			() => '',
			(error: unknown) => (error instanceof Error ? error.message : String(error)),
		);
		expect(failure).toBe(
			'before recording: the window shows a private path (form 1 of 2) in text after <p#detail.a.b>.',
		);
		expect(failure).not.toContain('someone');
	} finally {
		await page.stop();
	}
});

test('the allowlist adds only getOuterHTML and still refuses every way to run code', async () => {
	expect([...ALLOWED].sort()).toEqual([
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
	const page = await fakePage(() => ({ outerHTML: '<html></html>' }));
	const { cdp, received } = page;
	try {
		for (const method of [
			'Runtime.evaluate',
			'Runtime.callFunctionOn',
			'DOM.setAttributeValue',
			'DOM.setOuterHTML',
			'Page.reload',
		])
			expect(() => cdp.send(method)).toThrow(`CDP method not allowed: ${method}`);
		expect(await cdp.send('DOM.getOuterHTML', { nodeId: 1 })).toEqual({
			outerHTML: '<html></html>',
		});
		expect(received).toEqual(['DOM.getOuterHTML']);
	} finally {
		await page.stop();
	}
});

const ryan = JSON.parse(
	await readFile(join(import.meta.dir, '..', 'scripts', 'radio', 'ryan-2min.json'), 'utf8'),
) as { sessions?: string; store: { seats: Record<string, unknown>[] } };

function withSeats(change: (seat: Record<string, unknown>, index: number) => void): unknown {
	const copy = structuredClone(ryan);
	copy.store.seats.forEach(change);
	return copy;
}

test('a stand-in script names claude and codex seats, each with a status line', () => {
	const script = parseScript(ryan);
	expect(script.sessions).toBe('stand-in');
	expect(script.store.seats.map((seat) => seat.status)).toEqual([
		"Coordinating today's board",
		'Working on the task app',
		"Reviewing the team's changes",
	]);
	expect(parseScript({ ...ryan, sessions: undefined }).sessions).toBe('hibernated');
	expect(() => parseScript({ ...ryan, sessions: 'hibernated' })).toThrow(
		'"sessions" may only be "stand-in".',
	);
	expect(() =>
		parseScript(withSeats((seat, index) => index === 1 && (seat.provider = 'grok'))),
	).toThrow('Seat "Dex" uses grok; a stand-in script allows only claude and codex.');
	expect(() =>
		parseScript(withSeats((seat, index) => index === 2 && delete seat.status)),
	).toThrow('Seat "Lio" needs a "status" in a stand-in script.');
	expect(() =>
		parseScript(withSeats((seat, index) => index === 0 && (seat.status = '-h'))),
	).toThrow('A status may not start with "-".');
	const steps = (ryan as unknown as { steps: Record<string, unknown>[] }).steps;
	const select = { at: 1, do: 'select', seat: 'Mara' };
	const selecting = { ...ryan, steps: [steps[0], select, ...steps.slice(1)] };
	expect(() => parseScript(selecting)).toThrow(
		'a stand-in script may not select a seat; its header would show the run',
	);
	expect(() => parseScript({ ...selecting, sessions: undefined })).not.toThrow();
});

test('a seat write may change only its own runtime folder, for a seat in the roster', () => {
	const before = ['mara.json', join('runtime', 'mara', 'activity.json')];
	const after = [
		...before,
		join('runtime', 'mara', 'heartbeat.json'),
		join('runtime', 'zed', 'activity.json'),
		join('runtime', 'top.json'),
		join('events', 'room-1.json'),
		join('notes', 'today.md'),
	];
	expect(unexpectedChanges(before, after, 'notes', ['mara', 'dex'])).toEqual([
		join('runtime', 'zed', 'activity.json'),
		join('runtime', 'top.json'),
		join('events', 'room-1.json'),
	]);
	expect(unexpectedChanges(after, before, null, ['mara'])).toEqual([
		join('runtime', 'zed', 'activity.json'),
		join('runtime', 'top.json'),
		join('events', 'room-1.json'),
		join('notes', 'today.md'),
	]);
});
