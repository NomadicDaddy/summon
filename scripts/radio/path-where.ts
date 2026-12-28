// Where the path check found a private path, said without its value (Roger #92396, Morticia
// #92398): every form is replaced across the whole text first, longest first so a home form that
// is a prefix of the run root can't leave a tail, and only then is anything read or cut.
const MARK = '\u0000';

/** A start tag as `<name#id.class>`, leaving out any id or class that held a private form. */
function describeTag(tag: string): string {
	const name = /^<\/?([a-z][^\s/>]*)/i.exec(tag)?.[1] ?? '?';
	const id = /\sid="([^"]*)"/i.exec(tag)?.[1];
	const classes = /\sclass="([^"]*)"/i.exec(tag)?.[1];
	const shown = (value?: string): value is string => !!value && !value.includes(MARK);
	return [
		`<${tag.startsWith('</') ? '/' : ''}${name}`,
		shown(id) ? `#${id}` : '',
		shown(classes) ? `.${classes.trim().split(/\s+/).join('.')}` : '',
		'>',
	].join('');
}

/**
 * Where the first private form sits in decoded markup (title attributes already removed): which
 * attribute of which tag, or the text after which tag. Never includes a form or a raw value.
 */
export function whereShown(text: string, forms: readonly string[]): string {
	let redacted = text;
	for (const form of [...forms].sort((a, b) => b.length - a.length))
		redacted = redacted.replaceAll(form, MARK);
	const at = redacted.indexOf(MARK);
	if (at < 0) return '';
	const before = redacted.slice(0, at);
	const open = before.lastIndexOf('<');
	if (open < 0) return 'text before any tag';
	const tag = before.slice(open);
	if (open > before.lastIndexOf('>')) {
		const attribute = /\s([^\s=]+)="[^"]*$/.exec(tag)?.[1] ?? '?';
		return `the ${attribute} attribute of ${describeTag(tag)}`;
	}
	return `text after ${describeTag(tag.slice(0, tag.indexOf('>') + 1))}`;
}

const SPECIAL = /[.*+?^${}()|[\]\\]/g;

/**
 * Every form in `text` replaced by `<private form N>`, longest first and ignoring case: the forms
 * are lowercased for the markup check, while stored paths keep their case (Morticia #92415).
 */
function redactForms(text: string, forms: readonly string[]): string {
	const ordered = forms
		.map((form, index) => ({ form, index }))
		.filter(({ form }) => form !== '')
		.sort((a, b) => b.form.length - a.form.length);
	let out = text;
	for (const { form, index } of ordered)
		out = out.replace(
			new RegExp(form.replace(SPECIAL, String.raw`\$&`), 'gi'),
			`<private form ${String(index + 1)}>`,
		);
	return out;
}

/** A file's text without any private form, also where JSON has doubled a path's backslashes. */
export function redactText(text: string, forms: readonly string[]): string {
	return redactForms(text, [...forms, ...forms.map((form) => form.replaceAll('\\', '\\\\'))]);
}

/** A JSON value with every string in it passed through redactForms (results.json, plan r5.3). */
export function redactStrings(value: unknown, forms: readonly string[]): unknown {
	if (typeof value === 'string') return redactForms(value, forms);
	if (Array.isArray(value)) return value.map((item: unknown) => redactStrings(item, forms));
	if (value === null || typeof value !== 'object') return value;
	return Object.fromEntries(
		Object.entries(value).map(([key, item]) => [key, redactStrings(item, forms)]),
	);
}

/** Which of pathForms' forms matched, by position, since its value must not be printed. */
export function formLabel(forms: readonly string[], form: string): string {
	return `form ${String(forms.indexOf(form) + 1)} of ${String(forms.length)}`;
}
