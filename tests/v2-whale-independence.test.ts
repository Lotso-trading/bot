import { assertEquals, assertMatch } from "jsr:@std/assert";
import {
    DEFAULT_RISK_CONFIG,
    DEFAULT_TARGET_NOTIFICATION_CONFIG,
    type DetectedTrade,
    type DiscordWebhookPayload,
    DiscordWebhookPayloadSchema,
    type ExecutedTrade,
    type OpenPosition,
    type RiskConfig,
    type TargetTrader,
} from "@lotso-trading/shared";
import { AutoRedeemUseCase } from "../src/application/use-cases/auto-redeem.use-case.ts";
import { EvaluateTradeUseCase } from "../src/application/use-cases/evaluate-trade.use-case.ts";
import { HandleExitUseCase } from "../src/application/use-cases/handle-exit.use-case.ts";
import { ReplicateTradeUseCase } from "../src/application/use-cases/replicate-trade.use-case.ts";
import { SettlePositionsUseCase } from "../src/application/use-cases/settle-positions.use-case.ts";
import type { IApiClientPort } from "../src/domain/ports/api-client.port.ts";
import type { ExecutionOptions, IExecutorPort } from "../src/domain/ports/executor.port.ts";
import type { INotifierPort } from "../src/domain/ports/notifier.port.ts";
import { ApiBackendClientAdapter } from "../src/infrastructure/adapters/api-backend-client.adapter.ts";
import { DiscordWebhookAdapter } from "../src/infrastructure/adapters/discord-webhook.adapter.ts";
import { HybridTrackerAdapter } from "../src/infrastructure/adapters/hybrid-tracker.adapter.ts";
import { PolymarketApiTrackerAdapter } from "../src/infrastructure/adapters/polymarket-api-tracker.adapter.ts";

const CONDITION_ID = "0xef4a879c31da19e9ec9959c0de93e5bb65c679d6c55e6e958121af0710125739";
const ASSET_ID = "86238856930269158297633894715344370305155758731248529282208377802102469059377";

function makeTarget(overrides: Partial<TargetTrader> = {}): TargetTrader {
    return {
        id: overrides.id ?? "tgt-default",
        address: overrides.address ?? "0x1111111111111111111111111111111111111111",
        alias: overrides.alias ?? "WhaleTest",
        enabled: true,
        weightMultiplier: 1.0,
        stats: {
            totalCopiedTrades: 0,
            totalCopiedVolumeUsdc: 0,
            realizedPnlUsdc: 0,
            winRatePercent: 0,
        },
        createdAt: Date.now() - 10_000,
        updatedAt: Date.now(),
        ...overrides,
    };
}

function makeTrade(overrides: Partial<DetectedTrade> = {}): DetectedTrade {
    return {
        id: overrides.id ?? `det_${Math.random().toString(36).slice(2, 8)}`,
        targetAddress: overrides.targetAddress ?? "0x1111111111111111111111111111111111111111",
        marketSlug: "v2-independence-test",
        marketQuestion: "Will V2 whale rules work?",
        conditionId: CONDITION_ID,
        assetAddress: ASSET_ID,
        outcomeIndex: 0,
        outcomeLabel: "Yes",
        side: "BUY",
        price: 0.4,
        sizeShares: 100,
        sizeUsdc: 40,
        detectedAt: Date.now(),
        source: "POLYMARKET_API",
        ...overrides,
    };
}

function makePosition(overrides: Partial<OpenPosition> = {}): OpenPosition {
    return {
        id: "pos-1",
        conditionId: CONDITION_ID,
        assetAddress: ASSET_ID,
        marketSlug: "v2-independence-test",
        marketQuestion: "Will V2 whale rules work?",
        outcomeLabel: "Yes",
        status: "OPEN",
        totalShares: 100,
        avgEntryPrice: 0.4,
        totalInvestedUsdc: 40,
        currentMarketPrice: 0.5,
        currentMarketValueUsdc: 50,
        unrealizedPnlUsdc: 10,
        unrealizedPnlPercent: 25,
        targetAddress: "0x1111111111111111111111111111111111111111",
        openedAt: Date.now() - 10_000,
        updatedAt: Date.now(),
        ...overrides,
    };
}

Deno.test("EvaluateTradeUseCase - applique maxSlippagePercent et rejectWhenOrderbookUnavailable par baleine", () => {
    const evaluator = new EvaluateTradeUseCase();
    const globalConfig: RiskConfig = {
        ...DEFAULT_RISK_CONFIG,
        maxSlippagePercent: 2.0,
        rejectWhenOrderbookUnavailable: false,
        minPrice: 0.05,
        maxPrice: 0.95,
    };

    const whaleA = makeTarget({ id: "a", alias: "StrictWhale", maxSlippagePercent: 1.0 });
    const whaleB = makeTarget({ id: "b", alias: "LooseWhale", maxSlippagePercent: 5.0 });

    // BUY: 0.40 -> 0.41 = +2.5% slippage (global 2.0%)
    const buyTrade = makeTrade({ side: "BUY", price: 0.4 });
    const evalA = evaluator.evaluate(buyTrade, 0.41, globalConfig, whaleA);
    const evalB = evaluator.evaluate(buyTrade, 0.41, globalConfig, whaleB);

    assertEquals(evalA.isValid, false);
    if (!evalA.isValid) {
        assertMatch(evalA.reason, /SLIPPAGE_EXCESSIF/);
        assertMatch(evalA.reason, /Max: \+1\.00%/);
    }
    assertEquals(evalB.isValid, true);
    if (evalB.isValid) {
        assertEquals(Math.round(evalB.slippagePercent * 100) / 100, 2.5);
    }

    // SELL: 0.50 -> 0.4875 = -2.5% slippage
    const sellTrade = makeTrade({ side: "SELL", price: 0.5 });
    const evalSellA = evaluator.evaluate(sellTrade, 0.4875, globalConfig, whaleA);
    const evalSellB = evaluator.evaluate(sellTrade, 0.4875, globalConfig, whaleB);
    assertEquals(evalSellA.isValid, false);
    if (!evalSellA.isValid) {
        assertMatch(evalSellA.reason, /SLIPPAGE_VENTE_EXCESSIF/);
        assertMatch(evalSellA.reason, /Max: 1\.00%/);
    }
    assertEquals(evalSellB.isValid, true);

    // Orderbook indisponible (null) surchargé par la baleine
    const strictBookWhale = makeTarget({
        id: "c",
        rejectWhenOrderbookUnavailable: true,
    });
    const lenientBookWhale = makeTarget({
        id: "d",
        rejectWhenOrderbookUnavailable: false,
    });

    const resStrict = evaluator.evaluate(buyTrade, null, globalConfig, strictBookWhale);
    assertEquals(resStrict.isValid, false);
    if (!resStrict.isValid) {
        assertMatch(resStrict.reason, /PRIX_CARNET_INDISPONIBLE/);
    }

    const resLenient = evaluator.evaluate(
        buyTrade,
        null,
        { ...globalConfig, rejectWhenOrderbookUnavailable: true },
        lenientBookWhale
    );
    assertEquals(resLenient.isValid, true);
});

