export type WakeSource = 'readiness' | 'mail' | 'holds' | 'room' | 'telegram';
export type WakeMark = 'attempted' | 'queued' | 'failed' | 'deferred';

/** Queueing transports recheck the selected source and receiver at their input boundary. */
export type WakeSend = (
	text: string,
	revalidate?: () => Promise<boolean>,
	/** Check source and session state again after a transport has reserved provider idle. */
	revalidateAfterReservation?: () => Promise<boolean>,
) => Promise<void>;

/** Source bounds identify a notice; they never acknowledge a message or grant authority. */
export interface WakeTarget {
	source: WakeSource;
	key: string;
	through: number;
	ids: string[];
}

export interface RoomNoticeCause {
	eventId: number;
	eventAt: string;
}

interface RoomNoticeCauses {
	causes: RoomNoticeCause[];
	omittedCauses: number;
}

export interface RoomNoticeTiming extends RoomNoticeCauses {
	receiver: string;
	submittedAt: string;
}

export interface WakePart {
	target: WakeTarget;
	admit?: (submission: string) => Promise<boolean>;
	roomCauses?: RoomNoticeCauses;
	text: string;
	needed: () => Promise<boolean>;
	acknowledged: () => Promise<boolean>;
	mark: (state: WakeMark) => Promise<void>;
}
