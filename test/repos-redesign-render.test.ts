import { afterEach, expect, test } from 'bun:test';

import type {
	RepositoryCommit,
	RepositoryDetail,
	RepositoryFile,
	RepositorySummary,
} from '../src/repository-model.ts';

/*
 * repos-view-redesign (#30477): the rows Phillip chose from the Bolt mockup. A repository row names
 * its branch and short hash, main included; a commit row carries author and time; a changed file
 * carries its +/- counts for the group it is listed under. Rendered through a small stand-in DOM,
 * because these are facts about what a row says, and source text cannot show them.
 */

class Node extends EventTarget {
	children: Node[] = [];
	parent: Node | null = null;
	className = '';
	title = '';
	hidden = false;
	disabled = false;
	tabIndex = -1;
	type = '';
	placeholder = '';
	value = '';
	scrollTop = 0;
	dataset: Record<string, string> = {};
	private attributes = new Map<string, string>();
	private text = '';
	readonly tagName: string;
	constructor(tagName: string) {
		super();
		this.tagName = tagName;
	}
	get classList() {
		const names = (): string[] => this.className.split(' ').filter(Boolean);
		return {
			add: (name: string) => {
				if (!names().includes(name)) this.className = [...names(), name].join(' ');
			},
			remove: (name: string) => {
				this.className = names()
					.filter((other) => other !== name)
					.join(' ');
			},
		};
	}
	get textContent(): string {
		return this.children.length
			? this.children.map((child) => child.textContent).join('')
			: this.text;
	}
	set textContent(value: string) {
		this.replaceChildren();
		this.text = value;
	}
	append(...nodes: Node[]): void {
		for (const node of nodes) {
			node.parent = this;
			this.children.push(node);
		}
	}
	prepend(node: Node): void {
		node.parent = this;
		this.children.unshift(node);
	}
	replaceChildren(...nodes: Node[]): void {
		this.children = [];
		this.text = '';
		this.append(...nodes);
	}
	setAttribute(name: string, value: string): void {
		this.attributes.set(name, value);
	}
	getAttribute(name: string): string | null {
		return this.attributes.get(name) ?? null;
	}
	contains(node: unknown): boolean {
		return node === this || this.children.some((child) => child.contains(node));
	}
	closest(selector: string): Node | null {
		const name = selector.slice(1);
		return this.className.split(' ').includes(name)
			? this
			: (this.parent?.closest(selector) ?? null);
	}
	querySelectorAll(): Node[] {
		return [];
	}
	focus(): void {}
	click(): void {
		this.dispatchEvent(new Event('click'));
	}
	/** Every descendant whose class list includes the name, in document order. */
	all(name: string): Node[] {
		return this.children.flatMap((child) => [
			...(child.className.split(' ').includes(name) ? [child] : []),
			...child.all(name),
		]);
	}
	part(name: string): string | undefined {
		return this.all(name)[0]?.textContent;
	}
}

const runtime = globalThis as Record<string, unknown>;
const saved = {
	document: runtime.document,
	window: runtime.window,
	HTMLElement: runtime.HTMLElement,
};
afterEach(() => Object.assign(runtime, saved));

function install(team: Record<string, unknown>): Map<string, Node> {
	const byId = new Map(
		['repos', 'repos-toggle', 'board-toggle', 'diary-toggle'].map((id) => [
			id,
			new Node('div'),
		]),
	);
	runtime.HTMLElement = Node;
	runtime.document = {
		activeElement: null,
		createElement: (tag: string) => new Node(tag),
		createElementNS: (_namespace: string, tag: string) => new Node(tag),
		getElementById: (id: string) => byId.get(id) ?? null,
	};
	runtime.window = {
		team: { faultReport: () => Promise.resolve(), ...team },
		setInterval: () => 0,
	};
	return byId;
}

const summary = (over: Partial<RepositorySummary>): RepositorySummary => ({
	id: 'r1',
	name: 'compass-client',
	path: 'D:/work/compass-client',
	branch: 'main',
	head: '5b8067f0a1b2c3d4e5f60718293a4b5c6d7e8f90',
	changed: 0,
	ahead: null,
	behind: null,
	checkedAt: '2026-11-20T20:00:00.000Z',
	fetchRecordedAt: null,
	members: [],
	...over,
});

test('every repository row names its branch and short hash, main included', async () => {
	const ids = install({
		reposList: () =>
			Promise.resolve({
				repositories: [
					summary({}),
					summary({ id: 'r2', name: 'fresh', branch: 'feature/start', head: null }),
				],
				warnings: [],
			}),
	});
	const { setupRepos } = await import('../src/desktop/repos-panel.ts');
	setupRepos(
		() => undefined,
		() => Promise.resolve(true),
	);
	ids.get('repos-toggle')?.click();
	await Bun.sleep(0);
	const rows = ids.get('repos')?.all('repo-row') ?? [];
	expect(
		rows.map((row) => [row.part('repo-name'), row.part('repo-branch'), row.part('repo-head')]),
	).toEqual([
		['compass-client', 'main', '5b8067f'],
		// An unborn branch has no commit to name, so the hash is left out rather than shown blank.
		['fresh', 'feature/start', undefined],
	]);
	expect(rows[0]?.title).toContain('Branch main at 5b8067f0a1b2c3d4e5f60718293a4b5c6d7e8f90');
});

