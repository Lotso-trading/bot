import { assertEquals, assertRejects } from "jsr:@std/assert";
import {
    DEFAULT_RISK_CONFIG,
    type DetectedTrade,
    type ExecutedTrade,
    type OpenPosition,
    type RiskConfig,
    type TargetTrader,
} from "@lotso-trading/shared";
import { OrderPostStatus } from "@polymarket/client";
import { EvaluateTradeUseCase } from "../src/application/use-cases/evaluate-trade.use-case.ts";
import { ReplicateTradeUseCase } from "../src/application/use-cases/replicate-trade.use-case.ts";
import { SettlePositionsUseCase } from "../src/application/use-cases/settle-positions.use-case.ts";
import { mapWithConcurrency } from "../src/common/async-pool.ts";
import { fetchJson } from "../src/common/http-client.ts";
import {
    evaluateResolutionHorizon,
    MarketHorizonResolver,
    resolveEffectiveMaxResolutionDays,
} from "../src/common/market-horizon.ts";
import { polygonChain } from "../src/common/polygon-chain.ts";
import {
    DEFAULT_MAX_NEGATIVE_SLIPPAGE_PERCENT,
    evaluateBuyNegativeSlippage,
    resolveEffectiveMaxNegativeSlippagePercent,
} from "../src/common/slippage-guard.ts";
import type { IApiClientPort } from "../src/domain/ports/api-client.port.ts";
import type { ExecutionOptions, IExecutorPort } from "../src/domain/ports/executor.port.ts";
import type { INotifierPort } from "../src/domain/ports/notifier.port.ts";
import { ApiBackendClientAdapter } from "../src/infrastructure/adapters/api-backend-client.adapter.ts";
import { DryRunExecutorAdapter } from "../src/infrastructure/adapters/dry-run-executor.adapter.ts";
import { HybridTrackerAdapter } from "../src/infrastructure/adapters/hybrid-tracker.adapter.ts";
import { PolymarketApiTrackerAdapter } from "../src/infrastructure/adapters/polymarket-api-tracker.adapter.ts";
import { PolymarketClobAdapter } from "../src/infrastructure/adapters/polymarket-clob.adapter.ts";

