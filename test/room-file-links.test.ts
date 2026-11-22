import { expect, test } from 'bun:test';

import { roomFileLinks } from '../src/desktop/room-file-links.ts';
import { roomLinks } from '../src/desktop/room-links.ts';

const files = (text: string) => roomFileLinks(text, roomLinks(text));

test('absolute drive paths link with punctuation and unbalanced brackets trimmed', () => {
	const text = 'See C:\\x\\a.ts. Then (D:/apps/b.md) and [E:\\logs\\run.log], ok';
	const links = files(text);
	expect(links.map((link) => link.label)).toEqual([
		'C:\\x\\a.ts',
		'D:/apps/b.md',
		'E:\\logs\\run.log',
	]);
	for (const link of links)
		expect(text.slice(link.index, link.index + link.label.length)).toBe(link.label);
});

test('a line suffix stays visible but is not part of the opened path', () => {
	expect(files('at C:\\a\\b.ts:12 and D:\\c.ts:3:9.')).toEqual([
		{ index: 3, label: 'C:\\a\\b.ts:12', path: 'C:\\a\\b.ts' },
		{ index: 20, label: 'D:\\c.ts:3:9', path: 'D:\\c.ts' },
	]);
});

test('quoted paths link in full with spaces, leaving the quotes as plain text', () => {
	const text = 'Open "C:\\Program Files\\App\\read me.txt" or `D:\\My Docs\\x.md:4` now';
	const links = files(text);
	const spaced = 'C:\\Program Files\\App\\read me.txt';
	expect(links).toEqual([
		{ index: text.indexOf(spaced), label: spaced, path: spaced },
		{ index: text.indexOf('D:\\My'), label: 'D:\\My Docs\\x.md:4', path: 'D:\\My Docs\\x.md' },
	]);
	for (const link of links) {
		expect(text[link.index - 1]).toMatch(/["`]/u);
		expect(text[link.index + link.label.length]).toBe(text[link.index - 1]);
	}
});

test('relative, shell, UNC and device-namespace paths stay plain text', () => {
	for (const text of [
		'src\\desktop\\room.ts',
		'/d/applications/summon/src/room.ts',
		'\\\\server\\share\\file.txt',
		'\\\\?\\C:\\Windows\\win.ini',
		'\\\\.\\C:\\Windows\\win.ini',
		'abcC:\\glued\\file.txt',
		'C:\\ and C:/ alone',
	])
		expect(files(text)).toEqual([]);
});

test('drive-like text inside a web link stays part of the web link', () => {
	const text = 'https://example.test/C:/x/y.txt and then C:\\real\\file.txt';
	expect(roomLinks(text).map((link) => link.label)).toEqual(['https://example.test/C:/x/y.txt']);
	expect(files(text).map((link) => link.label)).toEqual(['C:\\real\\file.txt']);
});

test('a path mixed with names, references and web links keeps each separate', () => {
	const text = '@morgan see #123, https://example.test/a and C:\\notes\\b.md, thanks';
	const path = 'C:\\notes\\b.md';
	expect(files(text)).toEqual([{ index: text.indexOf(path), label: path, path }]);
	expect(roomLinks(text).map((link) => link.label)).toEqual(['https://example.test/a']);
});
