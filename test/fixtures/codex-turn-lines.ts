/** One Codex session log turn event, in the shape Codex 2026-12 writes. */
export function turnLine(
	type: 'task_complete' | 'task_started' | 'turn_aborted',
	timestamp: string,
	error?: string,
	root = 'turn',
): string {
	return JSON.stringify({
		timestamp,
		type: 'event_msg',
		payload: {
			type,
			root_turn_id: root,
			turn_id: 'turn',
			...(type === 'turn_aborted' ? { reason: 'interrupted' } : {}),
			...(type === 'task_complete'
				? {
						last_agent_message: null,
						error: error ? { message: 'PRIVATE', codex_error_info: error } : null,
					}
				: {}),
		},
	});
}