function makeTarget(address = "0x4bfb41d5b3570defd03c39a9a4d8de6bd8b8982e"): TargetTrader {
    return {
        id: "t-opt",
        address,
        alias: "WhaleOpt",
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

function makeTrade(overrides: Partial<DetectedTrade> = {}): DetectedTrade {
    return {
        id: "dt-opt-1",
        targetAddress: "0x4bfb41d5b3570defd03c39a9a4d8de6bd8b8982e",
        marketSlug: "opt-market",
        marketQuestion: "Optimization test?",
        conditionId: "0xef4a879c31da19e9ec9959c0de93e5bb65c679d6c55e6e958121af0710125739",
        assetAddress: "123456789012345678901234567890",
        outcomeIndex: 0,
        outcomeLabel: "Yes",
        side: "BUY",
        price: 0.5,
        sizeShares: 100,
        sizeUsdc: 50,
        detectedAt: Date.now(),
        source: "POLYMARKET_API",
        ...overrides,
    };
}

Deno.test("mapWithConcurrency - préserve l'ordre et respecte le plafond de concurrence", async () => {
    let active = 0;
    let maxActive = 0;
    const inputs = [10, 20, 30, 40, 50, 60];

    const outputs = await mapWithConcurrency(inputs, 2, async (val, idx) => {
        active++;
        if (active > maxActive) maxActive = active;
        await new Promise((r) => setTimeout(r, (inputs.length - idx) * 3));
        active--;
        return val * 2;
    });

    assertEquals(maxActive <= 2, true);
    assertEquals(outputs, [20, 40, 60, 80, 100, 120]);
});

Deno.test("ApiBackendClientAdapter - cache RiskConfig via WS et coalescing single-flight getMetrics", async () => {
    const origFetch = globalThis.fetch;
    let configCalls = 0;
    let metricsCalls = 0;

    try {
        globalThis.fetch = (async (input: string | URL | Request) => {
            const url =
                typeof input === "string"
                    ? input
                    : input instanceof URL
                      ? input.toString()
                      : input.url;
            if (url.endsWith("/api/config")) {
                configCalls++;
                await new Promise((r) => setTimeout(r, 10));
                return new Response(
                    JSON.stringify({
                        success: true,
                        data: { ...DEFAULT_RISK_CONFIG, maxSlippagePercent: 3 },
                    }),
                    { status: 200, headers: { "content-type": "application/json" } }
                );
            }
            if (url.endsWith("/api/metrics")) {
                metricsCalls++;
                await new Promise((r) => setTimeout(r, 15));
                return new Response(
                    JSON.stringify({
                        success: true,
                        data: { realizedPnlUsdc: 10, availableCashUsdc: 500 },
                    }),
                    { status: 200, headers: { "content-type": "application/json" } }
                );
            }
            return new Response(JSON.stringify({ success: true, data: [] }), {
                status: 200,
                headers: { "content-type": "application/json" },
            });
        }) as typeof globalThis.fetch;

        const client = new ApiBackendClientAdapter("http://api:3000", "secret", 5_000, 60_000);

        const [cfg1, cfg2] = await Promise.all([client.getBotConfig(), client.getBotConfig()]);
        assertEquals(configCalls, 1);
        assertEquals(cfg1.maxSlippagePercent, 3);
        assertEquals(cfg2.maxSlippagePercent, 3);

        client.setCachedBotConfig({ ...DEFAULT_RISK_CONFIG, maxSlippagePercent: 7 }, true);
        const cfgWs = await client.getBotConfig();
        assertEquals(cfgWs.maxSlippagePercent, 7);
        assertEquals(configCalls, 1);

        client.setWsConnected(false);
        await client.getBotConfig();
        assertEquals(configCalls, 2);

        const [m1, m2] = await Promise.all([client.getMetrics(), client.getMetrics()]);
        assertEquals(metricsCalls, 1);
        assertEquals(m1?.availableCashUsdc, 500);
        assertEquals(m2?.availableCashUsdc, 500);
    } finally {
        globalThis.fetch = origFetch;
    }
});

Deno.test("ReplicateTradeUseCase - court-circuite les I/O sur rejet local et n'attend pas Discord", async () => {
    let positionsCalls = 0;
    let priceCalls = 0;
    let buyOptionsPrice: number | undefined;
    let slowWebhookFinished = false;

    const apiClient: IApiClientPort = {
        getActiveTargets: () => Promise.resolve([]),
        getBotConfig: () =>
            Promise.resolve({
                ...DEFAULT_RISK_CONFIG,
                isBotRunning: true,
                dryRun: true,
                minPrice: 0.1,
                maxPrice: 0.9,
            }),
        getOpenPosition: () => Promise.resolve(null),
        getAllOpenPositions: () => {
            positionsCalls++;
            return Promise.resolve([]);
        },
        getMetrics: () =>
            Promise.resolve({
                realizedPnlUsdc: 0,
                availableCashUsdc: 500,
                initialCapitalUsdc: 500,
            }),
        recordTrade: (t) => Promise.resolve(t),
        recordWhaleTrade: (wt) => Promise.resolve(wt),
        sendHeartbeat: () => Promise.resolve(),
        sendShutdown: () => Promise.resolve(),
    };

    const executor: IExecutorPort = {
        getAvailableBalanceUsdc: () => Promise.resolve(500),
        getCurrentBestPrice: () => {
            priceCalls++;
            return Promise.resolve(0.5);
        },
        executeBuy: (trade, sizeUsdc, options?: ExecutionOptions) => {
            buyOptionsPrice = options?.currentMarketPrice;
            return Promise.resolve({
                id: `buy_${trade.id}`,
                detectedTradeId: trade.id,
                targetAddress: trade.targetAddress,
                conditionId: trade.conditionId,
                assetAddress: trade.assetAddress,
                side: "BUY",
                targetPrice: trade.price,
                executedPrice: 0.5,
                slippagePercent: 0,
                shares: sizeUsdc / 0.5,
                costUsdc: sizeUsdc,
                status: "FILLED",
                isDryRun: true,
                executedAt: Date.now(),
            });
        },
        executeSell: () => Promise.reject(new Error("non attendu")),
    };

    let releaseDiscord!: () => void;
    const discordGate = new Promise<void>((resolve) => {
        releaseDiscord = () => {
            slowWebhookFinished = true;
            resolve();
        };
    });

    const notifier: INotifierPort = {
        sendBuyAlert: () => discordGate,
        sendSellAlert: () => Promise.resolve(),
        sendRejectionAlert: () => Promise.resolve(),
        sendErrorAlert: () => Promise.resolve(),
    };

    const useCase = new ReplicateTradeUseCase(apiClient, executor, notifier);
    const target = makeTarget();

    // 1. Cote hors bornes (0.97 > 0.90) -> rejet immédiat avant getAllOpenPositions et getCurrentBestPrice
    const outOfBounds = await useCase.execute(makeTrade({ id: "dt-oob", price: 0.97 }), target);
    assertEquals(outOfBounds, null);
    assertEquals(positionsCalls, 0);
    assertEquals(priceCalls, 0);

    // 2. Trade valide -> résout avant que Discord lent termine et transmet currentMarketPrice à executeBuy
    const filled = await useCase.execute(makeTrade({ id: "dt-fast" }), target);
    assertEquals(filled?.status, "FILLED");
    assertEquals(buyOptionsPrice, 0.5);
    assertEquals(slowWebhookFinished, false);

    releaseDiscord();
    await Promise.resolve();
});

Deno.test("DryRunExecutorAdapter - réutilise currentMarketPrice sans double appel CLOB /price", async () => {
    const origFetch = globalThis.fetch;
    let clobPriceCalls = 0;

    try {
        globalThis.fetch = (async () => {
            clobPriceCalls++;
            return new Response(JSON.stringify({ price: "0.52" }), {
                status: 200,
                headers: { "content-type": "application/json" },
            });
        }) as typeof globalThis.fetch;

        const dryExecutor = new DryRunExecutorAdapter("https://clob.polymarket.com", 1000);
        const executed = await dryExecutor.executeBuy(makeTrade(), 25, {
            currentMarketPrice: 0.51,
        });

        assertEquals(clobPriceCalls, 0);
        assertEquals(executed.executedPrice > 0.51, true);
    } finally {
        globalThis.fetch = origFetch;
    }
});

Deno.test("PolymarketClobAdapter - met en cache le solde collatéral 5s et l'invalide après BUY", async () => {
    let balanceFetchCount = 0;
    const mockClient = {
        account: {
            signer: "0x0553E3e4cc3a66077F251A23A8742aE9231ae12B",
            wallet: "0x389baa41824c3d49e9dc9318c16461169a1f9cb9",
            walletType: 3,
        },
        fetchPrice: () => Promise.resolve("0.5"),
        placeMarketOrder: () =>
            Promise.resolve({
                ok: true as const,
                orderId: "ord_cache_1" as never,
                status: OrderPostStatus.MATCHED,
                makingAmount: "10.00" as never,
                takingAmount: "20.0" as never,
                transactionsHashes: [`0x${"c".repeat(64)}` as never],
                tradeIds: [],
            }),
    };

    const adapter = new PolymarketClobAdapter(
        "https://clob.polymarket.com",
        "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80",
        1,
        undefined,
        undefined,
        undefined,
        {
            clientFactory: () => Promise.resolve(mockClient),
            balanceFetcher: () => {
                balanceFetchCount++;
                return Promise.resolve({
                    balance: "100000000",
                    allowances: { "0xspender": 1000000000n },
                });
            },
        }
    );

    const b1 = await adapter.getAvailableBalanceUsdc();
    const b2 = await adapter.getAvailableBalanceUsdc();
    assertEquals(b1, 100);
    assertEquals(b2, 100);
    assertEquals(balanceFetchCount, 1);

    await adapter.executeBuy(makeTrade(), 10, { maxSlippagePercent: 2, orderType: "FAK" });
    await adapter.getAvailableBalanceUsdc();
    assertEquals(balanceFetchCount, 2);
});

Deno.test("HybridTrackerAdapter - déduplique les doublons exacts mais conserve plusieurs legs dans une même tx", async () => {
    const apiTracker = new PolymarketApiTrackerAdapter("https://data-api.polymarket.com", 60_000);
    const received: DetectedTrade[] = [];
    const origFetch = globalThis.fetch;
    const nowSec = Math.floor(Date.now() / 1000);

    try {
        globalThis.fetch = (async () =>
            new Response(
                JSON.stringify([
                    {
                        id: "leg-1",
                        timestamp: nowSec + 10,
                        side: "BUY",
                        price: 0.4,
                        size: 10,
                        condition_id: "0xcond_multi",
                        token_id: "111111111111111111111111",
                        transaction_hash: "0xsametx",
                        outcome: "Yes",
                    },
                    {
                        id: "leg-2",
                        timestamp: nowSec + 10,
                        side: "BUY",
                        price: 0.6,
                        size: 15,
                        condition_id: "0xcond_multi",
                        token_id: "222222222222222222222222",
                        transaction_hash: "0xsametx",
                        outcome: "No",
                    },
                    {
                        id: "leg-2-dup",
                        timestamp: nowSec + 10,
                        side: "BUY",
                        price: 0.6,
                        size: 15,
                        condition_id: "0xcond_multi",
                        token_id: "222222222222222222222222",
                        transaction_hash: "0xsametx",
                        outcome: "No",
                    },
                ]),
                { status: 200, headers: { "content-type": "application/json" } }
            )) as typeof globalThis.fetch;

        const hybrid = new HybridTrackerAdapter(apiTracker, null);
        await hybrid.start([makeTarget()], (t) => {
            received.push(t);
            return Promise.resolve();
        });
        await hybrid.stop();

        assertEquals(received.length, 2);
        assertEquals(received[0]?.outcomeLabel, "Yes");
        assertEquals(received[1]?.outcomeLabel, "No");
    } finally {
        globalThis.fetch = origFetch;
    }
});

Deno.test("SettlePositionsUseCase - évite Gamma quand CLOB indique closed:false et mutualise le conditionId entre Yes/No", async () => {
    const origFetch = globalThis.fetch;
    let clobCalls = 0;
    let gammaCalls = 0;

    const sharedCondition = "0xshared0000000000000000000000000000000000000000000000000000000001";
    const posYes: OpenPosition = {
        id: "p-yes",
        conditionId: sharedCondition,
        assetAddress: "10001",
        marketSlug: "shared-market",
        marketQuestion: "Shared?",
        outcomeLabel: "Yes",
        status: "OPEN",
        totalShares: 10,
        avgEntryPrice: 0.5,
        totalInvestedUsdc: 5,
        currentMarketPrice: 0.5,
        currentMarketValueUsdc: 5,
        unrealizedPnlUsdc: 0,
        unrealizedPnlPercent: 0,
        targetAddress: "0x1111111111111111111111111111111111111111",
        openedAt: Date.now(),
        updatedAt: Date.now(),
    };
    const posNo: OpenPosition = {
        ...posYes,
        id: "p-no",
        assetAddress: "10002",
        outcomeLabel: "No",
    };

    const apiClient: IApiClientPort = {
        getActiveTargets: () => Promise.resolve([]),
        getBotConfig: () => Promise.resolve(DEFAULT_RISK_CONFIG),
        getOpenPosition: () => Promise.resolve(null),
        getAllOpenPositions: () => Promise.resolve([posYes, posNo]),
        recordTrade: (t: ExecutedTrade) => Promise.resolve(t),
        closePosition: () => Promise.resolve(null),
        sendHeartbeat: () => Promise.resolve(),
        sendShutdown: () => Promise.resolve(),
    };

    globalThis.fetch = ((url: string | URL | Request) => {
        const u = String(url);
        if (u.includes("clob.polymarket.com")) {
            clobCalls++;
            return Promise.resolve(
                new Response(
                    JSON.stringify({
                        closed: false,
                        tokens: [
                            { outcome: "Yes", winner: false, price: 0.55 },
                            { outcome: "No", winner: false, price: 0.45 },
                        ],
                    }),
                    { status: 200 }
                )
            );
        }
        gammaCalls++;
        return Promise.resolve(new Response("[]", { status: 200 }));
    }) as typeof fetch;

    try {
        const useCase = new SettlePositionsUseCase(apiClient);
        const res = await useCase.execute();
        assertEquals(res.settledCount, 0);
        assertEquals(clobCalls, 1);
        assertEquals(gammaCalls, 0);
    } finally {
        globalThis.fetch = origFetch;
    }
});

Deno.test("fetchJson - sérialise params GET, corps JSON POST, réponses vides et erreurs HTTP", async () => {
    const origFetch = globalThis.fetch;
    let capturedUrl = "";
    let capturedMethod = "";
    let capturedContentType = "";
    let capturedBody = "";

    try {
        globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
            capturedUrl = String(input);
            capturedMethod = init?.method ?? "GET";
            const headers = (init?.headers ?? {}) as Record<string, string>;
            capturedContentType = headers["content-type"] ?? "";
            capturedBody = typeof init?.body === "string" ? init.body : "";

            if (capturedUrl.includes("/fail")) {
                return new Response("down", { status: 503, statusText: "Service Unavailable" });
            }
            if (capturedUrl.includes("/empty")) {
                return new Response(null, { status: 204 });
            }
            return new Response(JSON.stringify({ ok: true }), { status: 200 });
        }) as typeof globalThis.fetch;

        const getRes = await fetchJson<{ ok: boolean }>("http://api:3000/items", {
            params: { limit: 10, filter: "yes", ignored: undefined },
        });
        assertEquals(getRes.ok, true);
        assertEquals(capturedMethod, "GET");
        assertEquals(capturedUrl, "http://api:3000/items?limit=10&filter=yes");

        await fetchJson("http://api:3000/items", {
            method: "POST",
            headers: { "x-bot-api-key": "k" },
            body: { amount: 42 },
        });
        assertEquals(capturedMethod, "POST");
        assertEquals(capturedContentType, "application/json");
        assertEquals(capturedBody, JSON.stringify({ amount: 42 }));

        const emptyRes = await fetchJson("http://api:3000/empty");
        assertEquals(emptyRes, undefined);

        await assertRejects(
            () => fetchJson("http://api:3000/fail"),
            Error,
            "HTTP 503 Service Unavailable"
        );
    } finally {
        globalThis.fetch = origFetch;
    }
});

