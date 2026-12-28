import type { PulseReading } from '../../src/desktop/pulse-types.ts';
import type { TeamAgent } from '../../src/desktop/types.ts';

import { setupPulse } from '../../src/desktop/pulse-view.ts';
import { element } from '../../src/desktop/required-element.ts';

/* What travels in Pulse as posts and mail arrive, counted at each step of their way. */
const seat = (slug: string) => ({ kind: 'seat' as const, slug });
const room = { kind: 'room' as const };
const names = ['Carl', 'Dave', 'Edgar', 'Hugo', 'Jeb', 'Mira', 'Roger'];
const agents = names.map((name): TeamAgent => ({
	cwd: 'D:/work',
	name,
	provider: 'claude',
	slug: name.toLowerCase(),
	status: 'running',
}));
const everyone = agents.map(({ slug }) => seat(slug));
const reading: PulseReading = { links: [], mails: [], questions: [], slots: [], turns: [] };
let pulseMotion: 'full' | 'reduced' = 'full';
const team = {
	pulse: () => Promise.resolve(structuredClone(reading)),
	settings: () => Promise.resolve({ pulseMotion }),
	teamActivity: () => Promise.resolve([]),
};
Object.defineProperty(window, 'team', { value: team });

// The real clock would take half a minute: read forty times as often, and travel four times as fast.
const every = window.setInterval.bind(window);
window.setInterval = ((run: () => void, ms: number) =>
	every(run, ms / 40)) as typeof window.setInterval;
every(() => {
	for (const animation of document.getAnimations()) animation.playbackRate = 4;
}, 10);

const ring = (): Element => document.querySelector('.pulse-ring') ?? document.body;
const count = (sign: string): number => ring().querySelectorAll(sign).length;
const POST = '.pulse-traveler.is-post';
const MAIL = '.pulse-traveler.is-mail';

/** Every different count of posts and mail on their way, in order, until nothing moves again. */
async function steps(): Promise<string[]> {
	const seen: string[] = [];
	for (let look = 0; look < 400; look++) {
		const now = `${count(POST)} posts, ${count(MAIL)} mails`;
		if (now !== (seen.at(-1) ?? '0 posts, 0 mails')) seen.push(now);
		if (seen.length > 0 && now === '0 posts, 0 mails') return seen;
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
	return [...seen, 'still moving'];
}

let next = 1;
/** Later for each new one, so that the newest is always the same. */
const nextAt = (): number => Date.now() + next;
const post = (
	from: string,
	to: PulseReading['links'][number]['to'],
	onward: ReturnType<typeof seat>[] = [],
) => {
	reading.links.push({ at: nextAt(), id: next++, from: seat(from), to, onward });
};
const mail = (from: string, to: string, at = nextAt()) => {
	reading.mails.push({ id: `mail-${next++}`, at, from, to });
};

async function measure(): Promise<void> {
	const update = setupPulse(() => Promise.resolve(true));
	post('carl', room);
	mail('carl', 'dave');
	update({ agents, selected: '' });
	await new Promise((resolve) => setTimeout(resolve, 200));
	// Found late, as handled mail is when Pulse opens: history, so it doesn't move.
	mail('dave', 'carl', Date.now() - 60_000);
	const history = `${count(POST)} posts, ${count(MAIL)} mails`;
	mail('carl', 'dave');
	const oneMail = await steps();
	post('carl', room, everyone.slice(1));
	const toAll = await steps();
	post('carl', seat('dave'), [seat('jeb'), seat('mira'), seat('roger')]);
	const replyToMore = await steps();
	post('carl', room);
	const toNobody = await steps();
	for (const { slug } of everyone) {
		post(slug, room);
		mail(slug, slug === 'carl' ? 'dave' : 'carl');
	}
	mail('carl', 'somebody-who-left');
	const many = (await steps())[0];
	pulseMotion = 'reduced';
	post('carl', seat('dave'), [seat('mira')]);
	mail('hugo', 'mira');
	let flashes = 0;
	for (let look = 0; look < 150 && flashes === 0; look++) {
		await new Promise((resolve) => setTimeout(resolve, 20));
		flashes = count('.pulse-flash');
	}
	const legend = [...document.querySelectorAll('.pulse-legend li')].map((item) =>
		item.querySelector('.pulse-dot, .pulse-unread')
			? item.lastChild?.textContent
			: item.textContent,
	);
	document.title = `PULSE_MOVES ${JSON.stringify({ flashes, height: innerHeight, history, legend, many, oneMail, replyToMore, toAll, toNobody, still: count('.pulse-line'), width: innerWidth, shown: !element('pulse').hidden })}`;
}
void measure();