test('the empty detail links to Repose and yields to a selected repository', async () => {
	const opened: string[] = [];
	const ids = install({
		reposList: () => Promise.resolve({ repositories: [summary({})], warnings: [] }),
		reposDetail: () => Promise.resolve({ commits: [], files: [] }),
		openRoomUrl: (url: string) => {
			opened.push(url);
			return Promise.resolve();
		},
	});
	const { setupRepos } = await import('../src/desktop/repos-panel.ts');
	setupRepos(
		() => undefined,
		() => Promise.resolve(true),
	);
	ids.get('repos-toggle')?.click();
	await Bun.sleep(0);
	const panel = ids.get('repos');
	const card = panel?.all('repos-recommendation')[0];
	const link = card?.all('repos-recommendation-link')[0];
	expect(link?.tagName).toBe('a');
	expect(card?.children[0]?.children[0]?.getAttribute('href')).toBe('#repose-mark');
	link?.click();
	expect(opened).toEqual(['https://github.com/NomadicDaddy/repose/releases/latest']);
	panel?.all('repo-row')[0]?.click();
	expect(panel?.all('repos-recommendation')).toHaveLength(0);
});

test('commits run full width with author and time, and files carry their own group counts', async () => {
	const files: RepositoryFile[] = [
		{
			path: 'src/palette.ts',
			staged: 'M',
			unstaged: 'M',
			stagedStats: { added: 26, deleted: 7 },
			unstagedStats: { added: 1, deleted: 0 },
		},
		{ path: 'logo.png', staged: 'M', unstaged: ' ', stagedStats: null },
		{ path: 'notes.md', staged: '?', unstaged: '?' },
	];
	const commits: RepositoryCommit[] = [
		{
			id: 'a'.repeat(40),
			short: 'aaaaaaa',
			at: '2026-11-20T19:51:00.000Z',
			author: 'Ada',
			subject: 'steady test in palette',
		},
	];
	const detail: RepositoryDetail = { files, commits, checkedAt: '2026-11-20T20:00:00.000Z' };
	install({ reposDetail: () => Promise.resolve(detail) });
	const { repositoryDetail } = await import('../src/desktop/repos-detail.ts');
	const root = new Node('div');
	root.className = 'repos-detail';
	await repositoryDetail(
		root as unknown as HTMLElement,
		() => undefined,
		() => Promise.resolve(true),
	)(summary({}));

	// The commit band is its own section, outside the file column.
	const band = root.all('repos-commits')[0];
	const column = root.all('repos-changes')[0];
	expect(band?.all('detail-row')).toHaveLength(1);
	expect(column?.all('detail-lead').map((lead) => lead.textContent)).toEqual([
		'palette.ts',
		'logo.png',
		'palette.ts',
		'notes.md',
	]);
	const commit = band?.all('detail-row')[0];
	expect(commit?.part('detail-lead')).toBe('aaaaaaa');
	expect(commit?.part('detail-trail')).toBe('steady test in palette');
	expect(commit?.part('detail-author')).toBe('Ada');
	expect(commit?.part('detail-when')).toBeTruthy();

	const counts = (column?.all('detail-row') ?? []).map((row) => row.part('detail-end'));
	// Staged then Unstaged then Untracked: each row shows the counts for the group it sits in, a
	// binary file says so, and an untracked file has no counts at all.
	expect(counts).toEqual(['+26−7', 'bin', '+1−0', undefined]);
});

// Roger 5Q-2 on 65f1b2f: the author sits in the row's unshrinking right-hand group, so an unbounded
// name could push the time out and erase the subject. The width is capped; the tooltip keeps it all.
test('a long author name is bounded in the row and whole in the tooltip', async () => {
	const author = 'Maximiliana Konstantinopoulou-Featherstonehaugh';
	install({
		reposDetail: () =>
			Promise.resolve({
				files: [],
				commits: [
					{
						id: 'b'.repeat(40),
						short: 'bbbbbbb',
						at: '2026-11-20T19:51:00.000Z',
						author,
						subject: 's',
					},
				],
				checkedAt: '2026-11-20T20:00:00.000Z',
			}),
	});
	const { repositoryDetail } = await import('../src/desktop/repos-detail.ts');
	const root = new Node('div');
	await repositoryDetail(
		root as unknown as HTMLElement,
		() => undefined,
		() => Promise.resolve(true),
	)(summary({}));
	expect(root.all('detail-row')[0]?.title).toContain(`${author} · `);
	const css = await Bun.file('src/desktop/repos.css').text();
	const rule = css.slice(css.indexOf('.detail-author {'));
	expect(rule.slice(0, rule.indexOf('}') + 1)).toBe(
		'.detail-author {\n\tmax-width: 16ch;\n\toverflow: hidden;\n\ttext-overflow: ellipsis;\n}',
	);
});
