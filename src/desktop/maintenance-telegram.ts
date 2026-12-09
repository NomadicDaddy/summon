import type {
	TelegramSettingsField,
	TelegramSettingsResult,
	TelegramSettingsView,
} from '../telegram-settings.ts';

export function setupTelegramSettings(get: (id: string) => HTMLElement) {
	const node = (id: string): HTMLElement => get(`maint-telegram-${id}`);
	const form = node('form') as HTMLFormElement;
	const enabled = node('enabled') as HTMLInputElement;
	const botToken = node('token') as HTMLInputElement;
	const chatId = node('chat') as HTMLInputElement;
	const allowedUserIds = node('users') as HTMLTextAreaElement;
	const check = node('check') as HTMLButtonElement;
	const status = node('status');
	const verified = node('verified');
	const fields = { botToken, chatId, allowedUserIds };
	const alerts = {
		botToken: node('token-error'),
		chatId: node('chat-error'),
		allowedUserIds: node('users-error'),
		form: node('form-error'),
	};
	let view: TelegramSettingsView | undefined;
	let checking = false;
	let changing = false;
	let loadGeneration = 0;

	const syncControls = (): void => {
		enabled.checked = view?.enabled ?? false;
		enabled.disabled = changing || (!view?.enabled && (checking || !view?.verified));
		for (const field of Object.values(fields)) field.disabled = !view || checking || changing;
		check.disabled = !view || checking || changing;
		check.textContent = checking ? 'Checking…' : 'Check and save';
	};
	const showAlert = (field: TelegramSettingsField, message: string): void => {
		alerts[field].textContent = message;
		if (field !== 'form') fields[field].setAttribute('aria-invalid', 'true');
	};
	const clearAlerts = (): void => {
		for (const alert of Object.values(alerts)) alert.textContent = '';
		for (const field of Object.values(fields)) field.removeAttribute('aria-invalid');
	};
	function render(next: TelegramSettingsView, fill: boolean): void {
		view = next;
		const text = `${next.status} · ${next.detail}`;
		if (status.textContent !== text) status.textContent = text;
		if (fill) {
			botToken.value = '';
			botToken.placeholder = next.hasToken ? 'Saved token' : '';
			chatId.value = next.chatId;
			allowedUserIds.value = next.allowedUserIds.join('\n');
		}
		const proof = next.verified ? `Checked: ${next.verified.bot} · ${next.verified.chat}` : '';
		if (verified.textContent !== proof) verified.textContent = proof;
		syncControls();
	}
	async function refresh(fill = false): Promise<void> {
		if (checking || changing) return;
		const generation = ++loadGeneration;
		try {
			const next = await window.team.telegramSettings();
			if (generation === loadGeneration) render(next, fill || !view);
		} catch {
			if (generation === loadGeneration && !view)
				showAlert('form', 'Telegram settings could not be read.');
		}
	}
	async function submit(): Promise<void> {
		if (checking || changing || !view) return;
		clearAlerts();
		if (chatId.value.trim().startsWith('-') && !allowedUserIds.value.trim()) {
			showAlert('allowedUserIds', 'Group chats require at least one Telegram user ID.');
			allowedUserIds.focus();
			return;
		}
		const draft = {
			botToken: botToken.value,
			chatId: chatId.value,
			allowedUserIds: allowedUserIds.value,
		};
		botToken.value = '';
		checking = true;
		loadGeneration++;
		syncControls();
		try {
			const result = await window.team.checkTelegramSettings(draft);
			if ('view' in result) render(result.view, true);
			else showAlert(result.field, result.error);
		} catch {
			showAlert('form', 'Telegram settings could not be saved.');
		} finally {
			checking = false;
			syncControls();
		}
	}
	async function toggle(useTelegram: boolean): Promise<void> {
		changing = true;
		loadGeneration++;
		syncControls();
		try {
			const result: TelegramSettingsResult =
				await window.team.setTelegramEnabled(useTelegram);
			if ('view' in result) render(result.view, false);
			else showAlert(result.field, result.error);
		} catch {
			showAlert('form', 'The Telegram setting could not be changed.');
		} finally {
			changing = false;
			syncControls();
		}
	}
	form.addEventListener('submit', (event) => {
		event.preventDefault();
		void submit();
	});
	enabled.addEventListener('change', () => void toggle(enabled.checked));
	syncControls();
	return {
		refresh,
		clearToken: () => {
			botToken.value = '';
		},
	};
}
