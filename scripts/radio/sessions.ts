// The player's part in a stand-in take (stand-in plan r4, amended by r5). Everything reaches the
// window through cdp.ts's allowlist: the window's own controls are clicked, and the window is read
// as markup. Nothing runs code in the page (plan r4 constraint 2).
import type { Cdp, Point } from './cdp.ts';

import { resolveExecutable } from '../../src/executable.ts';
import { waitFor } from './window.ts';

const PREFERENCES = ['#maint-show-coverage', '#maint-show-progress', '#maint-show-delivery'];

async function clickShown(
	cdp: Cdp,
	selector: string,
	label: string,
	button: 'left' | 'right' = 'left',
): Promise<void> {
	const point = await waitFor(`${label}: ${selector}`, 5_000, () => cdp.centre(selector));
	await cdp.click(point, button);
}

/** True when a point lies inside the window's 1920x1080 page. */
function onPage(point: Point): boolean {
	return point.x > 0 && point.y > 0 && point.x < 1920 && point.y < 1080;
}

/**
 * Untick the three sidebar Display options in the take's fresh profile (Phillip's note 2), by the
 * window's own checkboxes, whose change handlers apply and save each one. Before recording starts.
 * Returns what the window then shows, for results.json.
 */
export async function hidePreferences(cdp: Cdp): Promise<Record<string, boolean>> {
	const label = 'the sidebar preferences';
	await clickShown(cdp, '#maintenance-toggle', label);
	await clickShown(cdp, '#maint-tab-team', label);
	for (const selector of PREFERENCES) {
		if (!(await cdp.matches(`${selector}:checked`)))
			throw new Error(`${label}: ${selector} is not ticked in a fresh profile.`);
		const body = await waitFor(`${label}: .maint-body`, 5_000, () => cdp.centre('.maint-body'));
		let point = await cdp.centre(selector);
		for (let turns = 0; turns < 40 && (!point || !onPage(point)); turns++) {
			await cdp.wheel(body, 400);
			await Bun.sleep(50);
			point = await cdp.centre(selector);
		}
		if (!point || !onPage(point))
			throw new Error(`${label}: ${selector} never came into view.`);
		await cdp.click(point);
	}
	await clickShown(cdp, '#maint-close', label);
	let noneTicked = true;
	for (const selector of PREFERENCES)
		if (await cdp.matches(`${selector}:checked`)) noneTicked = false;
	const shown = {
		coverageHidden: (await cdp.centre('#roster-coverage')) === null,
		progressHidden: (await cdp.centre('#roster-progress')) === null,
		deliveryOff: await cdp.matches('body[data-delivery-alerts="off"]'),
		noneTicked,
	};
	const wrong = Object.entries(shown).filter(([, value]) => !value);
	if (wrong.length)
		throw new Error(`${label}: not applied (${wrong.map(([k]) => k).join(', ')}).`);
	return shown;
}

function rowSelector(slug: string): string {
	return `#roster button.member[data-slug="${slug}"]`;
}

const ENTITIES: Record<string, string> = {
	'&amp;': '&',
	'&lt;': '<',
	'&gt;': '>',
	'&quot;': '"',
	'&#39;': "'",
	'&nbsp;': ' ',
};

function decodeEntities(markup: string): string {
	return markup.replace(/&(?:amp|lt|gt|quot|#39|nbsp);/g, (entity) => ENTITIES[entity] ?? entity);
}

/** The visible text of an element's inner markup: tags removed, entities decoded, spaces collapsed. */
function text(inner: string): string {
	return decodeEntities(inner.replace(/<[^>]*>/g, ''))
		.replace(/\s+/g, ' ')
		.trim();
}

export interface RowState {
	running: boolean;
	label: string;
	line: string;
}

// Serialized attribute values never hold a raw quote, so `name="…"` pairs are read whole and a
// '>' inside a tooltip cannot end a tag early.
const ATTRIBUTE = String.raw`\s[^\s=>/]+(?:="[^"]*")?`;
const ATTRIBUTES = `(?:${ATTRIBUTE})*`;

/** A roster row's state, read from its markup (member-identity.ts). */
export function rowState(markup: string): RowState {
	const button = new RegExp(String.raw`^<button(${ATTRIBUTES})\s*>`).exec(markup)?.[1] ?? '';
	const classes = /\sclass="([^"]*)"/.exec(button)?.[1]?.split(/\s+/) ?? [];
	const part = (name: string): string =>
		text(
			new RegExp(String.raw`<small class="${name}"${ATTRIBUTES}\s*>([\s\S]*?)</small>`).exec(
				markup,
			)?.[1] ?? '',
		);
	return {
		running: classes.includes('running'),
		label: part('member-state'),
		line: part('working-on'),
	};
}

