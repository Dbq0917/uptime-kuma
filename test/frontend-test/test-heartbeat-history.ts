import { describe, test } from "node:test";
import assert from "node:assert";
import {
    applyHeartbeatHistoryResponse,
    claimHeartbeatHistory,
    mergeHeartbeatHistory,
    releaseHeartbeatHistory,
    shouldRequestHistory,
} from "../../src/heartbeat-history";

describe("heartbeat history requests", () => {
    test("claims a monitor once", () => {
        const requested = new Set<number>();

        assert.strictEqual(claimHeartbeatHistory(requested, 42), true);
        assert.strictEqual(claimHeartbeatHistory(requested, 42), false);
    });

    test("tracks each monitor separately", () => {
        const requested = new Set<number>();

        assert.strictEqual(claimHeartbeatHistory(requested, 1), true);
        assert.strictEqual(claimHeartbeatHistory(requested, 2), true);
        assert.deepStrictEqual([...requested], [1, 2]);
    });

    test("allows a retry after the request is released", () => {
        const requested = new Set<number>();

        claimHeartbeatHistory(requested, 7);
        releaseHeartbeatHistory(requested, 7);

        assert.strictEqual(claimHeartbeatHistory(requested, 7), true);
    });

    test("releasing an unknown monitor is a no-op", () => {
        const requested = new Set<number>();

        releaseHeartbeatHistory(requested, 9);

        assert.strictEqual(requested.size, 0);
    });
});

describe("mergeHeartbeatHistory()", () => {
    test("keeps the fetched history when a new heartbeat arrives in flight", () => {
        const history = Array.from({ length: 100 }, (_, i) => ({ id: i + 1, status: 1 }));
        const current = [history[99], { id: 101, status: 0 }];

        const merged = mergeHeartbeatHistory(current, history);

        assert.strictEqual(merged.length, 101);
        assert.deepStrictEqual(
            merged.map((beat) => beat.id),
            Array.from({ length: 101 }, (_, i) => i + 1)
        );
    });

    test("deduplicates by id without letting a late beat replace the history", () => {
        const history = [
            { id: 1, status: 1 },
            { id: 2, status: 1 },
        ];
        const current = [
            { id: 1, status: 0 },
            { id: 3, status: 0 },
        ];

        const merged = mergeHeartbeatHistory(current, history);

        assert.deepStrictEqual(
            merged.map((beat) => beat.id),
            [1, 2, 3]
        );
        assert.strictEqual(merged[0].status, 1);
    });

    test("merges a live beat without an id by time", () => {
        const history = [
            { id: 1, time: "2026-12-02T00:00:00.000Z" },
            { id: 2, time: "2026-12-02T00:01:00.000Z" },
        ];
        const current = [history[1], { time: "2026-12-02T00:02:00.000Z" }];

        const merged = mergeHeartbeatHistory(current, history);

        assert.deepStrictEqual(
            merged.map((beat) => beat.time),
            ["2026-12-02T00:00:00.000Z", "2026-12-02T00:01:00.000Z", "2026-12-02T00:02:00.000Z"]
        );
    });

    test("keeps the current beats when the fetched history is empty", () => {
        const current = [{ id: 1 }, { id: 2 }];

        assert.deepStrictEqual(mergeHeartbeatHistory(current, []), current);
        assert.deepStrictEqual(mergeHeartbeatHistory(current, undefined), current);
    });
});

describe("applyHeartbeatHistoryResponse()", () => {
    test("merges an in-flight beat and releases the claim on success", () => {
        const requested = new Set([42]);
        const history = Array.from({ length: 100 }, (_, i) => ({ id: i + 1 }));
        const current = [history[99], { id: 101 }];

        const merged = applyHeartbeatHistoryResponse(requested, 42, current, { ok: true, data: history });

        assert.strictEqual(merged?.length, 101);
        assert.deepStrictEqual(
            merged?.map((beat) => beat.id),
            Array.from({ length: 101 }, (_, i) => i + 1)
        );
        assert.strictEqual(requested.has(42), false);
    });

    test("releases the claim when the request fails", () => {
        const requested = new Set([7]);

        const merged = applyHeartbeatHistoryResponse(requested, 7, [{ id: 1 }], { ok: false, msg: "failed" });

        assert.strictEqual(merged, null);
        assert.strictEqual(requested.has(7), false);
    });
});

describe("shouldRequestHistory()", () => {
    test("requests when only the login beat is present", () => {
        assert.strictEqual(shouldRequestHistory([{ id: 1 }]), true);
    });

    test("does not request when the list is empty, missing or already loaded", () => {
        assert.strictEqual(shouldRequestHistory(undefined), false);
        assert.strictEqual(shouldRequestHistory(null), false);
        assert.strictEqual(shouldRequestHistory([]), false);
        assert.strictEqual(shouldRequestHistory([{ id: 1 }, { id: 2 }]), false);
    });
});
