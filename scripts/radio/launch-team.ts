// Runs in the Team Window's Electron main process ahead of the unchanged build (Summon Radio plan
// r4, constraint 6; Phillip #91519). It only sets fixed Chromium switches, hands the built
// main.mjs its own five arguments, and places each new window off-screen before it is shown. It
// takes no input to evaluate and opens no inspector. player.ts bundles it into the run's
// temporary folder, because Electron loads JavaScript, not TypeScript.
import { app } from 'electron';
import { pathToFileURL } from 'node:url';

const offscreen = { x: -20_000, y: -20_000, width: 1920, height: 1080 };

app.commandLine.appendSwitch('remote-debugging-port', '0');
app.commandLine.appendSwitch('remote-debugging-address', '127.0.0.1');
app.commandLine.appendSwitch('disable-renderer-backgrounding');
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');

app.on('browser-window-created', (_event, window) => window.setBounds(offscreen));

// Electron's argv is [electron, this launcher, dist/team/main.mjs, ...main.mjs's five arguments].
const [entry] = process.argv.splice(2, 1);
if (!entry?.endsWith('main.mjs')) {
	throw new Error('launch-team: the first argument must be the built dist/team/main.mjs.');
}
await import(pathToFileURL(entry).href);
