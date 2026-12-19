import { join } from 'node:path';

if (process.platform === 'win32' && process.arch === 'x64') {
	const runtime = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'vcruntime140.dll');
	if (!(await Bun.file(runtime).exists())) {
		console.error(
			'Electron installation requires the Microsoft Visual C++ v14 Redistributable (x64). ' +
				`Missing ${runtime}. Download it from https://aka.ms/vc14/vc_redist.x64.exe and retry.`,
		);
		process.exit(1);
	}
}

// Electron 44 exposes installation explicitly instead of downloading its binary in postinstall.
const installer = Bun.resolveSync('electron/install.js', import.meta.dir);
const child = Bun.spawn([process.execPath, installer], {
	stdin: 'ignore',
	stdout: 'inherit',
	stderr: 'inherit',
	windowsHide: true,
});
process.exitCode = await child.exited;
if (process.exitCode !== 0)
	console.error(
		'Electron runtime was not installed. See the installer error above. If its files are in use, close all Team Windows before retrying.',
	);
