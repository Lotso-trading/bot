import { assertEquals } from "jsr:@std/assert";
import type { ExecutedTrade, OpenPosition } from "@lotso-trading/shared";
import {
    closeSharedHttpClient,
    fetchJson,
    getSharedHttpClient,
} from "../src/common/http-client.ts";
import { ApiBackendClientAdapter } from "../src/infrastructure/adapters/api-backend-client.adapter.ts";

function makePosition(id: string): OpenPosition {
    return {
        id,
        conditionId: `0xcond_${id}`,
        assetAddress: `asset_${id}`,
        marketSlug: `slug-${id}`,
        marketQuestion: `Question ${id}?`,
        outcomeLabel: "Yes",
        status: "OPEN",
        totalShares: 10,
        avgEntryPrice: 0.5,
        totalInvestedUsdc: 5,
        currentMarketPrice: 0.55,
        currentMarketValueUsdc: 5.5,
        unrealizedPnlUsdc: 0.5,
        unrealizedPnlPercent: 10,
        targetAddress: "0x1111111111111111111111111111111111111111",
        isDryRun: true,
        openedAt: Date.now(),
        updatedAt: Date.now(),
    };
}

function makeExecutedTrade(id: string): ExecutedTrade {
    return {
        id,
        detectedTradeId: `det_${id}`,
        targetAddress: "0x1111111111111111111111111111111111111111",
        conditionId: "0xcond_1",
        assetAddress: "asset_1",
        side: "BUY",
        targetPrice: 0.5,
        executedPrice: 0.5,
        slippagePercent: 0,
        shares: 10,
        costUsdc: 5,
        status: "FILLED",
        isDryRun: true,
        executedAt: Date.now(),
    };
}

Deno.test("fetchJson - fast URL path sans params, corps vides (204/205/content-length:0/SyntaxError) et pas de client attaché sur fetch mocké", async () => {
    const origFetch = globalThis.fetch;
    const seenUrls: string[] = [];
    const seenClients: unknown[] = [];

    try {
        globalThis.fetch = (async (
            input: string | URL | Request,
            init?: RequestInit & { client?: unknown }
        ) => {
            const url = String(input);
            seenUrls.push(url);
            seenClients.push(init?.client);

            if (url.endsWith("/status-204")) {
                return new Response(null, { status: 204 });
            }
            if (url.endsWith("/status-205")) {
                return new Response(null, { status: 205 });
            }
            if (url.endsWith("/cl-zero")) {
                return new Response("", {
                    status: 200,
                    headers: { "content-length": "0" },
                });
            }
            if (url.endsWith("/empty-body")) {
                return new Response("", { status: 200 });
            }
            return new Response(JSON.stringify({ value: 42 }), {
                status: 200,
                headers: { "content-type": "application/json" },
            });
        }) as typeof globalThis.fetch;

        // Sans trailing slash : `new URL("http://api:3000")` ajouterait `/`
        assertEquals(await fetchJson<{ value: number }>("http://api:3000"), { value: 42 });
        assertEquals(await fetchJson<{ value: number }>("http://api:3000", { params: {} }), {
            value: 42,
        });
        assertEquals(
            await fetchJson<{ value: number }>("http://api:3000", {
                params: { optional: undefined },
            }),
            { value: 42 }
        );
        assertEquals(await fetchJson("http://api:3000/status-204"), undefined);
        assertEquals(await fetchJson("http://api:3000/status-205"), undefined);
        assertEquals(await fetchJson("http://api:3000/cl-zero"), undefined);
        assertEquals(await fetchJson("http://api:3000/empty-body"), undefined);

        assertEquals(seenUrls.slice(0, 3), [
            "http://api:3000",
            "http://api:3000",
            "http://api:3000",
        ]);
        assertEquals(
            seenClients.every((c) => c === undefined),
            true
        );
    } finally {
        globalThis.fetch = origFetch;
    }
});

Deno.test("fetchJson - pool keep-alive Deno.HttpClient natif se crée paresseusement et se ferme proprement", async () => {
    const server = Deno.serve({ port: 0, onListen() {} }, (req) => {
        const url = new URL(req.url);
        if (url.pathname === "/zero") {
            return new Response("", { status: 200, headers: { "content-length": "0" } });
        }
        return new Response(JSON.stringify({ ok: true }), {
            status: 200,
            headers: { "content-type": "application/json" },
        });
    });

    const port = (server.addr as Deno.NetAddr).port;
    try {
        const res = await fetchJson<{ ok: boolean }>(`http://127.0.0.1:${port}/ping`);
        assertEquals(res.ok, true);
        assertEquals(await fetchJson(`http://127.0.0.1:${port}/zero`), undefined);

        const c1 = getSharedHttpClient();
        const c2 = getSharedHttpClient();
        assertEquals(c1 === c2, true);
    } finally {
        closeSharedHttpClient();
        closeSharedHttpClient(); // idempotent
        await server.shutdown();
    }
});

