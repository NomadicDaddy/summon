// When each character of a `type` step lands (stand-in plan r5.8; Phillip #92868: "the typing is
// too mechanical"). People type in bursts: letters inside a word come quickly and unevenly, a word
// starts after a short pause, and a sentence break takes longer. The rhythm is drawn from a small
// PRNG seeded by the text, so every take of a script types the same way, and the gaps are scaled
// so the last character still lands at (length - 1) / cps: a step's span is what it always was.

/** Extra weight before a character, by the character typed just before it. */
const PAUSE_AFTER: Record<string, number> = {
	' ': 0.9,
	',': 2.2,
	':': 2.2,
	';': 2.2,
	'.': 3.4,
	'?': 3.4,
	'!': 3.4,
};
/** A word start that also gets a short "thinking" pause, about one in this many. */
const THINK_EVERY = 6;
const THINK = 2.5;

/** FNV-1a over the text's UTF-16 units: a stable seed for the text's rhythm. */
function seedOf(text: string): number {
	let hash = 0x811c9dc5;
	for (let index = 0; index < text.length; index++) {
		hash ^= text.charCodeAt(index);
		hash = Math.imul(hash, 0x01000193);
	}
	return hash >>> 0;
}

/** mulberry32: a small, well-mixed generator of numbers in [0, 1). */
function generator(seed: number): () => number {
	let state = seed;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let value = Math.imul(state ^ (state >>> 15), 1 | state);
		value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
		return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
	};
}

/** Each character's offset from the step's start, in seconds: 0 first, then increasing. */
export function typingSchedule(text: string, cps: number): number[] {
	const characters = Array.from(text);
	if (characters.length <= 1) return characters.map(() => 0);
	const random = generator(seedOf(text));
	const weights: number[] = [];
	for (let index = 1; index < characters.length; index++) {
		const previous = characters[index - 1] ?? '';
		let weight = 0.6 + random() * 0.8 + (PAUSE_AFTER[previous] ?? 0);
		if (previous === ' ' && random() < 1 / THINK_EVERY) weight += THINK;
		weights.push(weight);
	}
	const span = (characters.length - 1) / cps;
	const total = weights.reduce((sum, weight) => sum + weight, 0);
	const offsets = [0];
	let at = 0;
	for (const weight of weights) {
		at += (weight / total) * span;
		offsets.push(at);
	}
	// Floating-point sums drift; the last character lands exactly where the plain rate put it.
	offsets[offsets.length - 1] = span;
	return offsets;
}
