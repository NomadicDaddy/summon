import { withCheckpointSteps } from '../../src/checkpoint-steps.ts';

/** A checkpoint that never leaves the mailbox, for a test that ends it from outside. */
await withCheckpointSteps(
	'alpha',
	async (steps) => {
		steps.enter('room');
		await Bun.sleep(5);
		steps.enter('mailbox');
		steps.opened('headers');
		steps.opened('headers');
		await Bun.sleep(60_000);
	},
	20,
);
