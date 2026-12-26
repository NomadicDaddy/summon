import type { LaunchChoiceView } from '../../src/desktop/launch-choice-types.ts';
import type { TeamAgent } from '../../src/desktop/types.ts';
import type { LaunchChoice } from '../../src/launch-choice.ts';

import { setupLaunchChoiceDialog } from '../../src/desktop/launch-choice-dialog.ts';
import { memberRow } from '../../src/desktop/member-identity.ts';
import { element } from '../../src/desktop/required-element.ts';

/* The model and effort dialog over the real page: picked, sent, refused, and closed again. */
const efforts = ['low', 'medium', 'high'];
let view: LaunchChoiceView = {
	options: { models: [{ id: 'opus', label: 'Opus', efforts }], efforts },
	choice: {},
	launch: 'first',
};
const sent: { launch: string | null; choice: LaunchChoice }[] = [];
let refuse = false;
const team = {
	launchChoice: () => Promise.resolve(structuredClone(view)),
	setLaunchChoice: (_slug: string, launch: string | null, choice: LaunchChoice) => {
		sent.push({ launch, choice });
		if (refuse) return Promise.reject(new Error('Please look again.'));
		const result = { phase: 'waiting', at: 1, text: 'Waiting.', previous: {} } as const;
		view = { ...view, choice, launch: 'second', result };
		return Promise.resolve(result);
	},
};
Object.defineProperty(window, 'team', { value: team });

const carl: TeamAgent = {
	cwd: 'D:/work',
	name: 'Carl',
	provider: 'claude',
	slug: 'carl',
	status: 'running',
};
const drawRoster = (): void => element('roster').replaceChildren(memberRow(carl, ''));
const settled = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 50));
const input = (name: string, value: string): HTMLInputElement => {
	const found = document.querySelector<HTMLInputElement>(
		`#launch-choice input[name="launch-choice-${name}"][value="${value}"]`,
	);
	if (!found) throw new Error(`No ${name} ${value}`);
	return found;
};
const apply = (): HTMLButtonElement => {
	const found = document.querySelector<HTMLButtonElement>('#launch-choice .primary');
	if (!found) throw new Error('No button');
	return found;
};
const resultText = (): string =>
	document.querySelector('#launch-choice .launch-choice-result')?.textContent ?? '';

async function measure(): Promise<void> {
	drawRoster();
	const open = setupLaunchChoiceDialog(element('roster'));
	open(carl);
	await settled();
	const start = {
		disabled: apply().disabled,
		focus: document.activeElement === input('model', ''),
	};
	input('model', 'opus').click();
	input('effort', 'high').click();
	const ready = !apply().disabled;
	apply().click();
	await settled();
	const after = { disabled: apply().disabled, text: resultText() };
	refuse = true;
	input('effort', 'low').click();
	apply().click();
	await settled();
	// The error stays through the next reads, and so does what was picked.
	await new Promise((resolve) => setTimeout(resolve, 2300));
	const refused = { picked: input('effort', 'low').checked, text: resultText() };
	// The roster is drawn again while the dialog is open, so the row that opened it is gone.
	drawRoster();
	document.querySelector<HTMLDialogElement>('#launch-choice')?.close();
	await settled();
	const back = (document.activeElement as HTMLElement | null)?.dataset['slug'];
	document.title = `LAUNCH_CHOICE ${JSON.stringify({ after, back, height: innerHeight, ready, refused, sent, start, width: innerWidth })}`;
}
void measure();
