import { assertEquals } from "jsr:@std/assert";
import type { TargetTrader } from "@lotso-trading/shared";
import {
    SyncWhaleSnapshotsUseCase,
    type WhaleSnapshotPayloadItem,
} from "../src/application/use-cases/sync-whale-snapshots.use-case.ts";
import type { IApiClientPort } from "../src/domain/ports/api-client.port.ts";

function makeTarget(): TargetTrader {
    return {
        id: "t-snap",
        address: "0x1111111111111111111111111111111111111111",
        proxyAddress: "0x2222222222222222222222222222222222222222",
        alias: "OfficialWhale",
        enabled: true,
        weightMultiplier: 1,
        stats: {
            totalCopiedTrades: 0,
            totalCopiedVolumeUsdc: 0,
            realizedPnlUsdc: 0,
            winRatePercent: 0,
        },
        createdAt: Date.now(),
        updatedAt: Date.now(),
    };
}

Deno.test("SyncWhaleSnapshotsUseCase - backfill max+1m au 1er sync, enrichit value/stats et throttle les syncs suivants", async () => {
    const origFetch = globalThis.fetch;
    const requestedUrls: string[] = [];
    const uploadedBatches: WhaleSnapshotPayloadItem[][] = [];
    let currentNow = Date.UTC(2026, 11, 20, 16, 0, 0);

    try {
        globalThis.fetch = (async (input: string | URL | Request) => {
            const url = String(input);
            requestedUrls.push(url);
            if (url.includes("/v2/user-pnl")) {
                return new Response(
                    JSON.stringify({
                        data: {
                            proxy_wallet: "0x2222222222222222222222222222222222222222",
                            interval: "max",
                            fidelity: "1d",
                            source_fidelity: "1d",
                            points: [
                                {
                                    timestamp: Math.floor((currentNow - 86_400_000) / 1000),
                                    source_block: 100,
                                    realized_pnl: "1200.5",
                                    unrealized_pnl: "100.25",
                                    economic_pnl: "1300.75",
                                    volume_usdc: "10000",
                                    trade_count: 42,
                                },
                            ],
                        },
                    }),
                    { status: 200, headers: { "content-type": "application/json" } }
                );
            }
            if (url.includes("/v2/value")) {
                return new Response(
                    JSON.stringify({
                        data: {
                            proxy_wallet: "0x2222222222222222222222222222222222222222",
                            value: "4500.50",
                        },
                    }),
                    { status: 200, headers: { "content-type": "application/json" } }
                );
            }
            if (url.includes("/v2/user-stats")) {
                return new Response(
                    JSON.stringify({
                        data: {
                            proxy_wallet: "0x2222222222222222222222222222222222222222",
                            trades: 55,
                            biggest_win: "850.00",
                            views: 10,
                            all_time_pnl: {
                                timestamp: currentNow,
                                source_block: 200,
                                realized_pnl: "1500.00",
                                unrealized_pnl: "250.00",
                                economic_pnl: "1750.00",
                                volume_usdc: "12500.00",
                                trade_count: 55,
                            },
                        },
                    }),
                    { status: 200, headers: { "content-type": "application/json" } }
                );
            }
            return new Response("{}", { status: 404 });
        }) as typeof globalThis.fetch;

        const apiClient: IApiClientPort = {
            getActiveTargets: () => Promise.resolve([makeTarget()]),
            getBotConfig: () => Promise.reject(new Error("unused")),
            getOpenPosition: () => Promise.resolve(null),
            getAllOpenPositions: () => Promise.resolve([]),
            recordTrade: (t) => Promise.resolve(t),
            recordWhaleSnapshots: (payload) => {
                uploadedBatches.push(payload.items);
                return Promise.resolve({ upsertedCount: payload.items.length, modifiedCount: 0 });
            },
            sendHeartbeat: () => Promise.resolve(),
            sendShutdown: () => Promise.resolve(),
        };

        const syncer = new SyncWhaleSnapshotsUseCase(
            apiClient,
            "https://data-api.polymarket.com",
            10 * 60_000,
            2,
            () => currentNow
        );

        // 1. Premier sync : backfill max/1d + 1m/1h + value + user-stats
        const first = await syncer.execute();
        assertEquals(first.targetsSynced, 1);
        assertEquals(first.snapshotsSent, 2); // 1 point série + 1 LIVE_SNAPSHOT
        assertEquals(
            requestedUrls.some((u) => u.includes("interval=max")),
            true
        );
        assertEquals(
            requestedUrls.some((u) => u.includes("interval=1m")),
            true
        );
        assertEquals(
            requestedUrls.every((u) => u.includes("0x2222222222222222222222222222222222222222")),
            true
        );

        const uploaded = uploadedBatches[0] ?? [];
        assertEquals(uploaded[0]?.targetAddress, "0x1111111111111111111111111111111111111111");
        assertEquals(uploaded[0]?.walletAddress, "0x2222222222222222222222222222222222222222");
        assertEquals(uploaded[0]?.totalPnlUsdc, 1300.75);
        assertEquals(uploaded[1]?.source, "LIVE_SNAPSHOT");
        assertEquals(uploaded[1]?.totalPnlUsdc, 1750);
        assertEquals(uploaded[1]?.positionsValueUsdc, 4500.5);
        assertEquals(uploaded[1]?.biggestWinUsdc, 850);
        assertEquals(uploaded[1]?.tradeCount, 55);

        // 2. Appel 2 minutes plus tard : throttlé (0 requête supplémentaire)
        requestedUrls.length = 0;
        currentNow += 2 * 60_000;
        const throttled = await syncer.execute();
        assertEquals(throttled.targetsSynced, 0);
        assertEquals(requestedUrls.length, 0);

        // 3. Appel 11 minutes plus tard : sync incrémental léger (interval=1d uniquement)
        currentNow += 11 * 60_000;
        const incremental = await syncer.execute();
        assertEquals(incremental.targetsSynced, 1);
        assertEquals(
            requestedUrls.some((u) => u.includes("interval=1d")),
            true
        );
        assertEquals(
            requestedUrls.some((u) => u.includes("interval=max")),
            false
        );
    } finally {
        globalThis.fetch = origFetch;
    }
});
