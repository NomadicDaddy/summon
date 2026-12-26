import type { LaunchChoice } from '../launch-choice.ts';
import type { ChoiceItem } from './launch-choice-model.ts';
import type { LaunchChoiceView } from './launch-choice-types.ts';
import type { TeamAgent } from './types.ts';

import { dismissOnOutsideClick } from './dialog-dismiss.ts';
import { readableError } from './ipc-error.ts';
import { dialogState, effortItems, modelItems } from './launch-choice-model.ts';
import { activityNode } from './team-activity-timeline.ts';

/** How often an open dialog looks again: a turn ends, a restart moves on, an answer arrives. */
const REFRESH_MS = 2000;

function radioGroup(legend: string, name: string, hint: string, pick: (id?: string) => void) {
	const root = activityNode('fieldset', 'launch-choice-group');
	const items = activityNode('div', 'launch-choice-items');
	const explained = activityNode('p', 'launch-choice-hint', hint);
	explained.id = `launch-choice-${name}-hint`;
	root.setAttribute('aria-describedby', explained.id);
	root.append(activityNode('legend', '', legend), items, explained);
	let drawn = '';
	return {
		root,
		focus: () => items.querySelector<HTMLInputElement>('input:checked')?.focus(),
		/** Redrawn only when the list changes, so the keyboard keeps its place. */
		draw: (list: ChoiceItem[], picked: string | undefined): void => {
			const key = JSON.stringify(list);
			if (key !== drawn) {
				drawn = key;
				items.replaceChildren(
					...list.map(({ id, label, gone }) => {
						const row = activityNode('label', 'launch-choice-item');
						const input = activityNode('input', '');
						input.type = 'radio';
						input.name = `launch-choice-${name}`;
						input.value = id ?? '';
						input.disabled = gone ?? false;
						input.addEventListener('change', () => pick(id));
						row.append(input, label);
						return row;
					}),
				);
			}
			for (const input of items.querySelectorAll('input'))
				input.checked = input.value === (picked ?? '');
		},
	};
}

const EFFORT_HINTS: Partial<Record<TeamAgent['provider'], string>> = {
	claude: 'Not set: Claude uses the level saved for the model, or its own default.',
	codex: 'Not set: Summon passes no effort. A continued conversation keeps its last one.',
};

