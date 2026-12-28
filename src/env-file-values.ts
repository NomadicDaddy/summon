import { dlopen, ptr } from 'bun:ffi';

import { noEnvFile } from './bun-launch.ts';

/**
 * Take out what Bun read from the .env files of the folder. The CLI imports this first, because an
 * installed `summon` link keeps the start line it was made with and Bun gets no switch from it.
 * Windows still has the environment the process was started with, so a name it does not know came
 * from a file. On other systems the link follows the script, whose first line has the switch.
 */
function removeEnvFileValues(): void {
	if (process.platform !== 'win32' || process.execArgv.includes(noEnvFile)) return;
	const kernel = dlopen('kernel32.dll', {
		GetEnvironmentVariableW: { args: ['ptr', 'ptr', 'u32'], returns: 'u32' },
	});
	for (const name of Object.keys(process.env)) {
		// The size it asks for counts the closing zero, so a variable set to nothing is still 1.
		const size = kernel.symbols.GetEnvironmentVariableW(
			ptr(Buffer.from(`${name}\0`, 'utf16le')),
			null,
			0,
		);
		if (size === 0) Reflect.deleteProperty(process.env, name);
	}
	kernel.close();
}

removeEnvFileValues();
