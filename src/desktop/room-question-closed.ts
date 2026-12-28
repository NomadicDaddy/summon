import type { LocalEvent } from '../local-room.ts';
import type { RoomClosing } from '../room-question.ts';

/** Writes text into a node with the Room's names, links and message numbers. */
export type Decorate = (node: HTMLElement, text: string) => void;

function whenClosed(at: Date): string {
	const time = at.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
	if (at.toDateString() === new Date().toDateString()) return `at ${time}`;
	return `on ${at.toLocaleDateString([], { day: 'numeric', month: 'short' })} at ${time}`;
}

/** Text already typed can still be copied; everything else that asked for an answer goes. */
function removeControls(card: HTMLElement, refused: boolean): void {
	const controls = card.querySelector<HTMLFieldSetElement>('.room-question-controls');
	if (!controls) return;
	// Sending an answer switches the controls off, and that alone drops the keyboard to the page.
	const active = document.activeElement;
	const focused = controls.contains(active) || (refused && active === document.body);
	const input = controls.querySelector('input');
	if (input?.value.trim()) {
		controls.disabled = false;
		input.readOnly = true;
		controls.querySelectorAll('button, legend').forEach((node) => node.remove());
		if (focused) input.focus({ preventScroll: true });
		return;
	}
	controls.remove();
	if (!focused) return;
	card.tabIndex = -1;
	card.focus({ preventScroll: true });
}

/**
 * Redraw a question that has been taken back: an ordinary post that says so.
 * @param refused The operator has just answered it, and the answer came too late.
 */
export function markClosed(
	card: HTMLElement,
	post: LocalEvent,
	{ kind, replacedBy }: RoomClosing,
	decorate: Decorate,
	refused = false,
): void {
	const alreadyClosed = card.classList.contains('room-question-closed');
	if (alreadyClosed && !refused) return;
	if (!alreadyClosed) {
		const what = card.classList.contains('room-question-approval') ? 'Approval' : 'Question';
		card.classList.remove('room-question', 'room-question-approval', 'room-question-question');
		card.classList.add('room-question-closed');
		const title = card.querySelector('h3');
		if (title) title.textContent = `${what} ${kind}`;
	}
	removeControls(card, refused);
	const user = post.sender.kind === 'user';
	const by = user ? 'you' : post.sender.id;
	const lines = [
		`${kind === 'settled' ? 'Settled' : 'Withdrawn'} by ${by} ${whenClosed(new Date(post.at))}: ${post.text} · #${post.id}`,
	];
	if (refused)
		lines.unshift(
			`Your answer wasn't saved, because ${by} ${user ? 'have' : 'has'} ${kind} this question.`,
		);
	if (replacedBy !== undefined) lines.push(`Replaced by #${replacedBy}`);
	card.querySelector('.room-question-status')?.replaceChildren(
		...lines.map((text) => {
			const line = document.createElement('div');
			decorate(line, text);
			return line;
		}),
	);
}
