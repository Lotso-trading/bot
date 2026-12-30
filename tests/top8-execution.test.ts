import { assertEquals, assertMatch } from "jsr:@std/assert";
import {
    type BotMetricsSnapshot,
    DEFAULT_RISK_CONFIG,
    type DetectedTrade,
    type ExecutedTrade,
    type OpenPosition,
    type RiskConfig,
    type TargetTrader,
    type WhaleTradeRecord,
} from "@lotso-trading/shared";
import { MakerOrderTracker } from "../src/application/services/maker-order-tracker.ts";
import { ReplicateTradeUseCase } from "../src/application/use-cases/replicate-trade.use-case.ts";
import { KeyedLocks } from "../src/common/keyed-lock.ts";
import type { OrderBookSnapshot } from "../src/common/orderbook-slippage.ts";
import type { IApiClientPort } from "../src/domain/ports/api-client.port.ts";
import type {
    BuyExecutionResult,
    IExecutorPort,
    MakerOrderStatusResult,
} from "../src/domain/ports/executor.port.ts";
import type { INotifierPort } from "../src/domain/ports/notifier.port.ts";

const WHALE_ADDR = "0x4bfb41d5b3570defd03c39a9a4d8de6bd8b8982e";
const COND_A = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const COND_B = "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

function makeTarget(overrides?: Partial<TargetTrader>): TargetTrader {
    return {
        id: "t-top8",
        address: WHALE_ADDR,
        alias: "Top8Whale",
        weightMultiplier: 1,
        enabled: true,
        stats: {
            totalCopiedTrades: 0,
            totalCopiedVolumeUsdc: 0,
            realizedPnlUsdc: 0,
            winRatePercent: 0,
        },
        createdAt: Date.now(),
        updatedAt: Date.now(),
        ...overrides,
    };
}

function makeTrade(overrides?: Partial<DetectedTrade>): DetectedTrade {
    return {
        id: `det_${Math.random().toString(36).slice(2, 8)}`,
        targetAddress: WHALE_ADDR,
        marketSlug: "m-top8",
        marketQuestion: "Will Top 8 pass?",
        conditionId: COND_A,
        assetAddress: "123456789012345678901234567890",
        outcomeIndex: 0,
        outcomeLabel: "Yes",
        side: "BUY",
        price: 0.5,
        sizeShares: 200,
        sizeUsdc: 100,
        detectedAt: Date.now(),
        source: "POLYMARKET_API",
        ...overrides,
    };
}