Deno.test("ReplicateTradeUseCase - isole dual-executor simulationMode en mode global LIVE et propage maxSlippagePercent par baleine", async () => {
    const liveCalls = { balance: 0, price: 0, buy: 0, sell: 0 };
    const dryCalls = { balance: 0, price: 0, buy: 0, sell: 0 };
    const recordedTrades: ExecutedTrade[] = [];
    const recordedWhaleTrades: Array<{ isDryRun: boolean; botAction: string }> = [];
    const capturedBuySlippages: number[] = [];
    const capturedSellSlippages: number[] = [];
    let currentPosition: OpenPosition | null = null;

    let config: RiskConfig = {
        ...DEFAULT_RISK_CONFIG,
        dryRun: false, // Mode global LIVE
        isBotRunning: true,
        sizingMode: "FIXED_USDC",
        fixedTradeAmountUsdc: 20,
        maxCapPerTradeUsdc: 50,
        maxSlippagePercent: 2.0,
        buyCooldownSeconds: 0,
        simulatedBalanceUsdc: 1000,
        maxAllocatedCapitalUsdc: 100,
        copySellOrders: true,
    };

    const apiClient: IApiClientPort = {
        getActiveTargets: () => Promise.resolve([]),
        getBotConfig: () => Promise.resolve(config),
        getOpenPosition: () => Promise.resolve(currentPosition),
        getAllOpenPositions: () => Promise.resolve([]),
        getMetrics: () =>
            Promise.resolve({
                realizedPnlUsdc: 0,
                dailyRealizedPnlUsdc: 0,
                peakRealizedPnlUsdc: 0,
                initialCapitalUsdc: 150,
            }),
        hasExecutedTrade: () => Promise.resolve(false),
        recordTrade: (t) => {
            recordedTrades.push(t);
            return Promise.resolve(t);
        },
        recordWhaleTrade: (wt) => {
            recordedWhaleTrades.push({ isDryRun: wt.isDryRun, botAction: wt.botAction });
            return Promise.resolve(wt);
        },
        sendHeartbeat: () => Promise.resolve(),
        sendShutdown: () => Promise.resolve(),
    };

    const liveExecutor: IExecutorPort = {
        getAvailableBalanceUsdc: () => {
            liveCalls.balance++;
            return Promise.resolve(200);
        },
        getCurrentBestPrice: () => {
            liveCalls.price++;
            return Promise.resolve(0.41); // +2.5% vs 0.40
        },
        executeBuy: (trade, sizeUsdc, options?: ExecutionOptions) => {
            liveCalls.buy++;
            if (options?.maxSlippagePercent !== undefined) {
                capturedBuySlippages.push(options.maxSlippagePercent);
            }
            return Promise.resolve({
                id: `live_buy_${trade.id}`,
                detectedTradeId: trade.id,
                targetAddress: trade.targetAddress,
                conditionId: trade.conditionId,
                assetAddress: trade.assetAddress,
                side: "BUY",
                targetPrice: trade.price,
                executedPrice: 0.41,
                slippagePercent: 2.5,
                shares: sizeUsdc / 0.41,
                costUsdc: sizeUsdc,
                status: "FILLED",
                isDryRun: false,
                executedAt: Date.now(),
            });
        },
        executeSell: (
            pos,
            sharesToSell,
            marketPrice,
            targetAddress,
            options?: ExecutionOptions
        ) => {
            liveCalls.sell++;
            if (options?.maxSlippagePercent !== undefined) {
                capturedSellSlippages.push(options.maxSlippagePercent);
            }
            return Promise.resolve({
                id: `live_sell_${pos.conditionId}`,
                detectedTradeId: "exit",
                targetAddress,
                conditionId: pos.conditionId,
                assetAddress: pos.assetAddress,
                side: "SELL",
                targetPrice: marketPrice,
                executedPrice: marketPrice,
                slippagePercent: 0,
                shares: sharesToSell,
                costUsdc: sharesToSell * marketPrice,
                status: "FILLED",
                isDryRun: false,
                executedAt: Date.now(),
            });
        },
    };

    const dryRunExecutor: IExecutorPort = {
        getAvailableBalanceUsdc: () => {
            dryCalls.balance++;
            return Promise.resolve(1000);
        },
        getCurrentBestPrice: () => {
            dryCalls.price++;
            return Promise.resolve(0.41); // +2.5% vs 0.40
        },
        executeBuy: (trade, sizeUsdc, options?: ExecutionOptions) => {
            dryCalls.buy++;
            if (options?.maxSlippagePercent !== undefined) {
                capturedBuySlippages.push(options.maxSlippagePercent);
            }
            return Promise.resolve({
                id: `sim_buy_${trade.id}`,
                detectedTradeId: trade.id,
                targetAddress: trade.targetAddress,
                conditionId: trade.conditionId,
                assetAddress: trade.assetAddress,
                side: "BUY",
                targetPrice: trade.price,
                executedPrice: 0.41,
                slippagePercent: 2.5,
                shares: sizeUsdc / 0.41,
                costUsdc: sizeUsdc,
                status: "FILLED",
                isDryRun: true,
                executedAt: Date.now(),
            });
        },
        executeSell: (
            pos,
            sharesToSell,
            marketPrice,
            targetAddress,
            options?: ExecutionOptions
        ) => {
            dryCalls.sell++;
            if (options?.maxSlippagePercent !== undefined) {
                capturedSellSlippages.push(options.maxSlippagePercent);
            }
            return Promise.resolve({
                id: `sim_sell_${pos.conditionId}`,
                detectedTradeId: "exit",
                targetAddress,
                conditionId: pos.conditionId,
                assetAddress: pos.assetAddress,
                side: "SELL",
                targetPrice: marketPrice,
                executedPrice: marketPrice,
                slippagePercent: 0,
                shares: sharesToSell,
                costUsdc: sharesToSell * marketPrice,
                status: "FILLED",
                isDryRun: true,
                executedAt: Date.now(),
            });
        },
    };

    const notifier: INotifierPort = {
        sendBuyAlert: () => Promise.resolve(),
        sendSellAlert: () => Promise.resolve(),
        sendRejectionAlert: () => Promise.resolve(),
        sendErrorAlert: () => Promise.resolve(),
    };

    const useCase = new ReplicateTradeUseCase(apiClient, liveExecutor, notifier, dryRunExecutor);

    const simuWhale = makeTarget({
        id: "simu-whale",
        address: "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        alias: "SimuWhale",
        simulationMode: true,
        maxSlippagePercent: 5.0,
    });

    const liveWhale = makeTarget({
        id: "live-whale",
        address: "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
        alias: "LiveWhale",
        simulationMode: false,
        maxSlippagePercent: 5.0,
    });

    // 1. Baleine simulationMode=true en mode global LIVE -> uniquement dryRunExecutor appelé
    const simuBuy = await useCase.execute(
        makeTrade({ id: "dt-simu-buy", targetAddress: simuWhale.address }),
        simuWhale
    );
    assertEquals(simuBuy?.isDryRun, true);
    assertEquals(dryCalls.buy, 1);
    assertEquals(liveCalls.balance, 0);
    assertEquals(liveCalls.price, 0);
    assertEquals(liveCalls.buy, 0);
    assertEquals(recordedTrades[0]?.isDryRun, true);
    assertEquals(recordedWhaleTrades[0]?.isDryRun, true);
    assertEquals(capturedBuySlippages[0], 5.0);

    currentPosition = makePosition({ targetAddress: simuWhale.address });
    const simuSell = await useCase.execute(
        makeTrade({ id: "dt-simu-sell", side: "SELL", targetAddress: simuWhale.address }),
        simuWhale
    );
    assertEquals(simuSell?.isDryRun, true);
    assertEquals(dryCalls.sell, 1);
    assertEquals(liveCalls.sell, 0);
    assertEquals(recordedTrades[1]?.isDryRun, true);
    assertEquals(capturedSellSlippages[0], 5.0);

    // 2. Baleine simulationMode=false en mode global LIVE -> uniquement liveExecutor appelé
    const liveBuy = await useCase.execute(
        makeTrade({ id: "dt-live-buy", targetAddress: liveWhale.address }),
        liveWhale
    );
    assertEquals(liveBuy?.isDryRun, false);
    assertEquals(liveCalls.buy, 1);
    assertEquals(dryCalls.buy, 1);
    assertEquals(recordedTrades[2]?.isDryRun, false);

    currentPosition = makePosition({ targetAddress: liveWhale.address });
    const liveSell = await useCase.execute(
        makeTrade({ id: "dt-live-sell", side: "SELL", targetAddress: liveWhale.address }),
        liveWhale
    );
    assertEquals(liveSell?.isDryRun, false);
    assertEquals(liveCalls.sell, 1);
    assertEquals(dryCalls.sell, 1);

    // 3. Global dryRun=true force même simulationMode=false sur dryRunExecutor + setExecutors hot-reload
    config = { ...config, dryRun: true };
    let reloadedDryBuys = 0;
    const reloadedDryExecutor: IExecutorPort = {
        ...dryRunExecutor,
        executeBuy: async (t, s, o) => {
            reloadedDryBuys++;
            return await dryRunExecutor.executeBuy(t, s, o);
        },
    };
    useCase.setExecutors(liveExecutor, reloadedDryExecutor);
    const forcedDryBuy = await useCase.execute(
        makeTrade({ id: "dt-forced-dry", targetAddress: liveWhale.address }),
        liveWhale
    );
    assertEquals(forcedDryBuy?.isDryRun, true);
    assertEquals(reloadedDryBuys, 1);
    assertEquals(liveCalls.buy, 1); // inchangé !
});

