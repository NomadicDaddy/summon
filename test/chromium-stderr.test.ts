import { expect, test } from 'bun:test';

import { unexpectedChromiumStderr } from './fixtures/chromium-stderr.ts';

const widgetHostDiagnostic =
	'[16324:1211/005349.687:ERROR:mojo\\public\\cpp\\bindings\\lib\\interface_endpoint_client.cc:652] Message 5 rejected by interface blink.mojom.WidgetHost';

test('allows only the observed Chromium WidgetHost diagnostics', () => {
	expect(unexpectedChromiumStderr(`${widgetHostDiagnostic}\r\n${widgetHostDiagnostic}\n`)).toBe(
		'',
	);
	const otherDiagnostic = widgetHostDiagnostic.replace('WidgetHost', 'OtherHost');
	const inputState = widgetHostDiagnostic.replace('Message 5', 'Message 4');
	expect(unexpectedChromiumStderr(`${widgetHostDiagnostic}\r\n${inputState}\r\n`)).toBe('');
	const otherOrdinals = [3, 6, 45, 54].map((ordinal) =>
		widgetHostDiagnostic.replace('Message 5', `Message ${ordinal}`),
	);
	const otherSourceLine = widgetHostDiagnostic.replace('.cc:652', '.cc:653');
	const fixtureFailure = 'Error: renderer fixture failed';
	const similarLine = `${widgetHostDiagnostic} with unexpected details`;
	const unexpected = [
		otherDiagnostic,
		...otherOrdinals,
		otherSourceLine,
		fixtureFailure,
		similarLine,
	].join('\r\n');
	expect(unexpectedChromiumStderr(`${widgetHostDiagnostic}\n${unexpected}`)).toBe(unexpected);
});
