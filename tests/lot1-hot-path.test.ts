import { assertEquals } from "jsr:@std/assert";
import {
    DEFAULT_RISK_CONFIG,
    type DetectedTrade,
    type ExecutedTrade,
    type OpenPosition,
    type TargetTrader,
} from "@lotso-trading/shared";
import { AssetType, OrderPostStatus } from "@polymarket/client";
import { ReplicateTradeUseCase } from "../src/application/use-cases/replicate-trade.use-case.ts";
import { MarketHorizonResolver } from "../src/common/market-horizon.ts";
import type { IApiClientPort } from "../src/domain/ports/api-client.port.ts";
import type { IExecutorPort } from "../src/domain/ports/executor.port.ts";
import type { INotifierPort } from "../src/domain/ports/notifier.port.ts";
import { PolymarketApiTrackerAdapter } from "../src/infrastructure/adapters/polymarket-api-tracker.adapter.ts";
import { PolymarketClobAdapter } from "../src/infrastructure/adapters/polymarket-clob.adapter.ts";

const WHALE_A = "0x1111111111111111111111111111111111111111";
const WHALE_B = "0x2222222222222222222222222222222222222222";
const COND_A = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const COND_B = "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

function makeTarget(address = WHALE_A, alias = "Lot1Whale"): TargetTrader {
    return {
        id: `t_${address.slice(2, 8)}`,
        address,
        alias,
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
        id: `dt_${Math.random().toString(36).slice(2, 8)}`,
        targetAddress: WHALE_A,
        marketSlug: "lot1-market",
        marketQuestion: "Lot 1 hot path?",
        conditionId: COND_A,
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

function makeNoopNotifier(): INotifierPort {
    return {
        sendBuyAlert: () => Promise.resolve(),
        sendSellAlert: () => Promise.resolve(),
        sendRejectionAlert: () => Promise.resolve(),
        sendErrorAlert: () => Promise.resolve(),
    };
}

Deno.test("Lot1 PolymarketApiTrackerAdapter - overlap 2s capte 2 fills dans la même seconde sans doublon", async () => {
    const origFetch = globalThis.fetch;
    const nowSec = Math.floor(Date.now() / 1000);
    let pollNumber = 0;

    try {
        globalThis.fetch = (async () => {
            pollNumber++;
            if (pollNumber === 1) {
                return new Response(
                    JSON.stringify({
                        data: [
                            {
                                id: "same-sec-1",
                                timestamp: nowSec + 5,
                                type: "TRADE",
                                side: "BUY",
                                price: 0.5,
                                size: 10,
                                condition_id: COND_A,
                                token_id: "1001",
                            },
                        ],
                    }),
                    { status: 200, headers: { "content-type": "application/json" } }
                );
            }
            return new Response(
                JSON.stringify({
                    data: [
                        {
                            id: "same-sec-2",
                            timestamp: nowSec + 5,
                            type: "TRADE",
                            side: "BUY",
                            price: 0.51,
                            size: 12,
                            condition_id: COND_A,
                            token_id: "1001",
                        },
                        {
                            id: "same-sec-1",
                            timestamp: nowSec + 5,
                            type: "TRADE",
                            side: "BUY",
                            price: 0.5,
                            size: 10,
                            condition_id: COND_A,
                            token_id: "1001",
                        },
                    ],
                }),
                { status: 200, headers: { "content-type": "application/json" } }
            );
        }) as typeof globalThis.fetch;

        const tracker = new PolymarketApiTrackerAdapter("https://data-api.polymarket.com", 40);
        const received: string[] = [];
        await tracker.start([makeTarget()], (trade) => {
            received.push(trade.id);
            return Promise.resolve();
        });
        await new Promise((r) => setTimeout(r, 110));
        await tracker.stop();

        assertEquals(received, ["det_same-sec-1", "det_same-sec-2"]);
    } finally {
        globalThis.fetch = origFetch;
    }
});

Deno.test("Lot1 PolymarketApiTrackerAdapter - scheduler indépendant (baleine lente ne bloque pas baleine rapide) + semaphore", async () => {
    const origFetch = globalThis.fetch;
    let fastCalls = 0;
    let slowCalls = 0;
    let activeRequests = 0;
    let maxActiveRequests = 0;

    try {
        globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
            activeRequests++;
            if (activeRequests > maxActiveRequests) maxActiveRequests = activeRequests;
            try {
                const url = new URL(String(input));
                const user = url.searchParams.get("user")?.toLowerCase();
                if (user === WHALE_A) {
                    slowCalls++;
                    if (slowCalls >= 2) {
                        await new Promise<void>((resolve, reject) => {
                            const timer = setTimeout(resolve, 2_500);
                            init?.signal?.addEventListener("abort", () => {
                                clearTimeout(timer);
                                reject(new DOMException("Aborted", "AbortError"));
                            });
                        });
                    }
                    return new Response(JSON.stringify({ data: [] }), { status: 200 });
                }
                fastCalls++;
                await new Promise((r) => setTimeout(r, 10));
                return new Response(JSON.stringify({ data: [] }), { status: 200 });
            } finally {
                activeRequests--;
            }
        }) as typeof globalThis.fetch;

        const tracker = new PolymarketApiTrackerAdapter(
            "https://data-api.polymarket.com",
            50,
            0,
            1
        );
        await tracker.start([makeTarget(WHALE_A, "Slow"), makeTarget(WHALE_B, "Fast")], () =>
            Promise.resolve()
        );
        // Avec semaphore=1 on vérifie surtout le plafond ; test séparé ci-dessous pour parallélisme indépendant
        await tracker.stop();
        assertEquals(maxActiveRequests <= 1, true);

        fastCalls = 0;
        slowCalls = 0;
        activeRequests = 0;
        maxActiveRequests = 0;

        const parallelTracker = new PolymarketApiTrackerAdapter(
            "https://data-api.polymarket.com",
            50,
            0,
            2
        );
        await parallelTracker.start(
            [makeTarget(WHALE_A, "Slow"), makeTarget(WHALE_B, "Fast")],
            () => Promise.resolve()
        );
        await new Promise((r) => setTimeout(r, 320));
        await parallelTracker.stop();

        assertEquals(maxActiveRequests <= 2, true);
        assertEquals(fastCalls >= 3, true);
        assertEquals(slowCalls >= 2, true);
    } finally {
        globalThis.fetch = origFetch;
    }
});

