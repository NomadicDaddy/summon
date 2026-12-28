import type { LaunchChoice } from '../launch-choice.ts';
import type { LaunchChoiceView } from './launch-choice-types.ts';

import { answerText } from '../launch-choice-text.ts';
import { timeText } from './team-activity-model.ts';

export interface ChoiceItem {
	/** Undefined is "Not set": Summon passes nothing. */
	id: string | undefined;
	label: string;
	/** Saved once, and no longer in the provider's list. */
	gone?: true;
}

const NOT_SET: ChoiceItem = { id: undefined, label: 'Not set' };

function withSaved(offered: ChoiceItem[], saved: string | undefined): ChoiceItem[] {
	const items = [NOT_SET, ...offered];
	if (items.some(({ id }) => id === saved)) return items;
	return [...items, { id: saved, label: `${String(saved)} (no longer offered)`, gone: true }];
}

export function modelItems({ options, choice }: LaunchChoiceView): ChoiceItem[] {
	return withSaved(
		options.models.map(({ id, label }) => ({ id, label })),
		choice.model,
	);
}

/** The levels of the picked model, or those every model has while none is picked. */
export function effortItems(
	{ options, choice }: LaunchChoiceView,
	model: string | undefined,
): ChoiceItem[] {
	const levels = options.models.find(({ id }) => id === model)?.efforts ?? options.efforts;
	const offered = levels.map((id) => ({ id, label: id }));
	return model === choice.model ? withSaved(offered, choice.effort) : [NOT_SET, ...offered];
}

/**
 * The record can be from before a restart, and Codex writes it before it answers: neither "now" nor
 * an answer. So the first answer after a restart counts until the record has something newer.
 */
function lastRead({ observed, result }: LaunchChoiceView): LaunchChoiceView['observed'] {
	if (!result?.answer || (observed && observed.at > result.at)) return observed;
	return { ...result.answer, at: result.at };
}

function observedText(view: LaunchChoiceView, now: number): string {
	const observed = lastRead(view);
	if (!observed) return 'Nothing read yet';
	const today = new Date(observed.at).toDateString() === new Date(now).toDateString();
	const time = timeText(observed.at, today ? 'none' : 'day');
	return `Last read: ${answerText(observed)} (${time})`;
}

function noteText(name: string, view: LaunchChoiceView, picked: LaunchChoice): string {
	if (view.launch === null) return `${name} starts with this from now on.`;
	const restart = `${name}’s session restarts and continues the same conversation. A command still running in the background ends with it. Later starts use this choice too.`;
	return picked.model === undefined || picked.model === view.choice.model
		? restart
		: `${restart} If this is another model than now, it reads the whole conversation again, which uses more of your limit.`;
}

export interface DialogState {
	observed: string;
	note: string;
	apply: string;
	canApply: boolean;
	/** Why the restart that is offered has to wait, or why the list is short. */
	hint: string;
	/** The way back after a failure, while it can be used. */
	previous?: { label: string; enabled: boolean };
}

/** Everything in the dialog that follows from the last read and what is picked now. */
export function dialogState(
	name: string,
	view: LaunchChoiceView,
	picked: LaunchChoice,
	now = Date.now(),
): DialogState {
	const running = view.launch !== null;
	const free = !view.blocked && view.result?.phase !== 'restarting';
	const changed = picked.model !== view.choice.model || picked.effort !== view.choice.effort;
	// The way back is a restart too. Without either, nothing is waiting.
	const waits = view.blocked && (changed || view.result?.previous);
	const offered = (items: ChoiceItem[], id: string | undefined): boolean =>
		items.some((item) => item.id === id && !item.gone);
	return {
		observed: observedText(view, now),
		note: noteText(name, view, picked),
		apply: running ? 'Restart with these' : 'Save for the next start',
		canApply:
			free &&
			changed &&
			offered(modelItems(view), picked.model) &&
			offered(effortItems(view, picked.model), picked.effort),
		hint: [view.options.problem ?? '', waits ? `${view.blocked} A restart has to wait.` : '']
			.filter(Boolean)
			.join(' '),
		...(view.result?.previous
			? {
					previous: {
						label: running
							? 'Restart with the previous settings'
							: 'Save the previous settings',
						enabled: free,
					},
				}
			: {}),
	};
}