Deno.test("ReplicateTradeUseCase & HandleExitUseCase - isole le cooldown par baleine/marché et applique sellExitStrategy par baleine", async () => {
    const recordedRejections: string[] = [];
    const executedSells: number[] = [];
    const position = makePosition({ totalShares: 100 });

    const globalConfig: RiskConfig = {
        ...DEFAULT_RISK_CONFIG,
        dryRun: true,
        isBotRunning: true,
        sizingMode: "FIXED_USDC",
        fixedTradeAmountUsdc: 10,
        maxCapPerTradeUsdc: 50,
        buyCooldownSeconds: 60,
        sellExitStrategy: "FULL_EXIT",
        sellExitPercent: 100,
    };

    const apiClient: IApiClientPort = {
        getActiveTargets: () => Promise.resolve([]),
        getBotConfig: () => Promise.resolve(globalConfig),
        getOpenPosition: () => Promise.resolve(position),
        getAllOpenPositions: () => Promise.resolve([]),
        recordTrade: (t) => {
            if (t.status === "REJECTED") {
                recordedRejections.push(t.rejectionReason ?? "");
            }
            return Promise.resolve(t);
        },
        sendHeartbeat: () => Promise.resolve(),
        sendShutdown: () => Promise.resolve(),
    };

    const executor: IExecutorPort = {
        getAvailableBalanceUsdc: () => Promise.resolve(500),
        getCurrentBestPrice: () => Promise.resolve(0.4),
        executeBuy: (trade, sizeUsdc) =>
            Promise.resolve({
                id: `buy_${trade.id}`,
                detectedTradeId: trade.id,
                targetAddress: trade.targetAddress,
                conditionId: trade.conditionId,
                assetAddress: trade.assetAddress,
                side: "BUY",
                targetPrice: trade.price,
                executedPrice: 0.4,
                slippagePercent: 0,
                shares: sizeUsdc / 0.4,
                costUsdc: sizeUsdc,
                status: "FILLED",
                isDryRun: true,
                executedAt: Date.now(),
            }),
        executeSell: (pos, sharesToSell, marketPrice, targetAddress) => {
            executedSells.push(sharesToSell);
            return Promise.resolve({
                id: `sell_${Date.now()}`,
                detectedTradeId: "exit",
                targetAddress,
                conditionId: pos.conditionId,
                assetAddress: pos.assetAddress,
                side: "SELL",
                targetPrice: marketPrice,
                executedPrice: marketPrice,
                slippagePercent: 0,
                shares: sharesToSell,
                costUsdc: sharesToSell * marketPrice,
                status: "FILLED",
                isDryRun: true,
                executedAt: Date.now(),
            });
        },
    };

    const notifier: INotifierPort = {
        sendBuyAlert: () => Promise.resolve(),
        sendSellAlert: () => Promise.resolve(),
        sendRejectionAlert: () => Promise.resolve(),
        sendErrorAlert: () => Promise.resolve(),
    };

    const useCase = new ReplicateTradeUseCase(apiClient, executor, notifier);

    const whaleA = makeTarget({
        id: "cooldown-a",
        address: "0xAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
        alias: "WhaleA",
        buyCooldownSeconds: 300,
    });
    const whaleB = makeTarget({
        id: "cooldown-b",
        address: "0xBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB",
        alias: "WhaleB",
        buyCooldownSeconds: 60,
    });
    const whaleC = makeTarget({
        id: "cooldown-c",
        address: "0xCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC",
        alias: "WhaleC",
        buyCooldownSeconds: 0,
        sellExitStrategy: "FIXED_PERCENT",
        sellExitPercent: 40,
    });

    // 1. Achat de Whale A sur CONDITION_ID
    const buyA1 = await useCase.execute(
        makeTrade({ id: "a-1", targetAddress: whaleA.address }),
        whaleA
    );
    assertEquals(buyA1?.status, "FILLED");

    // 2. Achat de Whale B sur le MÊME marché CONDITION_ID -> PAS bloqué par Whale A !
    const buyB1 = await useCase.execute(
        makeTrade({ id: "b-1", targetAddress: whaleB.address }),
        whaleB
    );
    assertEquals(buyB1?.status, "FILLED");

    // 3. 2e achat de Whale A (adresse en minuscules) -> bloqué avec son cooldown 300s
    const buyA2 = await useCase.execute(
        makeTrade({ id: "a-2", targetAddress: whaleA.address.toLowerCase() }),
        { ...whaleA, address: whaleA.address.toLowerCase() }
    );
    assertEquals(buyA2, null);
    assertMatch(recordedRejections[0] ?? "", /COOLDOWN_ANTI_RAFALE/);
    assertMatch(recordedRejections[0] ?? "", /< 300s/);

    // 4. Whale C (buyCooldownSeconds: 0) achète 2 fois de suite sans blocage
    const buyC1 = await useCase.execute(
        makeTrade({ id: "c-1", targetAddress: whaleC.address }),
        whaleC
    );
    const buyC2 = await useCase.execute(
        makeTrade({ id: "c-2", targetAddress: whaleC.address }),
        whaleC
    );
    assertEquals(buyC1?.status, "FILLED");
    assertEquals(buyC2?.status, "FILLED");

    // 5. HandleExitUseCase + ReplicateTradeUseCase respectent sellExitStrategy / sellExitPercent par baleine
    const exitHandler = new HandleExitUseCase();
    const whaleSell = makeTrade({ side: "SELL", sizeShares: 30 });
    const fixedDecision = exitHandler.decide(whaleSell, position, globalConfig, {
        sellExitStrategy: "FIXED_PERCENT",
        sellExitPercent: 25,
    });
    assertEquals(fixedDecision.shouldExit, true);
    if (fixedDecision.shouldExit) {
        assertEquals(fixedDecision.sharesToSell, 25);
        assertEquals(fixedDecision.isFullExit, false);
    }

    const propDecision = exitHandler.decide(whaleSell, position, globalConfig, {
        sellExitStrategy: "PROPORTIONAL",
    });
    assertEquals(propDecision.shouldExit, true);
    if (propDecision.shouldExit) {
        assertEquals(propDecision.sharesToSell, 30);
        assertEquals(propDecision.isFullExit, false);
    }

    // End-to-end SELL via ReplicateTradeUseCase pour Whale C (FIXED_PERCENT 40% vs global FULL_EXIT)
    await useCase.execute(
        makeTrade({ id: "c-sell", side: "SELL", targetAddress: whaleC.address }),
        whaleC
    );
    assertEquals(executedSells, [40]);
});