Deno.test("polygonChain - expose l'ID Polygon PoS (137) et multicall3 sans importer viem/chains", () => {
    assertEquals(polygonChain.id, 137);
    assertEquals(polygonChain.name, "Polygon");
    assertEquals(
        polygonChain.contracts.multicall3.address,
        "0xca11bde05977b3631167028862be2a173976ca11"
    );
});

Deno.test("DryRunExecutorAdapter - rejette le slippage excessif si currentMarketPrice absent et plafonne le +0.2% à maxSlippagePercent", async () => {
    const origFetch = globalThis.fetch;

    try {
        // 1. Si currentMarketPrice n'était pas fourni et que /price renvoie +40% -> CLOB_REJECTION
        globalThis.fetch = (async () =>
            new Response(JSON.stringify({ price: "0.70" }), {
                status: 200,
                headers: { "content-type": "application/json" },
            })) as typeof globalThis.fetch;

        const dryExecutor = new DryRunExecutorAdapter("https://clob.polymarket.com", 1000);
        await assertRejects(
            () =>
                dryExecutor.executeBuy(makeTrade({ price: 0.5 }), 20, {
                    targetPrice: 0.5,
                    maxSlippagePercent: 2.0,
                }),
            Error,
            "CLOB_REJECTION"
        );

        // 2. Si le carnet est à +1.8% (0.509 <= 0.51), le +0.2% simulé est plafonné à 0.51 (+2.00%)
        const executed = await dryExecutor.executeBuy(makeTrade({ price: 0.5 }), 20, {
            currentMarketPrice: 0.509,
            targetPrice: 0.5,
            maxSlippagePercent: 2.0,
        });
        assertEquals(executed.executedPrice <= 0.51, true);
        assertEquals(executed.slippagePercent <= 2.0001, true);
    } finally {
        globalThis.fetch = origFetch;
    }
});

