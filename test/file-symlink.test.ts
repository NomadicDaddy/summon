import { expect, test } from 'bun:test';

import { probeWindowsFileSymlink } from './fixtures/file-symlink.ts';

test('a denied file symlink reports the fixture unavailable', async () => {
	for (const code of ['EPERM', 'EACCES']) {
		const denied = Object.assign(new Error('link denied'), { code });
		expect(await probeWindowsFileSymlink(() => Promise.reject(denied))).toBe(false);
	}
});

test('an unexpected file-symlink error remains a test failure', async () => {
	const unexpected = Object.assign(new Error('fixture I/O failed'), { code: 'EIO' });
	expect(await probeWindowsFileSymlink(() => Promise.reject(unexpected)).catch(String)).toBe(
		'Error: fixture I/O failed',
	);
});