Deno.test("ReplicateTradeUseCase & DiscordWebhookAdapter - gère notifications par baleine, webhook dédié et hot-reload updateConfig", async () => {
    const postedRequests: Array<{ url: string; payload: DiscordWebhookPayload }> = [];
    const mockFetcher = (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
        postedRequests.push({
            url: String(input),
            payload: JSON.parse(String(init?.body)) as DiscordWebhookPayload,
        });
        return Promise.resolve(new Response(null, { status: 204 }));
    };

    const adapter = new DiscordWebhookAdapter(
        {
            buyWebhookUrl: "https://discord.com/api/webhooks/global/buy-1",
            sellWebhookUrl: "https://discord.com/api/webhooks/global/sell-1",
            closedPositionsWebhookUrl: "https://discord.com/api/webhooks/global/closed-1",
            autoRedeemWebhookUrl: "https://discord.com/api/webhooks/global/redeem-1",
        },
        mockFetcher as unknown as typeof fetch
    );

    let notifyBuyCalls = 0;
    let notifySellCalls = 0;
    let notifyRejectCalls = 0;
    const capturedOverrides: Array<string | undefined> = [];

    const spyNotifier: INotifierPort = {
        sendBuyAlert: async (t, tgt, webhookUrlOverride) => {
            notifyBuyCalls++;
            capturedOverrides.push(webhookUrlOverride);
            await adapter.sendBuyAlert(t, tgt, webhookUrlOverride);
        },
        sendSellAlert: async (t, tgt, pos, webhookUrlOverride) => {
            notifySellCalls++;
            capturedOverrides.push(webhookUrlOverride);
            await adapter.sendSellAlert(t, tgt, pos, webhookUrlOverride);
        },
        sendRejectionAlert: async (t, tgt, reason, webhookUrlOverride) => {
            notifyRejectCalls++;
            capturedOverrides.push(webhookUrlOverride);
            await adapter.sendRejectionAlert(t, tgt, reason, webhookUrlOverride);
        },
        sendErrorAlert: () => Promise.resolve(),
        updateConfig: (opts) => adapter.updateConfig(opts),
    };

    const position = makePosition();
    const apiClient: IApiClientPort = {
        getActiveTargets: () => Promise.resolve([]),
        getBotConfig: () =>
            Promise.resolve({
                ...DEFAULT_RISK_CONFIG,
                dryRun: true,
                isBotRunning: true,
                sizingMode: "FIXED_USDC",
                fixedTradeAmountUsdc: 10,
                maxCapPerTradeUsdc: 50,
                buyCooldownSeconds: 0,
                minPrice: 0.1,
                maxPrice: 0.9,
            }),
        getOpenPosition: () => Promise.resolve(position),
        getAllOpenPositions: () => Promise.resolve([]),
        recordTrade: (t) => Promise.resolve(t),
        sendHeartbeat: () => Promise.resolve(),
        sendShutdown: () => Promise.resolve(),
    };

    const executor: IExecutorPort = {
        getAvailableBalanceUsdc: () => Promise.resolve(500),
        getCurrentBestPrice: () => Promise.resolve(0.4),
        executeBuy: (trade, sizeUsdc) =>
            Promise.resolve({
                id: `buy_${trade.id}`,
                detectedTradeId: trade.id,
                targetAddress: trade.targetAddress,
                conditionId: trade.conditionId,
                assetAddress: trade.assetAddress,
                side: "BUY",
                targetPrice: trade.price,
                executedPrice: 0.4,
                slippagePercent: 0,
                shares: sizeUsdc / 0.4,
                costUsdc: sizeUsdc,
                status: "FILLED",
                isDryRun: true,
                executedAt: Date.now(),
            }),
        executeSell: (pos, sharesToSell, marketPrice, targetAddress) =>
            Promise.resolve({
                id: `sell_${Date.now()}`,
                detectedTradeId: "exit",
                targetAddress,
                conditionId: pos.conditionId,
                assetAddress: pos.assetAddress,
                side: "SELL",
                targetPrice: marketPrice,
                executedPrice: marketPrice,
                slippagePercent: 0,
                shares: sharesToSell,
                costUsdc: sharesToSell * marketPrice,
                status: "FILLED",
                isDryRun: true,
                executedAt: Date.now(),
            }),
    };

    const useCase = new ReplicateTradeUseCase(apiClient, executor, spyNotifier);

    // 1. Baleine avec discordEnabled: false -> aucun appel notifier
    const mutedWhale = makeTarget({
        id: "muted",
        address: "0x1111111111111111111111111111111111111111",
        notifications: {
            ...DEFAULT_TARGET_NOTIFICATION_CONFIG,
            discordEnabled: false,
            notifyOnBuy: true,
            notifyOnSell: true,
            notifyOnReject: true,
            discordWebhookUrl: "https://discord.com/api/webhooks/whale/should-not-send",
        },
    });
    await useCase.execute(
        makeTrade({ id: "m-buy", targetAddress: mutedWhale.address }),
        mutedWhale
    );
    await useCase.execute(
        makeTrade({ id: "m-sell", side: "SELL", targetAddress: mutedWhale.address }),
        mutedWhale
    );
    await useCase.execute(
        makeTrade({ id: "m-rej", price: 0.99, targetAddress: mutedWhale.address }),
        mutedWhale
    );
    await new Promise((r) => setTimeout(r, 10));
    assertEquals(notifyBuyCalls, 0);
    assertEquals(notifySellCalls, 0);
    assertEquals(notifyRejectCalls, 0);
    assertEquals(postedRequests.length, 0);

    // 2. Baleine avec notifyOnBuy: false -> coupe BUY mais autorise SELL sur webhook global
    const noBuyWhale = makeTarget({
        id: "nobuy",
        address: "0x2222222222222222222222222222222222222222",
        notifications: {
            ...DEFAULT_TARGET_NOTIFICATION_CONFIG,
            discordEnabled: true,
            notifyOnBuy: false,
            notifyOnSell: true,
            notifyOnReject: false,
        },
    });
    await useCase.execute(
        makeTrade({ id: "nb-buy", targetAddress: noBuyWhale.address }),
        noBuyWhale
    );
    await useCase.execute(
        makeTrade({ id: "nb-sell", side: "SELL", targetAddress: noBuyWhale.address }),
        noBuyWhale
    );
    await useCase.execute(
        makeTrade({ id: "nb-rej", price: 0.99, targetAddress: noBuyWhale.address }),
        noBuyWhale
    );
    await new Promise((r) => setTimeout(r, 10));
    assertEquals(notifyBuyCalls, 0);
    assertEquals(notifySellCalls, 1);
    assertEquals(notifyRejectCalls, 0);
    assertEquals(postedRequests[0]?.url, "https://discord.com/api/webhooks/global/closed-1");

    // 3. Baleine avec discordWebhookUrl dédié + notifyOnReject: true -> surcharge toutes les alertes
    const customWebhook = "https://discord.com/api/webhooks/whale/dedicated-vip";
    const customWhale = makeTarget({
        id: "custom",
        address: "0x3333333333333333333333333333333333333333",
        notifications: {
            ...DEFAULT_TARGET_NOTIFICATION_CONFIG,
            discordEnabled: true,
            notifyOnBuy: true,
            notifyOnSell: true,
            notifyOnReject: true,
            discordWebhookUrl: customWebhook,
        },
    });
    await useCase.execute(
        makeTrade({ id: "c-buy", targetAddress: customWhale.address }),
        customWhale
    );
    await useCase.execute(
        makeTrade({ id: "c-sell", side: "SELL", targetAddress: customWhale.address }),
        customWhale
    );
    await useCase.execute(
        makeTrade({ id: "c-rej", price: 0.99, targetAddress: customWhale.address }),
        customWhale
    );
    await new Promise((r) => setTimeout(r, 10));

    assertEquals(notifyBuyCalls, 1);
    assertEquals(notifySellCalls, 2);
    assertEquals(notifyRejectCalls, 1);
    assertEquals(
        postedRequests.slice(1).map((r) => r.url),
        [customWebhook, customWebhook, customWebhook]
    );
    assertEquals(capturedOverrides.slice(-3), [customWebhook, customWebhook, customWebhook]);

    // 4. Hot-reload via updateConfig() sur l'instance DiscordWebhookAdapter existante
    adapter.updateConfig({
        buyWebhookUrl: "https://discord.com/api/webhooks/global/buy-2",
        sellWebhookUrl: "https://discord.com/api/webhooks/global/sell-2",
        autoRedeemWebhookUrl: "https://discord.com/api/webhooks/global/redeem-2",
    });

    const defaultWhale = makeTarget({
        id: "default-whale",
        address: "0x4444444444444444444444444444444444444444",
    });
    await useCase.execute(
        makeTrade({ id: "d-buy", targetAddress: defaultWhale.address }),
        defaultWhale
    );
    await useCase.execute(
        makeTrade({ id: "d-sell", side: "SELL", targetAddress: defaultWhale.address }),
        defaultWhale
    );
    await adapter.sendRedeemAlert(position, "sim_tx_hot_reload", true);
    await new Promise((r) => setTimeout(r, 10));

    assertEquals(
        postedRequests.slice(-3).map((r) => r.url),
        [
            "https://discord.com/api/webhooks/global/buy-2",
            "https://discord.com/api/webhooks/global/sell-2",
            "https://discord.com/api/webhooks/global/redeem-2",
        ]
    );
});

Deno.test("DiscordWebhookAdapter - defense-in-depth, validation embed rejet, custom sans global et reset updateConfig", async () => {
    const postedRequests: Array<{ url: string; payload: DiscordWebhookPayload }> = [];
    const mockFetcher = (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
        postedRequests.push({
            url: String(input),
            payload: JSON.parse(String(init?.body)) as DiscordWebhookPayload,
        });
        return Promise.resolve(new Response(null, { status: 204 }));
    };

    const adapter = new DiscordWebhookAdapter(
        { webhookUrl: "https://discord.com/api/webhooks/global/fallback" },
        mockFetcher as unknown as typeof fetch
    );

    const buyTrade: ExecutedTrade = {
        id: "exec-b1",
        detectedTradeId: "det-b1",
        targetAddress: "0x1111111111111111111111111111111111111111",
        conditionId: CONDITION_ID,
        assetAddress: ASSET_ID,
        marketSlug: "v2-test",
        marketQuestion: "Test?",
        outcomeLabel: "Yes",
        side: "BUY",
        targetPrice: 0.4,
        executedPrice: 0.4,
        slippagePercent: 0,
        shares: 25,
        costUsdc: 10,
        status: "FILLED",
        isDryRun: true,
        executedAt: Date.now(),
    };
    const sellTrade: ExecutedTrade = { ...buyTrade, id: "exec-s1", side: "SELL" };
    const detectedTrade = makeTrade();

    // 1. Defense-in-depth : appel direct avec flags désactivés -> 0 appel réseau
    const mutedDirect = makeTarget({
        notifications: {
            ...DEFAULT_TARGET_NOTIFICATION_CONFIG,
            discordEnabled: false,
            notifyOnBuy: true,
            notifyOnSell: true,
            notifyOnReject: true,
        },
    });
    await adapter.sendBuyAlert(buyTrade, mutedDirect);
    await adapter.sendSellAlert(sellTrade, mutedDirect);
    await adapter.sendRejectionAlert(detectedTrade, mutedDirect, "SLIPPAGE_EXCESSIF");
    assertEquals(postedRequests.length, 0);

    const flagsDisabledDirect = makeTarget({
        notifications: {
            ...DEFAULT_TARGET_NOTIFICATION_CONFIG,
            discordEnabled: true,
            notifyOnBuy: false,
            notifyOnSell: false,
            notifyOnReject: false,
        },
    });
    await adapter.sendBuyAlert(buyTrade, flagsDisabledDirect);
    await adapter.sendSellAlert(sellTrade, flagsDisabledDirect);
    await adapter.sendRejectionAlert(detectedTrade, flagsDisabledDirect, "SLIPPAGE_EXCESSIF");
    assertEquals(postedRequests.length, 0);

    // 2. updateConfig({}) efface les webhooks globaux précédents ; seul un webhook custom baleine peut encore envoyer
    adapter.updateConfig({});
    const defaultWhale = makeTarget();
    await adapter.sendBuyAlert(buyTrade, defaultWhale);
    assertEquals(postedRequests.length, 0);

    const customOnlyWhale = makeTarget({
        notifications: {
            ...DEFAULT_TARGET_NOTIFICATION_CONFIG,
            discordEnabled: true,
            notifyOnBuy: true,
            notifyOnSell: true,
            notifyOnReject: true,
            discordWebhookUrl: "https://discord.com/api/webhooks/whale/only-custom",
        },
    });
    await adapter.sendBuyAlert(buyTrade, customOnlyWhale);
    await adapter.sendRejectionAlert(detectedTrade, customOnlyWhale, "SLIPPAGE_EXCESSIF");
    assertEquals(postedRequests.length, 2);
    assertEquals(postedRequests[0]?.url, "https://discord.com/api/webhooks/whale/only-custom");
    assertEquals(postedRequests[1]?.url, "https://discord.com/api/webhooks/whale/only-custom");
    assertEquals(DiscordWebhookPayloadSchema.safeParse(postedRequests[1]?.payload).success, true);
});

