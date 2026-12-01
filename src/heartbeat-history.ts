/** Monitors whose 100-beat history was already requested */
export type RequestedHistory = Set<number>;

/** Fields needed to merge fetched and live heartbeats */
export interface HeartbeatHistoryEntry {
    id?: number | string | null;
    time?: string | null;
}

/** Response of a getHeartbeatHistory socket request */
export interface HeartbeatHistoryResponse<T extends HeartbeatHistoryEntry> {
    ok?: boolean;
    data?: T[] | null;
    msg?: string;
}

/**
 * Whether a list holds only the login's single beat, so the history is still missing.
 * @param beats Heartbeats of one monitor
 * @returns True when the 100-beat history should be requested
 */
export function shouldRequestHistory(beats: unknown[] | null | undefined): boolean {
    return Array.isArray(beats) && beats.length === 1;
}

/**
 * Claim the history request of a monitor, so concurrent rows emit it only once.
 * @param requested Monitors whose history was already requested
 * @param monitorId Monitor id
 * @returns True when the caller should emit the request
 */
export function claimHeartbeatHistory(requested: RequestedHistory, monitorId: number): boolean {
    if (requested.has(monitorId)) {
        return false;
    }
    requested.add(monitorId);
    return true;
}

/**
 * Release the claim, so a later render can retry (socket not ready, request failed).
 * @param requested Monitors whose history was already requested
 * @param monitorId Monitor id
 * @returns void
 */
export function releaseHeartbeatHistory(requested: RequestedHistory, monitorId: number): void {
    requested.delete(monitorId);
}

/**
 * Merge the fetched history with beats that arrived while the request was in flight.
 * Deduplicates by id (or time for live beats without an id) and keeps the oldest first,
 * so a late frame is inserted in order instead of replacing the history.
 * @param current Beats already held by the client
 * @param history History returned by the server
 * @returns Merged beats, oldest first
 */
export function mergeHeartbeatHistory<T extends HeartbeatHistoryEntry>(
    current: readonly T[] | null | undefined,
    history: readonly T[] | null | undefined
): T[] {
    const ids = new Set<unknown>();
    const times = new Set<unknown>();
    const merged: T[] = [];

    // Prefer the fetched history when both lists hold the same beat.
    for (const beat of [...(history ?? []), ...(current ?? [])]) {
        if (!beat) {
            continue;
        }

        const hasId = beat.id !== undefined && beat.id !== null;
        const hasTime = beat.time !== undefined && beat.time !== null;
        if ((hasId && ids.has(beat.id)) || (hasTime && times.has(beat.time))) {
            continue;
        }

        if (hasId) {
            ids.add(beat.id);
        }
        if (hasTime) {
            times.add(beat.time);
        }
        merged.push(beat);
    }

    return merged.sort(compareHeartbeats);
}

/**
 * Order beats by time, then by id, so delayed frames do not move to the end.
 * @param a First beat
 * @param b Second beat
 * @returns Comparison result
 */
function compareHeartbeats<T extends HeartbeatHistoryEntry>(a: T, b: T): number {
    const aTime = a.time ? Date.parse(a.time) : NaN;
    const bTime = b.time ? Date.parse(b.time) : NaN;
    if (Number.isFinite(aTime) && Number.isFinite(bTime) && aTime !== bTime) {
        return aTime - bTime;
    }

    const aId = a.id === undefined || a.id === null ? NaN : Number(a.id);
    const bId = b.id === undefined || b.id === null ? NaN : Number(b.id);
    if (Number.isFinite(aId) && Number.isFinite(bId) && aId !== bId) {
        return aId - bId;
    }

    return 0;
}

/**
 * Apply a history response and finish the pending request.
 * The claim is released on every path, including failures, so a later render can retry.
 * @param requested Monitors whose history is being requested
 * @param monitorId Monitor id
 * @param current Beats already held by the client
 * @param response Socket response
 * @returns Merged beats on success, otherwise null
 */
export function applyHeartbeatHistoryResponse<T extends HeartbeatHistoryEntry>(
    requested: RequestedHistory,
    monitorId: number,
    current: readonly T[] | null | undefined,
    response: HeartbeatHistoryResponse<T> | null | undefined
): T[] | null {
    try {
        if (!response?.ok || !Array.isArray(response.data)) {
            return null;
        }
        return mergeHeartbeatHistory(current, response.data);
    } finally {
        releaseHeartbeatHistory(requested, monitorId);
    }
}
