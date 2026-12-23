import { assertEquals } from "jsr:@std/assert";
import {
    LATENCY_METRIC_NAMES,
    LatencyMetricsRegistry,
    TELEMETRY_COUNTER_NAMES,
} from "../src/common/latency-telemetry.ts";

Deno.test("LatencyMetricsRegistry - ignores NaN, Infinity, negative durations, and non-positive counter deltas", () => {
    const registry = new LatencyMetricsRegistry(8);
    registry.recordDuration("clobOrderRttMs", Number.NaN);
    registry.recordDuration("clobOrderRttMs", Number.POSITIVE_INFINITY);
    registry.recordDuration("clobOrderRttMs", -5);
    registry.increment("http429Count", 0);
    registry.increment("http429Count", -3);
    registry.increment("http429Count", Number.NaN);

    const snapshot = registry.buildSnapshot();
    assertEquals(snapshot.metrics.clobOrderRttMs, {
        count: 0,
        min: 0,
        p50: 0,
        p95: 0,
        p99: 0,
        max: 0,
        avg: 0,
    });
    assertEquals(snapshot.counters.http429Count, 0);
    assertEquals(Object.keys(snapshot.metrics).length, LATENCY_METRIC_NAMES.length);
    assertEquals(Object.keys(snapshot.counters).length, TELEMETRY_COUNTER_NAMES.length);
});

Deno.test("LatencyMetricsRegistry - computes exact min, p50, p95, p99, max, and avg", () => {
    const registry = new LatencyMetricsRegistry(256);
    for (let i = 100; i >= 1; i--) {
        registry.recordDuration("copyE2eMs", i);
    }

    const stats = registry.buildSnapshot().metrics.copyE2eMs;
    assertEquals(stats, {
        count: 100,
        min: 1,
        p50: 50,
        p95: 95,
        p99: 99,
        max: 100,
        avg: 50.5,
    });
});

Deno.test("LatencyMetricsRegistry - ring buffer wraps around keeping only the latest capacity samples", () => {
    const registry = new LatencyMetricsRegistry(4);
    for (const value of [100, 200, 300, 400, 10, 20, 30, 40]) {
        registry.recordDuration("pollDurationMs", value);
    }

    const stats = registry.buildSnapshot().metrics.pollDurationMs;
    assertEquals(stats, {
        count: 4,
        min: 10,
        p50: 20,
        p95: 40,
        p99: 40,
        max: 40,
        avg: 25,
    });
});

Deno.test("LatencyMetricsRegistry - routes HTTP observations by host and counts 429 responses", () => {
    const registry = new LatencyMetricsRegistry(16);
    registry.recordHttpObservation({
        host: "https://clob.polymarket.com/book?token_id=123",
        durationMs: 12,
        status: 200,
        ok: true,
    });
    registry.recordHttpObservation({
        host: "data-api.polymarket.com",
        durationMs: 34,
        status: 429,
        ok: false,
    });
    registry.recordHttpObservation({
        host: "gamma-api.polymarket.com:443",
        durationMs: 56,
        status: 200,
        ok: true,
    });
    registry.recordHttpObservation({
        host: "http://api:3000/api/metrics/telemetry",
        durationMs: 7,
        status: 201,
        ok: true,
    });
    registry.recordHttpObservation({
        host: "127.0.0.1:3000",
        durationMs: 9,
        status: 200,
        ok: true,
    });
    registry.recordHttpObservation({
        host: "example.com",
        durationMs: 999,
        status: 429,
        ok: false,
    });

    const snapshot = registry.buildSnapshot();
    assertEquals(snapshot.metrics.httpRttClob.count, 1);
    assertEquals(snapshot.metrics.httpRttClob.p50, 12);
    assertEquals(snapshot.metrics.httpRttDataApi.count, 1);
    assertEquals(snapshot.metrics.httpRttDataApi.p50, 34);
    assertEquals(snapshot.metrics.httpRttGamma.count, 1);
    assertEquals(snapshot.metrics.httpRttGamma.p50, 56);
    assertEquals(snapshot.metrics.httpRttInternalApi.count, 2);
    assertEquals(snapshot.metrics.httpRttInternalApi.avg, 8);
    assertEquals(snapshot.counters.http429Count, 2);
});

Deno.test("LatencyMetricsRegistry - tracks first-source wins and reset clears series and counters", () => {
    const registry = new LatencyMetricsRegistry(8);
    registry.recordFirstSource("POLYGON_RPC");
    registry.recordFirstSource("POLYGON_RPC");
    registry.recordFirstSource("POLYMARKET_API");
    registry.recordDuration("detectionLagMs", 42);
    registry.increment("orderbookWsHits", 5);
    registry.increment("orderbookRestFallbacks", 2);

    const beforeReset = registry.buildSnapshot();
    assertEquals(beforeReset.counters.rpcWins, 2);
    assertEquals(beforeReset.counters.apiWins, 1);
    assertEquals(beforeReset.counters.orderbookWsHits, 5);
    assertEquals(beforeReset.counters.orderbookRestFallbacks, 2);
    assertEquals(beforeReset.metrics.detectionLagMs.count, 1);

    registry.reset();
    const afterReset = registry.buildSnapshot();
    assertEquals(afterReset.counters.rpcWins, 0);
    assertEquals(afterReset.counters.apiWins, 0);
    assertEquals(afterReset.counters.orderbookWsHits, 0);
    assertEquals(afterReset.counters.orderbookRestFallbacks, 0);
    assertEquals(afterReset.metrics.detectionLagMs.count, 0);
});

Deno.test("LatencyMetricsRegistry - startEventLoopLagMonitor records ticks and stops cleanly", async () => {
    const registry = new LatencyMetricsRegistry(16);
    const stop = registry.startEventLoopLagMonitor(15);

    await new Promise((resolve) => setTimeout(resolve, 65));
    stop();
    // Stopping twice must remain a no-op
    stop();

    const countAtStop = registry.buildSnapshot().metrics.eventLoopLagMs.count;
    assertEquals(countAtStop >= 1, true);

    await new Promise((resolve) => setTimeout(resolve, 50));
    const countAfterStop = registry.buildSnapshot().metrics.eventLoopLagMs.count;
    assertEquals(countAfterStop, countAtStop);
});