Deno.test("ReplicateTradeUseCase - applique computeBotBudgetBreakdown(dryRun=true) pour une baleine simulationMode=true en LIVE", async () => {
    let liveBalanceCalls = 0;
    let recordedOrderUsdc = 0;

    const apiClient: IApiClientPort = {
        getActiveTargets: () => Promise.resolve([]),
        getBotConfig: () =>
            Promise.resolve({
                ...DEFAULT_RISK_CONFIG,
                dryRun: false, // LIVE global
                isBotRunning: true,
                sizingMode: "PERCENT_BALANCE",
                balancePercentPerTrade: 0.1,
                maxCapPerTradeUsdc: 50,
                minCashReserveUsdc: 5,
                simulatedBalanceUsdc: 150,
                maxAllocatedCapitalUsdc: 250, // En dry-run, plafonné à initialCapital (150) -> 10% = 15$ (au lieu de 25$)
                buyCooldownSeconds: 0,
            }),
        getOpenPosition: () => Promise.resolve(null),
        getAllOpenPositions: () => Promise.resolve([]),
        getMetrics: () =>
            Promise.resolve({
                initialCapitalUsdc: 150,
                realizedPnlUsdc: 0,
                peakRealizedPnlUsdc: 0,
            }),
        recordTrade: (t) => {
            recordedOrderUsdc = t.costUsdc;
            return Promise.resolve(t);
        },
        sendHeartbeat: () => Promise.resolve(),
        sendShutdown: () => Promise.resolve(),
    };

    const liveExecutor: IExecutorPort = {
        getAvailableBalanceUsdc: () => {
            liveBalanceCalls++;
            return Promise.resolve(500);
        },
        getCurrentBestPrice: () => Promise.resolve(0.4),
        executeBuy: () => Promise.reject(new Error("Ne doit pas appeler liveExecutor")),
        executeSell: () => Promise.reject(new Error("Ne doit pas appeler liveExecutor")),
    };

    const dryExecutor: IExecutorPort = {
        getAvailableBalanceUsdc: () => Promise.resolve(250),
        getCurrentBestPrice: () => Promise.resolve(0.4),
        executeBuy: (trade, sizeUsdc) =>
            Promise.resolve({
                id: `sim_${trade.id}`,
                detectedTradeId: trade.id,
                targetAddress: trade.targetAddress,
                conditionId: trade.conditionId,
                assetAddress: trade.assetAddress,
                side: "BUY",
                targetPrice: trade.price,
                executedPrice: 0.4,
                slippagePercent: 0,
                shares: sizeUsdc / 0.4,
                costUsdc: sizeUsdc,
                status: "FILLED",
                isDryRun: true,
                executedAt: Date.now(),
            }),
        executeSell: () => Promise.reject(new Error("non attendu")),
    };

    const notifier: INotifierPort = {
        sendBuyAlert: () => Promise.resolve(),
        sendSellAlert: () => Promise.resolve(),
        sendRejectionAlert: () => Promise.resolve(),
        sendErrorAlert: () => Promise.resolve(),
    };

    const useCase = new ReplicateTradeUseCase(apiClient, liveExecutor, notifier, dryExecutor);
    const simuWhale = makeTarget({ simulationMode: true });
    const executed = await useCase.execute(makeTrade({ id: "dt-budget-simu" }), simuWhale);

    assertEquals(liveBalanceCalls, 0);
    assertEquals(executed?.isDryRun, true);
    // Budget effectif = min(150, 250) = 150 -> 10% = 15 USDC (et non 25 USDC)
    assertEquals(recordedOrderUsdc, 15);
});

Deno.test("ReplicateTradeUseCase - propage isTargetDryRun aux lectures positions et métriques", async () => {
    const getOpenPositionArgs: Array<boolean | undefined> = [];
    const getAllOpenPositionsArgs: Array<boolean | undefined> = [];
    const getMetricsArgs: Array<boolean | undefined> = [];

    const apiClient: IApiClientPort = {
        getActiveTargets: () => Promise.resolve([]),
        getBotConfig: () =>
            Promise.resolve({
                ...DEFAULT_RISK_CONFIG,
                dryRun: false,
                isBotRunning: true,
                sizingMode: "PERCENT_BALANCE",
                balancePercentPerTrade: 0.1,
                maxCapPerTradeUsdc: 50,
                minCashReserveUsdc: 5,
                simulatedBalanceUsdc: 200,
                maxAllocatedCapitalUsdc: 500,
                buyCooldownSeconds: 0,
            }),
        getOpenPosition: (_conditionId, isDryRun) => {
            getOpenPositionArgs.push(isDryRun);
            return Promise.resolve(makePosition({ isDryRun: Boolean(isDryRun) }));
        },
        getAllOpenPositions: (isDryRun) => {
            getAllOpenPositionsArgs.push(isDryRun);
            return Promise.resolve([]);
        },
        getMetrics: (isDryRun) => {
            getMetricsArgs.push(isDryRun);
            return Promise.resolve({
                initialCapitalUsdc: 200,
                realizedPnlUsdc: 0,
                peakRealizedPnlUsdc: 0,
            });
        },
        recordTrade: (t) => Promise.resolve(t),
        sendHeartbeat: () => Promise.resolve(),
        sendShutdown: () => Promise.resolve(),
    };

    const makeExec = (isDryRun: boolean): IExecutorPort => ({
        getAvailableBalanceUsdc: () => Promise.resolve(300),
        getCurrentBestPrice: () => Promise.resolve(0.4),
        executeBuy: (trade, sizeUsdc) =>
            Promise.resolve({
                id: `${isDryRun ? "sim" : "live"}_${trade.id}`,
                detectedTradeId: trade.id,
                targetAddress: trade.targetAddress,
                conditionId: trade.conditionId,
                assetAddress: trade.assetAddress,
                side: "BUY",
                targetPrice: trade.price,
                executedPrice: 0.4,
                slippagePercent: 0,
                shares: sizeUsdc / 0.4,
                costUsdc: sizeUsdc,
                status: "FILLED",
                isDryRun,
                executedAt: Date.now(),
            }),
        executeSell: (pos, sharesToSell, marketPrice, targetAddress) =>
            Promise.resolve({
                id: `${isDryRun ? "sim" : "live"}_sell_${pos.conditionId}`,
                detectedTradeId: "sell-prop",
                targetAddress,
                conditionId: pos.conditionId,
                assetAddress: pos.assetAddress,
                side: "SELL",
                targetPrice: marketPrice,
                executedPrice: marketPrice,
                slippagePercent: 0,
                shares: sharesToSell,
                costUsdc: sharesToSell * marketPrice,
                status: "FILLED",
                isDryRun,
                executedAt: Date.now(),
            }),
    });

    const notifier: INotifierPort = {
        sendBuyAlert: () => Promise.resolve(),
        sendSellAlert: () => Promise.resolve(),
        sendRejectionAlert: () => Promise.resolve(),
        sendErrorAlert: () => Promise.resolve(),
    };

    const useCase = new ReplicateTradeUseCase(apiClient, makeExec(false), notifier, makeExec(true));

    await useCase.execute(
        makeTrade({ id: "prop-simu-buy", side: "BUY" }),
        makeTarget({ simulationMode: true })
    );
    await useCase.execute(
        makeTrade({ id: "prop-simu-sell", side: "SELL" }),
        makeTarget({ simulationMode: true })
    );
    assertEquals(
        getOpenPositionArgs.every((v) => v === true) && getOpenPositionArgs.length > 0,
        true
    );
    assertEquals(
        getAllOpenPositionsArgs.every((v) => v === true) && getAllOpenPositionsArgs.length > 0,
        true
    );
    assertEquals(getMetricsArgs.every((v) => v === true) && getMetricsArgs.length > 0, true);

    getOpenPositionArgs.length = 0;
    getAllOpenPositionsArgs.length = 0;
    getMetricsArgs.length = 0;

    await useCase.execute(
        makeTrade({ id: "prop-live-buy", side: "BUY" }),
        makeTarget({ simulationMode: false })
    );
    await useCase.execute(
        makeTrade({ id: "prop-live-sell", side: "SELL" }),
        makeTarget({ simulationMode: false })
    );
    assertEquals(
        getOpenPositionArgs.every((v) => v === false) && getOpenPositionArgs.length > 0,
        true
    );
    assertEquals(
        getAllOpenPositionsArgs.every((v) => v === false) && getAllOpenPositionsArgs.length > 0,
        true
    );
    assertEquals(getMetricsArgs.every((v) => v === false) && getMetricsArgs.length > 0, true);
});

