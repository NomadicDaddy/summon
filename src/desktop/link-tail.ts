/** Strip trailing sentence punctuation and unbalanced closing brackets from a linked token. */
export function trimLinkTail(value: string): string {
	let label = value;
	let previous: string;
	do {
		previous = label;
		label = label.replace(/[.,;:!?]+$/u, '');
		for (const [open, close] of [
			['(', ')'],
			['[', ']'],
			['{', '}'],
		] as const) {
			while (label.endsWith(close) && label.split(close).length > label.split(open).length)
				label = label.slice(0, -1);
		}
	} while (label !== previous);
	return label;
}
