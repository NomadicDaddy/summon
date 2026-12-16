interface Selection {
	name: string;
	enabled: boolean | null;
}

export function setupRegistrationTextSetting(
	get: (id: string) => HTMLElement,
	run: (work: () => Promise<void>) => void,
): (slug: string | null, role?: string) => Promise<void> {
	const row = get('maint-registration-text-row');
	const checkbox = get('maint-registration-text') as HTMLInputElement;
	const status = get('maint-registration-text-status');
	let selected: Selection | undefined;
	const show = (text: string): void => {
		status.hidden = text === '';
		status.textContent = text;
	};
	const paint = (selection: Selection): void => {
		if (selected !== selection) return;
		checkbox.checked = selection.enabled === true;
		checkbox.disabled = selection.enabled === null;
	};
	const read = async (selection: Selection): Promise<void> => {
		selection.enabled = null;
		try {
			selection.enabled = await window.team.registrationTextDelegation(selection.name);
		} finally {
			paint(selection);
		}
	};
	checkbox.addEventListener('change', () => {
		const selection = selected;
		if (!selection || selection.enabled === null) return;
		const requested = checkbox.checked;
		paint(selection);
		run(async () => {
			checkbox.disabled = true;
			show('');
			try {
				selection.enabled = await window.team.registrationTextDelegation(
					selection.name,
					requested,
				);
				if (selected === selection)
					show(
						selection.enabled
							? 'Saved. This PM can edit without asking.'
							: 'Saved. This PM now asks before each edit.',
					);
			} catch (cause: unknown) {
				await read(selection).catch(() => undefined);
				if (selected === selection)
					show(
						selection.enabled === null
							? 'Could not verify the setting. Reload this profile before changing it.'
							: `Current setting is ${selection.enabled ? 'on' : 'off'}.`,
					);
				throw cause;
			} finally {
				paint(selection);
			}
		});
	});
	return async (name, role) => {
		selected = name && role === 'pm' ? { name, enabled: null } : undefined;
		row.hidden = selected === undefined;
		checkbox.checked = false;
		checkbox.disabled = true;
		show('');
		if (selected) await read(selected);
	};
}