Deno.test("SettlePositionsUseCase - règle les positions simulées parallèles en LIVE avec isDryRun exact", async () => {
    const LIVE_COND = "0x1111111111111111111111111111111111111111111111111111111111111111";
    const SIMU_COND = "0x2222222222222222222222222222222222222222222222222222222222222222";
    const closeCalls: Array<{ conditionId: string; isDryRun: boolean | undefined }> = [];
    const fetchedModes: Array<boolean | undefined> = [];

    const livePos = makePosition({ id: "pos-live-1", conditionId: LIVE_COND, isDryRun: false });
    const simuPos = makePosition({ id: "pos-simu-1", conditionId: SIMU_COND, isDryRun: true });

    const apiClient: IApiClientPort = {
        getActiveTargets: () => Promise.resolve([makeTarget({ simulationMode: true })]),
        getBotConfig: () => Promise.reject(new Error("getBotConfig non requis")),
        getOpenPosition: () => Promise.resolve(null),
        getAllOpenPositions: (isDryRun) => {
            fetchedModes.push(isDryRun);
            if (isDryRun === true) {
                return Promise.resolve([simuPos]);
            }
            return Promise.resolve([livePos]);
        },
        recordTrade: (t) => Promise.resolve(t),
        closePosition: (conditionId, _payload, isDryRun) => {
            closeCalls.push({ conditionId, isDryRun });
            return Promise.resolve({
                ...(isDryRun ? simuPos : livePos),
                status: "CLOSED",
            });
        },
        sendHeartbeat: () => Promise.resolve(),
        sendShutdown: () => Promise.resolve(),
    };

    const origFetch = globalThis.fetch;
    globalThis.fetch = (() =>
        Promise.resolve(
            new Response(
                JSON.stringify({
                    closed: true,
                    tokens: [{ token_id: ASSET_ID, outcome: "Yes", winner: true }],
                }),
                { status: 200, headers: { "content-type": "application/json" } }
            )
        )) as typeof globalThis.fetch;

    try {
        const settle = new SettlePositionsUseCase(
            apiClient,
            "https://mock-clob.local",
            "https://mock-gamma.local",
            2,
            () => true
        );
        const result = await settle.execute();
        assertEquals(result.settledCount, 2);
        assertEquals(fetchedModes, [undefined, true]);
        assertEquals(
            closeCalls.some((c) => c.conditionId === LIVE_COND && c.isDryRun === false),
            true
        );
        assertEquals(
            closeCalls.some((c) => c.conditionId === SIMU_COND && c.isDryRun === true),
            true
        );
    } finally {
        globalThis.fetch = origFetch;
    }
});

Deno.test("AutoRedeemUseCase - isole strictement l'auto-redeem simulé en mode global LIVE", async () => {
    const LIVE_COND = "0x3333333333333333333333333333333333333333333333333333333333333333";
    const SIMU_COND = "0x4444444444444444444444444444444444444444444444444444444444444444";

    const liveRedeems: string[] = [];
    const dryRedeems: string[] = [];
    const recordedRedeems: Array<{ conditionId: string; txHash: string; isDryRun?: boolean }> = [];
    const openPosQueries: Array<{ conditionId: string; isDryRun?: boolean }> = [];

    const livePos = makePosition({ id: "pos-live-win", conditionId: LIVE_COND, isDryRun: false });
    const simuPos = makePosition({ id: "pos-simu-win", conditionId: SIMU_COND, isDryRun: true });

    const apiClient: IApiClientPort = {
        getActiveTargets: () => Promise.resolve([]),
        getBotConfig: () => Promise.resolve({ ...DEFAULT_RISK_CONFIG, dryRun: false }),
        getOpenPosition: (conditionId, isDryRun) => {
            openPosQueries.push({ conditionId, isDryRun });
            return Promise.resolve(isDryRun ? simuPos : livePos);
        },
        getAllOpenPositions: () => Promise.resolve([]),
        getUnredeemedWinningPositions: (isDryRun) =>
            Promise.resolve(isDryRun === true ? [simuPos] : [livePos]),
        recordPositionRedeemed: (conditionId, txHash, isDryRun) => {
            recordedRedeems.push({ conditionId, txHash, isDryRun });
            return Promise.resolve(isDryRun ? null : livePos);
        },
        recordTrade: (t) => Promise.resolve(t),
        sendHeartbeat: () => Promise.resolve(),
        sendShutdown: () => Promise.resolve(),
    };

    const makeExec = (sink: string[], prefix: string): IExecutorPort => ({
        getAvailableBalanceUsdc: () => Promise.resolve(100),
        getCurrentBestPrice: () => Promise.resolve(0.5),
        executeBuy: () => Promise.reject(new Error("non attendu")),
        executeSell: () => Promise.reject(new Error("non attendu")),
        redeemWinningPosition: (conditionId) => {
            sink.push(conditionId);
            return Promise.resolve(`${prefix}_${conditionId.slice(0, 8)}`);
        },
    });

    const alerts: Array<{ isDryRun?: boolean; conditionId: string }> = [];
    const notifier: INotifierPort = {
        sendBuyAlert: () => Promise.resolve(),
        sendSellAlert: () => Promise.resolve(),
        sendRejectionAlert: () => Promise.resolve(),
        sendRedeemAlert: (pos, _tx, isDryRun) => {
            alerts.push({ conditionId: pos.conditionId, isDryRun });
            return Promise.resolve();
        },
        sendErrorAlert: () => Promise.resolve(),
    };

    // 1. Sans dryRunExecutor explicite en mode LIVE, un événement isDryRun=true ne doit JAMAIS appeler liveExecutor
    const redeemNoDry = new AutoRedeemUseCase(
        apiClient,
        makeExec(liveRedeems, "live"),
        notifier,
        false
    );
    const blockedTx = await redeemNoDry.execute(SIMU_COND, { isDryRun: true });
    assertEquals(blockedTx, null);
    assertEquals(liveRedeems.length, 0);

    // 2. Avec dryRunExecutor dédié, execute(isDryRun=true) et redeemAllPending() séparent strictement LIVE vs SIMU
    const redeemDual = new AutoRedeemUseCase(
        apiClient,
        makeExec(liveRedeems, "live"),
        notifier,
        false,
        undefined,
        makeExec(dryRedeems, "sim")
    );
    const simTx = await redeemDual.execute(SIMU_COND, { isDryRun: true });
    assertEquals(simTx, `sim_${SIMU_COND.slice(0, 8)}`);
    assertEquals(liveRedeems, []);
    assertEquals(dryRedeems, [SIMU_COND]);
    assertEquals(recordedRedeems[0], {
        conditionId: SIMU_COND,
        txHash: `sim_${SIMU_COND.slice(0, 8)}`,
        isDryRun: true,
    });
    assertEquals(openPosQueries[0], { conditionId: SIMU_COND, isDryRun: true });
    assertEquals(alerts[0], { conditionId: SIMU_COND, isDryRun: true });

    // Cooldown SIMU isolé: une même conditionId en LIVE reste éligible et redeemAllPending traite LIVE
    const pendingCount = await redeemDual.redeemAllPending();
    assertEquals(pendingCount, 1);
    assertEquals(liveRedeems, [LIVE_COND]);
    assertEquals(recordedRedeems[1], {
        conditionId: LIVE_COND,
        txHash: `live_${LIVE_COND.slice(0, 8)}`,
        isDryRun: false,
    });
});