Deno.test("ReplicateTradeUseCase - throttle TAILLE_SOUS_MINIMUM dans trades tout en gardant tous les signaux whale_trades", async () => {
    const recordedTrades: ExecutedTrade[] = [];
    const recordedSignals: string[] = [];

    const apiClient: IApiClientPort = {
        getActiveTargets: () => Promise.resolve([]),
        getBotConfig: () =>
            Promise.resolve({
                ...DEFAULT_RISK_CONFIG,
                isBotRunning: true,
                dryRun: true,
                balancePercentPerTrade: 0.1,
                minTradeSizeUsdc: 1.5,
                minTradeBehavior: "SKIP",
                minCashReserveUsdc: 2.0,
                simulatedBalanceUsdc: 14.91,
                maxAllocatedCapitalUsdc: 0,
            }),
        getOpenPosition: () => Promise.resolve(null),
        getAllOpenPositions: () => Promise.resolve([]),
        getMetrics: () =>
            Promise.resolve({
                realizedPnlUsdc: 0,
                dailyRealizedPnlUsdc: 0,
                peakRealizedPnlUsdc: 0,
                initialCapitalUsdc: 14.91,
                availableCashUsdc: 14.91,
            }),
        recordTrade: (t) => {
            recordedTrades.push(t);
            return Promise.resolve(t);
        },
        recordWhaleTrade: (wt) => {
            recordedSignals.push(wt.detectedTradeId);
            return Promise.resolve(wt);
        },
        sendHeartbeat: () => Promise.resolve(),
        sendShutdown: () => Promise.resolve(),
    };

    const executor: IExecutorPort = {
        getAvailableBalanceUsdc: () => Promise.resolve(14.91),
        getCurrentBestPrice: () => Promise.resolve(0.5),
        executeBuy: () => Promise.reject(new Error("Ne devrait pas être appelé")),
        executeSell: () => Promise.reject(new Error("Ne devrait pas être appelé")),
    };

    const notifier: INotifierPort = {
        sendBuyAlert: () => Promise.resolve(),
        sendSellAlert: () => Promise.resolve(),
        sendRejectionAlert: () => Promise.resolve(),
        sendErrorAlert: () => Promise.resolve(),
    };

    const useCase = new ReplicateTradeUseCase(apiClient, executor, notifier);
    const target = makeTarget();

    await useCase.execute(makeTrade({ id: "dt-min-1" }), target);
    await useCase.execute(makeTrade({ id: "dt-min-2" }), target);

    assertEquals(recordedSignals, ["dt-min-1", "dt-min-2"]);
    assertEquals(recordedTrades.length, 1);
    assertEquals(recordedTrades[0]?.rejectionReason?.includes("TAILLE_SOUS_MINIMUM"), true);
});