function makePos(overrides?: Partial<OpenPosition>): OpenPosition {
    const now = Date.now();
    return {
        id: "pos-1",
        conditionId: COND_A,
        assetAddress: "123456789012345678901234567890",
        marketSlug: "m-top8",
        marketQuestion: "Will Top 8 pass?",
        outcomeLabel: "Yes",
        status: "OPEN",
        totalShares: 20,
        avgEntryPrice: 0.5,
        totalInvestedUsdc: 10,
        currentMarketPrice: 0.5,
        currentMarketValueUsdc: 10,
        unrealizedPnlUsdc: 0,
        unrealizedPnlPercent: 0,
        targetAddress: WHALE_ADDR,
        openedAt: now - 10_000,
        updatedAt: now,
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

Deno.test("KeyedLocks - sérialise la même clé, parallélise des clés distinctes et libère la Map", async () => {
    const locks = new KeyedLocks();
    const order: string[] = [];

    const p1 = locks.withLock("condA", async () => {
        order.push("A1-start");
        await new Promise((r) => setTimeout(r, 40));
        order.push("A1-end");
    });
    const p2 = locks.withLock("condA", async () => {
        order.push("A2-start");
        order.push("A2-end");
    });
    const p3 = locks.withLock("condB", async () => {
        order.push("B1-start");
        await new Promise((r) => setTimeout(r, 10));
        order.push("B1-end");
    });

    await Promise.all([p1, p2, p3]);
    assertEquals(order.indexOf("B1-end") < order.indexOf("A1-end"), true);
    assertEquals(order.indexOf("A1-end") < order.indexOf("A2-start"), true);
    assertEquals(locks.size, 0);
});

Deno.test("Feature #1 - Pause asymétrique (allowExitsWhilePaused true vs false)", async () => {
    let config: RiskConfig = {
        ...DEFAULT_RISK_CONFIG,
        dryRun: true,
        isBotRunning: false,
        allowExitsWhilePaused: true,
        copySellOrders: true,
        buyCooldownSeconds: 0,
    };
    const whaleSignals: WhaleTradeRecord[] = [];
    const sells: ExecutedTrade[] = [];

    const apiClient: IApiClientPort = {
        getActiveTargets: () => Promise.resolve([makeTarget()]),
        getBotConfig: () => Promise.resolve(config),
        getOpenPosition: () => Promise.resolve(makePos()),
        getAllOpenPositions: () => Promise.resolve([makePos()]),
        getMetrics: () =>
            Promise.resolve({
                realizedPnlUsdc: 0,
                availableCashUsdc: 500,
                initialCapitalUsdc: 500,
            }),
        recordTrade: (t) => Promise.resolve(t),
        recordWhaleTrade: (w) => {
            whaleSignals.push(w);
            return Promise.resolve(w);
        },
        sendHeartbeat: () => Promise.resolve(),
        sendShutdown: () => Promise.resolve(),
    };
    const executor: IExecutorPort = {
        getAvailableBalanceUsdc: () => Promise.resolve(500),
        getCurrentBestPrice: () => Promise.resolve(0.55),
        executeBuy: () => Promise.reject(new Error("Should not buy while paused")),
        executeSell: (pos, shares, price, addr, opts) => {
            const tr: ExecutedTrade = {
                id: "sell-pause-ok",
                detectedTradeId: "det-sell",
                targetAddress: addr,
                conditionId: pos.conditionId,
                assetAddress: pos.assetAddress,
                side: "SELL",
                targetPrice: price,
                executedPrice: price,
                slippagePercent: 0,
                shares,
                costUsdc: shares * price,
                status: "FILLED",
                exitReason: opts?.exitReason ?? "WHALE_SELL",
                isDryRun: true,
                executedAt: Date.now(),
            };
            sells.push(tr);
            return Promise.resolve(tr);
        },
    };

    const useCase = new ReplicateTradeUseCase(apiClient, executor, makeNoopNotifier());
    // BUY bloqué pendant pause
    assertEquals(await useCase.execute(makeTrade({ side: "BUY" }), makeTarget()), null);
    assertEquals(whaleSignals.at(-1)?.botAction, "PAUSED");

    // SELL autorisé car allowExitsWhilePaused=true
    const sellOk = await useCase.execute(makeTrade({ side: "SELL" }), makeTarget());
    assertEquals(sellOk?.status, "FILLED");
    assertEquals(sells.length, 1);

    // allowExitsWhilePaused=false -> SELL aussi bloqué en pause
    config = { ...config, allowExitsWhilePaused: false };
    assertEquals(
        await useCase.execute(makeTrade({ id: "sell-blocked", side: "SELL" }), makeTarget()),
        null
    );
    assertEquals(whaleSignals.at(-1)?.botAction, "PAUSED");
});

Deno.test("Feature #2 - Parallélisme inter-marchés & réservations atomiques empêchant le sur-engagement de cash/positions", async () => {
    let config: RiskConfig = {
        ...DEFAULT_RISK_CONFIG,
        dryRun: true,
        isBotRunning: true,
        sizingMode: "FIXED_USDC",
        fixedTradeAmountUsdc: 10,
        maxCapPerTradeUsdc: 10,
        minCashReserveUsdc: 5,
        maxOpenPositions: 0,
        buyCooldownSeconds: 0,
    };
    let balance = 100;
    const executedTrades: ExecutedTrade[] = [];

    const apiClient: IApiClientPort = {
        getActiveTargets: () => Promise.resolve([makeTarget()]),
        getBotConfig: () => Promise.resolve(config),
        getOpenPosition: () => Promise.resolve(null),
        getAllOpenPositions: () => Promise.resolve([]),
        getMetrics: () =>
            Promise.resolve({
                realizedPnlUsdc: 0,
                availableCashUsdc: balance,
                initialCapitalUsdc: balance,
            }),
        recordTrade: (t) => {
            executedTrades.push(t);
            return Promise.resolve(t);
        },
        sendHeartbeat: () => Promise.resolve(),
        sendShutdown: () => Promise.resolve(),
    };

    const executor: IExecutorPort = {
        getAvailableBalanceUsdc: () => Promise.resolve(balance),
        getCurrentBestPrice: () => Promise.resolve(0.5),
        executeBuy: async (trade, sizeUsdc) => {
            await new Promise((r) => setTimeout(r, 60));
            return {
                id: `buy-${trade.id}`,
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
            };
        },
        executeSell: () => Promise.reject(new Error("unused")),
    };

    const useCase = new ReplicateTradeUseCase(apiClient, executor, makeNoopNotifier());

    // 1. Parallélisme inter-marchés : condA & condB (~60ms en parallèle < 110ms)
    const start = Date.now();
    const [rA, rB] = await Promise.all([
        useCase.execute(makeTrade({ id: "par-a", conditionId: COND_A }), makeTarget()),
        useCase.execute(makeTrade({ id: "par-b", conditionId: COND_B }), makeTarget()),
    ]);
    const elapsed = Date.now() - start;
    assertEquals(rA?.status, "FILLED");
    assertEquals(rB?.status, "FILLED");
    assertEquals(elapsed < 115, true, `Attendu exécution parallèle < 115ms, obtenu ${elapsed}ms`);

    // 2. Réservation atomique cash : solde 12 USDC, réserve min 5 USDC, ordre 10 USDC => 1 seul passe!
    executedTrades.length = 0;
    balance = 12;
    const [cA, cB] = await Promise.all([
        useCase.execute(makeTrade({ id: "cash-a", conditionId: COND_A }), makeTarget()),
        useCase.execute(makeTrade({ id: "cash-b", conditionId: COND_B }), makeTarget()),
    ]);
    const filledCash = [cA, cB].filter((x) => x?.status === "FILLED");
    assertEquals(filledCash.length, 1);
    assertEquals(
        executedTrades.some(
            (t) =>
                t.status === "REJECTED" && (t.rejectionReason ?? "").includes("SOLDE_INSUFFISANT")
        ),
        true
    );

    // 3. Réservation atomique maxOpenPositions = 1 avec cash abondant => 1 seul passe!
    executedTrades.length = 0;
    balance = 500;
    config = { ...config, maxOpenPositions: 1 };
    const [mA, mB] = await Promise.all([
        useCase.execute(makeTrade({ id: "maxp-a", conditionId: COND_A }), makeTarget()),
        useCase.execute(makeTrade({ id: "maxp-b", conditionId: COND_B }), makeTarget()),
    ]);
    assertEquals([mA, mB].filter((x) => x?.status === "FILLED").length, 1);
    assertEquals(
        executedTrades.some(
            (t) =>
                t.status === "REJECTED" &&
                (t.rejectionReason ?? "").includes("MAX_POSITIONS_OUVERTES_ATTEINT")
        ),
        true
    );
});

Deno.test("Feature #3 & #4 & #6 & #7 - Fraîcheur, maxSpreadPoints (0.15/0.16 OK), liquidité %, circuit breaker, dynamic sizing & expired release", async () => {
    const now = Date.now();
    const targetAddr = WHALE_ADDR;
    const failureCalls: Array<{ address: string; reason: string }> = [];
    const successCalls: number[] = [];
    const rejectedReasons: string[] = [];
    let currentBook: OrderBookSnapshot = {
        assetId: "123",
        bids: [{ price: 0.15, size: 100 }],
        asks: [{ price: 0.16, size: 100 }],
        bestBid: 0.15,
        bestAsk: 0.16,
        spreadPoints: 1,
        tickSize: 0.01,
    };
    let executorShouldThrow: Error | null = null;
    let consecutiveLosses = 4; // avec grace=2 & 20% -> mult 0.60x
    const positionsInDb: OpenPosition[] = [
        makePos({
            id: "pos-expired",
            conditionId: COND_B,
            endDate: new Date(now - 2 * 3600_000).toISOString(), // expirée depuis 2h
            totalInvestedUsdc: 10,
        }),
    ];
    const config: RiskConfig = {
        ...DEFAULT_RISK_CONFIG,
        dryRun: true,
        isBotRunning: true,
        sizingMode: "ADAPTIVE",
        adaptiveMinPercent: 5,
        adaptiveMaxPercent: 20,
        adaptiveThresholdUsdc: 250,
        maxCapPerTradeUsdc: 100,
        minTradeSizeUsdc: 1,
        minPrice: 0.05,
        maxPrice: 0.9,
        maxSlippagePercent: 10,
        maxSignalAgeSeconds: 15,
        maxSpreadPoints: 5,
        minOrderbookLiquidityPercent: 80,
        maxConsecutiveTargetFailures: 2,
        targetFailureCooldownMinutes: 30,
        maxOpenPositions: 1, // bloquerait sans expiredPositionReleaseMinutes!
        expiredPositionReleaseMinutes: 60,
        dynamicSizingEnabled: true,
        dynamicMinMultiplier: 0.4,
        dynamicMaxMultiplier: 1.5,
        lossGraceCount: 2,
        lossReductionPercent: 20,
        buyCooldownSeconds: 0,
    };

    const apiClient: IApiClientPort = {
        getActiveTargets: () => Promise.resolve([makeTarget()]),
        getBotConfig: () => Promise.resolve(config),
        getOpenPosition: () => Promise.resolve(positionsInDb[0] ?? null),
        getAllOpenPositions: () => Promise.resolve([...positionsInDb]),
        getMetrics: (): Promise<BotMetricsSnapshot> =>
            Promise.resolve({
                realizedPnlUsdc: -20,
                availableCashUsdc: 1000,
                initialCapitalUsdc: 1000,
                consecutiveWins: 0,
                consecutiveLosses,
            }),
        recordTrade: (t) => {
            if (t.status === "REJECTED" && t.rejectionReason) {
                rejectedReasons.push(t.rejectionReason);
            }
            return Promise.resolve(t);
        },
        recordTargetFailure: (address, input) => {
            failureCalls.push({ address, reason: input.reason });
            return Promise.resolve(
                makeTarget({
                    circuitBreaker: {
                        live: { consecutiveFailures: 0, autoPaused: false },
                        dryRun: {
                            consecutiveFailures: failureCalls.length,
                            autoPaused: failureCalls.length >= input.maxConsecutiveFailures,
                            ...(failureCalls.length >= input.maxConsecutiveFailures
                                ? { pausedUntil: Date.now() + 600_000 }
                                : {}),
                            lastFailureReason: input.reason,
                        },
                    },
                })
            );
        },
        recordTargetSuccess: () => {
            successCalls.push(Date.now());
            return Promise.resolve(makeTarget());
        },
        sendHeartbeat: () => Promise.resolve(),
        sendShutdown: () => Promise.resolve(),
    };

    const executor: IExecutorPort = {
        getAvailableBalanceUsdc: () => Promise.resolve(1000),
        getCurrentBestPrice: () => Promise.resolve(currentBook.bestAsk ?? 0.5),
        getOrderBookSnapshot: () => Promise.resolve(currentBook),
        executeBuy: (trade, sizeUsdc) => {
            if (executorShouldThrow) throw executorShouldThrow;
            return Promise.resolve({
                id: `buy-${trade.id}`,
                detectedTradeId: trade.id,
                targetAddress: targetAddr,
                conditionId: trade.conditionId,
                assetAddress: trade.assetAddress,
                side: "BUY",
                targetPrice: trade.price,
                executedPrice: currentBook.bestAsk ?? trade.price,
                slippagePercent: 0,
                shares: sizeUsdc / (currentBook.bestAsk ?? trade.price),
                costUsdc: sizeUsdc,
                status: "FILLED",
                isDryRun: true,
                executedAt: Date.now(),
            });
        },
        executeSell: (pos, shares, price, addr) =>
            Promise.resolve({
                id: "sell-cb",
                detectedTradeId: "exit",
                targetAddress: addr,
                conditionId: pos.conditionId,
                side: "SELL",
                targetPrice: price,
                executedPrice: price,
                slippagePercent: 0,
                shares,
                costUsdc: shares * price,
                status: "FILLED",
                isDryRun: true,
                executedAt: Date.now(),
            }),
    };

    const useCase = new ReplicateTradeUseCase(apiClient, executor, makeNoopNotifier());

    // 1. Signal périmé (> 15s) -> SIGNAL_TROP_ANCIEN
    assertEquals(
        await useCase.execute(makeTrade({ detectedAt: now - 30_000 }), makeTarget()),
        null
    );
    assertMatch(rejectedReasons.at(-1) ?? "", /^SIGNAL_TROP_ANCIEN/);

    // 2. Spread 0.15/0.16 (1 pt) sous maxSpreadPoints=5, libération position expirée + dynamic sizing (500 * 5% = 25 * 0.6 = 15 USDC) -> FILLED!
    const lowOddsOk = await useCase.execute(
        makeTrade({ price: 0.16, sizeUsdc: 500, sizeShares: 3125 }),
        makeTarget()
    );
    assertEquals(lowOddsOk?.status, "FILLED");
    assertEquals(lowOddsOk?.costUsdc, 15);
    assertEquals(successCalls.length, 1);

    // 3. Spread 0.15/0.22 (7 pts > 5) -> SPREAD_TROP_LARGE
    currentBook = {
        assetId: "123",
        bids: [{ price: 0.15, size: 100 }],
        asks: [{ price: 0.22, size: 100 }],
        bestBid: 0.15,
        bestAsk: 0.22,
        spreadPoints: 7,
        tickSize: 0.01,
    };
    assertEquals(await useCase.execute(makeTrade({ price: 0.22 }), makeTarget()), null);
    assertMatch(rejectedReasons.at(-1) ?? "", /^SPREAD_TROP_LARGE/);

    // 4. Liquidité carnet insuffisante (< 80% de 15$ = 12$) -> LIQUIDITE_CARNET_INSUFFISANTE
    currentBook = {
        assetId: "123",
        bids: [{ price: 0.49, size: 100 }],
        asks: [{ price: 0.5, size: 10 }], // $5 dispo (< $12)
        bestBid: 0.49,
        bestAsk: 0.5,
        spreadPoints: 1,
        tickSize: 0.01,
    };
    assertEquals(
        await useCase.execute(makeTrade({ price: 0.5, sizeUsdc: 500 }), makeTarget()),
        null
    );
    assertMatch(rejectedReasons.at(-1) ?? "", /^LIQUIDITE_CARNET_INSUFFISANTE/);

    // 5. Rejet FAK_NOT_FILLED n'incrémente PAS le circuit breaker !
    currentBook = {
        assetId: "123",
        bids: [{ price: 0.49, size: 100 }],
        asks: [{ price: 0.5, size: 100 }],
        bestBid: 0.49,
        bestAsk: 0.5,
        spreadPoints: 1,
        tickSize: 0.01,
    };
    executorShouldThrow = new Error("CLOB_REJECTION (FAK_NOT_FILLED: no liquidity)");
    assertEquals(
        await useCase.execute(makeTrade({ price: 0.5, sizeUsdc: 500 }), makeTarget()),
        null
    );
    assertEquals(failureCalls.length, 0);

    // 6. 2 erreurs techniques -> déclenchent circuit breaker -> suivant bloqué par CIRCUIT_BREAKER_BALEINE
    executorShouldThrow = new Error("CLOB_EXECUTION_ERROR (HTTP 503 upstream timeout)");
    await useCase.execute(makeTrade({ id: "tech-1", price: 0.5, sizeUsdc: 500 }), makeTarget());
    await useCase.execute(makeTrade({ id: "tech-2", price: 0.5, sizeUsdc: 500 }), makeTarget());
    assertEquals(failureCalls.length, 2);

    executorShouldThrow = null;
    const pausedTarget = makeTarget({
        circuitBreaker: {
            live: { consecutiveFailures: 0, autoPaused: false },
            dryRun: {
                consecutiveFailures: 2,
                pausedUntil: Date.now() + 600_000,
                autoPaused: true,
                lastFailureReason: "HTTP 503",
            },
        },
    });
    assertEquals(
        await useCase.execute(
            makeTrade({ id: "cb-blocked", price: 0.5, sizeUsdc: 500 }),
            pausedTarget
        ),
        null
    );
    assertMatch(rejectedReasons.at(-1) ?? "", /^CIRCUIT_BREAKER_BALEINE/);

    // Mais SELL passe même lorsque le circuit breaker est déclenché !
    const sellDuringCb = await useCase.execute(
        makeTrade({ id: "cb-sell", side: "SELL", conditionId: COND_B }),
        pausedTarget
    );
    assertEquals(sellDuringCb?.status, "FILLED");
    consecutiveLosses = 0;
});

Deno.test("Feature #8 - GTC MakerOrderTracker libère le verrou conditionId, capture le fill partiel au timeout après cancelOrder, et cancelAll au stop", async () => {
    const config: RiskConfig = {
        ...DEFAULT_RISK_CONFIG,
        dryRun: true,
        isBotRunning: true,
        sizingMode: "FIXED_USDC",
        fixedTradeAmountUsdc: 10,
        maxCapPerTradeUsdc: 10,
        minCashReserveUsdc: 5,
        maxSlippagePercent: 5,
        orderExecutionType: "GTC",
        makerPostOnly: true,
        makerPriceOffsetTicks: 0,
        makerRestTimeoutSeconds: 1, // court pour test rapide
        buyCooldownSeconds: 0,
    };
    const recordedTrades: ExecutedTrade[] = [];
    const canceledIds: string[] = [];
    let fetchAfterCancelCalls = 0;

    const apiClient: IApiClientPort = {
        getActiveTargets: () => Promise.resolve([makeTarget()]),
        getBotConfig: () => Promise.resolve(config),
        getOpenPosition: () => Promise.resolve(null),
        getAllOpenPositions: () => Promise.resolve([]),
        getMetrics: () =>
            Promise.resolve({ realizedPnlUsdc: 0, availableCashUsdc: 15, initialCapitalUsdc: 15 }), // $15 - $10 reservé = $5 <= $5 reserve!
        recordTrade: (t) => {
            recordedTrades.push(t);
            return Promise.resolve(t);
        },
        sendHeartbeat: () => Promise.resolve(),
        sendShutdown: () => Promise.resolve(),
    };

    const book: OrderBookSnapshot = {
        assetId: "123",
        bids: [{ price: 0.5, size: 100 }],
        asks: [{ price: 0.52, size: 100 }],
        bestBid: 0.5,
        bestAsk: 0.52,
        spreadPoints: 2,
        tickSize: 0.01,
    };

    const executor: IExecutorPort = {
        getAvailableBalanceUsdc: () => Promise.resolve(15),
        getCurrentBestPrice: () => Promise.resolve(0.52),
        getOrderBookSnapshot: () => Promise.resolve(book),
        executeBuy: (trade, sizeUsdc, opts): Promise<BuyExecutionResult> =>
            Promise.resolve({
                id: "gtc_rest_1",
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
                orderId: "ord_gtc_partial",
                orderExecutionType: "GTC",
                status: "EXECUTING",
                isDryRun: true,
                executedAt: Date.now(),
                pendingMakerOrder: {
                    orderId: "ord_gtc_partial",
                    tokenId: trade.assetAddress,
                    side: "BUY",
                    limitPrice: 0.5,
                    requestedShares: 20,
                    reservedUsdc: sizeUsdc,
                    targetAddress: trade.targetAddress,
                    trade,
                    isDryRun: true,
                    makerPostOnly: true,
                    createdAt: Date.now() - 1500, // déjà expiré dès le 1er poll!
                    timeoutSeconds: opts?.makerRestTimeoutSeconds ?? 1,
                },
            }),
        getMakerOrderStatus: (orderId): Promise<MakerOrderStatusResult> => {
            if (canceledIds.includes(orderId)) {
                fetchAfterCancelCalls++;
                // Fill partiel arrivé juste avant cancelOrder !
                return Promise.resolve({
                    orderId,
                    status: "CANCELED",
                    filledShares: 8,
                    limitPrice: 0.5,
                    filledUsdc: 4,
                });
            }
            return Promise.resolve({
                orderId,
                status: "LIVE",
                filledShares: 0,
                limitPrice: 0.5,
                filledUsdc: 0,
            });
        },
        cancelMakerOrder: (orderId) => {
            canceledIds.push(orderId);
            return Promise.resolve();
        },
        executeSell: () => Promise.reject(new Error("unused")),
    };

    const tracker = new MakerOrderTracker({ pollIntervalMs: 25 });
    const useCase = new ReplicateTradeUseCase(apiClient, executor, makeNoopNotifier(), undefined, {
        makerOrderTracker: tracker,
    });

    const buyResult = await useCase.execute(makeTrade({ conditionId: COND_A }), makeTarget());
    assertEquals(buyResult?.status, "EXECUTING");

    // Verrou conditionId libéré immédiatement après placement GTC ; mais réservation cash toujours tenue -> 2e achat rejeté !
    assertEquals(tracker.getReservedMetrics(true).reservedCashUsdc, 10);
    const secondBlocked = await useCase.execute(
        makeTrade({ id: "cash-blocked", conditionId: COND_B }),
        makeTarget()
    );
    assertEquals(secondBlocked, null);

    // Attendre que le tracker poll -> cancelOrder -> re-fetch -> enregistre fill partiel 8 shares / $4 -> libère réservation
    await new Promise((r) => setTimeout(r, 120));
    assertEquals(canceledIds, ["ord_gtc_partial"]);
    assertEquals(fetchAfterCancelCalls >= 1, true);
    assertEquals(
        recordedTrades.some(
            (t) =>
                t.status === "FILLED" &&
                t.shares === 8 &&
                t.costUsdc === 4 &&
                t.orderExecutionType === "GTC"
        ),
        true
    );
    assertEquals(tracker.getReservedMetrics(true).reservedCashUsdc, 0);

    await tracker.cancelAll(1000);
});
