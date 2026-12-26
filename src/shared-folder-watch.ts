import { type FSWatcher, watch } from 'node:fs';

type Listener = (file: string | null) => void;

const folders = new Map<string, { watcher: FSWatcher; listeners: Set<Listener> }>();

/**
 * One watch for each folder, however many receivers listen to it. For every change Windows looks up
 * the full path on the main thread, once for each watch, so 13 teammates made it 13 times the work.
 * Throws when the folder can't be watched; a watch that fails later goes silent, as before, and the
 * receivers' regular scan covers it.
 */
export function watchSharedFolder(directory: string, listener: Listener): () => void {
	let folder = folders.get(directory);
	if (!folder) {
		const listeners = new Set<Listener>();
		const watcher = watch(directory, (_event, file) => {
			for (const listen of listeners) listen(file);
		});
		const opened = { watcher, listeners };
		watcher.on('error', () => {
			watcher.close();
			if (folders.get(directory) === opened) folders.delete(directory);
		});
		folders.set(directory, opened);
		folder = opened;
	}
	const { watcher, listeners } = folder;
	const own: Listener = (file) => listener(file);
	listeners.add(own);
	return () => {
		listeners.delete(own);
		if (listeners.size) return;
		watcher.close();
		if (folders.get(directory)?.watcher === watcher) folders.delete(directory);
	};
}