Deno.test("ApiBackendClientAdapter - micro-caches TTL, invalidations explicites/auto et fallback réseau", async () => {
    const origFetch = globalThis.fetch;
    let positionsCalls = 0;
    let metricsCalls = 0;
    let failPositions = false;
    let positionVersion = 1;
    let metricsVersion = 1;

    try {
        globalThis.fetch = (async (input: string | URL | Request) => {
            const url = String(input);
            if (url.includes("/api/positions/") && url.includes("/close")) {
                positionVersion++;
                metricsVersion++;
                return new Response(JSON.stringify({ success: true, data: makePosition("c") }), {
                    status: 200,
                });
            }
            if (url.includes("/api/positions/") && url.includes("/redeem")) {
                positionVersion++;
                metricsVersion++;
                return new Response(JSON.stringify({ success: true, data: makePosition("r") }), {
                    status: 200,
                });
            }
            if (url.endsWith("/api/trades")) {
                positionVersion++;
                metricsVersion++;
                return new Response(
                    JSON.stringify({ success: true, data: makeExecutedTrade("t1") }),
                    { status: 200 }
                );
            }
            if (url.includes("/api/positions")) {
                positionsCalls++;
                if (failPositions) {
                    throw new Error("ECONNRESET");
                }
                return new Response(
                    JSON.stringify({
                        success: true,
                        data: [makePosition(`v${positionVersion}`)],
                    }),
                    { status: 200 }
                );
            }
            if (url.includes("/api/metrics")) {
                metricsCalls++;
                return new Response(
                    JSON.stringify({
                        success: true,
                        data: { realizedPnlUsdc: metricsVersion },
                    }),
                    { status: 200 }
                );
            }
            return new Response(JSON.stringify({ success: true, data: null }), { status: 200 });
        }) as typeof globalThis.fetch;

        const client = new ApiBackendClientAdapter("http://api:3000", undefined, 5_000, 60_000, {
            positionsCacheTtlMs: 80,
            metricsCacheTtlMs: 80,
        });

        // 1. Hit TTL sur positions & metrics
        const p1 = await client.getAllOpenPositions(true);
        const p2 = await client.getAllOpenPositions(true);
        assertEquals(positionsCalls, 1);
        assertEquals(p1[0]?.id, "v1");
        assertEquals(p2[0]?.id, "v1");

        const m1 = await client.getMetrics(true);
        const m2 = await client.getMetrics(true);
        assertEquals(metricsCalls, 1);
        assertEquals(m1?.realizedPnlUsdc, 1);
        assertEquals(m2?.realizedPnlUsdc, 1);

        // 2. Expiration TTL
        await new Promise((r) => setTimeout(r, 95));
        await client.getAllOpenPositions(true);
        await client.getMetrics(true);
        assertEquals(positionsCalls, 2);
        assertEquals(metricsCalls, 2);

        // 3. Invalidation explicite
        client.invalidatePositionsCache();
        client.invalidateMetricsCache();
        await client.getAllOpenPositions(true);
        await client.getMetrics(true);
        assertEquals(positionsCalls, 3);
        assertEquals(metricsCalls, 3);

        // 4. Invalidation automatique sur recordTrade, closePosition, recordPositionRedeemed
        await client.recordTrade(makeExecutedTrade("t1"));
        assertEquals((await client.getAllOpenPositions(true))[0]?.id, "v2");
        assertEquals((await client.getMetrics(true))?.realizedPnlUsdc, 2);
        assertEquals(positionsCalls, 4);
        assertEquals(metricsCalls, 4);

        await client.closePosition("0xcond_1", { closeReason: "MANUAL" }, true);
        assertEquals((await client.getAllOpenPositions(true))[0]?.id, "v3");
        assertEquals((await client.getMetrics(true))?.realizedPnlUsdc, 3);
        assertEquals(positionsCalls, 5);
        assertEquals(metricsCalls, 5);

        await client.recordPositionRedeemed("0xcond_1", "0xtx", true);
        assertEquals((await client.getAllOpenPositions(true))[0]?.id, "v4");
        assertEquals((await client.getMetrics(true))?.realizedPnlUsdc, 4);
        assertEquals(positionsCalls, 6);
        assertEquals(metricsCalls, 6);

        // 5. Fallback de sécurité conservé lors d'une erreur réseau après invalidation
        failPositions = true;
        client.invalidatePositionsCache();
        const fallback = await client.getAllOpenPositions(true);
        assertEquals(fallback[0]?.id, "v4");
    } finally {
        globalThis.fetch = origFetch;
    }
});

