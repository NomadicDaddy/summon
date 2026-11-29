import type { TeamProfile } from '../team-maintenance.ts';
import type { TeamSnapshot } from './types.ts';

import { profileFields } from './maintenance-controls.ts';

interface ProfileControls {
	field: (key: (typeof profileFields)[number]) => HTMLInputElement;
	agents: () => TeamSnapshot['agents'];
	existing: () => string | null;
	captureRevisions: (profile: TeamProfile) => void;
	fillMemberType: (profile: TeamProfile | null, live: boolean) => void;
	updateProviderFields: () => void;
	markSaved: () => void;
}

export function setupMaintenanceProfile(controls: ProfileControls) {
	const { agents, existing, field } = controls;
	const coverOptions = (): void => {
		const select = field('backup') as unknown as HTMLSelectElement;
		const provider = field('provider').value;
		select.replaceChildren(new Option('Nobody', ''));
		for (const agent of agents())
			if (agent.slug !== existing() && agent.provider !== provider)
				select.append(new Option(agent.name, agent.name));
	};
	const fill = (profile: TeamProfile): void => {
		controls.captureRevisions(profile);
		for (const key of profileFields) field(key).value = profile[key] ?? '';
		// Cover eligibility depends on the provider value just populated above.
		coverOptions();
		field('backup').value = profile.backup;
		const slug = existing();
		const agent = agents().find((entry) => entry.slug === slug);
		const live = ['running', 'elsewhere', 'unknown'].includes(agent?.status ?? '');
		controls.fillMemberType(slug === null ? null : profile, live);
		controls.updateProviderFields();
		controls.markSaved();
		field('name').disabled = slug !== null;
	};
	return { coverOptions, fill };
}
