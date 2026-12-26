// Observed on successful, offscreen Windows Electron runs. Match the entire
// Chromium record and only the WidgetHost diagnostic from the cited source. While a window closes,
// Chromium can still report that a text field lost focus: TextInputStateChanged is message 4 and
// SelectionBoundsChanged message 5 (platform_widget.mojom). Either can arrive too late, or both.
const widgetHostDiagnostic =
	/^\[\d+:\d{4}\/\d{6}\.\d+:ERROR:mojo[\\/]public[\\/]cpp[\\/]bindings[\\/]lib[\\/]interface_endpoint_client\.cc:652\] Message [45] rejected by interface blink\.mojom\.WidgetHost$/u;

export function unexpectedChromiumStderr(stderr: string): string {
	return stderr
		.split(/(?<=\n)/u)
		.filter((line) => !widgetHostDiagnostic.test(line.replace(/\r?\n$/u, '')))
		.join('');
}
