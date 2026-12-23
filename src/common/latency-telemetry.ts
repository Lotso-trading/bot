export const LATENCY_METRIC_NAMES = [
    "httpRttClob",
    "httpRttDataApi",
    "httpRttGamma",
    "httpRttInternalApi",
    "detectionLagMs",
    "pollDurationMs",
    "pipelinePreOrderMs",
    "clobOrderRttMs",
    "copyE2eMs",
    "eventLoopLagMs",
] as const;

export type LatencyMetricName = (typeof LATENCY_METRIC_NAMES)[number];

export const TELEMETRY_COUNTER_NAMES = [
    "http429Count",
    "orderbookWsHits",
    "orderbookRestFallbacks",
    "apiCacheHits",
    "apiCacheMisses",
    "rpcWins",
    "apiWins",
    "wsReconnects",
] as const;

export type TelemetryCounterName = (typeof TELEMETRY_COUNTER_NAMES)[number];

export interface LatencySeriesStats {
    readonly count: number;
    readonly min: number;
    readonly p50: number;
    readonly p95: number;
    readonly p99: number;
    readonly max: number;
    readonly avg: number;
}

export interface TelemetrySnapshot {
    readonly capturedAt: number;
    readonly uptimeMs: number;
    readonly metrics: Record<LatencyMetricName, LatencySeriesStats>;
    readonly counters: Record<TelemetryCounterName, number>;
}

export interface HttpObservation {
    readonly host: string;
    readonly durationMs: number;
    readonly status?: number;
    readonly ok?: boolean;
}

export type FirstSourceKind = "POLYGON_RPC" | "POLYMARKET_API";

interface RingBuffer {
    readonly values: Float64Array;
    writeIndex: number;
    size: number;
}

const DEFAULT_RING_BUFFER_CAPACITY = 256;

const EMPTY_SERIES_STATS: LatencySeriesStats = {
    count: 0,
    min: 0,
    p50: 0,
    p95: 0,
    p99: 0,
    max: 0,
    avg: 0,
};

function roundMs(value: number): number {
    return Math.round(value * 100) / 100;
}

function normalizeHost(rawHost: string): string {
    const trimmed = rawHost.trim().toLowerCase();
    if (!trimmed) return "";

    if (trimmed.includes("://")) {
        try {
            return new URL(trimmed).hostname.toLowerCase();
        } catch (_err: unknown) {
            // Fall through to manual host extraction
        }
    }

    const withoutPath = trimmed.split("/")[0] ?? "";
    if (withoutPath.startsWith("[")) {
        const bracketEnd = withoutPath.indexOf("]");
        if (bracketEnd !== -1) {
            return withoutPath.slice(1, bracketEnd);
        }
    }
    return withoutPath.split(":")[0] ?? "";
}

function resolveHttpMetricName(rawHost: string): LatencyMetricName | null {
    const host = normalizeHost(rawHost);
    if (!host) return null;

    if (host === "clob.polymarket.com" || host.startsWith("clob.")) {
        return "httpRttClob";
    }
    if (host === "data-api.polymarket.com" || host.startsWith("data-api.")) {
        return "httpRttDataApi";
    }
    if (
        host === "gamma-api.polymarket.com" ||
        host === "gamma.polymarket.com" ||
        host.startsWith("gamma-api.") ||
        host.startsWith("gamma.")
    ) {
        return "httpRttGamma";
    }
    if (
        host === "localhost" ||
        host === "127.0.0.1" ||
        host === "::1" ||
        host === "api" ||
        host.endsWith(".internal") ||
        host.includes("lotso-api") ||
        !host.includes(".")
    ) {
        return "httpRttInternalApi";
    }

    return null;
}

function computeSeriesStats(ring: RingBuffer): LatencySeriesStats {
    const count = ring.size;
    if (count === 0) {
        return { ...EMPTY_SERIES_STATS };
    }

    const sorted = new Float64Array(count);
    let sum = 0;
    for (let i = 0; i < count; i++) {
        const sample = ring.values[i] ?? 0;
        sorted[i] = sample;
        sum += sample;
    }
    sorted.sort();

    const percentile = (p: number): number => {
        const idx = Math.min(count - 1, Math.max(0, Math.ceil((p / 100) * count) - 1));
        return roundMs(sorted[idx] ?? 0);
    };

    return {
        count,
        min: roundMs(sorted[0] ?? 0),
        p50: percentile(50),
        p95: percentile(95),
        p99: percentile(99),
        max: roundMs(sorted[count - 1] ?? 0),
        avg: roundMs(sum / count),
    };
}

