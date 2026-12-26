import type { Nodes } from 'mdast';

import { fromMarkdown } from 'mdast-util-from-markdown';

/** Hide Markdown code while preserving the offsets used to exclude links from mentions. */
export function maskRoomCode(text: string): string {
	if (!text.includes('`') && !text.includes('~~~')) return text;

	const pending: Nodes[] = [fromMarkdown(text)];
	const spans: { start: number; end: number }[] = [];
	while (pending.length > 0) {
		const node = pending.pop();
		if (!node) break;
		if (node.type === 'code' || node.type === 'inlineCode') {
			const start = node.position?.start.offset;
			const end = node.position?.end.offset;
			if (start === undefined || end === undefined) continue;
			if (
				node.type === 'code' &&
				!text.startsWith('```', start) &&
				!text.startsWith('~~~', start)
			)
				continue;
			spans.push({ start, end });
		} else if ('children' in node) {
			pending.push(...node.children);
		}
	}

	const parts: string[] = [];
	let offset = 0;
	for (const { start, end } of spans.sort((a, b) => a.start - b.start)) {
		parts.push(text.slice(offset, start), text.slice(start, end).replace(/[^\r\n]/g, ' '));
		offset = end;
	}
	parts.push(text.slice(offset));
	return parts.join('');
}

const KEPT_TEXTS = 4096;
const addressableByText = new Map<string, string>();

/**
 * Quoted examples and code are not assignments to their mentioned names. Every check of every
 * teammate reads each unread post again, so the answer for a text is kept; the oldest goes first.
 */
export function addressableText(text: string): string {
	const known = addressableByText.get(text);
	if (known !== undefined) return known;
	const originalLines = text.split('\n');
	const addressable = maskRoomCode(text)
		.split('\n')
		.filter((_, index) => !/^\s*>/.test(originalLines[index] ?? ''))
		.join('\n')
		.replace(/"[^"\n]*"/g, '');
	const oldest =
		addressableByText.size >= KEPT_TEXTS ? addressableByText.keys().next().value : undefined;
	if (oldest !== undefined) addressableByText.delete(oldest);
	addressableByText.set(text, addressable);
	return addressable;
}
