import type { LaunchChoice } from './launch-choice.ts';

/** "claude-opus-5-6" is "Opus 5.6" to a person; any other name stays as the provider writes it. */
function modelText(model: string): string {
	const [, family, version] = /^claude-([a-z]+)-(\d+(?:-\d{1,2})?)(?:-\d{8})?$/.exec(model) ?? [];
	if (!family || !version) return model;
	return `${family.charAt(0).toUpperCase()}${family.slice(1)} ${version.replace('-', '.')}`;
}

export function answerText(answer: { model: string; effort?: string }): string {
	return [modelText(answer.model), ...(answer.effort ? [answer.effort] : [])].join(', ');
}

/** For the teammate's activity: "You set model to opus, effort to high". */
export function choiceText({ model, effort }: LaunchChoice): string {
	const parts = [
		...(model ? [`model to ${model}`] : []),
		...(effort ? [`effort to ${effort}`] : []),
	];
	return parts.length ? `You set ${parts.join(', ')}` : 'You cleared the set model and effort';
}
