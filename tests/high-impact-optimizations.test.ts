import { assertEquals, assertExists } from "jsr:@std/assert";
import {
    DEFAULT_RISK_CONFIG,
    type DetectedTrade,
    type ExecutedTrade,
    type OpenPosition,
    resolveEffectiveTargetRules,
    type RiskConfig,
    type TargetTrader,
} from "@lotso-trading/shared";
import { encodeAbiParameters } from "viem";
import { MakerOrderTracker } from "../src/application/services/maker-order-tracker.ts";
import { MonitorExitsUseCase } from "../src/application/use-cases/monitor-exits.use-case.ts";
import type { OrderBookSnapshot } from "../src/common/orderbook-slippage.ts";
import type { IApiClientPort } from "../src/domain/ports/api-client.port.ts";
import type { IExecutorPort, PendingMakerOrder } from "../src/domain/ports/executor.port.ts";
import type { INotifierPort } from "../src/domain/ports/notifier.port.ts";
import { ClobOrderBookWsAdapter } from "../src/infrastructure/adapters/clob-orderbook-ws.adapter.ts";
import { PolymarketClobAdapter } from "../src/infrastructure/adapters/polymarket-clob.adapter.ts";
import {
    ORDER_FILLED_TOPIC_V2,
    PolygonRpcTrackerAdapter,
    padAddressToTopic,
    type RawRpcLog,
    type TokenMarketMetadata,
    type WatchEventParamsLike,
} from "../src/infrastructure/adapters/polygon-rpc-tracker.adapter.ts";

const WHALE_ADDR = "0x4bfb41d5b3570defd03c39a9a4d8de6bd8b8982e";
const OTHER_USER = "0x4444444444444444444444444444444444444444";
const EXCHANGE_V2 = "0xE111180000d2663C0091e4f400237545B87B996B";
const ORDER_HASH = `0x${"a".repeat(64)}` as const;
const TX_HASH = `0x${"b".repeat(64)}` as const;
const CONDITION_ID = `0x${"c".repeat(64)}`;
const ZERO_BYTES32 = `0x${"0".repeat(64)}` as const;
const TOKEN_ID = 123456789012345678901234567890n;

function makeTarget(address = WHALE_ADDR): TargetTrader {
    return {
        id: `t-${address.slice(2, 8)}`,
        address,
        alias: "OptWhale",
        weightMultiplier: 1,
        enabled: true,
        stats: {
            totalCopiedTrades: 0,
            totalCopiedVolumeUsdc: 0,
            realizedPnlUsdc: 0,
            winRatePercent: 0,
        },
        createdAt: 1_700_000_000_000,
        updatedAt: 1_700_000_000_000,
    };
}