Deno.test("market-horizon - resolveEffectiveMaxResolutionDays & evaluateResolutionHorizon filtrent les marchés lointains", () => {
    const nowMs = Date.parse("2026-12-14T18:00:00Z");

    // Global=14, cible=null -> fallback 14 ; cible=5 -> surcharge 5 ; <=0 -> illimité
    assertEquals(
        resolveEffectiveMaxResolutionDays({
            ...DEFAULT_RISK_CONFIG,
            maxResolutionDays: 14,
        } as never),
        14
    );
    assertEquals(
        resolveEffectiveMaxResolutionDays(
            { ...DEFAULT_RISK_CONFIG, maxResolutionDays: 14 } as never,
            { maxResolutionDays: null }
        ),
        14
    );
    assertEquals(
        resolveEffectiveMaxResolutionDays(
            { ...DEFAULT_RISK_CONFIG, maxResolutionDays: 14 } as never,
            { maxResolutionDays: 5 }
        ),
        5
    );
    assertEquals(resolveEffectiveMaxResolutionDays(DEFAULT_RISK_CONFIG), 0);

    // 2027-01-15 dépasse 14 jours
    const far = evaluateResolutionHorizon("2027-01-15T00:00:00Z", 14, nowMs);
    assertEquals(far.isValid, false);
    if (!far.isValid) {
        assertEquals(far.reason.startsWith("HORIZON_TROP_LOINTAIN"), true);
    }

    // +3 jours respecte 5 jours, et maxResolutionDays=0 accepte tout
    assertEquals(evaluateResolutionHorizon("2026-12-17T18:00:00Z", 5, nowMs).isValid, true);
    assertEquals(evaluateResolutionHorizon("2028-11-05T00:00:00Z", 0, nowMs).isValid, true);
});