function unrefTimerSafely(timerId: ReturnType<typeof setInterval>): void {
    if (
        typeof Deno !== "undefined" &&
        typeof Deno.unrefTimer === "function" &&
        typeof timerId === "number"
    ) {
        try {
            Deno.unrefTimer(timerId);
        } catch (_err: unknown) {
            // Timer already stopped or unsupported runtime
        }
        return;
    }
    if (
        typeof timerId === "object" &&
        timerId !== null &&
        "unref" in timerId &&
        typeof (timerId as { unref?: unknown }).unref === "function"
    ) {
        (timerId as { unref: () => void }).unref();
    }
}

export class LatencyMetricsRegistry {
    private readonly capacity: number;
    private readonly startedAt: number;
    private readonly series: Record<LatencyMetricName, RingBuffer>;
    private readonly counters: Record<TelemetryCounterName, number>;

    constructor(capacity: number = DEFAULT_RING_BUFFER_CAPACITY) {
        this.capacity = Math.max(1, Math.floor(capacity));
        this.startedAt = Date.now();
        this.series = {} as Record<LatencyMetricName, RingBuffer>;
        for (const name of LATENCY_METRIC_NAMES) {
            this.series[name] = {
                values: new Float64Array(this.capacity),
                writeIndex: 0,
                size: 0,
            };
        }
        this.counters = {} as Record<TelemetryCounterName, number>;
        for (const counter of TELEMETRY_COUNTER_NAMES) {
            this.counters[counter] = 0;
        }
    }

    recordDuration(name: LatencyMetricName, ms: number): void {
        if (!Number.isFinite(ms) || ms < 0) {
            return;
        }
        const ring = this.series[name];
        ring.values[ring.writeIndex] = ms;
        ring.writeIndex = (ring.writeIndex + 1) % this.capacity;
        if (ring.size < this.capacity) {
            ring.size += 1;
        }
    }

    increment(counter: TelemetryCounterName, delta = 1): void {
        if (!Number.isFinite(delta) || delta <= 0) {
            return;
        }
        this.counters[counter] += delta;
    }

    recordHttpObservation(observation: HttpObservation): void {
        if (observation.status === 429) {
            this.increment("http429Count", 1);
        }
        const metricName = resolveHttpMetricName(observation.host);
        if (metricName) {
            this.recordDuration(metricName, observation.durationMs);
        }
    }

    recordFirstSource(source: FirstSourceKind): void {
        if (source === "POLYGON_RPC") {
            this.increment("rpcWins", 1);
        } else {
            this.increment("apiWins", 1);
        }
    }

    startEventLoopLagMonitor(intervalMs = 1_000): () => void {
        const safeIntervalMs = Math.max(10, Math.floor(intervalMs));
        let expectedAt = performance.now() + safeIntervalMs;
        let stopped = false;

        const timerId = setInterval(() => {
            const now = performance.now();
            const lagMs = Math.max(0, now - expectedAt);
            this.recordDuration("eventLoopLagMs", lagMs);
            expectedAt = now + safeIntervalMs;
        }, safeIntervalMs);

        unrefTimerSafely(timerId);

        return () => {
            if (stopped) return;
            stopped = true;
            clearInterval(timerId);
        };
    }

    buildSnapshot(): TelemetrySnapshot {
        const metrics = {} as Record<LatencyMetricName, LatencySeriesStats>;
        for (const name of LATENCY_METRIC_NAMES) {
            metrics[name] = computeSeriesStats(this.series[name]);
        }
        const counters = {} as Record<TelemetryCounterName, number>;
        for (const counter of TELEMETRY_COUNTER_NAMES) {
            counters[counter] = this.counters[counter];
        }
        const now = Date.now();
        return {
            capturedAt: now,
            uptimeMs: Math.max(0, now - this.startedAt),
            metrics,
            counters,
        };
    }

    reset(): void {
        for (const name of LATENCY_METRIC_NAMES) {
            const ring = this.series[name];
            ring.writeIndex = 0;
            ring.size = 0;
        }
        for (const counter of TELEMETRY_COUNTER_NAMES) {
            this.counters[counter] = 0;
        }
    }
}

export const latencyTelemetry = new LatencyMetricsRegistry();
