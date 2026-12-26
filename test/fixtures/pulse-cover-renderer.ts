import type { TeamAgent } from '../../src/desktop/types.ts';

import { setupBoardToggle } from '../../src/desktop/board-panel.ts';
import { memberRow } from '../../src/desktop/member-identity.ts';
import { setupPulse } from '../../src/desktop/pulse-view.ts';
import { element } from '../../src/desktop/required-element.ts';

/*
 * Pulse over a selected teammate's session, drawn again as the Team Window does on every snapshot.
 * The Board is the real one: closed, it still writes its hidden attribute each time.
 */
const never = new Promise<never>(() => undefined);
const team = {
	pulse: () => Promise.resolve({ links: [], questions: [], slots: [] }),
	settings: () => Promise.resolve({}),
};
Object.defineProperty(window, 'team', { value: team });
const updateBoard = setupBoardToggle(
	() => never,
	() => null,
	{} as Parameters<typeof setupBoardToggle>[2],
);
const updatePulse = setupPulse(() => Promise.resolve(true));
const agents = ['Carl', 'Dave'].map((name): TeamAgent => ({
	cwd: 'D:/work',
	name,
	provider: 'claude',
	slug: name.toLowerCase(),
	status: 'running',
}));
const settled = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 50));
/** What the operator sees after a snapshot. */
async function snapshot(selected: string, members = agents) {
	element('roster').replaceChildren(...members.map((agent) => memberRow(agent, selected)));
	updateBoard();
	updatePulse({ agents: members, selected });
	await settled();
	return seen();
}
function seen() {
	const box = element('pulse').getBoundingClientRect();
	const covers = (id: string): boolean => {
		const under = element(id).getBoundingClientRect();
		return box.top <= under.top && box.bottom >= under.bottom && element(id).inert;
	};
	return {
		covers: ['toolbar', 'terminals', 'agent-quick-replies'].every(covers),
		current: document.querySelector<HTMLElement>('.member[aria-current="true"]')?.dataset[
			'slug'
		],
		pulse: !element('pulse').hidden,
		status: getComputedStyle(element('status')).visibility,
	};
}

/** Ctrl+P, pressed where the keyboard is. */
function pressKey(): void {
	const press = { bubbles: true, cancelable: true, code: 'KeyP', ctrlKey: true };
	(document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent('keydown', press));
}
/** Ctrl+P twice from a field: whether Pulse shows and where the keyboard is, after each press. */
function pressTwice(field: HTMLElement) {
	field.focus();
	return [1, 2].map(() => {
		pressKey();
		const at = document.activeElement;
		return [seen().pulse, at === field ? 'field' : at?.id];
	});
}

async function measure(): Promise<void> {
	const session = await snapshot('carl');
	element('pulse-toggle').click();
	const asked = seen();
	const afterActivity = await snapshot('carl');
	element('board-toggle').click();
	await settled();
	const board = seen().pulse;
	element('board-toggle').click();
	element('pulse-toggle').click();
	element('pulse-toggle').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
	const back = seen();
	const terminal = document.createElement('textarea');
	element('terminals').append(terminal);
	const keyFromSession = pressTwice(terminal);
	terminal.focus();
	pressKey();
	document.querySelector<HTMLElement>('.pulse-seat')?.click();
	const cardHasKeyboard = element('pulse').contains(document.activeElement);
	pressKey();
	const keyFromCard = [cardHasKeyboard, document.activeElement === terminal];
	const message = document.createElement('textarea');
	document.body.append(message);
	const keyFromMessage = pressTwice(message);
	const nobody = (await snapshot('')).pulse;
	const noTeammates = (await snapshot('', [])).pulse;
	document.title = `PULSE_COVER ${JSON.stringify({ afterActivity, asked, back, board, height: innerHeight, keyFromCard, keyFromMessage, keyFromSession, nobody, noTeammates, session, width: innerWidth })}`;
}
void measure();
