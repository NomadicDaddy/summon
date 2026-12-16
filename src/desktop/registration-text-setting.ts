export function setupRegistrationTextSetting(
	get: (id: string) => HTMLElement,
	run: (work: () => Promise<void>) => void,
): (slug: string | null, role?: string) => Promise<void> {
	const row = get('maint-registration-text-row');
	const checkbox = get('maint-registration-text') as HTMLInputElement;
	let slug: string | null = null;
	let enabled = false;
	checkbox.addEventListener('change', () => {
		const name = slug;
		const requested = checkbox.checked;
		checkbox.checked = enabled;
		if (!name) return;
		run(async () => {
			checkbox.disabled = true;
			try {
				enabled = await window.team.registrationTextDelegation(name, requested);
			} finally {
				checkbox.checked = enabled;
				checkbox.disabled = false;
			}
		});
	});
	return async (name, role) => {
		slug = role === 'pm' ? name : null;
		row.hidden = slug === null;
		checkbox.checked = false;
		checkbox.disabled = true;
		if (!slug) return;
		enabled = await window.team.registrationTextDelegation(slug);
		checkbox.checked = enabled;
		checkbox.disabled = false;
	};
}