Deno.test("MarketHorizonResolver - résout CLOB puis Gamma, met en cache et invalide sur setClobApiUrl", async () => {
    const origFetch = globalThis.fetch;
    let fetchCount = 0;

    try {
        const cidClob = "0x1111111111111111111111111111111111111111111111111111111111111111";
        const cidGamma = "0x2222222222222222222222222222222222222222222222222222222222222222";

        globalThis.fetch = (async (url: string | URL | Request) => {
            fetchCount++;
            const u = String(url);
            if (u.includes(`/markets/${cidClob}`)) {
                return new Response(JSON.stringify({ end_date_iso: "2026-12-18T23:59:59Z" }), {
                    status: 200,
                    headers: { "content-type": "application/json" },
                });
            }
            if (u.includes(`/markets/${cidGamma}`)) {
                return new Response("Not Found", { status: 404 });
            }
            if (u.includes(`condition_ids=${cidGamma}`)) {
                return new Response(
                    JSON.stringify([{ conditionId: cidGamma, endDate: "2027-06-01T00:00:00Z" }]),
                    { status: 200, headers: { "content-type": "application/json" } }
                );
            }
            return new Response("Not Found", { status: 404 });
        }) as typeof globalThis.fetch;

        const resolver = new MarketHorizonResolver("https://clob.test", "https://gamma.test");

        const d1 = await resolver.resolveEndDate(cidClob);
        assertEquals(d1, "2026-12-18T23:59:59Z");
        assertEquals(fetchCount, 1);

        // Hit cache
        const d1Cached = await resolver.resolveEndDate(cidClob);
        assertEquals(d1Cached, "2026-12-18T23:59:59Z");
        assertEquals(fetchCount, 1);

        // Fallback Gamma
        const d2 = await resolver.resolveEndDate(cidGamma);
        assertEquals(d2, "2027-06-01T00:00:00Z");
        assertEquals(fetchCount, 3);

        // setClobApiUrl vide le cache
        resolver.setClobApiUrl("https://clob2.test");
        await resolver.resolveEndDate(cidClob);
        assertEquals(fetchCount, 4);
    } finally {
        globalThis.fetch = origFetch;
    }
});