/** Every seat's row; throws unless each reads Ready with its own status line. */
export async function checkReady(
	cdp: Cdp,
	statuses: Readonly<Record<string, string>>,
	label: string,
): Promise<Record<string, RowState>> {
	const rows: Record<string, RowState> = {};
	for (const slug of Object.keys(statuses)) {
		const markup = await cdp.markup(rowSelector(slug));
		if (!markup) throw new Error(`${label}: the roster has no row for ${slug}.`);
		rows[slug] = rowState(markup);
	}
	const wrong = Object.entries(rows).filter(
		([slug, row]) => !row.running || row.label !== 'Ready' || row.line !== statuses[slug],
	);
	if (wrong.length)
		throw new Error(
			`${label}: not every seat reads Ready with its status: ` +
				wrong.map(([slug, row]) => `${slug} "${row.label}" "${row.line}"`).join('; '),
		);
	return rows;
}

const SELECTED_ROW = '#roster button.member[aria-current="true"]';

/**
 * Start each seat the way a person does without selecting it (stand-in plan r5.2): run the launch
 * check, right-click its row, then the menu's own Summon item (teammate-menu.ts, which starts with
 * `select` false). A selected seat's session header shows its folder, which in a stand-in take is
 * inside the run root, so no seat may be selected. Then wait for every row to read Ready.
 */
export async function startSeats(
	cdp: Cdp,
	statuses: Readonly<Record<string, string>>,
	launchCheck: () => Promise<void>,
): Promise<Record<string, RowState>> {
	if (await cdp.matches(SELECTED_ROW))
		throw new Error('A seat is selected before the start; its header would show its folder.');
	for (const slug of Object.keys(statuses)) {
		await launchCheck();
		const label = `starting ${slug}`;
		await clickShown(cdp, rowSelector(slug), label, 'right');
		await clickShown(cdp, '#teammate-menu button[data-action="start"]', label);
		if (await cdp.matches(SELECTED_ROW))
			throw new Error(`${label}: starting from the row menu selected a seat.`);
	}
	// The wait's own timeout names the wait; the last check's refusal says which rows were wrong.
	let lastRefusal = '';
	return waitFor('every seat to read Ready', 20_000, () =>
		checkReady(cdp, statuses, 'start').catch((error: unknown) => {
			if (error instanceof Error) lastRefusal = error.message;
			return null;
		}),
	).catch((error: unknown) => {
		const timeout = error instanceof Error ? error.message : String(error);
		throw new Error(`${timeout} ${lastRefusal}`.trim());
	});
}

/** Run pwsh (found on this process's PATH, never WindowsApps) with `values` as RADIO_* variables. */
function pwsh(command: string, values: Record<string, string>): string {
	const exe = resolveExecutable('pwsh');
	if (!exe || /[\\/]windowsapps[\\/]/i.test(exe)) throw new Error('pwsh was not found.');
	const result = Bun.spawnSync([exe, '-NoProfile', '-NonInteractive', '-Command', command], {
		env: { ...process.env, ...values },
		stdout: 'pipe',
		stderr: 'pipe',
	});
	if (result.exitCode !== 0) throw new Error(`pwsh failed: ${result.stderr.toString().trim()}`);
	return result.stdout.toString();
}

/** Each path in long and 8.3 form, with either separator, lower-cased, for the markup check. */
export function pathForms(paths: readonly string[]): string[] {
	const forms = new Set<string>();
	for (const path of paths) {
		const short = pwsh(
			'(New-Object -ComObject Scripting.FileSystemObject).GetFolder($env:RADIO_PATH).ShortPath',
			{ RADIO_PATH: path },
		).trim();
		for (const form of [path, short].filter(Boolean)) {
			forms.add(form.toLowerCase());
			forms.add(form.replaceAll('\\', '/').toLowerCase());
		}
	}
	return [...forms];
}

