import { card, showBoard } from './board-fixture.ts';

const retired = card('done', 'Retired release', 'alpha', {
	archived: true,
	evidence: ['Evidence kept'],
});
const active = card('done', 'Active release', 'alpha');
showBoard(
	[active],
	{
		boardItem: (id) => Promise.resolve(id === retired.id ? retired : null),
		boardRetiredSearch: (_query, cursor) =>
			Promise.resolve(
				cursor === null ? { items: [], next: 'page-2' } : { items: [retired], next: null },
			),
	},
	'100 Board slots remaining. Preview retirement: summon --board retire preview',
);

const until = async (predicate: () => boolean): Promise<void> => {
	for (let attempt = 0; attempt < 80 && !predicate(); attempt++)
		await new Promise((resolve) => setTimeout(resolve, 25));
};

const board = document.getElementById('board');
const search = document.querySelector<HTMLInputElement>('#board-search');
const button = (label: string): HTMLButtonElement | undefined =>
	[...document.querySelectorAll<HTMLButtonElement>('button')].find(
		(item) => item.textContent === label && !item.hidden,
	);
const retiredCard = (): HTMLElement | null =>
	document.querySelector<HTMLElement>(`[data-id="${retired.id}"]`);

if (board && search) {
	await until(() => board.textContent.includes('100 Board slots remaining'));
	const warning = board.textContent.includes('summon --board retire preview');
	const hiddenAtFirst = retiredCard() === null;
	search.value = 'release';
	search.dispatchEvent(new Event('input'));
	await until(() => button('Find retired cards') !== undefined);
	button('Find retired cards')?.click();
	await until(() => button('More retired results') !== undefined);
	const continuedEmptyPage =
		button('More retired results') !== undefined && retiredCard() === null;
	button('More retired results')?.click();
	await until(() => retiredCard() !== null);
	const found = retiredCard();
	const foundWithEvidence = found?.textContent.includes('Evidence kept') === true;
	const readOnly = found !== null && !found.querySelector('.board-card-action');
	search.value = '';
	search.dispatchEvent(new Event('input'));
	await until(() => retiredCard() === null);
	board.dispatchEvent(new CustomEvent('board-jump', { detail: retired.id }));
	await until(() => retiredCard()?.classList.contains('board-jump-target') === true);
	document.title = `BOARD_RETIREMENT ${JSON.stringify({
		warning,
		hiddenAtFirst,
		continuedEmptyPage,
		foundWithEvidence,
		readOnly,
		jump: retiredCard()?.classList.contains('board-jump-target') === true,
	})}`;
}
