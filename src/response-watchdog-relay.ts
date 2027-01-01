import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { z } from 'zod';

import { claudeTurn } from './claude-turn-state.ts';
import { communicationState } from './communication-state.ts';
import { codexRoomRecovery } from './local-room-live.ts';
import { atomicWrite, locked, lookUnlocked, optionalText } from './mail-files.ts';
import { ownMailbox } from './mail-identity.ts';
import { runtimePath } from './mail-session.ts';
import { messageWasPublished, sendMessage, WATCHDOG_MAIL } from './mailbox.ts';
import { openCheckpointWith } from './open-checkpoint.ts';
import { legacyWorkStillWaiting } from './response-watchdog-hold.ts';
import { responseLabels } from './response-watchdog-labels.ts';
import { responseStatus } from './response-watchdog-store.ts';
import { listAgentSlugs, loadAgent, type Provider, slugFor } from './store.ts';

const publication = z.object({ text: z.string().min(1).max(2048) }).strict();
// Each of up to 256 recipients can retain a distinct alert chosen just before publication.
const relayByteLimit = 600000;
const ordinaryDiagnosis =
	'The cause is unverified. Inspect the delivery details or ask the operator.';
const relaySchema = z
	.object({
		version: z.literal(1),
		owner: z.string().min(1).max(64),
		nonce: z.string().regex(/^[a-z0-9-]+$/i),
		episode: z.uuid(),
		alert: publication,
		recipients: z
			.array(
				z
					.object({
						name: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,63}$/),
						alertId: z.uuid(),
						alert: publication.optional(),
						resolutionId: z.uuid(),
						sent: z.boolean(),
						cleared: z.boolean(),
					})
					.strict(),
			)
			.max(256),
		resolution: publication.nullable(),
	})
	.strict();
type Relay = z.infer<typeof relaySchema>;
type CurrentEpisode = NonNullable<Awaited<ReturnType<typeof responseStatus>>>;

const oldestExpectation = (episode: CurrentEpisode) =>
	episode.expectations.reduce((a, b) => (a.progressAt < b.progressAt ? a : b));

async function episodePaneInput(name: string, nonce: string, current: CurrentEpisode) {
	if (!['waiting', 'blocked'].includes(oldestExpectation(current).condition)) return;
	const turn = await claudeTurn(name, nonce).catch(() => undefined);
	if (!turn?.attached || turn.phase !== 'busy' || !turn.pendingPaneInput) return;
	const input = turn.pendingPaneInput;
	const episode = input.episode;
	const matches =
		episode.when === 'current'
			? episode.id === current.id
			: episode.after === current.retiredEpisodeId && episode.after !== current.id;
	return matches ? input : undefined;
}

async function paneAlert(name: string, nonce: string, current: CurrentEpisode, base: string) {
	const input = await episodePaneInput(name, nonce, current);
	if (!input) {
		if (!['waiting', 'blocked'].includes(oldestExpectation(current).condition)) return;
		const turn = await claudeTurn(name, nonce).catch(() => undefined);
		if (turn?.attached && turn.phase === 'busy' && turn.turn)
			return {
				text: base.replace(
					ordinaryDiagnosis,
					'Claude records an outstanding turn. The watchdog has no observed completion for it.',
				),
			};
		return;
	}
	const minutes = Math.floor(Math.max(0, Date.now() - Date.parse(input.since)) / 60000);
	const reason =
		input.predecessor === null
			? 'The previous Claude turn completed while notice delivery stayed held'
			: 'Suspected Claude pane input wedge';
	const diagnosis = `${reason}: pane Enter during a running turn, ${minutes} min ago. Ask the operator to inspect the pane and type there to resume if needed.`;
	return { text: base.replace(ordinaryDiagnosis, diagnosis) };
}

async function codexRoomAlert(
	name: string,
	nonce: string,
	current: CurrentEpisode,
	base: string,
	receiverStartedAt: number | undefined,
) {
	if (
		receiverStartedAt === undefined ||
		!current.episodeTargets.some((id) => current.targets[id]?.source === 'room')
	)
		return;
	const held = await codexRoomRecovery(name, nonce, receiverStartedAt).catch(() => undefined);
	if (!held) return;
	const diagnosis = `Codex Room notices are coalesced behind queued watermark #${held.queuedThrough}. Addressed work from #${held.waitingFrom} is waiting. Contact the seat by mail, or ask the operator to inspect its pane.`;
	return { text: base.replace(ordinaryDiagnosis, diagnosis) };
}