Deno.test("ReplicateTradeUseCase - résout endDate manquant, rejette HORIZON_TROP_LOINTAIN (RISK_LIMITS) et accepte les marchés courts", async () => {
    const origFetch = globalThis.fetch;
    const recordedTrades: ExecutedTrade[] = [];
    let buyCount = 0;

    const cidFar = "0x3333333333333333333333333333333333333333333333333333333333333333";
    const cidFast = "0x4444444444444444444444444444444444444444444444444444444444444444";
    const fastEndIso = new Date(Date.now() + 2 * 86_400_000).toISOString();

    try {
        globalThis.fetch = (async (url: string | URL | Request) => {
            const u = String(url);
            if (u.includes(cidFar)) {
                return new Response(JSON.stringify({ end_date_iso: "2028-11-03T00:00:00Z" }), {
                    status: 200,
                    headers: { "content-type": "application/json" },
                });
            }
            return new Response(JSON.stringify({ end_date_iso: fastEndIso }), {
                status: 200,
                headers: { "content-type": "application/json" },
            });
        }) as typeof globalThis.fetch;

        const apiClient: IApiClientPort = {
            getActiveTargets: () => Promise.resolve([]),
            getBotConfig: () =>
                Promise.resolve({
                    ...DEFAULT_RISK_CONFIG,
                    isBotRunning: true,
                    dryRun: true,
                    balancePercentPerTrade: 0.05,
                    minTradeSizeUsdc: 2,
                    minCashReserveUsdc: 5,
                    simulatedBalanceUsdc: 500,
                    maxAllocatedCapitalUsdc: 0,
                    buyCooldownSeconds: 0,
                    maxResolutionDays: 14,
                } as typeof DEFAULT_RISK_CONFIG),
            getOpenPosition: () => Promise.resolve(null),
            getAllOpenPositions: () => Promise.resolve([]),
            getMetrics: () => Promise.resolve({ realizedPnlUsdc: 0, availableCashUsdc: 500 }),
            recordTrade: (trade) => {
                recordedTrades.push(trade);
                return Promise.resolve(trade);
            },
            recordWhaleTrade: (signal) => Promise.resolve(signal),
            sendHeartbeat: () => Promise.resolve(),
            sendShutdown: () => Promise.resolve(),
        };

        const executor: IExecutorPort = {
            executeBuy: (trade, sizeUsdc) => {
                buyCount++;
                return Promise.resolve({
                    id: `exec-${buyCount}`,
                    detectedTradeId: trade.id,
                    targetAddress: trade.targetAddress,
                    marketSlug: trade.marketSlug,
                    marketQuestion: trade.marketQuestion,
                    conditionId: trade.conditionId,
                    assetAddress: trade.assetAddress,
                    outcomeLabel: trade.outcomeLabel,
                    side: "BUY",
                    targetPrice: trade.price,
                    executedPrice: trade.price,
                    slippagePercent: 0,
                    shares: sizeUsdc / trade.price,
                    costUsdc: sizeUsdc,
                    status: "FILLED",
                    executedAt: Date.now(),
                    isDryRun: true,
                });
            },
            executeSell: () => Promise.reject(new Error("unused")),
            getAvailableBalanceUsdc: () => Promise.resolve(500),
            getCurrentBestPrice: () => Promise.resolve(0.5),
        };

        const notifier: INotifierPort = {
            sendBuyAlert: () => Promise.resolve(),
            sendSellAlert: () => Promise.resolve(),
            sendRejectionAlert: () => Promise.resolve(),
            sendErrorAlert: () => Promise.resolve(),
        };

        const resolver = new MarketHorizonResolver("https://clob.test", "https://gamma.test");
        const useCase = new ReplicateTradeUseCase(apiClient, executor, notifier, undefined, {
            horizonResolver: resolver,
        });
        const target = { ...makeTarget(), maxResolutionDays: 7 } as TargetTrader;

        // 1. Marché 2028 sans endDate dans le signal -> résolu via CLOB puis rejeté (+ throttling)
        await useCase.execute(
            makeTrade({ id: "dt-far-1", conditionId: cidFar, endDate: undefined }),
            target
        );
        await useCase.execute(
            makeTrade({ id: "dt-far-2", conditionId: cidFar, endDate: undefined }),
            target
        );

        assertEquals(buyCount, 0);
        assertEquals(recordedTrades.length, 1);
        assertEquals(recordedTrades[0]?.status, "REJECTED");
        assertEquals(recordedTrades[0]?.rejectionCategory, "RISK_LIMITS");
        assertEquals(recordedTrades[0]?.rejectionReason?.startsWith("HORIZON_TROP_LOINTAIN"), true);

        // 2. Marché court (+2 jours <= 7j) -> accepté et exécuté
        await useCase.execute(
            makeTrade({ id: "dt-fast-1", conditionId: cidFast, endDate: undefined }),
            target
        );
        assertEquals(buyCount, 1);
    } finally {
        globalThis.fetch = origFetch;
    }
});

Deno.test("SlippageGuard - EvaluateTradeUseCase bloque le slippage négatif excessif sur BUY mais tolère une légère amélioration et les SELL plus hauts", () => {
    assertEquals(
        resolveEffectiveMaxNegativeSlippagePercent(DEFAULT_RISK_CONFIG),
        DEFAULT_MAX_NEGATIVE_SLIPPAGE_PERCENT
    );
    assertEquals(
        resolveEffectiveMaxNegativeSlippagePercent(
            { ...DEFAULT_RISK_CONFIG, maxNegativeSlippagePercent: 4 } as RiskConfig & {
                maxNegativeSlippagePercent: number;
            },
            { maxNegativeSlippagePercent: 8 } as Partial<TargetTrader> & {
                maxNegativeSlippagePercent: number;
            }
        ),
        8
    );

    const evaluator = new EvaluateTradeUseCase();
    const cfg = {
        ...DEFAULT_RISK_CONFIG,
        maxSlippagePercent: 3.0,
        minPrice: 0.05,
        maxPrice: 0.95,
    };

    const buyTrade = makeTrade({ id: "neg-buy-1", side: "BUY", price: 0.5 });

    // Légère amélioration (-4% >= -5%) -> acceptée
    const mildDrop = evaluator.evaluate(buyTrade, 0.48, cfg);
    assertEquals(mildDrop.isValid, true);

    // Chute exacte à -5% -> tolérée (borne incluse)
    const exactBoundary = evaluator.evaluate(buyTrade, 0.475, cfg);
    assertEquals(exactBoundary.isValid, true);

    // Chute brutale (-10% < -5%) -> rejetée (falling knife)
    const crashDrop = evaluator.evaluate(buyTrade, 0.45, cfg);
    assertEquals(crashDrop.isValid, false);
    if (!crashDrop.isValid) {
        assertEquals(crashDrop.reason.startsWith("SLIPPAGE_EXCESSIF_NEGATIF"), true);
    }

    // Surcharge baleine plus stricte (2%) -> -4% rejeté
    const strictWhale = { ...makeTarget(), maxNegativeSlippagePercent: 2 } as TargetTrader;
    const whaleStrictReject = evaluator.evaluate(buyTrade, 0.48, cfg, strictWhale);
    assertEquals(whaleStrictReject.isValid, false);

    // SELL avec bid plus élevé que la baleine (0.50 -> 0.70) : gain favorable au vendeur, jamais bloqué
    const sellTrade = makeTrade({ id: "neg-sell-1", side: "SELL", price: 0.5 });
    const higherBidSell = evaluator.evaluate(sellTrade, 0.7, cfg);
    assertEquals(higherBidSell.isValid, true);

    // Helper unitaire direct avec >=100 désactivant la borne basse
    assertEquals(evaluateBuyNegativeSlippage(0.1, 0.5, 100).isValid, true);
});

