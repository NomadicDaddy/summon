import type { TeamAgent } from './types.ts';
import type { WindowActions } from './window-action.ts';

import { reportFault } from './fault-report.ts';
import { readableError } from './ipc-error.ts';
import { stopWithConfirm } from './stop-confirm.ts';
import { stopUnverifiedNotes } from './stop-unverified-view.ts';

export function teammateSessionActions(action: WindowActions['action'], redraw: () => void) {
	const stopNotes = stopUnverifiedNotes();
	return {
		stopNotes,
		start: (agent: TeamAgent, select = true): void => {
			void action(async () => {
				try {
					await window.team.start(agent.slug, select);
				} catch (cause: unknown) {
					const message = readableError(cause);
					throw new Error(`${agent.name} could not start. ${message.split('\n')[0]}`, {
						cause,
					});
				}
			});
		},
		stop: (agent: TeamAgent): void => {
			// Ask when work is visible, and again if main finds work the snapshot missed.
			// An unverified answer relabels Stop and goes to the fault journal once per attempt.
			// A late answer can be journalled without marking the replacement launch.
			const generation = stopNotes.generation(agent.slug);
			void action(async () => {
				const result = await stopWithConfirm(
					agent,
					(message) => window.confirm(message),
					(confirmed) => window.team.stop(agent.slug, confirmed),
				);
				if (
					result &&
					'unverified' in result &&
					stopNotes.record(agent.slug, generation, result)
				)
					reportFault({
						level: 'warning',
						member: agent.slug,
						source: 'stop.unverified',
						text: result.detail,
					});
				redraw();
			});
		},
	};
}
