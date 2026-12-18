import { randomUUID } from 'node:crypto';

import { CommunicationsPausedError } from '../communication-state.ts';
import { sendMessage } from '../mailbox.ts';
import { listAgentSlugs, loadAgent } from '../store.ts';

const clusterWindowMs = 2000;

export function isConsoleInterruptExit(code: number | undefined): boolean {
	return code === -1073741510 || code === 0xc000013a;
}

type Cluster = Readonly<{ seats: string[]; firstAt: number; lastAt: number }>;

/** One collector per Window. Observations enter in terminal callback order. */
export function codexExitClusters(
	report: (cluster: Cluster) => Promise<void>,
	reportFailure: () => void,
) {
	let active: { seats: Set<string>; firstAt: number; lastAt: number } | undefined;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let pending = Promise.resolve();

	const emit = async () => {
		clearTimeout(timer);
		timer = undefined;
		const cluster = active;
		active = undefined;
		if (!cluster || cluster.seats.size < 2) return;
		try {
			await report({
				seats: [...cluster.seats].sort(),
				firstAt: cluster.firstAt,
				lastAt: cluster.lastAt,
			});
		} catch {
			reportFailure();
		}
	};

	return {
		observe(seat: string, at: number, heldForReview: Promise<boolean>): void {
			pending = pending.then(async () => {
				if (!(await heldForReview)) return;
				if (active && at - active.firstAt > clusterWindowMs) await emit();
				if (!active) {
					active = { seats: new Set(), firstAt: at, lastAt: at };
					const scheduled = setTimeout(
						() => {
							pending = pending.then(async () => {
								if (timer === scheduled) await emit();
							});
						},
						Math.max(0, at + clusterWindowMs - Date.now()),
					);
					scheduled.unref();
					timer = scheduled;
				}
				if (!active.seats.has(seat)) {
					active.seats.add(seat);
					active.lastAt = at;
				}
			});
		},
		flush(): Promise<void> {
			pending = pending.then(emit);
			return pending;
		},
	};
}

export async function reportCodexExitCluster(
	cluster: Cluster,
	showFault: (message: string) => void,
): Promise<void> {
	const local = new Intl.DateTimeFormat(undefined, {
		hour: 'numeric',
		minute: 'numeric',
		second: 'numeric',
		timeZoneName: 'short',
	});
	const time = `${local.format(cluster.firstAt)} to ${local.format(cluster.lastAt)}`;
	const message = `Codex terminals exited together (${cluster.seats.join(', ')}) at ${time} with Windows status 0xC000013A. The cause is unverified. Automatic restart was held for review. Use the Team Window to restart any affected seat still down after reviewing its exit.`;
	showFault(message);
	const id = randomUUID();
	const slugs = await listAgentSlugs();
	const deliveries = await Promise.allSettled(
		slugs.map(async (slug) => {
			if ((await loadAgent(slug))?.memberType !== 'pm') return;
			await sendMessage(slug, slug, message, {
				id,
				replaySafe: true,
				system: { purpose: 'codex-exit-fault', episode: id },
			});
		}),
	);
	if (
		deliveries.some(
			(delivery) =>
				delivery.status === 'rejected' &&
				!(delivery.reason instanceof CommunicationsPausedError),
		)
	)
		throw new Error('The Codex exit alert could not reach all registered project managers.');
}