// Comments and script or style bodies are raw text, matched first so a tag-shaped string inside
// them is never read as a tag and stays fully checked. Every other start tag is read attribute by
// attribute, so only a real attribute is ever taken out of it.
const RAW_TEXT = String.raw`<!--[\s\S]*?-->|<(script|style)\b[\s\S]*?</\1\s*>`;
const START_TAG = String.raw`<[A-Za-z][^\s/>]*${ATTRIBUTES}\s*/?>`;
const RAW_OR_TAG = new RegExp(`${RAW_TEXT}|${START_TAG}`, 'gi');
const ONE_ATTRIBUTE = /\s([^\s=>/]+)(?:="([^"]*)")?/g;

/** The markup with every start tag's `title` attributes removed, and those attributes' values. */
function withoutTitles(markup: string): { rest: string; titles: string[] } {
	const titles: string[] = [];
	const rest = markup.replace(RAW_OR_TAG, (tag: string, raw?: string) =>
		raw !== undefined || tag.startsWith('<!--')
			? tag
			: tag.replace(ONE_ATTRIBUTE, (attribute: string, name: string, value?: string) => {
					if (name.toLowerCase() !== 'title') return attribute;
					titles.push(value ?? '');
					return '';
				}),
	);
	return { rest, titles };
}

function decoded(markup: string): string {
	return decodeEntities(markup).toLowerCase();
}

export interface Leaks {
	/** Forms found in text or any attribute but `title`, hidden elements included: a failure. */
	shown: string[];
	/** How many `title` attributes hold a form: native tooltips the screencast cannot capture. */
	titles: number;
}

/**
 * Where the forms appear in a document's markup. `title` is the one exception (stand-in plan r5.1):
 * Summon's roster row names each Claude seat's config folder in a tooltip, which is a native window
 * Page.startScreencast never composites, and no recorded step hovers the roster. Those are counted.
 */
export function leaks(markup: string, forms: readonly string[]): Leaks {
	const { rest, titles } = withoutTitles(markup);
	const shownText = decoded(rest);
	return {
		shown: forms.filter((form) => shownText.includes(form)),
		titles: titles.filter((value) => forms.some((form) => decoded(value).includes(form)))
			.length,
	};
}

/** The tag a shown form sits in, up to 160 characters, with every form replaced by `<private>`. */
export function whereShown(markup: string, forms: readonly string[]): string {
	const text = decoded(withoutTitles(markup).rest);
	const at = Math.min(...forms.map((form) => text.indexOf(form)).filter((index) => index >= 0));
	if (!Number.isFinite(at)) return '';
	const from = Math.max(0, text.lastIndexOf('<', at));
	let context = text.slice(from, from + 400);
	for (const form of forms) context = context.replaceAll(form, '<private>');
	return context.slice(0, 160);
}

/** Throw if the document shows any form of a private path; return the tooltip count. */
export async function checkNoPath(
	cdp: Cdp,
	forms: readonly string[],
	label: string,
): Promise<number> {
	const markup = await cdp.markup('html');
	if (!markup)
		throw new Error(`${label}: the window's markup could not be read for the path check.`);
	const found = leaks(markup, forms);
	if (found.shown.length)
		throw new Error(
			`${label}: the window shows a private path (${found.shown[0] ?? ''}), in: ${whereShown(markup, forms)}`,
		);
	return found.titles;
}

/** Processes still running from an exe under the run root, by pid (Morticia #92241 finding 2). */
export function standInSurvivors(runRoot: string): number[] {
	const out = pwsh(
		'Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -and ' +
			"$_.ExecutablePath.StartsWith($env:RADIO_ROOT + '\\', 'OrdinalIgnoreCase') } | " +
			'ForEach-Object { $_.ProcessId }',
		{ RADIO_ROOT: runRoot },
	);
	return out.split(/\s+/).filter(Boolean).map(Number);
}
