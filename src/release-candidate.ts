import type { Nodes } from 'mdast';

import { fromMarkdown } from 'mdast-util-from-markdown';

import { historicalReleaseNotes } from './release-changelog.ts';
import { releaseGit } from './release-version-git.ts';
import { checkReleaseVersion, versionBaseline } from './release-version.ts';

function checkReleaseNoteMentions(notes: string): void {
	const pending: Nodes[] = [fromMarkdown(notes)];
	const mentions = new Map<string, number>();
	while (pending.length > 0) {
		const node = pending.pop();
		if (node?.type === 'html')
			throw new Error(
				`Use Markdown instead of raw HTML in release notes (line ${node.position?.start.line ?? 1}).`,
			);
		if (node?.type === 'text') {
			for (const match of node.value.matchAll(/(?<![\w./@+-])@[a-z\d][a-z\d-]*/gi)) {
				const mention = match[0];
				const line =
					(node.position?.start.line ?? 1) +
					node.value.slice(0, match.index).split('\n').length -
					1;
				mentions.set(mention, Math.min(line, mentions.get(mention) ?? line));
			}
		} else if (node && 'children' in node) {
			pending.push(...node.children);
		}
	}
	if (mentions.size > 0) {
		const locations = [...mentions.keys()]
			.sort()
			.map((mention) => `${mention} (line ${mentions.get(mention)})`);
		throw new Error(
			`Wrap bare mentions in release notes in backticks: ${locations.join(', ')}.`,
		);
	}
}

/** Compare an integrated main candidate with the commit before its latest version advance. */
export async function checkReleaseCandidateVersion(root: string, main: string, candidate: string) {
	let base = main;
	if (main === candidate) {
		const stamp = versionBaseline(root, candidate);
		const parent = releaseGit(root, ['rev-list', '--parents', '-n', '1', stamp])
			.trim()
			.split(' ')[1];
		// The repository's first version has no earlier version to compare with.
		base = parent ?? candidate;
	}
	const result = await checkReleaseVersion(root, base, candidate);
	checkReleaseNoteMentions(historicalReleaseNotes(root, result.candidate));
	return result;
}
