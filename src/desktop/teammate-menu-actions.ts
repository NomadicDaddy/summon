import type { NotificationPauseView } from './notification-pause.ts';
import type { TeamAgent } from './types.ts';

import { canPauseNotifications, isHeadsDown } from './head-down-row.ts';
import { STOP_UNVERIFIED, STOP_UNVERIFIED_TITLE } from './stop-unverified-view.ts';

export interface TeammateMenuAction {
	id: 'start' | 'stop' | 'hibernate' | 'pause' | 'delegate' | 'model';
	label: string;
	disabled?: boolean;
	checked?: boolean;
	title?: string;
}

export function startControl(agent: TeamAgent | undefined): { hidden: boolean; label: string } {
	return {
		hidden: !agent || ['running', 'elsewhere', 'unknown', 'hibernated'].includes(agent.status),
		label: agent?.status === 'exited' || agent?.status === 'stopped' ? 'Resume' : 'Summon',
	};
}

export const hibernationLabel = (resuming: boolean): string =>
	resuming ? 'Unhibernate' : 'Hibernate';

export const DELEGATE_LABEL = 'Can Approve Heads-down';

export const PAUSE_STATUS_PENDING = 'Waiting for this conversation’s interruption status.';

export const pauseLabel = (queued: boolean, paused: boolean): string =>
	queued ? 'Interruptions Queued' : paused ? 'Interruptions Held' : 'Hold Interruptions';

export function teammateMenuActions(
	agent: TeamAgent,
	selected: boolean,
	pause: NotificationPauseView | undefined,
): TeammateMenuAction[] {
	const items: TeammateMenuAction[] = [];
	const start = startControl(agent);
	if (!start.hidden) items.push({ id: 'start', label: start.label });
	items.push({ id: 'hibernate', label: hibernationLabel(agent.status === 'hibernated') });
	if (canPauseNotifications(agent)) {
		const queued = isHeadsDown(agent);
		const canChangeHold = selected && !queued && pause !== undefined;
		items.push({
			id: 'pause',
			label: pauseLabel(queued, false),
			disabled: !canChangeHold,
			...(canChangeHold ? { checked: pause.paused } : {}),
			...(!selected
				? { title: 'Select this teammate to hold interruptions in their conversation.' }
				: queued
					? { title: 'Head-down already queues interruptions for this teammate.' }
					: pause === undefined
						? { title: PAUSE_STATUS_PENDING }
						: {}),
		});
	}
	items.push({
		id: 'delegate',
		label: DELEGATE_LABEL,
		checked: agent.canManageHeadDown ?? false,
	});
	// Kilo has its own model field in the profile, and Grok offers no choice at a start.
	if (agent.provider === 'claude' || agent.provider === 'codex')
		items.push({ id: 'model', label: 'Model and Effort…' });
	if (agent.ownedSession)
		items.push({
			id: 'stop',
			label: agent.stopUnverified ? STOP_UNVERIFIED : 'Stop Session',
			...(agent.stopUnverified ? { disabled: true, title: STOP_UNVERIFIED_TITLE } : {}),
		});
	return items;
}