Deno.test("SlippageGuard - DryRunExecutorAdapter et ReplicateTradeUseCase rejettent en catégorie SLIPPAGE si slippage négatif excessif", async () => {
    const dryExecutor = new DryRunExecutorAdapter("https://clob.polymarket.com", 1000);
    await assertRejects(
        () =>
            dryExecutor.executeBuy(makeTrade({ price: 0.5 }), 10, {
                currentMarketPrice: 0.4, // -20% < -5%
                targetPrice: 0.5,
                maxSlippagePercent: 3,
                maxNegativeSlippagePercent: 5,
            }),
        Error,
        "CLOB_REJECTION"
    );

    const mildDry = await dryExecutor.executeBuy(makeTrade({ price: 0.5 }), 10, {
        currentMarketPrice: 0.48, // -4% >= -5%
        targetPrice: 0.5,
        maxSlippagePercent: 3,
        maxNegativeSlippagePercent: 5,
    });
    assertEquals(mildDry.status, "FILLED");

    const recordedTrades: ExecutedTrade[] = [];
    let buyCalled = 0;
    const apiClient: IApiClientPort = {
        getActiveTargets: () => Promise.resolve([]),
        getBotConfig: () =>
            Promise.resolve({
                ...DEFAULT_RISK_CONFIG,
                isBotRunning: true,
                dryRun: true,
                simulatedBalanceUsdc: 500,
                maxCapPerTradeUsdc: 10,
                maxExposurePerMarketUsdc: 10,
                maxSlippagePercent: 3,
                minPrice: 0.05,
                maxPrice: 0.95,
            }),
        getOpenPosition: () => Promise.resolve(null),
        getAllOpenPositions: () => Promise.resolve([]),
        getMetrics: () =>
            Promise.resolve({
                realizedPnlUsdc: 0,
                dailyRealizedPnlUsdc: 0,
                peakRealizedPnlUsdc: 0,
            }),
        hasExecutedTrade: () => Promise.resolve(false),
        recordTrade: (t) => {
            recordedTrades.push(t);
            return Promise.resolve(t);
        },
        recordWhaleTrade: () => Promise.resolve(null),
        sendHeartbeat: () => Promise.resolve(),
        sendShutdown: () => Promise.resolve(),
    };
    const executor: IExecutorPort = {
        executeBuy: () => {
            buyCalled++;
            return Promise.reject(new Error("ne devrait pas être appelé"));
        },
        executeSell: () => Promise.reject(new Error("unused")),
        getAvailableBalanceUsdc: () => Promise.resolve(500),
        getCurrentBestPrice: () => Promise.resolve(0.42), // -16% vs 0.50
    };
    const notifier: INotifierPort = {
        sendBuyAlert: () => Promise.resolve(),
        sendSellAlert: () => Promise.resolve(),
        sendRejectionAlert: () => Promise.resolve(),
        sendErrorAlert: () => Promise.resolve(),
    };

    const useCase = new ReplicateTradeUseCase(apiClient, executor, notifier);
    await useCase.execute(makeTrade({ id: "dt-neg-knife", price: 0.5 }), makeTarget());

    assertEquals(buyCalled, 0);
    assertEquals(recordedTrades.length, 1);
    assertEquals(recordedTrades[0]?.status, "REJECTED");
    assertEquals(recordedTrades[0]?.rejectionCategory, "SLIPPAGE");
    assertEquals(recordedTrades[0]?.rejectionReason?.startsWith("SLIPPAGE_EXCESSIF_NEGATIF"), true);
});
