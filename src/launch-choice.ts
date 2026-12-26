import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';

import type { AgentRecord, Provider } from './store.ts';

import { missing } from './mail-files.ts';

/** What the operator set for one teammate; absent means Summon passes nothing at a start. */
export interface LaunchChoice {
	model?: string;
	effort?: string;
}

export interface ModelOption {
	/** What the provider's command line takes. */
	id: string;
	label: string;
	efforts: string[];
}

export interface LaunchOptions {
	models: ModelOption[];
	/** Offered while no model is set: levels that every listed model has. */
	efforts: string[];
	/** Why the provider's list could not be read. */
	problem?: string;
}

const CLAUDE_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
/** Claude Code's own short names. Each one follows the newest version of its model. */
const CLAUDE_MODELS = ['opus', 'sonnet', 'haiku', 'fable'];

// The first character keeps a value from ever reading as another command-line option.
const optionName = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const validName = (value: unknown): boolean =>
	value === undefined || (typeof value === 'string' && optionName.test(value));

/**
 * The shape only. A model that leaves the provider's list must not make the whole record
 * unreadable; the list itself is checked when the operator chooses.
 */
export function validLaunchChoice(provider: unknown, value: unknown): boolean {
	if (value === undefined) return true;
	if (provider !== 'claude' && provider !== 'codex') return false;
	if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
	const { model, effort, ...rest } = value as Record<string, unknown>;
	return Object.keys(rest).length === 0 && validName(model) && validName(effort);
}

/** Both providers take these for the one session, and leave the user's saved defaults alone. */
export function launchChoiceArguments(
	record: Pick<AgentRecord, 'provider' | 'launchChoice'>,
): string[] {
	const { model, effort } = record.launchChoice ?? {};
	const modelArguments = model ? ['--model', model] : [];
	if (!effort) return modelArguments;
	return record.provider === 'codex'
		? [...modelArguments, '-c', `model_reasoning_effort=${effort}`]
		: [...modelArguments, '--effort', effort];
}

const codexModels = z.object({
	models: z.array(
		z.object({
			slug: z.string().regex(optionName),
			display_name: z.string().min(1).max(100),
			visibility: z.string(),
			supported_reasoning_levels: z.array(z.object({ effort: z.string().regex(optionName) })),
		}),
	),
});

async function codexOptions(home: string): Promise<LaunchOptions> {
	const path = join(process.env.CODEX_HOME ?? join(home, '.codex'), 'models_cache.json');
	try {
		const { models } = codexModels.parse(JSON.parse(await readFile(path, 'utf8')));
		const listed = models
			.filter(({ visibility }) => visibility === 'list')
			.map((model) => ({
				id: model.slug,
				label: model.display_name,
				efforts: model.supported_reasoning_levels.map(({ effort }) => effort),
			}));
		const [first, ...others] = listed;
		if (!first) return { models: [], efforts: [], problem: 'Codex lists no models.' };
		return {
			models: listed,
			efforts: first.efforts.filter((effort) =>
				others.every(({ efforts }) => efforts.includes(effort)),
			),
		};
	} catch (error: unknown) {
		const problem = missing(error)
			? 'Codex has not saved its list of models on this PC yet.'
			: 'Codex’s list of models could not be read.';
		return { models: [], efforts: [], problem };
	}
}

/** Undefined for a provider whose model Summon doesn't set this way. */
export async function launchOptions(
	provider: Provider,
	home = homedir(),
): Promise<LaunchOptions | undefined> {
	if (provider === 'codex') return codexOptions(home);
	if (provider !== 'claude') return undefined;
	return {
		models: CLAUDE_MODELS.map((id) => ({
			id,
			label: `${id.charAt(0).toUpperCase()}${id.slice(1)}`,
			efforts: CLAUDE_EFFORTS,
		})),
		efforts: CLAUDE_EFFORTS,
	};
}

/** The choice as it may be stored, or an error that names what isn't offered. */
export function checkedLaunchChoice(
	value: unknown,
	options: LaunchOptions,
): LaunchChoice | undefined {
	const { model, effort } = z
		.strictObject({ model: z.string().optional(), effort: z.string().optional() })
		.parse(value);
	const chosen = options.models.find(({ id }) => id === model);
	if (model !== undefined && !chosen) throw new Error(`The model ${model} is not offered.`);
	if (effort !== undefined && !(chosen ?? options).efforts.includes(effort))
		throw new Error(`The effort ${effort} is not offered for this model.`);
	if (model === undefined && effort === undefined) return undefined;
	return {
		...(model === undefined ? {} : { model }),
		...(effort === undefined ? {} : { effort }),
	};
}

/** A Claude short name stands for every version of its model; Codex names one model exactly. */
export function matchesChoice(
	provider: Provider,
	choice: LaunchChoice,
	answer: { model: string; effort?: string },
): boolean {
	const { model, effort } = choice;
	const sameModel =
		model === undefined ||
		answer.model === model ||
		(provider === 'claude' && answer.model.startsWith(`claude-${model}-`));
	return sameModel && (effort === undefined || answer.effort === effort);
}
