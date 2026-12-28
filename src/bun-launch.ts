/** Bun reads the .env files of the folder it starts in; this switch turns that off. */
export const noEnvFile = '--no-env-file';

/** The arguments with which Summon starts one of its own scripts in Bun. */
export function bunScript(script: string): string[] {
	return [noEnvFile, script];
}
