import { stripVTControlCharacters } from 'node:util';
import { z } from 'zod';

export const runtimeFaultInput = z
	.object({
		level: z.enum(['error', 'warning']),
		source: z
			.string()
			.max(80)
			.regex(/^[a-z][a-z0-9.-]*$/),
		member: z
			.string()
			.max(64)
			.regex(/^[a-z0-9][a-z0-9._-]*$/)
			.optional(),
		text: z.string().max(8192),
	})
	.strict();
export type RuntimeFaultInput = z.infer<typeof runtimeFaultInput>;

export const runtimeFaultRecord = runtimeFaultInput
	.extend({
		id: z.uuid(),
		at: z.iso.datetime(),
		windowStartedAt: z.iso.datetime(),
		text: z.string().min(1).max(2048),
	})
	.strict();
export type RuntimeFaultRecord = z.infer<typeof runtimeFaultRecord>;

/*
 * JSON inside a sentence, however often it was encoded: from its opening bracket to the end of the
 * line, because a payload that was cut off has no closing one to look for.
 */
const embeddedJson = /[{[]\s*\\*["'{[].*$/;
/*
 * A credential's name with what is assigned to it. The name may be the end of a longer one, as in
 * botToken or client_secret. A quoted value ends at the same quote, or with the line if it was cut;
 * any other value ends at the first space, comma or semicolon.
 */
const assignedCredential =
	/([\w-]{0,40}(?:password|passwd|secret|token|api[-_ ]?key|(?:access|private|secret)[-_ ]?key|authorization|cookie|credential))\\{0,31}["']?\s*(?:=>|[:=]=?)\s*(?:(\\{0,31}["']).*?(?:(?<!\\)\2|$)|[^\s,;]+)/gi;
/** Credentials recognizable without a name, with the shortest length each rule removes. */
const bareCredentials = [
	/\b(?:sk|xai|gh[pousr]|github_pat)[-_][A-Za-z0-9_-]{8,}\b/g, // OpenAI, xAI, GitHub: 8 after the prefix.
	/\b[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, // JWT: 10 in each part.
	/(?<![A-Za-z0-9])(?:AKIA|ASIA)[A-Z0-9]{16}(?![A-Za-z0-9])/g, // AWS access-key ID: exactly 20.
	/(?<![A-Za-z0-9])AIza[A-Za-z0-9_-]{30,}/g, // Google API key: 34; a whole one has 39.
	/(?<!\d)\d{6,}(?::|%3A)[A-Za-z0-9_-]{30,}/gi, // Telegram bot token: 6 digits and 30 characters.
	/(?<!\d)\d{6,}(?::|%3A)[A-Za-z0-9_-]{10,}$/gi, // The same, cut off at the end of the reason: 10.
];

/** Diagnostics are reasons, not an error stack, input payload or credential store. */
export function runtimeFaultText(value: string): string {
	let text = stripVTControlCharacters(value)
		.replace(/^Error invoking remote method '[^']*':\s*/, '')
		.replace(/^(?:[A-Za-z]*Error):\s*/, '')
		.trim();
	if (
		text.startsWith('[') ||
		text.startsWith('{') ||
		/(?:JSON Parse error|not valid JSON|Unexpected token.*JSON|ZodError)/i.test(text)
	)
		return 'Invalid structured input; payload details omitted.';
	text = text.split(/[\r\n]/, 1)[0] ?? '';
	text = text
		.replace(embeddedJson, '[structured detail omitted]')
		.replace(/\b(?:authorization|cookie|set-cookie)\s*:\s*.*$/gi, '[credential header omitted]')
		.replace(/\b(?:Bearer|Basic)\s+\S+/gi, '[authorization omitted]')
		.replace(assignedCredential, '$1=[redacted]')
		.replace(/https?:\/\/[^\s"'<>]+/gi, '[URL omitted]')
		// Any other address only if it names a user, as in postgres://user:password@host.
		.replace(/[a-z][a-z0-9+.-]{0,30}:\/\/[^\s"'<>/]*@[^\s"'<>]+/gi, '[URL omitted]')
		.replace(/"[^"\r\n]*"|'[^'\r\n]*'/g, '[quoted detail omitted]')
		.trim();
	for (const credential of bareCredentials) text = text.replace(credential, '[token omitted]');
	text = Array.from(text)
		.map((character) => {
			const code = character.codePointAt(0) ?? 0;
			return code < 32 || code === 127 ? ' ' : character;
		})
		.join('');
	return text.slice(0, 2048) || 'Unclassified runtime fault.';
}

export interface RuntimeFaultGroup extends RuntimeFaultRecord {
	count: number;
	lastAt: string;
}

/** Collapse repeated reports in the reader; every retained occurrence stays in the journal. */
export function groupRuntimeFaults(records: RuntimeFaultRecord[]): RuntimeFaultGroup[] {
	const groups: RuntimeFaultGroup[] = [];
	const recent = new Map<string, RuntimeFaultGroup>();
	for (const record of records) {
		const key = JSON.stringify([
			record.windowStartedAt,
			record.level,
			record.source,
			record.member,
			record.text,
		]);
		const previous = recent.get(key);
		if (previous && Date.parse(record.at) - Date.parse(previous.lastAt) <= 60_000) {
			previous.count++;
			previous.lastAt = record.at;
		} else {
			const group = { ...record, count: 1, lastAt: record.at };
			groups.push(group);
			recent.set(key, group);
		}
	}
	return groups.sort((a, b) => b.lastAt.localeCompare(a.lastAt) || b.id.localeCompare(a.id));
}