Deno.test("ReplicateTradeUseCase & ApiBackendClientAdapter - vérifications inter-baleines et isolation des SELL par baleine/outcome", async () => {
    const ASSET_CLIPPERS = "101010101010101010101010101010";
    const ASSET_HORNETS = "202020202020202020202020202020";
    const SHARED_COND = "0x9999888877776666555544443333222211110000999988887777666655554444";

    const whaleA = makeTarget({
        id: "whale-rn1",
        address: "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        alias: "RN1",
        allowMarketAccumulation: false,
    });
    const whaleB = makeTarget({
        id: "whale-poly",
        address: "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
        alias: "Po1yamory",
        allowMarketAccumulation: false,
    });
    const whaleC = makeTarget({
        id: "whale-c",
        address: "0xcccccccccccccccccccccccccccccccccccccccc",
        alias: "WhaleC",
        allowMarketAccumulation: false,
    });

    const positionsInDb: OpenPosition[] = [
        makePosition({
            id: "pos-rn1-clippers",
            conditionId: SHARED_COND,
            assetAddress: ASSET_CLIPPERS,
            outcomeLabel: "Clippers",
            targetAddress: whaleA.address,
            totalShares: 20,
            avgEntryPrice: 0.5,
            totalInvestedUsdc: 10,
            isDryRun: true,
        }),
    ];

    const origFetch = globalThis.fetch;
    const filledBuys: ExecutedTrade[] = [];
    const filledSells: Array<{ posId: string; asset: string; target: string }> = [];
    const rejections: Array<{ target: string; reason: string }> = [];

    try {
        // Test réel d'ApiBackendClientAdapter.getOpenPosition sur HTTP simulé
        globalThis.fetch = (async () =>
            new Response(JSON.stringify({ success: true, data: positionsInDb }), {
                status: 200,
                headers: { "content-type": "application/json" },
            })) as typeof globalThis.fetch;

        const realClient = new ApiBackendClientAdapter("http://api:3000", "bot-key");
        const config: RiskConfig = {
            ...DEFAULT_RISK_CONFIG,
            dryRun: true,
            isBotRunning: true,
            sizingMode: "FIXED_USDC",
            fixedTradeAmountUsdc: 10,
            maxCapPerTradeUsdc: 10,
            maxExposurePerMarketUsdc: 10,
            allowMarketAccumulation: false,
            buyCooldownSeconds: 0,
            copySellOrders: true,
        };

        const apiClient: IApiClientPort = {
            getActiveTargets: () => Promise.resolve([whaleA, whaleB, whaleC]),
            getBotConfig: () => Promise.resolve(config),
            getAllOpenPositions: () => Promise.resolve([...positionsInDb]),
            getOpenPosition: (conditionId, isDryRun, opts) =>
                realClient.getOpenPosition(conditionId, isDryRun, opts),
            getMetrics: () =>
                Promise.resolve({
                    realizedPnlUsdc: 0,
                    dailyRealizedPnlUsdc: 0,
                    peakRealizedPnlUsdc: 0,
                    availableCashUsdc: 500,
                    initialCapitalUsdc: 500,
                }),
            recordTrade: (t) => {
                if (t.status === "REJECTED") {
                    rejections.push({ target: t.targetAddress, reason: t.rejectionReason ?? "" });
                } else if (t.status === "FILLED" && t.side === "BUY") {
                    filledBuys.push(t);
                    positionsInDb.push(
                        makePosition({
                            id: `pos-${t.id}`,
                            conditionId: t.conditionId,
                            assetAddress: t.assetAddress,
                            outcomeLabel: t.outcomeLabel ?? "Hornets",
                            targetAddress: t.targetAddress,
                            totalShares: t.shares,
                            avgEntryPrice: t.executedPrice,
                            totalInvestedUsdc: t.costUsdc,
                            isDryRun: true,
                        })
                    );
                }
                return Promise.resolve(t);
            },
            sendHeartbeat: () => Promise.resolve(),
            sendShutdown: () => Promise.resolve(),
        };

        const executor: IExecutorPort = {
            getAvailableBalanceUsdc: () => Promise.resolve(500),
            getCurrentBestPrice: () => Promise.resolve(0.5),
            executeBuy: (t, sizeUsdc) =>
                Promise.resolve({
                    id: `buy-${t.id}`,
                    detectedTradeId: t.id,
                    targetAddress: t.targetAddress,
                    conditionId: t.conditionId,
                    assetAddress: t.assetAddress,
                    side: "BUY",
                    targetPrice: t.price,
                    executedPrice: 0.5,
                    slippagePercent: 0,
                    shares: sizeUsdc / 0.5,
                    costUsdc: sizeUsdc,
                    status: "FILLED",
                    isDryRun: true,
                    executedAt: Date.now(),
                }),
            executeSell: (pos, shares, price, targetAddr) => {
                filledSells.push({ posId: pos.id, asset: pos.assetAddress, target: targetAddr });
                return Promise.resolve({
                    id: `sell-${pos.id}`,
                    detectedTradeId: "exit",
                    targetAddress: targetAddr,
                    conditionId: pos.conditionId,
                    assetAddress: pos.assetAddress,
                    side: "SELL",
                    targetPrice: price,
                    executedPrice: price,
                    slippagePercent: 0,
                    shares,
                    costUsdc: shares * price,
                    status: "FILLED",
                    isDryRun: true,
                    executedAt: Date.now(),
                });
            },
        };

        const notifier: INotifierPort = {
            sendBuyAlert: () => Promise.resolve(),
            sendSellAlert: () => Promise.resolve(),
            sendRejectionAlert: () => Promise.resolve(),
            sendErrorAlert: () => Promise.resolve(),
        };

        const useCase = new ReplicateTradeUseCase(apiClient, executor, notifier);

        // 1. Po1yamory achète Hornets sur le même conditionId que RN1 (qui détient déjà Clippers à $10 max!) -> AUTORISÉ
        const polyBuy = await useCase.execute(
            makeTrade({
                id: "poly-hornets",
                targetAddress: whaleB.address,
                conditionId: SHARED_COND,
                assetAddress: ASSET_HORNETS,
                outcomeLabel: "Hornets",
                price: 0.5,
            }),
            whaleB
        );
        assertEquals(polyBuy?.status, "FILLED");
        assertEquals(polyBuy?.costUsdc, 10);

        // 2. RN1 essaie de hedger/flipper sur Hornets alors qu'il détient Clippers -> BLOQUÉ par ACCUMULATION_MARCHE_DESACTIVEE
        const rn1Flip = await useCase.execute(
            makeTrade({
                id: "rn1-flip",
                targetAddress: whaleA.address,
                conditionId: SHARED_COND,
                assetAddress: ASSET_HORNETS,
                outcomeLabel: "Hornets",
                price: 0.5,
            }),
            whaleA
        );
        assertEquals(rn1Flip, null);
        assertMatch(rejections.at(-1)?.reason ?? "", /ACCUMULATION_MARCHE_DESACTIVEE/);

        // 3. WhaleC essaie d'empiler sur Clippers (exact même outcome détenu par RN1) -> BLOQUÉ (évite concentration cash multi-baleines sur un même outcome)
        const whaleCStack = await useCase.execute(
            makeTrade({
                id: "whalec-stack",
                targetAddress: whaleC.address,
                conditionId: SHARED_COND,
                assetAddress: ASSET_CLIPPERS,
                outcomeLabel: "Clippers",
                price: 0.5,
            }),
            whaleC
        );
        assertEquals(whaleCStack, null);
        assertMatch(rejections.at(-1)?.reason ?? "", /ACCUMULATION_MARCHE_DESACTIVEE/);

        // 4. Isolation SELL via ApiBackendClientAdapter.getOpenPosition :
        //    - WhaleC sans position qui vend Clippers ne liquide PAS RN1 !
        const wrongWhaleSell = await useCase.execute(
            makeTrade({
                id: "whalec-sell",
                side: "SELL",
                targetAddress: whaleC.address,
                conditionId: SHARED_COND,
                assetAddress: ASSET_CLIPPERS,
            }),
            whaleC
        );
        assertEquals(wrongWhaleSell, null);
        assertEquals(filledSells.length, 0);

        //    - Po1yamory qui vend Hornets ferme UNIQUEMENT sa position Hornets (pas RN1/Clippers même si Clippers est en tête de liste !)
        const polySell = await useCase.execute(
            makeTrade({
                id: "poly-sell",
                side: "SELL",
                targetAddress: whaleB.address,
                conditionId: SHARED_COND,
                assetAddress: ASSET_HORNETS,
            }),
            whaleB
        );
        assertEquals(polySell?.status, "FILLED");
        assertEquals(filledSells, [
            { posId: "pos-buy-poly-hornets", asset: ASSET_HORNETS, target: whaleB.address },
        ]);
    } finally {
        globalThis.fetch = origFetch;
    }
});

