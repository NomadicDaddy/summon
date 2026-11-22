import { expect, test } from 'bun:test';

import { cleanupLocation } from '../src/cleanup-path.ts';

const scratch = String.raw`C:\fixtures\team\scratch`;
const seat = 'morgan';

test('classifies only the directory beneath the seat and identifies its worktree registry', () => {
	expect(cleanupLocation(scratch + '\\morgan\\build\\leftover', seat, scratch)).toEqual({
		kind: 'scratch',
		ownedRoot: scratch + '\\morgan',
		target: scratch + '\\morgan\\build\\leftover',
	});
	expect(
		cleanupLocation('d:/applications.worktrees/summon/MORGAN/leftover', seat, scratch),
	).toEqual({
		kind: 'worktree',
		ownedRoot: 'D:\\applications.worktrees\\summon\\morgan',
		target: 'd:\\applications.worktrees\\summon\\MORGAN\\leftover',
		canonicalRepository: 'D:\\applications\\summon',
	});
});

test('refuses ownership roots, peers, shared scratch and canonical repositories', () => {
	for (const path of [
		scratch + '\\morgan',
		scratch + '\\morgan-other\\leftover',
		scratch + '\\shared\\morgan\\leftover',
		'D:/applications.worktrees/summon/morgan',
		'D:/applications.worktrees/summon/other/leftover',
		'D:/applications/summon/leftover',
	]) {
		expect(() => cleanupLocation(path, seat, scratch)).toThrow('descendant');
	}
	expect(() => cleanupLocation(scratch + '\\shared\\leftover', 'shared', scratch)).toThrow(
		'descendant',
	);
});

test('rejects spelling that could change meaning before native identity checks', () => {
	for (const path of [
		'\\\\?\\D:\\applications.worktrees\\summon\\morgan\\leftover',
		'\\\\host\\share\\leftover',
		'D:applications.worktrees\\summon\\morgan\\leftover',
		'D:/applications.worktrees/summon/morgan/../morgan/leftover',
		'D:/applications.worktrees/summon/morgan/./leftover',
		'D:/applications.worktrees/summon/morgan//leftover',
		'D:/applications.worktrees/summon/morgan/leftover/',
		'D:/applications.worktrees/summon/morgan/leftover.',
		'D:/applications.worktrees/summon/morgan/leftover ',
		'D:/applications.worktrees/summon/morgan/leftover:stream',
		'D:/applications.worktrees/summon/morgan/NUL.txt',
		'D:/applications.worktrees/summon/morgan/COM¹',
		'D:/applications.worktrees/summon/morgan/a*',
		'D:/applications.worktrees/summon/morgan/a\u0000b',
	]) {
		expect(() => cleanupLocation(path, seat, scratch)).toThrow();
	}
});
