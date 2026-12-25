import { readAutoHeadDownSetting, saveAutoHeadDownSetting } from './auto-head-down.ts';
import { claudeDelivery, type ClaudeDelivery, setClaudeDelivery } from './claude-delivery.ts';
import { atomicWrite, locked, optionalText } from './mail-files.ts';
import { operatorOnly } from './mail-identity.ts';
import { loadAgent, slugFor } from './store.ts';
import { teamWindowRuntime } from './team-startup.ts';

const PULSE_MOTIONS = ['system', 'reduced', 'full'] as const;
export type PulseMotion = (typeof PULSE_MOTIONS)[number];

export interface TeamSettings {
	/** Held in its own file, because a teammate's session reads it and this window's file is not its to read. */
	claudeDelivery: ClaudeDelivery;
	wakeOnMention: boolean;
	/**
	 * Whether selecting or typing at a running teammate holds automatic interruptions for a while
	 * (Phillip #7266). Off, only the pinned Hold button pauses anyone.
	 */
	autoHold: boolean;
	/** How long that automatic hold lasts, in whole seconds. */
	holdSeconds: number;
	/** Operator-only switch; an unaudited or missing setting is always off. */
	autoHeadDown: boolean;
	autoHeadDownRevision: number;
	/** Whether Pulse moves: as Windows asks, never, or always. */
	pulseMotion: PulseMotion;
	roomWakeFaultRecipient?: string;
}

type WindowSettings = Pick<
	TeamSettings,
	'autoHold' | 'holdSeconds' | 'pulseMotion' | 'wakeOnMention' | 'roomWakeFaultRecipient'
>;

const HOLD_SECONDS_MIN = 5;
const HOLD_SECONDS_MAX = 600;
const WINDOW_DEFAULTS: WindowSettings = {
	autoHold: false,
	holdSeconds: 30,
	pulseMotion: 'system',
	wakeOnMention: true,
};
const WINDOW_KEYS = [...Object.keys(WINDOW_DEFAULTS), 'roomWakeFaultRecipient'];

function settingsPath(): string {
	return teamWindowRuntime('settings.json');
}

/** The window file holds only the keys that were ever saved; the rest take their defaults on read. */
function validate(value: unknown): Partial<WindowSettings> {
	if (!value || typeof value !== 'object') throw new Error('Invalid team settings.');
	const settings = value as Record<string, unknown>;
	if (Object.keys(settings).some((key) => !WINDOW_KEYS.includes(key)))
		throw new Error('Invalid team settings.');
	const stored: Partial<WindowSettings> = {};
	if (settings.roomWakeFaultRecipient !== undefined) {
		if (typeof settings.roomWakeFaultRecipient !== 'string')
			throw new Error('Enter a registered seat name for Room wake faults.');
		const recipient = settings.roomWakeFaultRecipient.trim();
		stored.roomWakeFaultRecipient = recipient ? slugFor(recipient) : '';
	}
	if (settings.wakeOnMention !== undefined) {
		if (typeof settings.wakeOnMention !== 'boolean')
			throw new Error('Invalid mention setting.');
		stored.wakeOnMention = settings.wakeOnMention;
	}
	if (settings.autoHold !== undefined) {
		if (typeof settings.autoHold !== 'boolean') throw new Error('Invalid hold setting.');
		stored.autoHold = settings.autoHold;
	}
	if (settings.pulseMotion !== undefined) {
		const motion = PULSE_MOTIONS.find((choice) => choice === settings.pulseMotion);
		if (!motion) throw new Error('Invalid Pulse motion setting.');
		stored.pulseMotion = motion;
	}
	if (settings.holdSeconds !== undefined) {
		const seconds = settings.holdSeconds;
		if (
			typeof seconds !== 'number' ||
			!Number.isInteger(seconds) ||
			seconds < HOLD_SECONDS_MIN ||
			seconds > HOLD_SECONDS_MAX
		)
			throw new Error(
				`Hold countdown must be a whole number of seconds from ${HOLD_SECONDS_MIN} to ${HOLD_SECONDS_MAX}.`,
			);
		stored.holdSeconds = seconds;
	}
	return stored;
}

async function readWindowSettings(): Promise<Partial<WindowSettings>> {
	const text = await optionalText(settingsPath());
	return text === undefined ? {} : validate(JSON.parse(text));
}

/** Mention scans need only the window setting, not the Room-audited grant setting. */
export async function readWakeOnMention(): Promise<boolean> {
	operatorOnly();
	return (await readWindowSettings()).wakeOnMention ?? WINDOW_DEFAULTS.wakeOnMention;
}

export async function readRoomWakeFaultRecipient(): Promise<string | undefined> {
	operatorOnly();
	return (await readWindowSettings()).roomWakeFaultRecipient || undefined;
}

export async function readTeamSettings(): Promise<TeamSettings> {
	operatorOnly();
	const auto = await readAutoHeadDownSetting();
	return {
		...WINDOW_DEFAULTS,
		...(await readWindowSettings()),
		autoHeadDown: auto.enabled,
		autoHeadDownRevision: auto.revision,
		claudeDelivery: await claudeDelivery(),
	};
}

/** Applies the settings named in `value` and leaves the rest as they are. */
export async function saveTeamSettings(value: unknown): Promise<TeamSettings> {
	operatorOnly();
	if (!value || typeof value !== 'object') throw new Error('Invalid team settings.');
	const { autoHeadDown, claudeDelivery: delivery, ...window } = value as Record<string, unknown>;
	if (delivery === undefined && autoHeadDown === undefined && Object.keys(window).length === 0)
		throw new Error('Invalid team settings.');
	if (
		autoHeadDown !== undefined &&
		(typeof autoHeadDown !== 'boolean' || delivery !== undefined || Object.keys(window).length)
	)
		throw new Error('Auto head-down must be changed by itself.');
	// Both parts are checked before either is written, so a refused change alters nothing.
	const changed = Object.keys(window).length === 0 ? undefined : validate(window);
	if (changed?.roomWakeFaultRecipient && !(await loadAgent(changed.roomWakeFaultRecipient)))
		throw new Error('Enter a registered seat name for Room wake faults.');
	if (delivery !== undefined && delivery !== 'checkpoint' && delivery !== 'live')
		throw new Error('Invalid Claude delivery mode.');
	// Merged under the store's lock, so two controls saving at once keep each other's keys.
	if (changed)
		await locked(`${settingsPath()}.lock`, async () => {
			const stored = { ...(await readWindowSettings()), ...changed };
			await atomicWrite(settingsPath(), JSON.stringify(stored));
		});
	if (delivery !== undefined) await setClaudeDelivery(delivery);
	if (autoHeadDown !== undefined) await saveAutoHeadDownSetting(autoHeadDown);
	return readTeamSettings();
}