Deno.test("PolymarketApiTrackerAdapter & HybridTrackerAdapter - isole detectedTradeId et déduplication quand deux baleines partagent le même transaction_hash sans id", async () => {
    const origFetch = globalThis.fetch;
    const rn1Addr = "0x2005d16a84ceefa912d4e380cd32e7ff827875ea";
    const f0Addr = "0xf0e9c339e5006231de664d025eee0ec172221a15";
    const sharedTx = "0xddd70a6e8dae9eb9da08cb16629a058757443853449862ae20deede0ca1ca563";
    const sharedCond = "0x56c5f19d62034ac066611d5df04632540c8039a09954ab6568f99a034544dd0c";
    const nowSec = Math.floor(Date.now() / 1000);

    try {
        globalThis.fetch = (async (input: string | URL | Request) => {
            const url = new URL(
                typeof input === "string"
                    ? input
                    : input instanceof URL
                      ? input.toString()
                      : input.url
            );
            const user = url.searchParams.get("user")?.toLowerCase();
            if (user === rn1Addr) {
                return new Response(
                    JSON.stringify({
                        data: [
                            {
                                // Aucun champ `id` comme sur le vrai endpoint Polymarket /v2/activity
                                timestamp: nowSec + 10,
                                type: "TRADE",
                                side: "BUY",
                                price: 0.44,
                                size: 245,
                                usdc_size: 107.8,
                                condition_id: sharedCond,
                                token_id:
                                    "51991181857353131000631792346759342527329856357684984826435122787033046396571",
                                outcome: "Pelicans",
                                outcome_index: 1,
                                title: "Knicks vs. Pelicans",
                                slug: "nba-nyk-nop-2026-12-16",
                                transaction_hash: sharedTx,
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
                            timestamp: nowSec + 10,
                            type: "TRADE",
                            side: "BUY",
                            price: 0.56,
                            size: 16531.64,
                            usdc_size: 9461.39,
                            condition_id: sharedCond,
                            token_id:
                                "42112985145754355448518103762459185770000254829836557067660456370819126968315",
                            outcome: "Knicks",
                            outcome_index: 0,
                            title: "Knicks vs. Pelicans",
                            slug: "nba-nyk-nop-2026-12-16",
                            transaction_hash: sharedTx,
                        },
                        {
                            timestamp: nowSec + 11,
                            type: "TRADE",
                            side: "BUY",
                            price: 0.57,
                            size: 500,
                            usdc_size: 285,
                            condition_id: sharedCond,
                            token_id:
                                "42112985145754355448518103762459185770000254829836557067660456370819126968315",
                            outcome: "Knicks",
                            outcome_index: 0,
                            title: "Knicks vs. Pelicans",
                            slug: "nba-nyk-nop-2026-12-16",
                            transaction_hash: sharedTx,
                        },
                    ],
                }),
                { status: 200, headers: { "content-type": "application/json" } }
            );
        }) as typeof globalThis.fetch;

        const apiTracker = new PolymarketApiTrackerAdapter(
            "https://data-api.polymarket.com",
            60_000
        );
        const hybrid = new HybridTrackerAdapter(apiTracker, null);
        const received: DetectedTrade[] = [];
        let markDone!: () => void;
        const done = new Promise<void>((resolve) => {
            markDone = resolve;
        });

        await hybrid.start(
            [
                makeTarget({ id: "t-rn1", address: rn1Addr, alias: "RN1" }),
                makeTarget({ id: "t-f0", address: f0Addr, alias: "0xF0e9c3" }),
            ],
            async (t) => {
                received.push(t);
                if (received.length === 3) markDone();
            }
        );
        await done;
        await hybrid.stop();

        assertEquals(received.length, 3);
        const uniqueIds = new Set(received.map((t) => t.id));
        assertEquals(
            uniqueIds.size,
            3,
            "Chaque fill/baleine sur un même txHash doit avoir un id distinct"
        );
        for (const t of received) {
            assertEquals(t.id.length <= 200, true);
        }
        assertEquals(
            received.some(
                (t) => t.targetAddress.toLowerCase() === rn1Addr && t.outcomeLabel === "Pelicans"
            ),
            true
        );
        assertEquals(
            received.filter(
                (t) => t.targetAddress.toLowerCase() === f0Addr && t.outcomeLabel === "Knicks"
            ).length,
            2
        );
    } finally {
        globalThis.fetch = origFetch;
    }
});

Deno.test("ReplicateTradeUseCase & ApiBackendClientAdapter - hasExecutedTrade isole par baleine/asset sur un même transactionHash en mode LIVE", async () => {
    const origFetch = globalThis.fetch;
    const whaleA = makeTarget({
        id: "live-rn1",
        address: "0x2005d16a84ceefa912d4e380cd32e7ff827875ea",
        alias: "RN1",
        simulationMode: false,
    });
    const whaleB = makeTarget({
        id: "live-f0",
        address: "0xf0e9c339e5006231de664d025eee0ec172221a15",
        alias: "0xF0e9c3",
        simulationMode: false,
    });

    const ASSET_PELICANS =
        "51991181857353131000631792346759342527329856357684984826435122787033046396571";
    const ASSET_KNICKS =
        "42112985145754355448518103762459185770000254829836557067660456370819126968315";
    const SHARED_TX = "0xddd70a6e8dae9eb9da08cb16629a058757443853449862ae20deede0ca1ca563";

    const dbTrades: ExecutedTrade[] = [];
    let buyExecutions = 0;

    try {
        globalThis.fetch = (async (input: string | URL | Request) => {
            const url = new URL(
                typeof input === "string"
                    ? input
                    : input instanceof URL
                      ? input.toString()
                      : input.url
            );
            if (url.pathname === "/api/trades/exists") {
                const detId = url.searchParams.get("detectedTradeId");
                const txHash = url.searchParams.get("transactionHash");
                const targetAddress = url.searchParams.get("targetAddress")?.toLowerCase();
                const assetAddress = url.searchParams.get("assetAddress")?.toLowerCase();
                const exists = dbTrades.some((t) => {
                    if (t.isDryRun !== false || t.status !== "FILLED") return false;
                    if (targetAddress && t.targetAddress.toLowerCase() !== targetAddress) {
                        return false;
                    }
                    const matchesDet = Boolean(detId && t.detectedTradeId === detId);
                    const matchesTx = Boolean(
                        txHash &&
                            t.transactionHash === txHash &&
                            (!assetAddress ||
                                (t.assetAddress?.toLowerCase() ?? "") === assetAddress)
                    );
                    return matchesDet || matchesTx;
                });
                return new Response(JSON.stringify({ success: true, data: { exists } }), {
                    status: 200,
                    headers: { "content-type": "application/json" },
                });
            }
            return new Response(JSON.stringify({ success: true, data: [] }), {
                status: 200,
                headers: { "content-type": "application/json" },
            });
        }) as typeof globalThis.fetch;

        const realClient = new ApiBackendClientAdapter("http://api:3000", "bot-key");
        const config: RiskConfig = {
            ...DEFAULT_RISK_CONFIG,
            dryRun: false,
            isBotRunning: true,
            sizingMode: "FIXED_USDC",
            fixedTradeAmountUsdc: 8,
            maxCapPerTradeUsdc: 10,
            allowMarketAccumulation: false,
            buyCooldownSeconds: 0,
        };

        const apiClient: IApiClientPort = {
            getActiveTargets: () => Promise.resolve([whaleA, whaleB]),
            getBotConfig: () => Promise.resolve(config),
            getOpenPosition: () => Promise.resolve(null),
            getAllOpenPositions: () => Promise.resolve([]),
            getMetrics: () =>
                Promise.resolve({
                    realizedPnlUsdc: 0,
                    dailyRealizedPnlUsdc: 0,
                    peakRealizedPnlUsdc: 0,
                    availableCashUsdc: 200,
                    initialCapitalUsdc: 200,
                }),
            hasExecutedTrade: (detectedTradeId, transactionHash, options) =>
                realClient.hasExecutedTrade(detectedTradeId, transactionHash, options),
            recordTrade: (t) => {
                dbTrades.push(t);
                return Promise.resolve(t);
            },
            sendHeartbeat: () => Promise.resolve(),
            sendShutdown: () => Promise.resolve(),
        };

        const liveExecutor: IExecutorPort = {
            getAvailableBalanceUsdc: () => Promise.resolve(200),
            getCurrentBestPrice: (tokenId) =>
                Promise.resolve(tokenId === ASSET_PELICANS ? 0.44 : 0.56),
            executeBuy: (t, sizeUsdc) => {
                buyExecutions++;
                return Promise.resolve({
                    id: `live_buy_${buyExecutions}`,
                    detectedTradeId: t.id,
                    targetAddress: t.targetAddress,
                    conditionId: t.conditionId,
                    assetAddress: t.assetAddress,
                    side: "BUY",
                    targetPrice: t.price,
                    executedPrice: 0.5,
                    slippagePercent: 0,
                    shares: sizeUsdc / 0.5,
                    costUsdc: sizeUsdc,
                    transactionHash: SHARED_TX,
                    status: "FILLED",
                    isDryRun: false,
                    executedAt: Date.now(),
                });
            },
            executeSell: () => Promise.reject(new Error("unused")),
        };

        const notifier: INotifierPort = {
            sendBuyAlert: () => Promise.resolve(),
            sendSellAlert: () => Promise.resolve(),
            sendRejectionAlert: () => Promise.resolve(),
            sendErrorAlert: () => Promise.resolve(),
        };

        const useCase = new ReplicateTradeUseCase(apiClient, liveExecutor, notifier);

        const tradeA = makeTrade({
            id: `det_${SHARED_TX}_a`,
            targetAddress: whaleA.address,
            assetAddress: ASSET_PELICANS,
            outcomeLabel: "Pelicans",
            price: 0.44,
            transactionHash: SHARED_TX,
        });
        const tradeB = makeTrade({
            id: `det_${SHARED_TX}_b`,
            targetAddress: whaleB.address,
            assetAddress: ASSET_KNICKS,
            outcomeLabel: "Knicks",
            price: 0.56,
            transactionHash: SHARED_TX,
        });

        const execA = await useCase.execute(tradeA, whaleA);
        assertEquals(execA?.status, "FILLED");
        assertEquals(buyExecutions, 1);

        // Sans propagation targetAddress/assetAddress dans hasExecutedTrade, WhaleB serait bloqué à tort par SHARED_TX
        const execB = await useCase.execute(tradeB, whaleB);
        assertEquals(execB?.status, "FILLED");
        assertEquals(buyExecutions, 2);

        // Même baleine rejouant le même trade -> bloqué par hasExecutedTrade
        const dupA = await useCase.execute(tradeA, whaleA);
        assertEquals(dupA, null);
        assertEquals(buyExecutions, 2);
    } finally {
        globalThis.fetch = origFetch;
    }
});