Deno.test("ApiBackendClientAdapter - invalidation rejette une réponse en vol périmée (epoch)", async () => {
    const origFetch = globalThis.fetch;
    let callNum = 0;
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
        releaseFirst = resolve;
    });

    try {
        globalThis.fetch = (async () => {
            callNum++;
            const current = callNum;
            if (current === 1) {
                await firstGate;
                return new Response(
                    JSON.stringify({ success: true, data: [makePosition("stale")] }),
                    { status: 200 }
                );
            }
            return new Response(JSON.stringify({ success: true, data: [makePosition("fresh")] }), {
                status: 200,
            });
        }) as typeof globalThis.fetch;

        const client = new ApiBackendClientAdapter("http://api:3000", undefined, 5_000, 60_000, {
            positionsCacheTtlMs: 5_000,
        });

        const firstPromise = client.getAllOpenPositions(true);
        await Promise.resolve();
        client.invalidatePositionsCache();

        const fresh = await client.getAllOpenPositions(true);
        assertEquals(fresh[0]?.id, "fresh");

        releaseFirst();
        const stale = await firstPromise;
        assertEquals(stale[0]?.id, "stale");

        // La réponse périmée ne doit pas avoir écrasé le cache ni déclenché de nouvel appel HTTP
        const cachedAfter = await client.getAllOpenPositions(true);
        assertEquals(cachedAfter[0]?.id, "fresh");
        assertEquals(callNum, 2);
    } finally {
        globalThis.fetch = origFetch;
    }
});

Deno.test("ApiBackendClientAdapter - hasExecutedTrade cache uniquement les positifs en FIFO borné à 5000", async () => {
    const origFetch = globalThis.fetch;
    let calls = 0;
    const existingIds = new Set<string>(["det_hit"]);

    try {
        globalThis.fetch = (async (input: string | URL | Request) => {
            calls++;
            const url = new URL(String(input));
            const detId = url.searchParams.get("detectedTradeId") ?? "";
            const exists = existingIds.has(detId) || detId.startsWith("det_fill_");
            return new Response(JSON.stringify({ success: true, data: { exists } }), {
                status: 200,
            });
        }) as typeof globalThis.fetch;

        const client = new ApiBackendClientAdapter("http://api:3000");

        // Negatives are never cached
        assertEquals(
            await client.hasExecutedTrade("det_miss", "0xtx1", {
                targetAddress: "0xA",
                assetAddress: "1",
            }),
            false
        );
        assertEquals(
            await client.hasExecutedTrade("det_miss", "0xtx1", {
                targetAddress: "0xA",
                assetAddress: "1",
            }),
            false
        );
        assertEquals(calls, 2);

        // Positives are cached for identical scope
        assertEquals(
            await client.hasExecutedTrade("det_hit", "0xtx1", {
                targetAddress: "0xA",
                assetAddress: "1",
            }),
            true
        );
        assertEquals(
            await client.hasExecutedTrade("det_hit", "0xtx1", {
                targetAddress: "0xA",
                assetAddress: "1",
            }),
            true
        );
        assertEquals(calls, 3);

        // Different whale/asset scope does not reuse cached entry
        assertEquals(
            await client.hasExecutedTrade("det_hit", "0xtx1", {
                targetAddress: "0xB",
                assetAddress: "1",
            }),
            true
        );
        assertEquals(calls, 4);

        // Fill 5000 additional positive entries -> oldest (`det_hit|0xtx1|0xa|1`) evicted in FIFO order
        for (let i = 0; i < 4_999; i++) {
            await client.hasExecutedTrade(`det_fill_${i}`, "0xtx_f", {
                targetAddress: "0xf",
                assetAddress: "9",
            });
        }
        const beforeEvictCalls = calls;
        assertEquals(
            await client.hasExecutedTrade("det_hit", "0xtx1", {
                targetAddress: "0xA",
                assetAddress: "1",
            }),
            true
        );
        assertEquals(calls, beforeEvictCalls + 1);
    } finally {
        globalThis.fetch = origFetch;
    }
});
