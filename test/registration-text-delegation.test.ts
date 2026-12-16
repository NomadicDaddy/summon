import { expect, mock, test } from 'bun:test';
import { readFile, stat, unlink, writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';

import { initializeActivity } from '../src/agent-activity.ts';
import { parseOptions } from '../src/cli-options.ts';
import { locked } from '../src/mail-files.ts';
import { registrationAuditPath } from '../src/registration-audit.ts';
import {
	authorizedRegistrationEdit,
	commitRegistrationEdit,
	registrationTextDelegated,
	removeRegistrationTextDelegate,
	setRegistrationTextDelegation,
} from '../src/registration-text-access.ts';
import { routedTextEdit } from '../src/registration-text.ts';
import { removeAgent } from '../src/remove.ts';
import { loadAgent, recordPath } from '../src/store.ts';
import { registrationFixture } from './fixtures/registration.ts';

const { as, asPm, audit, failure, revision, run, textFile } = registrationFixture();

test('a granted PM can edit with both spellings, and a supplied decision is still checked', async () => {
	const path = await textFile('domain.txt', 'Delegated domain');
	const args = ['edit', 'beta', '--revision', await revision(), '--domain-file', path];
	expect(await asPm(() => failure(run(args)))).toContain('A PM edit needs --decision');
	await setRegistrationTextDelegation('steward', true);
	expect(await asPm(() => failure(run([...args, '--decision', '999999'])))).toContain(
		'does not exist',
	);
	expect(await asPm(() => run(args))).toContain('registration-text grant');
	const options = parseOptions([
		'beta',
		'--expertise',
		'Inline expertise',
		'--revision',
		await revision(),
	]);
	await asPm(async () => {
		expect(await routedTextEdit('beta', true, options)).toBe(true);
	});
	const intents = (await audit()).filter((entry) => entry.kind === 'intent');
	expect(intents).toHaveLength(2);
	expect(intents[0]).toMatchObject({ actor: 'steward', target: 'beta', decision: null });
	expect(typeof intents[0]?.grant).toBe('string');
	expect(intents[1]?.grant).toBe(intents[0]?.grant);
	expect(await loadAgent('beta')).toMatchObject({
		domain: 'Delegated domain',
		expertise: 'Inline expertise',
		sessions: [{ id: 'beta-session' }],
	});
	await setRegistrationTextDelegation('steward', false);
	expect(await asPm(() => failure(run(args)))).toContain('A PM edit needs --decision');
	expect(await as('steward', 'old-launch', () => failure(run(args)))).toContain(
		'previous launch',
	);
});

test('replacement during the audit intent records a known refusal without changing the target', async () => {
	await setRegistrationTextDelegation('steward', true);
	const path = await textFile('domain.txt', 'Replacement must refuse this');
	const args = ['edit', 'beta', '--revision', await revision(), '--domain-file', path];
	const before = await readFile(recordPath('beta'), 'utf8');
	const edit = await locked(`${registrationAuditPath()}.lock`, async () => {
		const result = asPm(() => failure(run(args)));
		for (let attempt = 0; attempt < 80; attempt++) {
			if (await stat(`${recordPath('beta')}.write-lock`).catch(() => false)) {
				await initializeActivity('steward', 'next-launch');
				return { result };
			}
			await delay(10);
		}
		throw new Error('The edit never reached the target lock.');
	});
	expect(await edit.result).toContain('Activity belongs to another launch');
	expect(await readFile(recordPath('beta'), 'utf8')).toBe(before);
	const [intent, outcome] = await audit();
	expect(outcome).toMatchObject({ kind: 'not-applied', id: intent?.id });
});

test('an enable waiting on removal refuses, and a reused PM name starts disabled', async () => {
	await setRegistrationTextDelegation('steward', true);
	const path = recordPath('steward');
	const original = await readFile(path);
	const held = Promise.withResolvers<undefined>();
	const release = Promise.withResolvers<undefined>();
	const removal = removeRegistrationTextDelegate('steward', async () => {
		held.resolve(undefined);
		await release.promise;
		await unlink(path);
	});
	await held.promise;
	const enable = failure(setRegistrationTextDelegation('steward', true));
	release.resolve(undefined);
	await removal;
	expect(await enable).toContain('requires a registered project manager');
	await writeFile(path, original);
	expect(await registrationTextDelegated('steward')).toBe(false);
});

test.each([false, true])('deleting or archiving (%s) removes a PM grant', async (archive) => {
	await setRegistrationTextDelegation('steward', true);
	const path = recordPath('steward');
	const original = await readFile(path);
	await removeAgent('steward', archive);
	expect(await loadAgent('steward')).toBeUndefined();
	await writeFile(path, original);
	expect(await registrationTextDelegated('steward')).toBe(false);
});

test('a write holding the activity lock settles before replacement can become current', async () => {
	const wrote = Promise.withResolvers<undefined>();
	const release = Promise.withResolvers<undefined>();
	const order: string[] = [];
	await asPm(async () => {
		const edit = commitRegistrationEdit('steward', {}, async () => {
			wrote.resolve(undefined);
			await release.promise;
			order.push('edited');
		});
		await wrote.promise;
		const replacement = initializeActivity('steward', 'next-launch').then(() => {
			order.push('replaced');
		});
		release.resolve(undefined);
		await Promise.all([edit, replacement]);
	});
	expect(order).toEqual(['edited', 'replaced']);
});

test('revocation waits for the granted edit and refuses subsequent use', async () => {
	await setRegistrationTextDelegation('steward', true);
	const entered = Promise.withResolvers<undefined>();
	const release = Promise.withResolvers<undefined>();
	const edit = authorizedRegistrationEdit('steward', undefined, async (grant) => {
		entered.resolve(undefined);
		await release.promise;
		return grant;
	});
	await entered.promise;
	const revoked = setRegistrationTextDelegation('steward', false);
	release.resolve(undefined);
	expect(typeof (await edit)).toBe('string');
	expect(await revoked).toBe(false);
	const path = await textFile('domain.txt', 'After revocation');
	const args = ['edit', 'beta', '--revision', await revision(), '--domain-file', path];
	expect(await asPm(() => failure(run(args)))).toContain('A PM edit needs --decision');
});

test('the Window handler checks trust and round trips a named PM setting', async () => {
	type Handler = (event: object, ...args: unknown[]) => unknown;
	const handlers = new Map<string, Handler>();
	await mock.module('electron', () => ({
		ipcMain: { handle: (name: string, handler: Handler) => handlers.set(name, handler) },
	}));
	const { registrationTextIpc } = await import('../src/desktop/registration-text-ipc.ts');
	const trustedFrame = {};
	registrationTextIpc((event) => {
		if (event !== trustedFrame) throw new Error('Untrusted frame');
	});
	const handler = handlers.get('team:registration-text-delegation');
	if (!handler) throw new Error('Registration delegation handler missing.');
	expect(() => handler({}, 'steward', true)).toThrow('Untrusted frame');
	expect(await handler(trustedFrame, 'steward')).toBe(false);
	expect(await handler(trustedFrame, 'steward', true)).toBe(true);
	expect(await handler(trustedFrame, 'steward')).toBe(true);
	expect(await handler(trustedFrame, 'steward', false)).toBe(false);
	expect(await failure(Promise.resolve(handler(trustedFrame, 'beta', true)))).toContain(
		'requires a registered project manager',
	);
});
