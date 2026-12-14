import { randomUUID } from 'node:crypto';

import { readActivity } from './agent-activity.ts';
import { appendAutoGrant, validAutoGrant, withAutoHeadDownSetting } from './auto-head-down.ts';
import { assertCommunicationsOpen } from './communication-state.ts';
import { headDownActor, managedHeadDownAction } from './head-down-access.ts';
import { flushIdleHeadDownRelease } from './head-down-idle-release.ts';
import { headDownPath, headDownView, readHeadDown, saveHeadDown } from './head-down-model.ts';
import { isHibernated } from './hibernation.ts';
import { appendLocalEvent } from './local-room.ts';
import { locked } from './mail-files.ts';
import { currentAgent } from './mail-identity.ts';
import { operatorViewing } from './operator-view.ts';
import { assertRestAllowsHeadDown, withRestLock } from './rest.ts';
import { answerRoom, askRoom } from './room-question-access.ts';
import { slugFor } from './store.ts';

function bounded(value: string, maximum: number): string {
	if (!value.trim() || value.length > maximum || /\p{Cc}/u.test(value))
		throw new Error(`Text must contain 1–${maximum} characters and no control characters.`);
	return value.trim();
}

/** Rest confirmation and head-down entry share the rest lock before taking the head-down lock. */
function withHeadDownEntry<T>(name: string, action: () => Promise<T>): Promise<T> {
	return withRestLock(name, () => locked(`${headDownPath(name)}.lock`, action));
}

export async function requestHeadDown(goal: string, completion: string, assurance: boolean) {
	const name = currentAgent();
	await headDownActor();
	if (!assurance) throw new Error('Explicit --return-to-normal commitment is required.');
	goal = bounded(goal, 120);
	completion = bounded(completion, 1000);
	// Recover a broken prior auto grant before taking the request lock.
	await headDownView(name);
	await flushIdleHeadDownRelease(name);
	return withAutoHeadDownSetting((setting) =>
		withHeadDownEntry(name, async () => {
			const prior = await readHeadDown(name);
			if (prior?.recoveryPending || prior?.idleReleasePending)
				throw new Error('A head-down audit is pending.');
			if (
				prior?.phase === 'active' &&
				(prior.autoApproval !== undefined || prior.approvedBy === 'operator-setting')
			)
				throw new Error('End or recover the existing auto head-down grant first.');
			if (await headDownView(name)) throw new Error('End the existing request first.');
			if (await isHibernated(name))
				throw new Error('Cannot request head-down while hibernated.');
			const nonce = process.env.SUMMON_NONCE;
			if (!nonce) throw new Error('No current launch.');
			await assertRestAllowsHeadDown(name, nonce);
			if (setting.enabled) {
				if (!setting.auditId) throw new Error('Auto head-down setting audit is missing.');
				if (await operatorViewing(name))
					throw new Error('Operator interruption pause is active; retry after it ends.');
				const grant = await appendAutoGrant(name, {
					goal,
					completion,
					nonce,
					revision: setting.revision,
				});
				const state = {
					id: randomUUID(),
					nonce,
					phase: 'active' as const,
					goal,
					completion,
					questionId: grant.id,
					approvedBy: 'operator-setting',
					decision: 'approved' as const,
					reason: 'Auto-approved by the operator setting for this goal and launch only',
					autoApproval: {
						revision: setting.revision,
						settingAuditId: setting.auditId,
						grantEventId: grant.id,
					},
				};
				await saveHeadDown(name, state);
				return state;
			}
			const event = await askRoom([
				'--approval',
				`Allow ${name} to work head-down on: ${goal}? Completion condition: ${completion}. ` +
					'I commit to return to Normal when complete, blocked, cancelled, or needing a human decision. ' +
					'Notifications remain queued. No goal deadline or automatic stop is requested.',
			]);
			const state = {
				id: randomUUID(),
				nonce,
				phase: 'requested' as const,
				goal,
				completion,
				questionId: event.id,
			};
			await saveHeadDown(name, state);
			return state;
		}),
	);
}

export async function decideHeadDown(name: string, id: string, approve: boolean): Promise<void> {
	if (!process.env.SUMMON_AGENT) {
		const state = await readHeadDown(name);
		if (!state || state.id !== id || state.phase !== 'requested')
			throw new Error('Request is no longer pending.');
		if (!(await headDownView(name)))
			throw new Error('Request belongs to a stopped or previous launch.');
		await answerRoom(state.questionId, approve ? 0 : 1);
		return;
	}
	await applyHeadDownDecision(name, id, approve, () => Promise.resolve());
}