/** The notice has arrived when its batch is open: then it isn't a deaf session, but a missing receipt. */
async function openBatchAlert(name: string, current: CurrentEpisode, base: string) {
	const oldest = oldestExpectation(current);
	const target = current.targets[oldest.id];
	if (!target || !['awaiting-read', 'uncertain'].includes(oldest.condition)) return;
	const diagnosis = await openCheckpointWith(name, target).catch(() => undefined);
	return diagnosis ? { text: base.replace(ordinaryDiagnosis, diagnosis) } : undefined;
}

/** What is known about this provider's own input, in place of "the cause is unverified". */
function providerAlert(
	provider: Provider | undefined,
	name: string,
	nonce: string,
	current: CurrentEpisode,
	base: string,
	receiverStartedAt: number | undefined,
) {
	if (provider === 'claude') return paneAlert(name, nonce, current, base);
	if (provider === 'codex') return codexRoomAlert(name, nonce, current, base, receiverStartedAt);
	return undefined;
}

function legacyConflict(current: CurrentEpisode): string | undefined {
	const hold = current.suspension;
	return current.suspended && hold?.reason === 'head-down' && hold.addressed > 0
		? hold.legacyConflict
		: undefined;
}

async function isPm(name: string): Promise<boolean> {
	try {
		const record = await loadAgent(name);
		return record?.memberType === 'pm' && slugFor(record.name) === name;
	} catch {
		// An invalid registration is never a PM recipient and does not hide healthy PMs.
		return false;
	}
}

