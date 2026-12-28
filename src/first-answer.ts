import { stat } from 'node:fs/promises';
import { homedir } from 'node:os';

import type { AgentRecord } from './store.ts';

import { modelEvent, transcriptPath, transcriptTail } from './provider-model-info.ts';
import { modelRecord } from './provider-model-snapshots.ts';
import { latestSession, sessionIdPattern } from './store.ts';

export interface Answer {
	model: string;
	effort?: string;
	/** When the provider wrote it, in epoch milliseconds. */
	at: number;
}

const CODEX_ANSWERS = ['reasoning', 'function_call', 'custom_tool_call', 'local_shell_call'];

/** Something the model itself produced; the other lines come from the user, a tool or Codex. */
function codexAnswer(event: Record<string, unknown>): boolean {
	if (event.type !== 'response_item') return false;
	const { type, role } = modelRecord(event.payload);
	return CODEX_ANSWERS.includes(String(type)) || (type === 'message' && role === 'assistant');
}

/**
 * Model and effort of the first answer in these lines that was written after `since`. Claude
 * names both on the answer itself. Codex names them when a turn begins, before the model has said
 * anything, so they count only once an answer follows in the same turn.
 */
function firstAnswer(
	provider: AgentRecord['provider'],
	id: string,
	lines: string[],
	since: number,
): Answer | undefined {
	let begun: Omit<Answer, 'at'> | undefined;
	for (const line of lines) {
		let event: Record<string, unknown>;
		try {
			event = modelRecord(JSON.parse(line));
		} catch {
			continue; // A partial last write or an oversized line is no answer.
		}
		const { timestamp } = event;
		const at = typeof timestamp === 'string' ? Date.parse(timestamp) : NaN;
		if (!(at >= since)) continue;
		const info = modelEvent(provider, event, id);
		if (info?.model) {
			begun = {
				model: info.model,
				...(info.reasoning ? { effort: info.reasoning } : {}),
			};
			if (provider !== 'codex') return { ...begun, at };
		} else if (modelRecord(event.payload).type === 'task_started') begun = undefined;
		else if (begun && codexAnswer(event)) return { ...begun, at };
	}
	return undefined;
}

/** Ask as often as you like: the session file is read again only after it has changed. */
export function firstAnswerReader(since: number, home = homedir()) {
	let seen = '';
	return async (record: AgentRecord): Promise<Answer | undefined> => {
		const id = latestSession(record)?.id;
		if (!id || !sessionIdPattern.test(id)) return undefined;
		const path = await transcriptPath(record, home, id);
		if (!path) return undefined;
		const { size, mtimeMs } = await stat(path);
		const current = `${path}:${size}:${mtimeMs}`;
		if (current === seen) return undefined;
		const { text } = await transcriptTail(path);
		seen = current;
		return firstAnswer(record.provider, id, text.split('\n'), since);
	};
}
