import type { TeamSnapshot } from '../../src/desktop/types.ts';
import type { LocalEvent } from '../../src/local-room.ts';

import { setupRoom } from '../../src/desktop/room.ts';

// One post for each case of the collapse view (Phillip #67393, #67408). #5, #6, #9 and #12 fold;
// the rest stay open. #9 is Phillip's own example: a reply to a teammate's post, to two others.
const post = (
	id: number,
	kind: LocalEvent['sender']['kind'],
	sender: string,
	text: string,
	extra: Partial<LocalEvent> = {},
): LocalEvent => ({
	at: '2026-11-26T20:43:00.000Z',
	id,
	replyTo: null,
	sender: { id: sender, kind },
	source: 'local',
	text,
	...extra,
});
const events: LocalEvent[] = [
	post(1, 'user', 'operator', '@jimmy can we have a team room toggle?'),
	post(2, 'agent', 'jimmy', '@operator Yes, building it now.', { replyTo: 1 }),
	post(3, 'agent', 'jimmy', '@roger please review once it is built.', { replyTo: 1 }),
	post(4, 'agent', 'morticia', 'PASS at source scope for b3051af. No mentions here.'),
	post(5, 'agent', 'roger', '@carl Changes requested on the LaCie plan r1.\nSecond line.'),
	post(6, 'cli', 'CLI', 'aidd run finished: lockstep, validate, completed. @steward'),
	post(7, 'agent', 'steward', '@operator @carl Slot C is free.'),
	post(8, 'agent', 'dave', '📣 FOR YOU\n\nThe Inn backup ran. @carl FYI.'),
	post(9, 'agent', 'carl', "@morticia @roger Thanks, Morticia: your nit is right.\nIt's taken.", {
		replyTo: 4,
	}),
	post(10, 'agent', 'alice', 'May I run the slot B gate? @steward', {
		question: { allowFreeform: false, choices: ['Yes', 'No'], kind: 'approval' },
	}),
	post(11, 'agent', 'hugo', '@all restart is done.'),
	post(12, 'agent', 'edgar', '@alice please check https://example.com/a and #67388.'),
	// The operator's approval of #5: drawn on #5's thumbs-up, which must show while #5 is folded.
	post(13, 'user', 'operator', '👍', { replyTo: 5 }),
	// A reply to that approval is a reply to the operator, so it stays open.
	post(14, 'agent', 'carl', '@roger noted, taking it now.', { replyTo: 13 }),
	// Its only mention is in inline code, which addresses nobody, so it stays open.
	post(15, 'agent', 'alice', 'Bumped `@types/node` to 24; nothing for anyone.'),
	// A group broadcast stays open like @all (Phillip, in console).
	post(16, 'agent', 'steward', '@online please post your status.'),
	post(
		17,
		'agent',
		'roger',
		'R23 REVISE on exact 5aa53e4 (tree 7336018). 5Q-3: findRuleWithSelector skips a merged predecessor and can delete an earlier unrelated exact selector. For .x{color:red}@layer utilities{.a,.x{color:blue}@supports (display:grid){.x{color:green}}}, it skips the merged tail and removes the unlayered red rule, changing cascade precedence. Only remove an exact fallback that immediately precedes its @supports as a sibling in the same block. Add that mixed-layer fixture and retain the first-rule-in-layer case. I verified the gate wiring and did not run the gate. Report: .aidd/reports/spirit/20261203-css-fallback-strip-5aa53e4-roger.md.',
	),
	post(18, 'agent', 'alice', '@roger That leaves the earlier @layer rule intact.'),
	post(19, 'agent', 'roger', '@newcomer Welcome.'),
];

const bridge = {
	roomTail: () => Promise.resolve(0),
	roomRead: (after: number) => {
		const page = events.filter((event) => event.id > after);
		return Promise.resolve({
			events: page,
			nextCursor: page.at(-1)?.id ?? after,
			more: false,
			paused: false,
			communication: { paused: false, changedAt: 0, attribution: null },
		});
	},
	roomBefore: () => Promise.resolve({ events: [], nextBefore: 1, more: false }),
	roomReplies: () => Promise.resolve({}),
	roomUnread: () => Promise.resolve({ firstUnread: null, unread: 0, known: true }),
	roomSend: () => Promise.resolve(events[0]),
	onImagePaste: () => undefined,
	macros: () => Promise.resolve([]),
};
Object.assign(window, { team: bridge });
const update = setupRoom();
const roster = ['alice', 'carl', 'morticia', 'roger', 'steward'].map((slug) => ({
	name: slug,
	slug,
}));
const setRoster = (stage: 'empty' | 'initial' | 'updated'): void => {
	const agents =
		stage === 'empty'
			? []
			: stage === 'initial'
				? roster
				: [
						...roster.filter(({ slug }) => slug !== 'roger'),
						{ name: 'Newcomer', slug: 'newcomer' },
					];
	update({ agents, operator: null, team: undefined } as unknown as TeamSnapshot);
};
Object.assign(window, { roomCollapseSetRoster: setRoster });
setRoster('empty');
document.title = 'ROOM_COLLAPSE_READY';