Deno.test("Lot1 ReplicateTradeUseCase - préchargement parallèle, rejet sans unhandled rejection, protection fillCommitVersion & recordTargetSuccess fire-and-forget", async () => {
    const startOrder: string[] = [];
    let releaseBook!: () => void;
    let releaseSuccess!: () => void;
    let successResolved = false;
    let balance = 12;
    let positions: OpenPosition[] = [];
    const executedTrades: ExecutedTrade[] = [];

    const apiClient: IApiClientPort = {
        getActiveTargets: () => Promise.resolve([makeTarget()]),
        getBotConfig: () =>
            Promise.resolve({
                ...DEFAULT_RISK_CONFIG,
                isBotRunning: true,
                dryRun: false,
                sizingMode: "FIXED_USDC",
                fixedTradeAmountUsdc: 10,
                maxCapPerTradeUsdc: 10,
                minCashReserveUsdc: 5,
                buyCooldownSeconds: 0,
            }),
        getOpenPosition: () => Promise.resolve(null),
        getAllOpenPositions: () => {
            startOrder.push("positions");
            return Promise.resolve([...positions]);
        },
        getMetrics: () => {
            startOrder.push("metrics");
            return Promise.resolve({
                realizedPnlUsdc: 0,
                availableCashUsdc: balance,
                initialCapitalUsdc: 12,
            });
        },
        hasExecutedTrade: () => {
            startOrder.push("hasExecuted");
            return new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 30));
        },
        recordTrade: (t) => {
            if (t.status === "FILLED") {
                balance -= t.costUsdc;
                positions = [
                    ...positions,
                    {
                        id: t.id,
                        conditionId: t.conditionId,
                        assetAddress: t.assetAddress ?? t.conditionId,
                        marketSlug: "m",
                        marketQuestion: "Q",
                        outcomeLabel: "Yes",
                        status: "OPEN",
                        totalShares: t.shares,
                        avgEntryPrice: t.executedPrice,
                        totalInvestedUsdc: t.costUsdc,
                        currentMarketPrice: t.executedPrice,
                        currentMarketValueUsdc: t.costUsdc,
                        unrealizedPnlUsdc: 0,
                        unrealizedPnlPercent: 0,
                        targetAddress: t.targetAddress,
                        openedAt: Date.now(),
                        updatedAt: Date.now(),
                        isDryRun: false,
                    },
                ];
            }
            executedTrades.push(t);
            return Promise.resolve(t);
        },
        recordTargetSuccess: () =>
            new Promise<TargetTrader>((resolve) => {
                releaseSuccess = () => {
                    successResolved = true;
                    resolve(makeTarget());
                };
            }),
        sendHeartbeat: () => Promise.resolve(),
        sendShutdown: () => Promise.resolve(),
    };

    const executor: IExecutorPort = {
        getAvailableBalanceUsdc: () => {
            startOrder.push("balance");
            return Promise.resolve(balance);
        },
        getCurrentBestPrice: () => Promise.resolve(0.5),
        getOrderBookSnapshot: () => {
            startOrder.push("book");
            return new Promise((resolve) => {
                releaseBook = () =>
                    resolve({
                        assetId: "123",
                        bids: [{ price: 0.49, size: 100 }],
                        asks: [{ price: 0.5, size: 100 }],
                        bestBid: 0.49,
                        bestAsk: 0.5,
                        spreadPoints: 1,
                        tickSize: 0.01,
                    });
            });
        },
        executeBuy: (trade, sizeUsdc) =>
            Promise.resolve({
                id: `fill_${trade.id}`,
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
                isDryRun: false,
                executedAt: Date.now(),
            }),
        executeSell: () => Promise.reject(new Error("unused")),
    };

    const useCase = new ReplicateTradeUseCase(apiClient, executor, makeNoopNotifier());
    const p = useCase.execute(makeTrade({ id: "t-prefetch" }), makeTarget());
    await new Promise((r) => setTimeout(r, 5));
    // book, hasExecuted, positions, balance, metrics sont tous lancés avant que hasExecuted finisse (30ms)
    assertEquals(startOrder.includes("book"), true);
    assertEquals(startOrder.includes("hasExecuted"), true);
    assertEquals(startOrder.includes("positions"), true);
    assertEquals(startOrder.includes("balance"), true);
    assertEquals(startOrder.includes("metrics"), true);

    releaseBook();
    const res = await p;
    assertEquals(res?.status, "FILLED");
    // recordTargetSuccess n'a pas bloqué la résolution de execute()
    assertEquals(successResolved, false);
    releaseSuccess();
    await Promise.resolve();

    // Test race fillCommitVersion : B démarre son préchargement avant que A ne commite/libère
    balance = 12;
    positions = [];
    let slowHorizonChecks = 0;
    const raceApi: IApiClientPort = {
        ...apiClient,
        getBotConfig: () =>
            Promise.resolve({
                ...DEFAULT_RISK_CONFIG,
                isBotRunning: true,
                dryRun: false,
                sizingMode: "FIXED_USDC",
                fixedTradeAmountUsdc: 10,
                maxCapPerTradeUsdc: 10,
                minCashReserveUsdc: 5,
                maxResolutionDays: 7,
                buyCooldownSeconds: 0,
            }),
        hasExecutedTrade: () => Promise.resolve(false),
    };
    const raceHorizon = new MarketHorizonResolver("https://clob.test", "https://gamma.test");
    raceHorizon.resolveEndDate = async (conditionId: string) => {
        if (conditionId === COND_B) {
            slowHorizonChecks++;
            await new Promise((r) => setTimeout(r, 80));
        }
        return new Date(Date.now() + 86_400_000).toISOString();
    };
    const raceUseCase = new ReplicateTradeUseCase(
        raceApi,
        {
            ...executor,
            getOrderBookSnapshot: () =>
                Promise.resolve({
                    assetId: "123",
                    bids: [{ price: 0.49, size: 100 }],
                    asks: [{ price: 0.5, size: 100 }],
                    bestBid: 0.49,
                    bestAsk: 0.5,
                    spreadPoints: 1,
                    tickSize: 0.01,
                }),
        },
        makeNoopNotifier(),
        undefined,
        { horizonResolver: raceHorizon }
    );
    const [raceA, raceB] = await Promise.all([
        raceUseCase.execute(makeTrade({ id: "race-a", conditionId: COND_A }), makeTarget()),
        raceUseCase.execute(makeTrade({ id: "race-b", conditionId: COND_B }), makeTarget()),
    ]);
    assertEquals(slowHorizonChecks, 1);
    assertEquals([raceA, raceB].filter((x) => x?.status === "FILLED").length, 1);
});

