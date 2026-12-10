// Where the path check found a private path, said without its value (Roger #92396, Morticia #92398).
import { expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { formLabel, redactStrings, whereShown } from '../scripts/radio/path-where.ts';
import { longForms } from '../scripts/radio/sessions.ts';

const home = 'c:\\users\\someone';
const root = `${home}\\appdata\\local\\temp\\summon-radio-ab`;
// Home first on purpose: it is a prefix of the run root, so replacing in list order would leave
// the run root's tail behind.
const forms = [home, root];

/** No form, and no cut-off prefix of one: even `c:\users\s` would start the user name. */
function clean(text: string): void {
	expect(text).not.toContain('c:\\users');
	expect(text).not.toContain('someone');
	expect(text).not.toContain('appdata');
	expect(text).not.toContain('summon-radio');
}

test('it names the attribute and the tag, and drops an id or class that held a form', () => {
	const where = whereShown(
		`<div class="pane"><span data-cwd="${root}\\x" id="s1"></span>`,
		forms,
	);
	expect(where).toBe('the data-cwd attribute of <span>');
	clean(where);
	const tagged = whereShown(`<p id="${root}" class="ok">x</p><b>${home}</b>`, forms);
	expect(tagged).toBe('the id attribute of <p>');
	clean(tagged);
});

test('it names the tag a text match follows, and a match before any tag', () => {
	expect(whereShown(`<p id="d" class="a  b">Mara · ${root}</p>`, forms)).toBe(
		'text after <p#d.a.b>',
	);
	expect(whereShown(`<p>x</p>${home}`, forms)).toBe('text after </p>');
	expect(whereShown(`${root}<p>x</p>`, forms)).toBe('text before any tag');
	expect(whereShown('<p>nothing private</p>', forms)).toBe('');
});

test('it redacts across the whole text before reading, so a form far in is never cut', () => {
	// eb82343 cut 400 characters from the tag, replaced, then cut 160. Here the cut splits the
	// last root, and the seven before it shrink enough to pull its `c:\users\s` inside the 160.
	// Checked: that logic leaks on this input; this one doesn't.
	const tag = '<em class="far">';
	const head = `${tag}${root.repeat(7)}`;
	const text = `${head}${'x'.repeat(390 - head.length)}${root}</em>`;
	const where = whereShown(text, [root, home]);
	expect(where).toBe('text after <em.far>');
	clean(where);
});

test('the form is named by its position, never its value', () => {
	expect(formLabel(forms, root)).toBe('form 2 of 2');
});

test('results are redacted ignoring case, and nothing of the user name survives', () => {
	// Stored paths keep their case, while the forms are lowercase (Morticia #92415).
	const Home = 'c:\\USERS\\SomeOne';
	const Root = `${Home}\\AppData\\Local\\Temp\\summon-radio-AB`;
	const lower = [Root.toLowerCase(), Home.toLowerCase()];
	const allForms = [...lower, ...lower.map((form) => form.replaceAll('\\', '/'))];
	const results = {
		error: `before recording: x (${Root}).`,
		isolation: {
			verifyStore: { home: `${Root}\\home`, teamsBase: `${Root}\\home\\.summon` },
			window: { home: `${Root.replaceAll('\\', '/')}/home`, teamsBase: null },
		},
		steps: [{ note: `${Home}\\Desktop` }, 3, true],
		leftoverTemp: Root,
	};
	const text = JSON.stringify(redactStrings(results, allForms));
	// The after-check: every form ignoring case, plus the bare user-name segment either way.
	for (const form of allForms) expect(text.toLowerCase()).not.toContain(form);
	expect(text).not.toMatch(/[\\/]users[\\/]+someone/i);
	expect(text).not.toMatch(/someone/i);
	expect(text).toContain('<private form 1>\\\\home\\\\.summon');
	expect(text).toContain('"teamsBase":null');
	expect(text).toContain('[{"note":"<private form 2>\\\\Desktop"},3,true]');
});

test('the long forms need nothing run, and cover both separators in lower case', () => {
	expect(longForms(['c:\\USERS\\SomeOne\\Temp\\X', 'c:\\USERS\\SomeOne'])).toEqual([
		'c:\\users\\someone\\temp\\x',
		'c:/users/someone/temp/x',
		'c:\\users\\someone',
		'c:/users/someone',
	]);
	expect(longForms(['a', 'A'])).toEqual(['a']);
});

test('the player finds 8.3 forms inside its cleanup, and never prints the raw run root', async () => {
	// Roger #92423. The player is a script with no harness, so its order is read from source: a
	// pwsh failure in pathForms must land in the try whose finally removes the run root.
	const source = await readFile(
		join(import.meta.dir, '..', 'scripts', 'radio', 'player.ts'),
		'utf8',
	);
	const tryAt = source.indexOf('\ntry {');
	const finallyAt = source.indexOf('\n} finally {', tryAt);
	const discovery = source.indexOf('pathForms(');
	expect(source.indexOf('await mkdtemp(')).toBeLessThan(tryAt);
	expect(source.lastIndexOf('pathForms(')).toBe(discovery);
	expect(discovery).toBeGreaterThan(tryAt);
	expect(discovery).toBeLessThan(finallyAt);
	expect(source.slice(0, tryAt)).toContain('longForms([temp, homedir()])');
	// Output names the run root only by its %TEMP% label.
	expect(source).not.toMatch(/\$\{temp\}/);
	expect(source).not.toMatch(/leftoverTemp = temp\b/);
	expect(source).toContain("join('%TEMP%', basename(temp))");
	// A script planLive rejects stops before anything is created (Morticia #92434).
	const planAt = source.indexOf('planLive(script.store');
	expect(source.lastIndexOf('planLive(script.store')).toBe(planAt);
	expect(planAt).toBeGreaterThan(-1);
	expect(planAt).toBeLessThan(source.indexOf('await mkdir(join(out'));
	// The Room is opened before the screencast, in a stand-in take only, and step 0 is then not
	// run again in the step loop (plan r5.6, Morticia #92761).
	const openAt = source.indexOf('await openBeforeRecording(');
	expect(source.lastIndexOf('await openBeforeRecording(')).toBe(openAt);
	expect(openAt).toBeGreaterThan(source.indexOf('await startTake('));
	expect(openAt).toBeLessThan(source.indexOf("cdp.send('Page.startScreencast'"));
	expect(source).toContain('take && first && opensBeforeRecording(script.steps)');
	const loopAt = source.indexOf('for (const [index, step] of script.steps.entries())');
	expect(source.indexOf('if (index === 0 && early)', loopAt)).toBeLessThan(
		source.indexOf('await runStep(', loopAt),
	);
});