/** Owner-only relay publishes work metadata without message bodies or provider input. */
export async function relayResponseWatchdog(
	name: string,
	nonce: string,
	receiverStartedAt?: number,
): Promise<void> {
	ownMailbox(name);
	// No self-escalation: unread PM alerts must not recursively generate more PM alerts.
	const owner = await loadAgent(name);
	const ownerIsPm = owner?.memberType === 'pm';
	const observed = await responseStatus(name, nonce);
	if (!observed) return;
	const conflict = legacyConflict(observed);
	if (observed.suspended && !conflict) return;
	const path = join(
		runtimePath(name),
		conflict ? 'response-watchdog-rest-conflict-relay.json' : 'response-watchdog-relay.json',
	);
	// No alert is out and none is due: nothing to send, settle or save.
	if (!conflict && observed.phase !== 'attention') {
		const relayed = await lookUnlocked(`${path}.lock`, () => optionalText(path));
		if (relayed && (relayed.value === undefined || relayed.value === 'null')) return;
	}
	await locked(`${path}.lock`, async () => {
		const current = await responseStatus(name, nonce);
		if (!current || (current.suspended && !conflict) || legacyConflict(current) !== conflict)
			return;
		const episode = conflict ?? current.id;
		const attention = !!conflict || current.phase === 'attention';
		const raw = await optionalText(path);
		if (raw && Buffer.byteLength(raw) > relayByteLimit)
			throw new Error('Response relay is oversized.');
		let retained: Relay | null = raw
			? relaySchema.nullable().parse(JSON.parse(raw) as unknown)
			: null;
		if (retained && retained.owner !== name) throw new Error('Response relay owner mismatch.');
		const save = async () =>
			atomicWrite(path, JSON.stringify(relaySchema.nullable().parse(retained)));
		const send = async (item: z.infer<typeof publication>, recipient: string, id: string) => {
			if ((await communicationState()).paused) return false;
			await sendMessage(name, recipient, item.text, { id, replaySafe: true });
			return true;
		};
		if (conflict && retained && (retained.nonce !== nonce || retained.episode !== conflict)) {
			retained = null;
			await save();
		}
		if (
			!conflict &&
			retained &&
			(retained.nonce !== nonce || retained.episode !== episode || current.phase === 'clear')
		) {
			// A changed observation identity alone is not proof that its old work retired.
			if (!retained.resolution) {
				const reason =
					retained.nonce !== nonce
						? 'the monitored launch was replaced; this is not read confirmation'
						: current.retiredEpisodeId === retained.episode
							? 'the monitored episode has resolved; its outstanding targets or unavailable inventory no longer require attention'
							: 'observation continuity ended or reset; prior work may still require attention. This is not read confirmation';
				retained.resolution = {
					text: `${WATCHDOG_MAIL} update for ${name}. Episode ${retained.episode}: ${reason}. This is not task completion. No input was retried and no lifecycle action is authorized.`,
				};
				await save();
			}
			for (const recipient of retained.recipients) {
				if (!(await isPm(recipient.name))) continue;
				if (!recipient.sent) {
					// Distinguish publish-then-crash from an alert blocked for its entire lifetime.
					if (
						!(await messageWasPublished(
							name,
							recipient.name,
							(recipient.alert ?? retained.alert).text,
							recipient.alertId,
						))
					)
						continue;
					recipient.sent = true;
					await save();
				}
				if (!recipient.cleared) {
					if (!(await send(retained.resolution, recipient.name, recipient.resolutionId)))
						return;
					recipient.cleared = true;
					await save();
				}
			}
			retained = null;
			await save();
		}
		if (!retained && attention && !ownerIsPm) {
			const recipients = [];
			for (const slug of await listAgentSlugs()) {
				if (slug !== name && (await isPm(slug)))
					recipients.push({
						name: slug,
						alertId: randomUUID(),
						resolutionId: randomUUID(),
						sent: false,
						cleared: false,
					});
			}
			if (!recipients.length) return;
			let detail: string;
			if (conflict) {
				detail = `Rest confirmation ${conflict} was recovered from a legacy conflict. Head-down is active and addressed work is waiting. Ask the operator to inspect the affected seat.`;
			} else {
				const oldest = oldestExpectation(current);
				const minutes = Math.floor(
					Math.max(0, current.updatedAt - oldest.progressAt) / 60000,
				);
				detail = `${responseLabels[oldest.condition]} ${minutes} min. Episode ${episode}. ${ordinaryDiagnosis}`;
			}
			const followUp = conflict
				? ''
				: ' One alert is sent per episode; an update follows when it ends.';
			retained = {
				version: 1,
				owner: name,
				nonce,
				episode,
				recipients,
				resolution: null,
				alert: {
					text: `${WATCHDOG_MAIL} alert for ${name}, observed ${new Date(current.updatedAt).toISOString()}: ${detail} No input retry, approval release or stop/restart is authorized.${followUp}`,
				},
			};
			await save();
		}
		if (retained) {
			if (!attention) return;
			for (const recipient of retained.recipients) {
				if (recipient.sent || !(await isPm(recipient.name))) continue;
				if (conflict) {
					if (
						await messageWasPublished(
							name,
							recipient.name,
							retained.alert.text,
							recipient.alertId,
						)
					) {
						recipient.sent = true;
						await save();
						continue;
					}
					if (!(await legacyWorkStillWaiting(name, nonce, conflict))) return;
				}
				if (!conflict) {
					// Recover a publish-then-crash before choosing any different text for this ID.
					if (
						await messageWasPublished(
							name,
							recipient.name,
							(recipient.alert ?? retained.alert).text,
							recipient.alertId,
						)
					) {
						recipient.sent = true;
						await save();
						continue;
					}
					if ((await communicationState()).paused) return;
					const fresh = await responseStatus(name, nonce);
					if (!fresh || fresh.id !== retained.episode || fresh.phase !== 'attention')
						return;
					recipient.alert =
						(await openBatchAlert(name, fresh, retained.alert.text)) ??
						(await providerAlert(
							owner?.provider,
							name,
							nonce,
							fresh,
							retained.alert.text,
							receiverStartedAt,
						));
					await save();
				}
				if (
					!(await send(
						recipient.alert ?? retained.alert,
						recipient.name,
						recipient.alertId,
					))
				)
					return;
				recipient.sent = true;
				await save();
			}
		}
	});
}
