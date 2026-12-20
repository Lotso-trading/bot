import { assertEquals } from "jsr:@std/assert";
import {
    type BotRuntimeSecretsConfig,
    DEFAULT_RISK_CONFIG,
    type ExecutedTrade,
    type OpenPosition,
    type RiskConfig,
    type TargetTrader,
} from "@lotso-trading/shared";
import { MonitorExitsUseCase } from "../src/application/use-cases/monitor-exits.use-case.ts";
import { BotLogger } from "../src/common/bot-logger.ts";
import type { OrderBookSnapshot } from "../src/common/orderbook-slippage.ts";
import type { IApiClientPort, MarkPriceUpdateItem } from "../src/domain/ports/api-client.port.ts";
import type { ExecutionOptions, IExecutorPort } from "../src/domain/ports/executor.port.ts";
import type { INotifierPort } from "../src/domain/ports/notifier.port.ts";
import type { ITrackerPort, OnTradeCallback } from "../src/domain/ports/tracker.port.ts";
import { type ApiWebSocketClientLike, BotRunner } from "../src/interfaces/bot-runner.ts";

const WHALE_ADDR = "0x4bfb41d5b3570defd03c39a9a4d8de6bd8b8982e";
const COND_1 = "0x1111111111111111111111111111111111111111111111111111111111111111";
const ASSET_1 = "123456789012345678901234567890";
const ASSET_2 = "999999999999999999999999999999";

