import { afterEach, describe, test } from "node:test";
import assert from "node:assert";
import { createRequire } from "node:module";
import http from "node:http";

const require = createRequire(import.meta.url);
const Monitor = require("../../server/model/monitor");
const { R } = require("redbean-node");
const { UptimeCalculator } = require("../../server/uptime-calculator");
const { Prometheus } = require("../../server/prometheus");

const originals = {
    findOne: R.findOne,
    dispense: R.dispense,
    store: R.store,
    isoDateTimeMillis: R.isoDateTimeMillis,
    getUptimeCalculator: UptimeCalculator.getUptimeCalculator,
    sendNotification: Monitor.sendNotification,
    sendStats: Monitor.sendStats,
    isUnderMaintenance: Monitor.isUnderMaintenance,
    prometheusUpdate: Prometheus.prototype.update,
    prometheusRemove: Prometheus.prototype.remove,
};

afterEach(() => {
    R.findOne = originals.findOne;
    R.dispense = originals.dispense;
    R.store = originals.store;
    R.isoDateTimeMillis = originals.isoDateTimeMillis;
    UptimeCalculator.getUptimeCalculator = originals.getUptimeCalculator;
    Monitor.sendNotification = originals.sendNotification;
    Monitor.sendStats = originals.sendStats;
    Monitor.isUnderMaintenance = originals.isUnderMaintenance;
    Prometheus.prototype.update = originals.prometheusUpdate;
    Prometheus.prototype.remove = originals.prometheusRemove;
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Monitor instance with every field a beat reads
 * @param {string} url Monitor URL
 * @returns {object} Monitor
 */
function fakeMonitor(url: string) {
    return Object.assign(Object.create(Monitor.prototype), {
        id: 9100,
        name: "Pause Resume Monitor",
        type: "http",
        url,
        interval: 60,
        retryInterval: 60,
        resendInterval: 0,
        maxretries: 0,
        maxredirects: 10,
        timeout: 30,
        user_id: "user1",
        active: 1,
        ignore_tls: 0,
        upside_down: 0,
        save_response: 0,
        save_error_response: 0,
        expiry_notification: 0,
        domain_expiry_notification: 0,
        accepted_statuscodes_json: '["200-299"]',
        headers: null,
        body: null,
        method: "get",
        auth_method: null,
        proxy_id: null,
        ipFamily: null,
        cacheBust: false,
        prometheus: null,
        getTags: async () => [],
    });
}

/**
 * IO that records every emitted heartbeat
 * @returns {object} IO with captured heartbeat events
 */
function fakeIo() {
    const events: any[] = [];
    return {
        events,
        sockets: { adapter: { rooms: new Map() } },
        to() {
            return {
                emit(event: string, ...args: any[]) {
                    events.push({ event, args });
                },
            };
        },
    };
}

/**
 * Install the R/Monitor stubs shared by every test in this file
 * @param onStore Called for every heartbeat that reaches the database
 */
function stubDependencies(onStore?: (bean: unknown) => void) {
    R.findOne = async () => null;
    R.dispense = () => ({
        monitor_id: 9100,
        toJSON() {
            return { monitor_id: this.monitor_id, status: this.status };
        },
    });
    R.store = async (bean: unknown) => {
        onStore?.(bean);
    };
    R.isoDateTimeMillis = (value?: any) =>
        value && typeof value.toDate === "function" ? value.toDate().toISOString() : new Date().toISOString();
    UptimeCalculator.getUptimeCalculator = async () => ({
        update: async () => ({ unix: () => 1704067200 }),
    });
    Monitor.sendNotification = async () => {};
    Monitor.isUnderMaintenance = async () => false;
    Monitor.sendStats = async () => {};
    Prometheus.prototype.update = () => {};
    Prometheus.prototype.remove = () => {};
}

/**
 * Start an HTTP server that holds every request open until it is closed
 * @param onRequest Called once when a request arrives
 * @returns Server URL and closer
 */
async function slowServer(onRequest?: () => void) {
    const server = http.createServer((req, res) => {
        onRequest?.();
        req.resume();
        // Intentionally never respond: the request stays in flight.
        server.on("close", () => {
            res.destroy();
        });
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as { port: number };
    return {
        url: `http://127.0.0.1:${port}/`,
        close: () => new Promise((resolve) => server.close(resolve)),
    };
}

/**
 * Start an HTTP server answering every request with 200 OK
 * @returns Server URL and closer
 */
async function fastServer() {
    const server = http.createServer((req, res) => {
        res.writeHead(200, { "Content-Type": "text/plain" });
        res.end("OK");
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as { port: number };
    return {
        url: `http://127.0.0.1:${port}/`,
        close: () => new Promise((resolve) => server.close(resolve)),
    };
}

/**
 * Resolve once the predicate becomes truthy
 * @param fn polled function
 * @param {number} timeoutMs ms before giving up
 * @param {string} label used in the timeout message
 * @returns {Promise<any>} the truthy value
 */
async function waitFor(fn: () => unknown | Promise<unknown>, timeoutMs: number, label: string) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        const value = await fn();
        if (value) {
            return value;
        }
        await sleep(20);
    }
    throw new Error(`Timed out waiting for: ${label}`);
}

describe("Monitor pause and resume", { concurrency: false }, () => {
    test("stop() aborts the in-flight probe and discards its result", async () => {
        let requestCount = 0;
        const server = await slowServer(() => {
            requestCount++;
        });
        const io = fakeIo();
        const storedBeans: unknown[] = [];
        stubDependencies((bean: unknown) => storedBeans.push(bean));

        const monitor = fakeMonitor(server.url);

        try {
            await monitor.start(io);
            await waitFor(() => requestCount > 0, 5000, "the probe request");
            const firstController = monitor.abortController;

            await monitor.stop();

            // The abort signal of the running probe must be triggered
            assert.ok(firstController.signal.aborted, "stop() aborts the in-flight probe");

            // Give the canceled request time to settle if the guard were missing
            await sleep(200);

            assert.strictEqual(storedBeans.length, 0, "a paused monitor must not store a heartbeat");
            assert.ok(
                !io.events.some((event) => event.event === "heartbeat"),
                "a paused monitor must not emit a heartbeat"
            );
        } finally {
            await monitor.stop();
            await server.close();
        }
    });

    test("start() after stop() runs a fresh probe immediately with a new abort controller", async () => {
        const requests: string[] = [];
        const server = http.createServer((req, res) => {
            requests.push(req.url ?? "/");
            res.writeHead(200, { "Content-Type": "text/plain" });
            res.end("OK");
        });
        await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
        const { port } = server.address() as { port: number };
        const url = `http://127.0.0.1:${port}/`;
        const io = fakeIo();
        const storedBeans: unknown[] = [];
        stubDependencies((bean: unknown) => storedBeans.push(bean));

        const monitor = fakeMonitor(url);
        monitor.interval = 60;

        try {
            await monitor.start(io);
            await waitFor(() => requests.length === 1, 5000, "the first probe");

            await monitor.stop();
            const oldController = monitor.abortController;

            await monitor.start(io);
            await waitFor(() => requests.length === 2, 5000, "the probe after resume");

            assert.notStrictEqual(monitor.abortController, oldController, "resume creates a new abort controller");
            assert.ok(!monitor.abortController.signal.aborted, "the new abort controller is not already aborted");
            assert.strictEqual(monitor.isStop, false, "resume clears the stopped flag");
            assert.strictEqual(
                requests.length,
                2,
                "resume triggers a probe immediately instead of waiting an interval"
            );
            assert.strictEqual(storedBeans.length, 2, "the fresh probe stores its own heartbeat");
        } finally {
            await monitor.stop();
            await new Promise((resolve) => server.close(resolve));
        }
    });

    test("a probe aborted by pause can never write once the monitor is running again", async () => {
        let slowRequestCount = 0;
        const slow = await slowServer(() => {
            slowRequestCount++;
        });
        const io = fakeIo();
        const storedBeans: unknown[] = [];
        stubDependencies((bean: unknown) => storedBeans.push(bean));

        const monitor = fakeMonitor(slow.url);

        try {
            await monitor.start(io);
            await waitFor(() => slowRequestCount > 0, 5000, "the probe against the slow server");
            const pausedController = monitor.abortController;

            await monitor.stop();
            assert.ok(pausedController.signal.aborted);

            // Resume against a healthy endpoint
            const healthy = await fastServer();
            monitor.url = healthy.url;
            try {
                await monitor.start(io);
                await waitFor(() => storedBeans.length === 1, 5000, "the resumed probe heartbeat");

                await sleep(200);
                assert.strictEqual(storedBeans.length, 1, "the discarded probe never reaches the database");
            } finally {
                await healthy.close();
            }
        } finally {
            await monitor.stop();
            await slow.close();
        }
    });
});
