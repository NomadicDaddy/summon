import { trimLinkTail } from './link-tail.ts';

export interface RoomFileLink {
	/** Offset of the visible link text in the post. */
	index: number;
	/** Visible link text, including any `:<line>` suffix. */
	label: string;
	/** The path sent to the opener, without the line suffix. */
	path: string;
}

const QUOTED = /(["`])([A-Za-z]:[\\/][^"`\r\n]*?)\1/gu;
// A drive path not glued to a word, a separator, `?`, `.` or `:` before it, so device namespaces
// (`\\?\C:\…`, `\\.\C:\…`) and drive-like text inside URLs or longer tokens never match.
const BARE = /(?<![\w\\/?.:%$])[A-Za-z]:[\\/][^\s"'`<>|*?]+/gu;
const LINE = /:\d+(?::\d+)?$/u;

const overlaps = (start: number, end: number, ranges: [number, number][]): boolean =>
	ranges.some(([from, to]) => start < to && from < end);

function fileLink(index: number, label: string): RoomFileLink | undefined {
	const path = label.replace(LINE, '');
	return path.length > 3 ? { index, label, path } : undefined;
}

/** Absolute Windows drive paths in a Room post, in text order, outside the given web links. */
export function roomFileLinks(
	text: string,
	webLinks: readonly { index: number; label: string }[],
): RoomFileLink[] {
	const taken: [number, number][] = webLinks.map((link) => [
		link.index,
		link.index + link.label.length,
	]);
	const links: RoomFileLink[] = [];
	for (const match of text.matchAll(QUOTED)) {
		const inner = match[2] ?? '';
		const start = match.index + 1;
		if (overlaps(match.index, match.index + match[0].length, taken)) continue;
		const link = fileLink(start, inner);
		if (!link) continue;
		links.push(link);
		taken.push([match.index, match.index + match[0].length]);
	}
	for (const match of text.matchAll(BARE)) {
		const label = trimLinkTail(match[0]);
		if (overlaps(match.index, match.index + label.length, taken)) continue;
		const link = fileLink(match.index, label);
		if (link) links.push(link);
	}
	return links.sort((a, b) => a.index - b.index);
}