function makeTarget(overrides?: Partial<TargetTrader>): TargetTrader {
    return {
        id: "t-exit",
        address: WHALE_ADDR,
        alias: "ExitWhale",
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

function makePos(overrides?: Partial<OpenPosition>): OpenPosition {
    const now = Date.now();
    return {
        id: "pos-exit-1",
        conditionId: COND_1,
        assetAddress: ASSET_1,
        marketSlug: "m-exit",
        marketQuestion: "Will exits fire?",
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

Deno.test("MonitorExitsUseCase - met à jour peakMarketPrice, exécute TP / SL / Trailing Stop persisté / MaxHold et pause asymétrique", async () => {
    let config: RiskConfig = {
        ...DEFAULT_RISK_CONFIG,
        dryRun: true,
        isBotRunning: true,
        allowExitsWhilePaused: true,
        hybridClobSellEnabled: false,
        takeProfitPercent: 60, // 0.50 -> 0.80
        stopLossPercent: 30, // 0.50 -> 0.35
        trailingStopPercent: 20, // drawdown >= 20% du pic
        maxHoldHours: 0,
    };
    let positions: OpenPosition[] = [makePos()];
    let currentBook: OrderBookSnapshot = {
        assetId: ASSET_1,
        bids: [{ price: 0.75, size: 100 }],
        asks: [{ price: 0.76, size: 100 }],
        bestBid: 0.75,
        bestAsk: 0.76,
        spreadPoints: 1,
        tickSize: 0.01,
    };
    const markUpdates: MarkPriceUpdateItem[] = [];
    const recordedSells: ExecutedTrade[] = [];
    const sellOpts: Array<ExecutionOptions | undefined> = [];

    const apiClient: IApiClientPort = {
        getActiveTargets: () => Promise.resolve([makeTarget()]),
        getBotConfig: () => Promise.resolve(config),
        getOpenPosition: () => Promise.resolve(positions[0] ?? null),
        getAllOpenPositions: () => Promise.resolve([...positions]),
        updatePositionMarkPrices: (items) => {
            markUpdates.push(...items);
            return Promise.resolve({ updatedCount: items.length });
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
        getCurrentBestPrice: () => Promise.resolve(currentBook.bestBid ?? 0.5),
        getOrderBookSnapshot: () => Promise.resolve(currentBook),
        executeBuy: () => Promise.reject(new Error("unused")),
        executeSell: (pos, shares, price, addr, opts) => {
            sellOpts.push(opts);
            return Promise.resolve({
                id: `sell_${recordedSells.length + 1}`,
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
                isDryRun: pos.isDryRun ?? true,
                executedAt: Date.now(),
            });
        },
    };

    const useCase = new MonitorExitsUseCase(apiClient, executor, executor, makeNoopNotifier());

    // 1. Pas de sortie à 0.75 (+50% < TP 60%), mais peakMarketPrice doit monter à 0.75 via mark-prices!
    const res1 = await useCase.execute();
    assertEquals(res1.exitedCount, 0);
    assertEquals(res1.markPricesUpdatedCount, 1);
    assertEquals(markUpdates[0]?.peakMarketPrice, 0.75);

    // 2. Simulation redémarrage avec peakMarketPrice=0.75 persisté en DB, prix tombe à 0.58 (-22.67% du pic >= 20%)
    //    ET bot en pause avec allowExitsWhilePaused=true -> DOIT déclencher TRAILING_STOP !
    positions = [makePos({ peakMarketPrice: 0.75, currentMarketPrice: 0.75 })];
    currentBook = {
        ...currentBook,
        bids: [{ price: 0.58, size: 100 }],
        bestBid: 0.58,
    };
    config = { ...config, isBotRunning: false, allowExitsWhilePaused: true };

    const freshUseCaseAfterRestart = new MonitorExitsUseCase(
        apiClient,
        executor,
        executor,
        makeNoopNotifier()
    );
    const res2 = await freshUseCaseAfterRestart.execute();
    assertEquals(res2.exitedCount, 1);
    assertEquals(recordedSells.at(-1)?.exitReason, "TRAILING_STOP");
    assertEquals(sellOpts.at(-1)?.orderType, "FAK");

    // 3. Bot en pause avec allowExitsWhilePaused=false -> ne doit PAS sortir !
    config = { ...config, isBotRunning: false, allowExitsWhilePaused: false };
    const resPausedBlocked = await freshUseCaseAfterRestart.execute();
    assertEquals(resPausedBlocked.skippedDueToPause, true);
    assertEquals(resPausedBlocked.exitedCount, 0);

    // 4. TAKE_PROFIT, STOP_LOSS et MAX_HOLD
    config = { ...config, isBotRunning: true };
    currentBook = { ...currentBook, bids: [{ price: 0.85, size: 100 }], bestBid: 0.85 };
    positions = [makePos({ peakMarketPrice: 0.5 })];
    await useCase.execute();
    assertEquals(recordedSells.at(-1)?.exitReason, "TAKE_PROFIT");

    currentBook = { ...currentBook, bids: [{ price: 0.34, size: 100 }], bestBid: 0.34 };
    positions = [makePos({ peakMarketPrice: 0.5 })];
    await useCase.execute();
    assertEquals(recordedSells.at(-1)?.exitReason, "STOP_LOSS");

    config = {
        ...config,
        takeProfitPercent: 0,
        stopLossPercent: 0,
        trailingStopPercent: 0,
        maxHoldHours: 12,
    };
    currentBook = { ...currentBook, bids: [{ price: 0.51, size: 100 }], bestBid: 0.51 };
    positions = [makePos({ openedAt: Date.now() - 15 * 3600_000 })];
    await useCase.execute();
    assertEquals(recordedSells.at(-1)?.exitReason, "MAX_HOLD");
});

Deno.test("MonitorExitsUseCase - Hybrid CLOB Auto-Resolve (>= hybridClobSellMinPrice & >= 95% depth) + skip carnet fin", async () => {
    const config: RiskConfig = {
        ...DEFAULT_RISK_CONFIG,
        dryRun: false,
        isBotRunning: true,
        hybridClobSellEnabled: true,
        hybridClobSellMinPrice: 0.99,
    };
    const recordedSells: ExecutedTrade[] = [];
    let currentBook: OrderBookSnapshot = {
        assetId: ASSET_1,
        // Seulement 10 parts à 0.99 (< 95% de 20 = 19 parts)
        bids: [
            { price: 0.992, size: 10 },
            { price: 0.8, size: 50 },
        ],
        asks: [],
        bestBid: 0.992,
        bestAsk: null,
        tickSize: 0.001,
    };
    const livePos = makePos({ isDryRun: false, totalShares: 20 });

    const apiClient: IApiClientPort = {
        getActiveTargets: () => Promise.resolve([makeTarget()]),
        getBotConfig: () => Promise.resolve(config),
        getOpenPosition: () => Promise.resolve(livePos),
        getAllOpenPositions: (isDryRun) => Promise.resolve(isDryRun ? [] : [livePos]),
        recordTrade: (t) => {
            recordedSells.push(t);
            return Promise.resolve(t);
        },
        sendHeartbeat: () => Promise.resolve(),
        sendShutdown: () => Promise.resolve(),
    };

    const liveExecutor: IExecutorPort = {
        getAvailableBalanceUsdc: () => Promise.resolve(200),
        getCurrentBestPrice: () => Promise.resolve(0.992),
        getOrderBookSnapshot: () => Promise.resolve(currentBook),
        executeBuy: () => Promise.reject(new Error("unused")),
        executeSell: (pos, shares, price, addr, opts) =>
            Promise.resolve({
                id: "sell-hybrid-win",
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
                isDryRun: false,
                executedAt: Date.now(),
            }),
    };

    const useCase = new MonitorExitsUseCase(
        apiClient,
        liveExecutor,
        liveExecutor,
        makeNoopNotifier()
    );

    // 1. Liquidité bid à >= 0.99 trop faible -> ignoré (laissé à AutoRedeem)
    const thinRes = await useCase.execute();
    assertEquals(thinRes.exitedCount, 0);

    // 2. Liquidité bid >= 95% (19+ parts) à >= 0.99 -> vente hybride RESOLVED_WIN !
    currentBook = {
        ...currentBook,
        bids: [{ price: 0.991, size: 25 }],
        bestBid: 0.991,
    };
    const okRes = await useCase.execute();
    assertEquals(okRes.exitedCount, 1);
    assertEquals(recordedSells[0]?.exitReason, "RESOLVED_WIN");
    assertEquals(recordedSells[0]?.isDryRun, false);
});

Deno.test("BotRunner - démarre MonitorExitsUseCase en continu et annule les ordres Maker GTC sur stop()", async () => {
    const config: RiskConfig = {
        ...DEFAULT_RISK_CONFIG,
        dryRun: true,
        isBotRunning: true,
        takeProfitPercent: 25,
        orderExecutionType: "GTC",
        makerPostOnly: true,
        makerRestTimeoutSeconds: 30,
        maxSignalAgeSeconds: 0,
        maxSpreadPoints: 0,
        minOrderbookLiquidityPercent: 0,
        maxResolutionDays: 0,
    };
    const runtimeConfig: BotRuntimeSecretsConfig = {
        polymarketPrivateKey: "",
        polymarketSignatureType: 1,
        polymarketClobApiUrl: "https://clob.polymarket.com",
        polymarketDataApiUrl: "https://data-api.polymarket.com",
        polymarketRelayerUrl: "https://relayer-v2.polymarket.com",
        polymarketRelayerApiKey: "",
        polymarketBuilderApiKey: "",
        polymarketBuilderSecret: "",
        polymarketBuilderPassphrase: "",
        polygonRpcUrl: "https://polygon-bor-rpc.publicnode.com",
        polygonWsRpcUrl: "",
        ctfExchangeAddress: "0xE111180000d2663C0091e4f400237545B87B996B",
        negRiskExchangeAddress: "0xe2222d279d744050d28e00520010520000310F59",
        autoSetupApprovals: false,
        pollingIntervalMs: 5_000,
        enablePolygonRpcTracker: false,
        debugPolygonRpc: false,
        discordBuyWebhookUrl: "",
        discordSellWebhookUrl: "",
        discordClosedPositionsWebhookUrl: "",
        discordAutoRedeemWebhookUrl: "",
        discordWebhookUrl: "",
    };

    const recordedSells: ExecutedTrade[] = [];
    const cancelledOrders: string[] = [];
    const target = makeTarget();
    const trackerState: { onTrade: OnTradeCallback | null } = { onTrade: null };
    const pos = makePos({
        conditionId: COND_1,
        isDryRun: true,
        avgEntryPrice: 0.5,
        totalShares: 10,
    });
    const openPositions = [pos];

    const apiClient: IApiClientPort = {
        getActiveTargets: () => Promise.resolve([target]),
        getBotConfig: () => Promise.resolve(config),
        getRuntimeConfig: () => Promise.resolve(runtimeConfig),
        getOpenPosition: () => Promise.resolve(null),
        getAllOpenPositions: (isDryRun) => Promise.resolve(isDryRun ? [...openPositions] : []),
        recordTrade: (t) => {
            recordedSells.push(t);
            if (t.side === "SELL" && t.conditionId === pos.conditionId) {
                openPositions.length = 0;
            }
            return Promise.resolve(t);
        },
        sendHeartbeat: () => Promise.resolve(),
        sendShutdown: () => Promise.resolve(),
    };

    const dryExecutor: IExecutorPort = {
        getAvailableBalanceUsdc: () => Promise.resolve(1_000),
        getCurrentBestPrice: () => Promise.resolve(0.65),
        getOrderBookSnapshot: (tokenId) =>
            Promise.resolve(
                tokenId === ASSET_1
                    ? {
                          assetId: ASSET_1,
                          bids: [{ price: 0.65, size: 50 }],
                          asks: [],
                          bestBid: 0.65,
                          bestAsk: null,
                          tickSize: 0.01,
                      }
                    : {
                          assetId: ASSET_2,
                          bids: [{ price: 0.49, size: 50 }],
                          asks: [{ price: 0.5, size: 50 }],
                          bestBid: 0.49,
                          bestAsk: 0.5,
                          tickSize: 0.01,
                      }
            ),
        executeBuy: (trade) =>
            Promise.resolve({
                id: "",
                detectedTradeId: trade.id,
                targetAddress: target.address,
                conditionId: trade.conditionId,
                assetAddress: trade.assetAddress,
                side: "BUY",
                targetPrice: trade.price,
                executedPrice: 0.49,
                slippagePercent: 0,
                shares: 0,
                costUsdc: 0,
                status: "EXECUTING",
                isDryRun: true,
                executedAt: Date.now(),
                pendingMakerOrder: {
                    orderId: "gtc-shutdown-test",
                    tokenId: trade.assetAddress,
                    side: "BUY",
                    limitPrice: 0.49,
                    requestedShares: 10,
                    reservedUsdc: 4.9,
                    targetAddress: target.address,
                    trade,
                    isDryRun: true,
                    makerPostOnly: true,
                    createdAt: Date.now(),
                    timeoutSeconds: 30,
                },
            }),
        executeSell: (p, shares, price, addr, opts) =>
            Promise.resolve({
                id: "botrunner-exit-tp",
                detectedTradeId: `exit_${p.conditionId}`,
                targetAddress: addr,
                conditionId: p.conditionId,
                assetAddress: p.assetAddress,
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
        getMakerOrderStatus: () =>
            Promise.resolve({
                orderId: "gtc-shutdown-test",
                status: "LIVE",
                filledShares: 0,
                limitPrice: 0.49,
                filledUsdc: 0,
            }),
        cancelMakerOrder: (orderId) => {
            cancelledOrders.push(orderId);
            return Promise.resolve();
        },
    };

    const wsClient: ApiWebSocketClientLike = {
        connect: () => {},
        disconnect: () => {},
        onConnect: () => () => {},
        onDisconnect: () => () => {},
        onTargetChange: () => () => {},
        onConfigChange: () => () => {},
        onSystemConfigChange: () => () => {},
        onPositionClosed: () => () => {},
        onCheckResolutionsRequested: () => () => {},
    };

    const tracker: ITrackerPort = {
        start: (_targets, onTrade) => {
            trackerState.onTrade = onTrade;
            return Promise.resolve();
        },
        stop: () => Promise.resolve(),
        updateTargets: () => {},
    };

    const botLogger = new BotLogger({ sendLogsBatch: () => Promise.resolve() });
    const runner = new BotRunner({
        bootstrapConfig: {
            apiInternalUrl: "http://api:3000",
            apiWsUrl: "ws://api:3001",
            botInternalApiKey: "secret-key",
        },
        apiClient,
        wsClient,
        botLogger,
        createDryRunExecutor: () => dryExecutor,
        createLiveExecutor: () => dryExecutor,
        createNotifier: () => makeNoopNotifier(),
        createTracker: () => tracker,
        registerSignalListeners: false,
        reconcileIntervalMs: 60_000,
        exitMonitorIntervalMs: 5,
    });

    await runner.start();

    // Laisse la boucle MonitorExitsUseCase s'exécuter via le timer
    await new Promise((r) => setTimeout(r, 30));
    assertEquals(recordedSells.length, 1);
    assertEquals(recordedSells[0]?.exitReason, "TAKE_PROFIT");

    // Simule un signal BUY GTC en attente puis stop() -> cancelMakerOrder appelé
    if (!trackerState.onTrade) {
        throw new Error("onTrade callback non enregistré par BotRunner");
    }
    await trackerState.onTrade({
        id: "sig-gtc-1",
        targetAddress: target.address,
        marketSlug: "m-gtc",
        marketQuestion: "GTC shutdown test",
        conditionId: "0x2222222222222222222222222222222222222222222222222222222222222222",
        assetAddress: ASSET_2,
        outcomeIndex: 0,
        outcomeLabel: "Yes",
        side: "BUY",
        price: 0.5,
        sizeShares: 20,
        sizeUsdc: 10,
        transactionHash: "0xtxgtc",
        detectedAt: Date.now(),
        source: "POLYMARKET_API",
    });
    await new Promise((r) => setTimeout(r, 30));

    await runner.stop();
    assertEquals(cancelledOrders, ["gtc-shutdown-test"]);
});
