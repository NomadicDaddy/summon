// Observed on successful, offscreen Windows Electron runs. Match the entire
// Chromium record and only the WidgetHost diagnostic from the cited source.
const widgetHostDiagnostic =
	/^\[\d+:\d{4}\/\d{6}\.\d+:ERROR:mojo[\\/]public[\\/]cpp[\\/]bindings[\\/]lib[\\/]interface_endpoint_client\.cc:\d+\] Message \d+ rejected by interface blink\.mojom\.WidgetHost$/u;

export function unexpectedChromiumStderr(stderr: string): string {
	return stderr
		.split(/(?<=\n)/u)
		.filter((line) => !widgetHostDiagnostic.test(line.replace(/\r?\n$/u, '')))
		.join('');
}