async function applyHeadDownDecision<T>(
	name: string,
	id: string,
	approve: boolean,
	recordAnswer: () => Promise<T>,
): Promise<T> {
	const slug = slugFor(name);
	return managedHeadDownAction(slug, (actor) =>
		withHeadDownEntry(slug, async () => {
			const state = await readHeadDown(slug);
			if (!state || state.id !== id || state.phase !== 'requested')
				throw new Error('Request is no longer pending.');
			if (!(await headDownView(slug)))
				throw new Error('Request belongs to a stopped or previous launch.');
			if (approve) await assertRestAllowsHeadDown(slug, state.nonce);
			const answer = await recordAnswer();
			await saveHeadDown(slug, {
				...state,
				phase: approve ? 'active' : 'ended',
				approvedBy: actor,
				decision: approve ? 'approved' : 'declined',
				reason: approve ? 'Approved for this goal and launch only' : 'Declined',
			});
			await appendLocalEvent({
				sender: { kind: actor === 'operator' ? 'user' : 'agent', id: actor },
				text: `${slug}: head-down ${approve ? 'approved' : 'declined'} by ${actor}. Goal: ${state.goal}`,
				replyTo: state.questionId,
				source: 'local',
			});
			return answer;
		}),
	);
}

export async function endHeadDown(
	name: string,
	id: string,
	reason: string,
	steer = false,
): Promise<void> {
	const slug = slugFor(name);
	const actor = await headDownActor();
	const outcome = bounded(reason, 1000);
	if (actor === slug && !steer) await closeHeadDown(slug, id, outcome, actor);
	else
		await managedHeadDownAction(slug, (manager) =>
			closeHeadDown(slug, id, outcome, manager, steer),
		);
}

async function closeHeadDown(
	name: string,
	id: string,
	reason: string,
	actor: string,
	steer = false,
): Promise<void> {
	await locked(`${headDownPath(name)}.lock`, async () => {
		const state = await readHeadDown(name);
		if (!state || state.id !== id) throw new Error('Head-down request changed.');
		if (state.phase === 'ended') {
			if (steer)
				throw new Error(
					'Head-down has ended; use the current session to give new directions.',
				);
			return;
		}
		await saveHeadDown(name, { ...state, phase: 'ended', reason });
		const event = await appendLocalEvent({
			sender: { kind: actor === 'operator' ? 'user' : 'agent', id: actor },
			text: `${steer ? '@' : ''}${name} returned to Normal: ${steer ? 'Explicit steering: ' : ''}${reason}. Queued notifications may now be delivered.`,
			replyTo: state.questionId,
			source: 'local',
		});
		if (steer)
			await saveHeadDown(name, { ...state, phase: 'ended', reason, steeringId: event.id });
	});
}

export async function finishHeadDownLaunch(name: string, nonce?: string): Promise<void> {
	const state = await readHeadDown(name);
	if (
		state?.phase === 'active' &&
		(state.autoApproval !== undefined || state.approvedBy === 'operator-setting') &&
		(nonce === undefined || state.nonce === nonce)
	) {
		await recoverAutoHeadDown(name, state.id, true);
		return;
	}
	if (state && state.phase !== 'ended' && (nonce === undefined || state.nonce === nonce))
		await closeHeadDown(name, state.id, nonce ? 'Session exited' : 'New session launch', name);
}

/** Invalid or stopped auto grants are ended with a durable Room recovery event. */
export async function recoverAutoHeadDown(name: string, id: string, force = false): Promise<void> {
	const pending = await locked(`${headDownPath(name)}.lock`, async () => {
		const state = await readHeadDown(name);
		if (
			!state ||
			state.id !== id ||
			state.phase !== 'active' ||
			(state.autoApproval === undefined && state.approvedBy !== 'operator-setting')
		)
			return false;
		if (
			!force &&
			(await readActivity(name))?.nonce === state.nonce &&
			(await validAutoGrant(name, state))
		)
			return false;
		await saveHeadDown(name, {
			...state,
			phase: 'ended',
			reason: force ? 'Session ended' : 'Invalid auto grant or launch',
			recoveryPending: true,
		});
		return true;
	});
	if (pending) await flushAutoHeadDownRecovery(name).catch(() => undefined);
}

/** A failed Room write leaves Normal active and retries its idempotent audit later. */
export async function flushAutoHeadDownRecovery(name: string): Promise<void> {
	await locked(`${headDownPath(name)}.lock`, async () => {
		const state = await readHeadDown(name);
		if (!state?.recoveryPending || state.phase !== 'ended') return;
		await assertCommunicationsOpen();
		await appendLocalEvent({
			sender: { kind: 'cli', id: 'Summon' },
			text: `${name}: auto head-down grant recovered (${state.reason}); returned to Normal. Queued notifications may now be delivered.`,
			replyTo: null,
			source: `auto-head-down-recovery:${state.id}`,
		});
		await saveHeadDown(name, { ...state, recoveryPending: false });
	});
}

export async function answerHeadDown<T>(
	name: string,
	questionId: number,
	approve: boolean,
	recordAnswer: () => Promise<T>,
): Promise<T> {
	// The owner comes from the persisted question, never from an answer supplied by a peer.
	const state = await locked(`${headDownPath(name)}.lock`, () => readHeadDown(name));
	if (state?.questionId !== questionId || state.phase !== 'requested') return recordAnswer();
	if ((await readActivity(name))?.nonce !== state.nonce) return recordAnswer();
	return applyHeadDownDecision(name, state.id, approve, recordAnswer);
}
