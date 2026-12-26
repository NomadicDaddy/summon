import { open, readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

import type { ModelInfo } from './model-info.ts';
import type { AgentRecord } from './store.ts';

import { claudeConfigDirectory, directoryKey } from './claude-config.ts';
import { readClaudeModel } from './claude-model-observation.ts';
import { codexContextCapacity } from './codex-context-capacity.ts';
import { recordModelHistory } from './model-history.ts';
import { metadataText } from './model-info.ts';
import {
	MODEL_READ_LIMIT,
	type ModelObservation,
	modelRecord,
	readGrokModel,
	readKiloModel,
} from './provider-model-snapshots.ts';
import { latestSession, sessionIdPattern, storageRoot, updateAgentRecord } from './store.ts';

const paths = new Map<string, string>();
const checked = new Map<string, number>();
const pending = new Map<string, Promise<ModelInfo | undefined>>();

/** Extract only model settings, never conversation text, tools, or reasoning content. */
export function modelEvent(
	provider: string,
	value: unknown,
	id: string,
): Partial<ModelInfo> | undefined {
	const event = modelRecord(value);
	if (provider === 'codex' && event.type === 'turn_context') {
		const payload = modelRecord(event.payload);
		const model = metadataText(payload.model);
		const reasoning = metadataText(payload.effort);
		return model ? { model, ...(reasoning ? { reasoning } : {}) } : undefined;
	}
	if (
		provider === 'claude' &&
		event.type === 'assistant' &&
		(event.sessionId === id || event.session_id === id) &&
		event.isSidechain !== true
	) {
		const model = metadataText(modelRecord(event.message).model);
		const reasoning = metadataText(event.effort);
		return model && model !== '<synthetic>'
			? { model, ...(reasoning ? { reasoning } : {}) }
			: undefined;
	}
	return undefined;
}

async function codexPath(root: string, id: string, depth = 0): Promise<string | undefined> {
	if (depth > 4) return undefined;
	for (const entry of await readdir(root, { withFileTypes: true })) {
		const path = join(root, entry.name);
		if (entry.isFile() && entry.name.endsWith(`-${id}.jsonl`)) return path;
		if (entry.isDirectory()) {
			const found = await codexPath(path, id, depth + 1);
			if (found) return found;
		}
	}
	return undefined;
}

async function claudePath(root: string, cwd: string, id: string): Promise<string | undefined> {
	const expected = join(root, cwd.replace(/[^a-zA-Z0-9]/g, '-'), `${id}.jsonl`);
	const key = `claude:${root}:${id}`;
	try {
		if ((await stat(paths.get(key) ?? expected)).isFile()) return paths.get(key) ?? expected;
	} catch {
		paths.delete(key);
	}
	// Resumed sessions can retain their original Claude project directory after the agent's
	// registered working directory changes. Inspect only files named for this exact session.
	let newest: { path: string; modified: number } | undefined;
	for (const entry of await readdir(root, { withFileTypes: true })) {
		if (!entry.isDirectory()) continue;
		const candidate = join(root, entry.name, `${id}.jsonl`);
		try {
			const status = await stat(candidate);
			if (status.isFile() && (!newest || status.mtimeMs > newest.modified))
				newest = { path: candidate, modified: status.mtimeMs };
		} catch {
			// Other project directories normally do not contain this session.
		}
	}
	if (newest) paths.set(key, newest.path);
	return newest?.path;
}

/** The end of a provider session log; the log itself can be hundreds of megabytes. */
export async function transcriptTail(path: string): Promise<{ text: string; observedAt: string }> {
	const file = await open(path, 'r');
	try {
		const status = await file.stat();
		const start = Math.max(0, status.size - MODEL_READ_LIMIT);
		const buffer = Buffer.alloc(status.size - start);
		const { bytesRead } = await file.read(buffer, 0, buffer.length, start);
		let text = buffer.subarray(0, bytesRead).toString('utf8');
		if (start) text = text.slice(text.indexOf('\n') + 1);
		return { text, observedAt: status.mtime.toISOString() };
	} finally {
		await file.close();
	}
}

/** The log of one exact Codex session. */
export async function codexSessionPath(home: string, id: string): Promise<string | undefined> {
	const root = join(process.env.CODEX_HOME ?? join(home, '.codex'), 'sessions');
	const key = root + ':' + id;
	const path = paths.get(key) ?? (await codexPath(root, id));
	if (path) paths.set(key, path);
	return path;
}

async function transcriptPath(
	record: AgentRecord,
	home: string,
	id: string,
): Promise<string | undefined> {
	if (record.provider === 'claude')
		return claudePath(join(claudeConfigDirectory(record), 'projects'), record.cwd, id);
	return codexSessionPath(home, id);
}

async function readTranscriptModel(
	provider: AgentRecord['provider'],
	path: string,
	id: string,
): Promise<ModelObservation> {
	const { text, observedAt } = await transcriptTail(path);
	const lines = text.split('\n');
	let model: string | undefined;
	let reasoning: string | undefined;
	let contextWindow: number | undefined;
	for (const line of [...lines].reverse()) {
		try {
			const event: unknown = JSON.parse(line);
			const info = modelEvent(provider, event, id);
			if (!info?.model) continue;
			model = info.model;
			reasoning = info.reasoning;
			if (provider === 'codex') contextWindow = codexContextCapacity(lines, event, id);
			break;
		} catch {
			/* Partial last writes and oversized lines are not observations. */
		}
	}
	return { model, reasoning, contextWindow, observedAt };
}

function selectModel(
	provider: AgentRecord['provider'],
	sessionId: string,
	observation: ModelObservation | undefined,
	native?: ModelInfo,
): ModelInfo | undefined {
	if (!observation) return native;
	const { model, reasoning, contextWindow, observedAt } = observation;
	if (
		native &&
		(native.model === model || Date.parse(native.observedAt) >= Date.parse(observedAt))
	)
		return { ...native, ...(native.model === model && reasoning ? { reasoning } : {}) };
	if (!model) return undefined;
	return {
		provider,
		sessionId,
		model,
		...(reasoning ? { reasoning } : {}),
		...(contextWindow === undefined ? {} : { contextWindow }),
		observedAt,
	};
}

async function readTranscriptObservation(
	record: AgentRecord,
	home: string,
	id: string,
	slug?: string,
): Promise<ModelInfo | undefined> {
	const native =
		record.provider === 'claude' && slug
			? await readClaudeModel(slug, id).catch(() => undefined)
			: undefined;
	let path: string | undefined;
	try {
		path = await transcriptPath(record, home, id);
	} catch (error: unknown) {
		if (native) return native;
		throw error;
	}
	return selectModel(
		record.provider,
		id,
		path ? await readTranscriptModel(record.provider, path, id) : undefined,
		native,
	);
}

export async function readProviderModel(
	record: AgentRecord,
	home = homedir(),
	slug?: string,
): Promise<ModelInfo | undefined> {
	const id = latestSession(record)?.id;
	if (!id || !sessionIdPattern.test(id)) return undefined;
	if (record.provider === 'kilo')
		return selectModel(record.provider, id, await readKiloModel(record, home, id, slug));
	if (record.provider === 'grok')
		return selectModel(record.provider, id, await readGrokModel(record, home, id));
	return readTranscriptObservation(record, home, id, slug);
}

/** Model and effort of the first answer written after `since` in this teammate's session. */
export async function answeredModel(
	record: AgentRecord,
	since: number,
	home = homedir(),
): Promise<{ model: string; effort?: string } | undefined> {
	const id = latestSession(record)?.id;
	if (!id || !sessionIdPattern.test(id)) return undefined;
	const path = await transcriptPath(record, home, id);
	if (!path) return undefined;
	for (const line of (await transcriptTail(path)).text.split('\n')) {
		try {
			const event: unknown = JSON.parse(line);
			const { timestamp } = modelRecord(event);
			if (typeof timestamp !== 'string' || !(Date.parse(timestamp) >= since)) continue;
			const info = modelEvent(record.provider, event, id);
			if (info?.model)
				return {
					model: info.model,
					...(info.reasoning ? { effort: info.reasoning } : {}),
				};
		} catch {
			/* Partial last writes and oversized lines are not answers. */
		}
	}
	return undefined;
}

/** Throttled read-only provider inspection; cache writes merge under the profile lock. */
export async function refreshModelInfo(
	slug: string,
	record: AgentRecord,
): Promise<ModelInfo | undefined> {
	const id = latestSession(record)?.id;
	const previous =
		record.modelInfo?.provider === record.provider && record.modelInfo.sessionId === id
			? record.modelInfo
			: undefined;
	const account = record.provider === 'claude' ? directoryKey(claudeConfigDirectory(record)) : '';
	const key = `${storageRoot()}:${slug}:${record.provider}:${account}:${id ?? ''}`;
	if (pending.has(key)) return pending.get(key);
	if (Date.now() - (checked.get(key) ?? 0) < 30000) return previous;
	checked.set(key, Date.now());
	const work = (async () => {
		// Seed the last reported value, including offline members, before inspecting this run.
		if (record.modelInfo) await recordModelHistory(slug, record.modelInfo);
		let info: ModelInfo | undefined;
		try {
			info = await readProviderModel(record, homedir(), slug);
			if (!info) return previous;
			const observation = info;
			if (JSON.stringify(info) !== JSON.stringify(previous))
				await updateAgentRecord(slug, (current) => {
					if (
						current.provider === observation.provider &&
						(current.provider !== 'claude' ||
							directoryKey(claudeConfigDirectory(current)) === account) &&
						latestSession(current)?.id === observation.sessionId
					)
						current.modelInfo = observation;
				});
		} catch {
			return previous;
		}
		await recordModelHistory(slug, info);
		return info;
	})();
	pending.set(key, work);
	try {
		return await work;
	} finally {
		pending.delete(key);
	}
}
