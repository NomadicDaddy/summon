// Runs in the Team Window's Electron main process ahead of the unchanged build (Summon Radio plan
// r4, constraint 6; Phillip #91519). It only sets fixed Chromium switches, hands the built
// main.mjs its own five arguments, and removes each new window's menu bar and places it off-screen
// before it is shown (setMenu: Phillip #91675). It
// takes no input to evaluate and opens no inspector. window.ts bundles it into the run's
// temporary folder, because Electron loads JavaScript, not TypeScript.
import { app } from 'electron';
import { pathToFileURL } from 'node:url';

const offscreen = { x: -20_000, y: -20_000, width: 1920, height: 1080 };

app.commandLine.appendSwitch('remote-debugging-port', '0');
app.commandLine.appendSwitch('remote-debugging-address', '127.0.0.1');
app.commandLine.appendSwitch('disable-renderer-backgrounding');
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');
// Scale 1 and content bounds make the page exactly 1920x1080 CSS px (Phillip #91564).
app.commandLine.appendSwitch('force-device-scale-factor', '1');

// Placed off-screen at creation. The Team Window removes its menu bar right after creating the
// window (src/desktop/window.ts), which would add the bar's height to the page; removing it here
// first, to the same end state, keeps the content exactly 1920x1080. Bounds set again once the
// window is shown come out wrong off-screen, so they are set only here.
app.on('browser-window-created', (_event, window) => {
	window.setMenu(null);
	window.setContentBounds(offscreen);
});

// Electron's argv is [electron, this launcher, dist/team/main.mjs, ...main.mjs's five arguments].
const [entry] = process.argv.splice(2, 1);
if (!entry?.endsWith('main.mjs')) {
	throw new Error('launch-team: the first argument must be the built dist/team/main.mjs.');
}
await import(pathToFileURL(entry).href);