/** The operator's model and effort for one teammate, opened from the roster's menu. */
export function setupLaunchChoiceDialog(roster: HTMLElement): (agent: TeamAgent) => void {
	const dialog = activityNode('dialog', '');
	dialog.id = 'launch-choice';
	dialog.setAttribute('aria-labelledby', 'launch-choice-title');
	dismissOnOutsideClick(dialog);
	document.body.append(dialog);
	/** Stops the refreshing of the dialog that was open before. */
	let stop = (): void => undefined;
	let slug = '';
	dialog.addEventListener('close', () => {
		stop();
		dialog.replaceChildren();
		// The roster has been redrawn since the menu opened, so the row is looked up again.
		[...roster.querySelectorAll<HTMLElement>('button.member')]
			.find((row) => row.dataset.slug === slug)
			?.focus({ preventScroll: true });
	});

	return (agent) => {
		if (dialog.open) return;
		slug = agent.slug;
		let view: LaunchChoiceView | undefined;
		let picked: LaunchChoice = {};
		let sending = false;
		/** Why the last change was refused, until the next one. */
		let refused = '';
		/** Why the last read failed, until one works. */
		let unread = '';
		let closed = false;

		const heading = activityNode('h2', '', `Model and effort for ${agent.name}`);
		heading.id = 'launch-choice-title';
		const observed = activityNode('p', 'launch-choice-observed', 'Reading the settings…');
		const model = radioGroup(
			'Model',
			'model',
			'Not set: Summon passes no model. A continued conversation keeps its last one.',
			(id) => {
				const levels = view ? effortItems(view, id) : [];
				const effort = levels.some((item) => item.id === picked.effort)
					? picked.effort
					: undefined;
				picked = choiceOf(id, effort);
				draw();
			},
		);
		const effort = radioGroup('Effort', 'effort', EFFORT_HINTS[agent.provider] ?? '', (id) => {
			picked = choiceOf(picked.model, id);
			draw();
		});
		const note = activityNode('p', 'launch-choice-note');
		const hint = activityNode('p', 'launch-choice-wait');
		hint.setAttribute('role', 'status');
		const result = activityNode('p', 'launch-choice-result');
		result.setAttribute('role', 'status');
		const previous = activityNode('button', '');
		previous.type = 'button';
		const close = activityNode('button', '', 'Cancel');
		close.type = 'button';
		const apply = activityNode('button', 'primary');
		apply.type = 'button';
		const actions = activityNode('div', 'launch-choice-actions');
		actions.append(previous, close, apply);

		const draw = (): void => {
			const ready = view !== undefined;
			for (const node of [model.root, effort.root, note, apply]) node.hidden = !ready;
			previous.hidden = true;
			const problem = refused || unread;
			say(result, problem || (view?.result?.text ?? ''));
			result.dataset.phase = problem ? 'failed' : (view?.result?.phase ?? '');
			result.hidden = !result.textContent;
			if (!view) return;
			const state = dialogState(agent.name, view, picked);
			say(observed, state.observed);
			model.draw(modelItems(view), picked.model);
			effort.draw(effortItems(view, picked.model), picked.effort);
			say(note, state.note);
			say(hint, state.hint);
			hint.hidden = !state.hint;
			apply.textContent = state.apply;
			apply.disabled = sending || !state.canApply;
			// Nothing is left to cancel once a change has been sent.
			close.textContent = view.result ? 'Close' : 'Cancel';
			if (!state.previous) return;
			previous.hidden = false;
			previous.textContent = state.previous.label;
			previous.disabled = sending || !state.previous.enabled;
		};
		const read = async (): Promise<void> => {
			const first = view === undefined;
			try {
				const next = await window.team.launchChoice(agent.slug);
				if (closed) return;
				// What was saved elsewhere meanwhile shows, unless the operator has picked something.
				if (!view || sameChoice(picked, view.choice)) picked = next.choice;
				view = next;
				unread = '';
			} catch (error: unknown) {
				if (closed) return;
				unread = readableError(error);
			}
			draw();
			if (first && view) model.focus();
		};
		const send = async (choice: LaunchChoice): Promise<void> => {
			if (!view || sending) return;
			sending = true;
			refused = '';
			picked = choice;
			draw();
			try {
				await window.team.setLaunchChoice(agent.slug, view.launch, choice);
			} catch (error: unknown) {
				refused = readableError(error);
			}
			sending = false;
			if (!closed) await read();
		};
		apply.addEventListener('click', () => void send(picked));
		previous.addEventListener('click', () => {
			if (view?.result?.previous) void send(view.result.previous);
		});
		close.addEventListener('click', () => dialog.close());

		dialog.replaceChildren(
			heading,
			observed,
			model.root,
			effort.root,
			note,
			hint,
			result,
			actions,
		);
		draw();
		dialog.showModal();
		void read();
		const timer = window.setInterval(() => void read(), REFRESH_MS);
		stop = () => {
			closed = true;
			window.clearInterval(timer);
		};
	};
}

/** The dialog reads every 2 seconds; the same text again would lose a selection and be read out. */
function say(node: HTMLElement, text: string): void {
	if (node.textContent !== text) node.textContent = text;
}

function choiceOf(model: string | undefined, effort: string | undefined): LaunchChoice {
	return { ...(model ? { model } : {}), ...(effort ? { effort } : {}) };
}

const sameChoice = (a: LaunchChoice, b: LaunchChoice): boolean =>
	a.model === b.model && a.effort === b.effort;
