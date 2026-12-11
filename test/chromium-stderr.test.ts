import { expect, test } from 'bun:test';

import { unexpectedChromiumStderr } from './fixtures/chromium-stderr.ts';

const widgetHostDiagnostic =
	'[16324:1211/005349.687:ERROR:mojo\\public\\cpp\\bindings\\lib\\interface_endpoint_client.cc:652] Message 5 rejected by interface blink.mojom.WidgetHost';

test('allows only the observed Chromium WidgetHost diagnostic', () => {
	expect(unexpectedChromiumStderr(`${widgetHostDiagnostic}\r\n${widgetHostDiagnostic}\n`)).toBe(
		'',
	);
	const otherDiagnostic = widgetHostDiagnostic.replace('WidgetHost', 'OtherHost');
	const fixtureFailure = 'Error: renderer fixture failed';
	const similarLine = `${widgetHostDiagnostic} with unexpected details`;
	const unexpected = `${otherDiagnostic}\r\n${fixtureFailure}\n${similarLine}`;
	expect(unexpectedChromiumStderr(`${widgetHostDiagnostic}\n${unexpected}`)).toBe(unexpected);
});
