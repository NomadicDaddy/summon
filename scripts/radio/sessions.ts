// The player's part in a stand-in take (stand-in plan r4, amended by r5). Everything reaches the
// window through cdp.ts's allowlist: the window's own controls are clicked, and the window is read
// as markup. Nothing runs code in the page (plan r4 constraint 2).
import { resolveExecutable } from '../../src/executable.ts';
import { type Box, type Cdp, centreOf, type Point } from './cdp.ts';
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

/** True when a point lies inside a box. */
function inside(point: Point, box: Box): boolean {
	return point.x > box.left && point.x < box.right && point.y > box.top && point.y < box.bottom;
}

/**
 * Scroll a control into the part of its scrolling box that shows, and return its centre once it
 * has come to rest there. Being on the page isn't enough: Maintenance has a fixed footer, and a
 * control scrolled behind it has a place on the page, but a click there hits the footer.
 */
export async function scrollIntoBox(
	cdp: Pick<Cdp, 'box' | 'centre' | 'wheel'>,
	scroller: string,
	selector: string,
	label: string,
): Promise<Point> {
	const box = await waitFor(`${label}: ${scroller}`, 5_000, () => cdp.box(scroller));
	let last: Point | null = null;
	for (let turns = 0; turns < 40; turns++) {
		const point = await cdp.centre(selector);
		const shown = point !== null && inside(point, box);
		if (shown && last?.x === point.x && last.y === point.y) return point;
		// A wheel turn can glide past the control, so one above the box is scrolled back.
		const turn = point !== null && point.y <= box.top ? -200 : 400;
		if (!shown) await cdp.wheel(centreOf(box), turn);
		last = point;
		await Bun.sleep(50);
	}
	throw new Error(`${label}: ${selector} never came into view.`);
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
		await cdp.click(await scrollIntoBox(cdp, '.maint-body', selector, label));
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

export function decodeEntities(markup: string): string {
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
export const ATTRIBUTES = `(?:${ATTRIBUTE})*`;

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

/** Which seats weren't Ready, so that the take can keep what explains them. */
export class SeatsNotReadyError extends Error {
	readonly slugs: readonly string[];
	constructor(message: string, slugs: readonly string[]) {
		super(message);
		this.slugs = slugs;
	}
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
		throw new SeatsNotReadyError(
			`${label}: not every seat reads Ready with its status: ` +
				wrong.map(([slug, row]) => `${slug} "${row.label}" "${row.line}"`).join('; '),
			wrong.map(([slug]) => slug),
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
	let lastRefusal: Error | undefined;
	return waitFor('every seat to read Ready', 20_000, () =>
		checkReady(cdp, statuses, 'start').catch((error: unknown) => {
			if (error instanceof Error) lastRefusal = error;
			return null;
		}),
	).catch((error: unknown) => {
		const timeout = error instanceof Error ? error.message : String(error);
		const message = `${timeout} ${lastRefusal?.message ?? ''}`.trim();
		throw lastRefusal instanceof SeatsNotReadyError
			? new SeatsNotReadyError(message, lastRefusal.slugs)
			: new Error(message);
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

/** Each path's long form with either separator, lower-cased. Runs nothing, so it cannot fail. */
export function longForms(paths: readonly string[]): string[] {
	return [
		...new Set(
			paths.flatMap((path) => [path.toLowerCase(), path.replaceAll('\\', '/').toLowerCase()]),
		),
	];
}

/** Each path in long and 8.3 form, with either separator, lower-cased, for the markup check. */
export function pathForms(paths: readonly string[]): string[] {
	const withShorts = paths.flatMap((path) => {
		const short = pwsh(
			'(New-Object -ComObject Scripting.FileSystemObject).GetFolder($env:RADIO_PATH).ShortPath',
			{ RADIO_PATH: path },
		).trim();
		return short ? [path, short] : [path];
	});
	return longForms(withShorts);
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
