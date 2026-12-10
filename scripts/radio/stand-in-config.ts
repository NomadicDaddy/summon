// What the player writes beside the stand-ins in <run root>/bin (stand-in plan r4, 3a): how a
// stand-in calls Summon's own --status, and each seat's status line. Shared by stand-in.ts, which
// reads it, and stand-in-env.ts, which writes and hashes it.
export const CONFIG_FILE = 'stand-in.json';

export interface StandInConfig {
	bun: string;
	cli: string;
	statuses: Record<string, string>;
}
