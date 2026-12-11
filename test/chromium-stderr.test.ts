import { expect, test } from 'bun:test';

import { unexpectedChromiumStderr } from './fixtures/chromium-stderr.ts';

const widgetHostDiagnostic =
	'[16324:1211/005349.687:ERROR:mojo\\public\\cpp\\bindings\\lib\\interface_endpoint_client.cc:652] Message 5 rejected by interface blink.mojom.WidgetHost';

test('allows only the observed Chromium WidgetHost diagnostic', () => {
	expect(unexpectedChromiumStderr(`${widgetHostDiagnostic}\r\n${widgetHostDiagnostic}\n`)).toBe(
		'',
	);
	const otherDiagnostic = widgetHostDiagnostic.replace('WidgetHost', 'OtherHost');
	const otherOrdinal = widgetHostDiagnostic.replace('Message 5', 'Message 6');
	const otherSourceLine = widgetHostDiagnostic.replace('.cc:652', '.cc:653');
	const fixtureFailure = 'Error: renderer fixture failed';
	const similarLine = `${widgetHostDiagnostic} with unexpected details`;
	const unexpected = [
		otherDiagnostic,
		otherOrdinal,
		otherSourceLine,
		fixtureFailure,
		similarLine,
	].join('\r\n');
	expect(unexpectedChromiumStderr(`${widgetHostDiagnostic}\n${unexpected}`)).toBe(unexpected);
});
