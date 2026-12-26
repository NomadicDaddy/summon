import { appendLocalEvent } from '../../src/local-room.ts';

// Posts `count` messages one after another, for a test that runs several of these at once.
const [name = '', count = '0'] = process.argv.slice(2);
for (let i = 1; i <= Number(count); i++)
	await appendLocalEvent({
		sender: { kind: 'user', id: 'operator' },
		text: `${name} ${i}`,
		replyTo: null,
		source: `${name}:${i}`,
	});
