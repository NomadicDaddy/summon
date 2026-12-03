import { expect, test } from 'bun:test';
import { copyFile, mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

interface PostState {
	approval: boolean;
	control: string | null;
	expanded: string | null;
	header: boolean;
	text: boolean;
}

// The Room collapse view (Phillip #67393), in a disposable offscreen Team Window over a synthetic
// Room bridge. The steps are in fixtures/room-collapse-electron.ts; set ROOM_COLLAPSE_EVIDENCE to
// a folder to keep its captures.
test('Room posts for teammates fold to one line, open on click and keep the switch', async () => {
	const root = await mkdtemp(join(tmpdir(), 'summon-room-collapse-'));
	const desktop = fileURLToPath(new URL('../src/desktop/', import.meta.url));
	try {
		for (const name of await readdir(desktop)) {
			if (name.endsWith('.css') || name === 'index.html')
				await copyFile(join(desktop, name), join(root, name));
		}
		for (const [entry, target] of [
			['./fixtures/room-collapse-renderer.ts', 'browser'],
			['./fixtures/room-collapse-electron.ts', 'node'],
			['../src/desktop/theme-boot.ts', 'browser'],
		] as const) {
			const result = await Bun.build({
				entrypoints: [fileURLToPath(new URL(entry, import.meta.url))],
				outdir: root,
				target,
				naming: '[name].mjs',
				external: ['electron'],
			});
			expect(result.success).toBe(true);
		}
		await Bun.write(
			join(root, 'renderer.js'),
			await Bun.file(join(root, 'room-collapse-renderer.mjs')).text(),
		);
		await Bun.write(
			join(root, 'theme-boot.js'),
			await Bun.file(join(root, 'theme-boot.mjs')).text(),
		);
		const electronRoot = fileURLToPath(new URL('../node_modules/electron/', import.meta.url));
		const executable = join(
			electronRoot,
			'dist',
			(await readFile(join(electronRoot, 'path.txt'), 'utf8')).trim(),
		);
		const evidence = process.env['ROOM_COLLAPSE_EVIDENCE'];
		const env = { ...process.env };
		delete env.ELECTRON_RUN_AS_NODE;
		const child = Bun.spawn(
			[
				executable,
				join(root, 'room-collapse-electron.mjs'),
				root,
				...(evidence ? [evidence] : []),
			],
			{
				env,
				stdout: Bun.file(join(root, 'stdout.txt')),
				stderr: Bun.file(join(root, 'stderr.txt')),
				windowsHide: true,
			},
		);
		try {
			const code = await Promise.race([
				child.exited,
				new Promise<number>((_, reject) =>
					setTimeout(
						() => reject(new Error('Electron collapse fixture timed out.')),
						45000,
					),
				),
			]).catch(async (cause: unknown) => {
				const progress = (await Bun.file(join(root, 'progress.txt')).exists())
					? await Bun.file(join(root, 'progress.txt')).text()
					: 'no progress';
				// The folder is removed below, so its stderr goes into the failure.
				const stderr = (await Bun.file(join(root, 'stderr.txt')).exists())
					? (await Bun.file(join(root, 'stderr.txt')).text()).slice(-2000)
					: '';
				throw new Error(`${String(cause)} at ${progress}; stderr: ${stderr || 'empty'}`);
			});
			const error = (await Bun.file(join(root, 'error.txt')).exists())
				? await Bun.file(join(root, 'error.txt')).text()
				: '';
			const stderr = await Bun.file(join(root, 'stderr.txt')).text();
			expect({ code, error, stderr }).toEqual({ code: 0, error: '', stderr: '' });
			const result = JSON.parse(await Bun.file(join(root, 'result.json')).text()) as Record<
				'changedRoster' | 'emptyRoster' | 'off' | 'on' | 'reloadedOff' | 'reloadedOn',
				Record<string, PostState>
			> & { captures: string[]; closed: PostState; opened: PostState; pressedOff: string };
			const open: PostState = {
				approval: false,
				control: null,
				expanded: null,
				header: true,
				text: true,
			};
			const folded = (control: string): PostState => ({
				approval: false,
				control,
				expanded: 'false',
				header: true,
				text: false,
			});
			// #5 carries the operator's approval (#13): folded, its pressed thumbs-up still shows.
			const expectedOn: Record<string, PostState> = {
				'1': open,
				'2': open,
				'3': open,
				'4': open,
				'5': { ...folded('→ @carl'), approval: true },
				'6': folded('→ @steward'),
				'7': open,
				'8': open,
				'9': folded('→ @morticia @roger'),
				'10': open,
				'11': open,
				'12': folded('→ @alice'),
				'14': open,
				'15': open,
				'16': open,
				'17': open,
				'18': folded('→ @roger'),
				'19': open,
			};
			const allOpen = Object.fromEntries(
				Object.keys(expectedOn).map((id) => [
					id,
					{
						...open,
						approval: id === '5',
						expanded: ['5', '6', '9', '12', '18'].includes(id) ? 'false' : null,
					},
				]),
			);
			expect(result.pressedOff).toBe('false');
			expect(
				Object.values(result.emptyRoster).every(
					({ expanded, text }) => expanded === null && text,
				),
			).toBe(true);
			expect(result.off).toEqual(allOpen);
			expect(result.on).toEqual(expectedOn);
			expect(result.opened).toEqual({
				...folded('→ @morticia @roger'),
				expanded: 'true',
				text: true,
			});
			expect(result.closed).toEqual(folded('→ @morticia @roger'));
			expect(result.changedRoster['9']).toEqual({
				...folded('→ @morticia'),
				expanded: 'true',
				text: true,
			});
			expect(result.changedRoster['18']).toEqual(open);
			expect(result.changedRoster['19']).toEqual(folded('→ @newcomer'));
			expect(result.reloadedOn).toEqual(expectedOn);
			expect(result.reloadedOff).toEqual(allOpen);
			expect(result.captures).toHaveLength(4);
		} finally {
			child.kill();
			await child.exited;
		}
	} finally {
		await rm(root, { recursive: true, force: true });
	}
}, 90000);
