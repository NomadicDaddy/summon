// The stand-in take's path check (stand-in plan r5.1, r5.3): the window's whole markup must hold no
// form of the run root or the user's home, except in tooltips the screencast can't capture.
import type { Cdp } from './cdp.ts';

import { formLabel, whereShown } from './path-where.ts';
import { ATTRIBUTES, decodeEntities } from './sessions.ts';

// Comments and script or style bodies are raw text, matched first so a tag-shaped string inside
// them is never read as a tag and stays fully checked. Every other start tag is read attribute by
// attribute, so only a real attribute is ever taken out of it.
const RAW_TEXT = String.raw`<!--[\s\S]*?-->|<(script|style)\b[\s\S]*?</\1\s*>`;
const START_TAG = String.raw`<[A-Za-z][^\s/>]*${ATTRIBUTES}\s*/?>`;
const RAW_OR_TAG = new RegExp(`${RAW_TEXT}|${START_TAG}`, 'gi');
const ONE_ATTRIBUTE = /\s([^\s=>/]+)(?:="([^"]*)")?/g;

/**
 * The roster's provider pill copies its tooltip into `aria-label` for screen readers
 * (member-heading.ts). On that element alone, an `aria-label` equal to the tag's `title` is the
 * tooltip's accessible copy, never drawn (plan r5.3, scoped to the pill by Roger #92414).
 */
function pillCopy(tag: string, attributes: ReadonlyMap<string, string>): boolean {
	const title = attributes.get('title');
	return (
		/^<small\s/i.test(tag) &&
		(attributes.get('class') ?? '').split(/\s+/).includes('member-provider') &&
		title !== undefined &&
		attributes.get('aria-label') === title
	);
}

/**
 * The markup with every start tag's `title` attributes removed, and the provider pill's matching
 * `aria-label`, plus those attributes' values.
 */
function withoutTitles(markup: string): { rest: string; titles: string[] } {
	const titles: string[] = [];
	const rest = markup.replace(RAW_OR_TAG, (tag: string, raw?: string) => {
		if (raw !== undefined || tag.startsWith('<!--')) return tag;
		const attributes = new Map(
			[...tag.matchAll(ONE_ATTRIBUTE)].map(([, name = '', value = '']) => [
				name.toLowerCase(),
				value,
			]),
		);
		const exempt = new Set(pillCopy(tag, attributes) ? ['title', 'aria-label'] : ['title']);
		return tag.replace(ONE_ATTRIBUTE, (attribute: string, name: string, value?: string) => {
			if (!exempt.has(name.toLowerCase())) return attribute;
			titles.push(value ?? '');
			return '';
		});
	});
	return { rest, titles };
}

function decoded(markup: string): string {
	return decodeEntities(markup).toLowerCase();
}

export interface Leaks {
	/** Forms in text or any other attribute, hidden elements included: a failure. */
	shown: string[];
	/** How many exempt attributes hold a form: tooltips, and the pill's copy, never drawn. */
	titles: number;
}

/**
 * Where the forms appear in a document's markup. `title` is exempt (stand-in plan r5.1): Summon's
 * roster names each seat's folders in tooltips, a native window Page.startScreencast never
 * composites, and no recorded step hovers the roster. So is the provider pill's `aria-label` copy
 * of its title (r5.3). Those are counted.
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
	const [first] = found.shown;
	if (first !== undefined) {
		const where = whereShown(decoded(withoutTitles(markup).rest), forms);
		throw new Error(
			`${label}: the window shows a private path (${formLabel(forms, first)}) in ${where}.`,
		);
	}
	return found.titles;
}