function makePos(index: number, overrides?: Partial<OpenPosition>): OpenPosition {
    const now = Date.now();
    return {
        id: `pos-${index}`,
        conditionId: `0x${index.toString(16).padStart(64, "0")}`,
        assetAddress: `tok_${index}`,
        marketSlug: `m-${index}`,
        marketQuestion: `Market ${index}?`,
        outcomeLabel: "Yes",
        status: "OPEN",
        totalShares: 20,
        avgEntryPrice: 0.5,
        totalInvestedUsdc: 10,
        currentMarketPrice: 0.5,
        currentMarketValueUsdc: 10,
        unrealizedPnlUsdc: 0,
        unrealizedPnlPercent: 0,
        peakMarketPrice: 0.5,
        peakMarketPriceAt: now - 10_000,
        targetAddress: WHALE_ADDR,
        openedAt: now - 60_000,
        updatedAt: now - 10_000,
        isDryRun: true,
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

function makeV2Log(params: {
    maker?: string;
    taker?: string;
    side: 0 | 1;
    makerAmountFilled: bigint;
    takerAmountFilled: bigint;
    logIndex?: number;
}): RawRpcLog {
    const makerTopic = padAddressToTopic(params.maker ?? WHALE_ADDR);
    const takerTopic = padAddressToTopic(params.taker ?? OTHER_USER);
    assertExists(makerTopic);
    assertExists(takerTopic);

    const data = encodeAbiParameters(
        [
            { type: "uint8" },
            { type: "uint256" },
            { type: "uint256" },
            { type: "uint256" },
            { type: "uint256" },
            { type: "bytes32" },
            { type: "bytes32" },
        ],
        [
            params.side,
            TOKEN_ID,
            params.makerAmountFilled,
            params.takerAmountFilled,
            50_000n,
            ZERO_BYTES32,
            ZERO_BYTES32,
        ]
    );

    return {
        address: EXCHANGE_V2,
        topics: [ORDER_FILLED_TOPIC_V2, ORDER_HASH, makerTopic, takerTopic],
        data,
        transactionHash: TX_HASH,
        logIndex: params.logIndex ?? 1,
        blockNumber: 70_000_002n,
    };
}

Deno.test("MonitorExitsUseCase - parallel runCycle, getOpenPositionAssetIds et handleOrderBookTick zero-API", async () => {
    const config: RiskConfig = {
        ...DEFAULT_RISK_CONFIG,
        dryRun: true,
        isBotRunning: true,
        allowExitsWhilePaused: true,
        hybridClobSellEnabled: false,
        takeProfitPercent: 40, // 0.50 -> 0.70
        stopLossPercent: 30, // 0.50 -> 0.35
        trailingStopPercent: 0,
        maxHoldHours: 0,
    };
    const positions = [makePos(1), makePos(2), makePos(3), makePos(4), makePos(5), makePos(6)];
    let activeChecks = 0;
    let maxActiveChecks = 0;
    let bookFetchCalls = 0;
    let apiReadCalls = 0;
    const recordedSells: ExecutedTrade[] = [];

    const apiClient: IApiClientPort = {
        getActiveTargets: () => {
            apiReadCalls++;
            return Promise.resolve([makeTarget()]);
        },
        getBotConfig: () => {
            apiReadCalls++;
            return Promise.resolve(config);
        },
        getOpenPosition: () => {
            apiReadCalls++;
            return Promise.resolve(null);
        },
        getAllOpenPositions: () => {
            apiReadCalls++;
            return Promise.resolve([...positions]);
        },
        recordTrade: (t) => {
            recordedSells.push(t);
            return Promise.resolve(t);
        },
        sendHeartbeat: () => Promise.resolve(),
        sendShutdown: () => Promise.resolve(),
    };

    const executor: IExecutorPort = {
        getAvailableBalanceUsdc: () => Promise.resolve(500),
        getCurrentBestPrice: () => Promise.resolve(0.5),
        getOrderBookSnapshot: async (assetId) => {
            bookFetchCalls++;
            activeChecks++;
            if (activeChecks > maxActiveChecks) {
                maxActiveChecks = activeChecks;
            }
            await new Promise((r) => setTimeout(r, 20));
            activeChecks--;
            return {
                assetId,
                bids: [{ price: 0.5, size: 100 }],
                asks: [{ price: 0.51, size: 100 }],
                bestBid: 0.5,
                bestAsk: 0.51,
                tickSize: 0.01,
            };
        },
        executeBuy: () => Promise.reject(new Error("unused")),
        executeSell: (pos, shares, price, addr, opts) =>
            Promise.resolve({
                id: `sell_${pos.id}`,
                detectedTradeId: `exit_${pos.conditionId}`,
                targetAddress: addr,
                conditionId: pos.conditionId,
                assetAddress: pos.assetAddress,
                side: "SELL",
                targetPrice: price,
                executedPrice: price,
                slippagePercent: 0,
                shares,
                costUsdc: shares * price,
                exitReason: opts?.exitReason,
                orderExecutionType: "FAK",
                status: "FILLED",
                isDryRun: true,
                executedAt: Date.now(),
            }),
    };

    const useCase = new MonitorExitsUseCase(
        apiClient,
        executor,
        executor,
        makeNoopNotifier(),
        undefined,
        { concurrency: 3 }
    );

    const cycleRes = await useCase.execute();
    assertEquals(cycleRes.checkedCount, 6);
    assertEquals(cycleRes.exitedCount, 0);
    assertEquals(maxActiveChecks, 3);
    assertEquals(useCase.getOpenPositionAssetIds().length, 6);

    // Réinitialise les compteurs : un tick sans franchissement ne doit faire AUCUN appel API ni executor
    const prevApiCalls = apiReadCalls;
    const prevBookCalls = bookFetchCalls;
    const neutralTick: OrderBookSnapshot = {
        assetId: "tok_1",
        bids: [{ price: 0.55, size: 100 }],
        asks: [{ price: 0.56, size: 100 }],
        bestBid: 0.55,
        bestAsk: 0.56,
        tickSize: 0.01,
    };
    assertEquals(await useCase.handleOrderBookTick("tok_1", neutralTick), 0);
    assertEquals(await useCase.handleOrderBookTick("tok_unknown", neutralTick), 0);
    assertEquals(apiReadCalls, prevApiCalls);
    assertEquals(bookFetchCalls, prevBookCalls);
    assertEquals(recordedSells.length, 0);

    // Tick STOP_LOSS sur tok_1 -> exécution immédiate sans re-fetch REST, puis retrait de l'index mémoire
    const slTick: OrderBookSnapshot = {
        assetId: "tok_1",
        bids: [{ price: 0.34, size: 100 }],
        asks: [{ price: 0.35, size: 100 }],
        bestBid: 0.34,
        bestAsk: 0.35,
        tickSize: 0.01,
    };
    const [exitedA, exitedB] = await Promise.all([
        useCase.handleOrderBookTick("tok_1", slTick),
        useCase.handleOrderBookTick("tok_1", slTick),
    ]);
    assertEquals(exitedA + exitedB, 1);
    assertEquals(apiReadCalls, prevApiCalls);
    assertEquals(bookFetchCalls, prevBookCalls);
    assertEquals(recordedSells.length, 1);
    assertEquals(recordedSells[0]?.exitReason, "STOP_LOSS");
    assertEquals(useCase.getOpenPositionAssetIds().includes("tok_1"), false);

    // Tick TAKE_PROFIT sur tok_2 -> sortie instantanée
    const tpTick: OrderBookSnapshot = {
        assetId: "tok_2",
        bids: [{ price: 0.72, size: 100 }],
        asks: [{ price: 0.73, size: 100 }],
        bestBid: 0.72,
        bestAsk: 0.73,
        tickSize: 0.01,
    };
    assertEquals(await useCase.handleOrderBookTick("tok_2", tpTick), 1);
    assertEquals(recordedSells.length, 2);
    assertEquals(recordedSells[1]?.exitReason, "TAKE_PROFIT");
    assertEquals(useCase.getOpenPositionAssetIds().includes("tok_2"), false);
});

Deno.test("MakerOrderTracker - pollOnce parallélise les vérifications en respectant la concurrence", async () => {
    const tracker = new MakerOrderTracker({ pollIntervalMs: 60_000, pollConcurrency: 4 });
    let activePolls = 0;
    let maxActivePolls = 0;
    const target = makeTarget();
    const rules = resolveEffectiveTargetRules(DEFAULT_RISK_CONFIG, target);

    const apiClient: IApiClientPort = {
        getActiveTargets: () => Promise.resolve([target]),
        getBotConfig: () => Promise.resolve(DEFAULT_RISK_CONFIG),
        getOpenPosition: () => Promise.resolve(null),
        getAllOpenPositions: () => Promise.resolve([]),
        recordTrade: (t) => Promise.resolve(t),
        sendHeartbeat: () => Promise.resolve(),
        sendShutdown: () => Promise.resolve(),
    };

    const executor: IExecutorPort = {
        getAvailableBalanceUsdc: () => Promise.resolve(1000),
        getCurrentBestPrice: () => Promise.resolve(0.5),
        executeBuy: () => Promise.reject(new Error("unused")),
        executeSell: () => Promise.reject(new Error("unused")),
        getMakerOrderStatus: async (orderId) => {
            activePolls++;
            if (activePolls > maxActivePolls) {
                maxActivePolls = activePolls;
            }
            await new Promise((r) => setTimeout(r, 20));
            activePolls--;
            return {
                orderId,
                status: "LIVE",
                filledShares: 0,
                limitPrice: 0.5,
                filledUsdc: 0,
            };
        },
        cancelMakerOrder: () => Promise.resolve(),
    };

    for (let i = 0; i < 8; i++) {
        const trade: DetectedTrade = {
            id: `det_${i}`,
            targetAddress: WHALE_ADDR,
            marketSlug: `m-${i}`,
            marketQuestion: `Q${i}`,
            conditionId: `0x${i.toString(16).padStart(64, "0")}`,
            assetAddress: `tok_${i}`,
            outcomeIndex: 0,
            outcomeLabel: "Yes",
            side: "BUY",
            price: 0.5,
            sizeShares: 10,
            sizeUsdc: 5,
            detectedAt: Date.now(),
            source: "POLYMARKET_API",
        };
        const order: PendingMakerOrder = {
            orderId: `ord_${i}`,
            tokenId: `tok_${i}`,
            side: "BUY",
            limitPrice: 0.5,
            requestedShares: 10,
            reservedUsdc: 5,
            targetAddress: WHALE_ADDR,
            trade,
            isDryRun: true,
            makerPostOnly: true,
            createdAt: Date.now(),
            timeoutSeconds: 60,
        };
        tracker.track({
            order,
            target,
            rules,
            executor,
            apiClient,
            notifier: makeNoopNotifier(),
        });
    }

    await tracker.pollOnce();
    assertEquals(maxActivePolls, 4);
    assertEquals(tracker.pendingCount, 8);
    await tracker.cancelAll(1000);
});

Deno.test("PolymarketClobAdapter - getOrderBookSnapshot appelle /book en direct puis bascule sur le SDK en cas d'échec", async () => {
    const origFetch = globalThis.fetch;
    let restCalls = 0;
    let sdkCalls = 0;
    let restMode: "ok" | "throw" | "null" = "ok";

    globalThis.fetch = ((input: string | URL | Request) => {
        restCalls++;
        const url = String(input);
        assertEquals(url.includes("/book?token_id=tok_fast"), true);
        if (restMode === "throw") {
            return Promise.reject(new Error("REST down"));
        }
        if (restMode === "null") {
            return Promise.resolve(
                new Response(JSON.stringify(null), {
                    status: 200,
                    headers: { "content-type": "application/json" },
                })
            );
        }
        return Promise.resolve(
            new Response(
                JSON.stringify({
                    bids: [{ price: "0.42", size: "50" }],
                    asks: [{ price: "0.44", size: "60" }],
                    tick_size: "0.01",
                }),
                { status: 200, headers: { "content-type": "application/json" } }
            )
        );
    }) as typeof fetch;

    try {
        const adapter = new PolymarketClobAdapter(
            "https://clob.test/",
            "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80",
            1,
            undefined,
            undefined,
            undefined,
            {
                clientFactory: () =>
                    Promise.resolve({
                        account: {
                            signer: "0x0553E3e4cc3a66077F251A23A8742aE9231ae12B",
                            wallet: "0x389baa41824c3d49e9dc9318c16461169a1f9cb9",
                            walletType: 3,
                        },
                        fetchPrice: () => Promise.resolve("0.44"),
                        fetchOrderBook: () => {
                            sdkCalls++;
                            return Promise.resolve({
                                bids: [{ price: "0.31", size: "20" }],
                                asks: [{ price: "0.33", size: "20" }],
                                tickSize: 0.01,
                            });
                        },
                        placeMarketOrder: () => Promise.reject(new Error("unused")),
                    }),
                balanceFetcher: () => Promise.resolve({ balance: "50000000", allowances: {} }),
            }
        );

        // 1. REST direct réussit -> SDK jamais sollicité
        const directBook = await adapter.getOrderBookSnapshot("tok_fast");
        assertExists(directBook);
        assertEquals(directBook.bestBid, 0.42);
        assertEquals(directBook.bestAsk, 0.44);
        assertEquals(restCalls, 1);
        assertEquals(sdkCalls, 0);

        // 2. REST lève une erreur -> fallback SDK
        restMode = "throw";
        const fallbackOnThrow = await adapter.getOrderBookSnapshot("tok_fast");
        assertExists(fallbackOnThrow);
        assertEquals(fallbackOnThrow.bestBid, 0.31);
        assertEquals(restCalls, 2);
        assertEquals(sdkCalls, 1);

        // 3. REST retourne null -> fallback SDK
        restMode = "null";
        const fallbackOnNull = await adapter.getOrderBookSnapshot("tok_fast");
        assertExists(fallbackOnNull);
        assertEquals(fallbackOnNull.bestAsk, 0.33);
        assertEquals(restCalls, 3);
        assertEquals(sdkCalls, 2);
    } finally {
        globalThis.fetch = origFetch;
    }
});

Deno.test("ClobOrderBookWsAdapter - onBookUpdate émet sur snapshot & delta, isole les erreurs et gère unsubscribe", () => {
    const adapter = new ClobOrderBookWsAdapter({ now: () => 1_000_000 });
    const received: Array<{ assetId: string; bestBid: number | null; bestAsk: number | null }> = [];

    adapter.onBookUpdate(() => {
        throw new Error("boom");
    });
    const unsubscribe = adapter.onBookUpdate((assetId, snap) => {
        received.push({
            assetId,
            bestBid: snap.bestBid ?? null,
            bestAsk: snap.bestAsk ?? null,
        });
    });

    adapter.handleRawMessage(
        JSON.stringify({
            event_type: "book",
            asset_id: "tok_ws",
            bids: [{ price: "0.50", size: "10" }],
            asks: [{ price: "0.54", size: "10" }],
            tick_size: "0.01",
        })
    );
    assertEquals(received.length, 1);
    assertEquals(received[0], { assetId: "tok_ws", bestBid: 0.5, bestAsk: 0.54 });

    // Deux deltas sur le même actif dans une même trame -> un seul événement cohérent
    adapter.handleRawMessage(
        JSON.stringify({
            event_type: "price_change",
            price_changes: [
                { asset_id: "tok_ws", side: "BUY", price: "0.51", size: "20" },
                { asset_id: "tok_ws", side: "SELL", price: "0.53", size: "20" },
            ],
        })
    );
    assertEquals(received.length, 2);
    assertEquals(received[1], { assetId: "tok_ws", bestBid: 0.51, bestAsk: 0.53 });

    // Delta sur un actif non présent en cache -> aucun événement
    adapter.handleRawMessage(
        JSON.stringify({
            event_type: "price_change",
            price_changes: [{ asset_id: "tok_absent", side: "BUY", price: "0.40", size: "10" }],
        })
    );
    assertEquals(received.length, 2);

    // Unsubscribe stoppe les notifications
    unsubscribe();
    adapter.handleRawMessage(
        JSON.stringify({
            event_type: "book",
            asset_id: "tok_ws",
            bids: [{ price: "0.60", size: "10" }],
            asks: [{ price: "0.62", size: "10" }],
        })
    );
    assertEquals(received.length, 2);
});

Deno.test("PolygonRpcTrackerAdapter - course multi-WS (déduplication, isolation panne secondaire, rebind & dispose)", async () => {
    const watchersByUrl = new Map<string, WatchEventParamsLike[]>();
    const createdUrls: string[] = [];
    const disposedUrls: string[] = [];
    let unwatchCalls = 0;
    const emitted: DetectedTrade[] = [];

    const metadata: TokenMarketMetadata = {
        conditionId: CONDITION_ID,
        marketSlug: "race-market",
        marketQuestion: "Race market?",
        outcomeIndex: 0,
        outcomeLabel: "Yes",
    };

    const adapter = new PolygonRpcTrackerAdapter(
        "https://polygon-rpc.test",
        EXCHANGE_V2,
        "wss://primary.test",
        false,
        {
            extraWsRpcUrls: [
                "wss://primary.test", // doublon du primaire -> ignoré
                "https://not-ws.test", // non-WS -> ignoré
                "wss://secondary-fast.test",
                "wss://secondary-fast.test", // doublon -> ignoré
                "wss://secondary-broken.test", // échoue à la connexion -> avertissement isolé
            ],
            metadataResolver: async () => {
                await new Promise((r) => setTimeout(r, 10));
                return metadata;
            },
            clientFactory: (wsUrl) => {
                const key = wsUrl ?? "unknown";
                createdUrls.push(key);
                if (key === "wss://secondary-broken.test") {
                    throw new Error("Connection refused");
                }
                const list: WatchEventParamsLike[] = [];
                watchersByUrl.set(key, list);
                return {
                    watchEvent: (params) => {
                        list.push(params);
                        return () => {
                            unwatchCalls++;
                        };
                    },
                    dispose: () => {
                        disposedUrls.push(key);
                    },
                };
            },
        }
    );

    const target1 = makeTarget(WHALE_ADDR);
    const target2 = makeTarget("0x5555555555555555555555555555555555555555");

    await adapter.start([target1], (trade) => {
        emitted.push(trade);
        return Promise.resolve();
    });

    assertEquals(createdUrls, [
        "wss://primary.test",
        "wss://secondary-fast.test",
        "wss://secondary-broken.test",
    ]);
    assertEquals(watchersByUrl.get("wss://primary.test")?.length, 4);
    assertEquals(watchersByUrl.get("wss://secondary-fast.test")?.length, 4);

    // Les deux nœuds émettent exactement la même transaction quasi simultanément -> 1 seul trade émis
    const sharedLog = makeV2Log({
        maker: WHALE_ADDR,
        taker: OTHER_USER,
        side: 0,
        makerAmountFilled: 10_000_000n,
        takerAmountFilled: 20_000_000n,
        logIndex: 42,
    });
    watchersByUrl.get("wss://secondary-fast.test")?.[0]?.onLogs([sharedLog]);
    watchersByUrl.get("wss://primary.test")?.[0]?.onLogs([sharedLog]);
    await new Promise((r) => setTimeout(r, 40));
    assertEquals(emitted.length, 1);
    assertEquals(emitted[0]?.price, 0.5);

    // updateTargets rebind les 2 nœuds actifs (8 unwatch + 8 nouveaux watchers)
    adapter.updateTargets([target1, target2]);
    assertEquals(unwatchCalls, 8);
    assertEquals(watchersByUrl.get("wss://primary.test")?.length, 8);
    assertEquals(watchersByUrl.get("wss://secondary-fast.test")?.length, 8);

    // stop() unwatch tout et dispose les clients
    await adapter.stop();
    assertEquals(unwatchCalls, 16);
    assertEquals(disposedUrls.includes("wss://secondary-fast.test"), true);
    assertEquals(disposedUrls.includes("wss://primary.test"), true);
});