Deno.test("Lot1 PolymarketClobAdapter - resolveAvailableConditionalShares parallélise et met en cache AssetType par tokenId", async () => {
    const calls: Array<{ assetType: AssetType; assetId?: string }> = [];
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
                orderId: "ord_sell_cache" as never,
                status: OrderPostStatus.MATCHED,
                makingAmount: "5.00" as never,
                takingAmount: "2.50" as never,
                transactionsHashes: [],
                tradeIds: [],
            }),
    };

    const adapter = new PolymarketClobAdapter(
        "https://clob.test",
        "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80",
        1,
        undefined,
        undefined,
        undefined,
        {
            clientFactory: () => Promise.resolve(mockClient),
            balanceFetcher: (_client, req) => {
                calls.push(req);
                if (req.assetType === AssetType.CONDITIONAL_V2) {
                    return Promise.resolve({ balance: "0", allowances: {} });
                }
                return Promise.resolve({ balance: "10000000", allowances: {} });
            },
        }
    );

    const pos: OpenPosition = {
        id: "pos-1",
        conditionId: COND_A,
        assetAddress: "999999999999999999999999999999",
        marketSlug: "m",
        marketQuestion: "Q?",
        outcomeLabel: "Yes",
        status: "OPEN",
        totalShares: 10,
        avgEntryPrice: 0.4,
        totalInvestedUsdc: 4,
        currentMarketPrice: 0.5,
        currentMarketValueUsdc: 5,
        unrealizedPnlUsdc: 1,
        unrealizedPnlPercent: 25,
        targetAddress: WHALE_A,
        openedAt: Date.now() - 1000,
        updatedAt: Date.now(),
    };

    // 1re vente (non cachée) : interroge CONDITIONAL_V2 et CONDITIONAL en parallèle -> cache CONDITIONAL
    await adapter.executeSell(pos, 5, 0.5, WHALE_A, { maxSlippagePercent: 3 });
    assertEquals(calls.length, 2);
    assertEquals(calls[0]?.assetType, AssetType.CONDITIONAL_V2);
    assertEquals(calls[1]?.assetType, AssetType.CONDITIONAL);

    // 2e vente (cachée) : 1 seul appel direct sur CONDITIONAL
    calls.length = 0;
    await adapter.executeSell(pos, 5, 0.5, WHALE_A, { maxSlippagePercent: 3 });
    assertEquals(calls.length, 1);
    assertEquals(calls[0]?.assetType, AssetType.CONDITIONAL);
});
