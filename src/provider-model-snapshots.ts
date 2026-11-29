import { readFile, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import type { AgentRecord } from './store.ts';

import { readKiloCapacity } from './kilo-model-observation.ts';
import { metadataText } from './model-info.ts';

export const MODEL_READ_LIMIT = 4 * 1024 * 1024;

export const modelRecord = (value: unknown): Record<string, unknown> =>
	value !== null && typeof value === 'object' && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: {};

export interface ModelObservation {
	model: string | undefined;
	reasoning: string | undefined;
	contextWindow: number | undefined;
	observedAt: string;
}

export async function readKiloModel(
	record: AgentRecord,
	home: string,
	id: string,
	slug?: string,
): Promise<ModelObservation | undefined> {
	const db = new DatabaseSync(
		join(process.env.XDG_DATA_HOME ?? join(home, '.local', 'share'), 'kilo', 'kilo.db'),
		{ readOnly: true },
	);
	try {
		const row = modelRecord(
			db.prepare('SELECT directory, model, time_updated FROM session WHERE id = ?').get(id),
		);
		if (!row.model) return undefined;
		const normalize = (path: string): string =>
			process.platform === 'win32' ? resolve(path).toLowerCase() : resolve(path);
		if (typeof row.directory !== 'string' || normalize(row.directory) !== normalize(record.cwd))
			return undefined;
		const settings = modelRecord(
			JSON.parse(typeof row.model === 'string' ? row.model : '{}') as unknown,
		);
		let model = metadataText(settings.id);
		const provider = metadataText(settings.providerID);
		if (model && provider) model = metadataText(provider + '/' + model);
		const contextWindow =
			slug && model
				? await readKiloCapacity(slug, id, model).catch(() => undefined)
				: undefined;
		return {
			model,
			contextWindow,
			reasoning: metadataText(settings.variant),
			observedAt: new Date(Number(row.time_updated)).toISOString(),
		};
	} finally {
		db.close();
	}
}

export async function readGrokModel(
	record: AgentRecord,
	home: string,
	id: string,
): Promise<ModelObservation | undefined> {
	const path = join(
		home,
		'.grok',
		'sessions',
		encodeURIComponent(record.cwd),
		id,
		'summary.json',
	);
	const status = await stat(path);
	if (status.size > MODEL_READ_LIMIT) return undefined;
	const summary = modelRecord(JSON.parse(await readFile(path, 'utf8')) as unknown);
	const capacity = summary.context_window;
	return {
		model: metadataText(summary.current_model_id),
		reasoning: metadataText(summary.reasoning_effort),
		contextWindow:
			typeof capacity === 'number' && Number.isSafeInteger(capacity) && capacity > 0
				? capacity
				: undefined,
		observedAt: status.mtime.toISOString(),
	};
}
