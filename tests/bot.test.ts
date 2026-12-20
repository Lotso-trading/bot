import { assertEquals, assertMatch, assertRejects } from "jsr:@std/assert";
import {
    DEFAULT_RISK_CONFIG,
    type DetectedTrade,
    type ExecutedTrade,
    type OpenPosition,
    type RiskConfig,
    type TargetTrader,
} from "@lotso-trading/shared";
import { OrderPostStatus, OrderSide, OrderType } from "@polymarket/client";
import { CalculatePositionSizeUseCase } from "../src/application/use-cases/calculate-size.use-case.ts";
import { EvaluateTradeUseCase } from "../src/application/use-cases/evaluate-trade.use-case.ts";
import { HandleExitUseCase } from "../src/application/use-cases/handle-exit.use-case.ts";
import { ReplicateTradeUseCase } from "../src/application/use-cases/replicate-trade.use-case.ts";
import type { IApiClientPort } from "../src/domain/ports/api-client.port.ts";
import type { ExecutionOptions, IExecutorPort } from "../src/domain/ports/executor.port.ts";
import type { INotifierPort } from "../src/domain/ports/notifier.port.ts";
import { ApiBackendClientAdapter } from "../src/infrastructure/adapters/api-backend-client.adapter.ts";
import { ApiWebSocketClientAdapter } from "../src/infrastructure/adapters/api-websocket-client.adapter.ts";
import { DryRunExecutorAdapter } from "../src/infrastructure/adapters/dry-run-executor.adapter.ts";
import { PolymarketApiTrackerAdapter } from "../src/infrastructure/adapters/polymarket-api-tracker.adapter.ts";
import { PolymarketClobAdapter } from "../src/infrastructure/adapters/polymarket-clob.adapter.ts";
import { Deduplicator } from "../src/infrastructure/deduplication/deduplicator.ts";

Deno.test("CalculatePositionSizeUseCase - calcule le pourcentage exact du solde", () => {
    const sizer = new CalculatePositionSizeUseCase();

    // 1 000 $ de solde, 3% par trade, plafond 50 $ -> 30.00 $
    const size1 = sizer.calculate(1000.0, 0.03, 50.0);
    assertEquals(size1, 30.0);

    // 10 000 $ de solde, 3% = 300 $, mais plafonné à 50 $ -> 50.00 $
    const size2 = sizer.calculate(10000.0, 0.03, 50.0);
    assertEquals(size2, 50.0);

    // Solde nul -> 0
    const size3 = sizer.calculate(0, 0.03, 50.0);
    assertEquals(size3, 0);

    // Montant inférieur au minimum de 1 $ -> 0
    const size4 = sizer.calculate(10.0, 0.03, 50.0); // 0.30 $ < 1.0 $
    assertEquals(size4, 0);

    // Multiplicateur de baleine (poids 1.5x)
    const size5 = sizer.calculate(1000.0, 0.03, 100.0, 1.5); // 30 * 1.5 = 45 $
    assertEquals(size5, 45.0);

    // Plancher dynamique pour capital de 50 USDC :
    // Avec 50 $ et 8%, 50 * 0.08 = 4.00 $
    const size6 = sizer.calculate(50.0, 0.08, 50.0, 1.0, undefined, 2.0);
    assertEquals(size6, 4.0);

    // Avec solde diminué à 15 $ et 8% (1.20 $ < plancher 2.00 $), le plancher à 2.00 $ s'applique
    const size7 = sizer.calculate(15.0, 0.08, 50.0, 1.0, undefined, 2.0);
    assertEquals(size7, 2.0);

    // Avec solde très bas (0.80 $ < 1.00 $ Polymarket min) -> rejet
    const size8 = sizer.calculate(0.8, 0.08, 50.0, 1.0, undefined, 2.0);
    assertEquals(size8, 0);

    // Multiplicateur de baleine élevé : ne doit jamais dépasser le solde utilisable
    const size9 = sizer.calculate(10.0, 0.15, 50.0, 10.0, undefined, 2.0);
    assertEquals(size9, 10.0);
});

Deno.test("EvaluateTradeUseCase - valide le slippage et les bornes de cote", () => {
    const evaluator = new EvaluateTradeUseCase();
    const config: RiskConfig = {
        ...DEFAULT_RISK_CONFIG,
        balancePercentPerTrade: 0.03,
        maxSlippagePercent: 2.0, // 2%
        maxCapPerTradeUsdc: 50.0,
        maxExposurePerMarketUsdc: 150.0,
        maxExposurePerTargetUsdc: 300.0,
        minCashReserveUsdc: 5.0,
        minPrice: 0.05,
        maxPrice: 0.9,
        copySellOrders: true,
        dryRun: true,
        simulatedBalanceUsdc: 1000.0,
        maxAllocatedCapitalUsdc: 0,
        profitReinvestmentPercent: 50.0,
        isBotRunning: true,
        isBotOnline: true,
    };

    const baseTrade: DetectedTrade = {
        id: "trade-1",
        targetAddress: "0x4bfb41d5b3570defd03c39a9a4d8de6bd8b8982e",
        marketSlug: "election",
        marketQuestion: "Will Trump Win?",
        conditionId: "cond-1",
        assetAddress: "0x4bfb41d5b3570defd03c39a9a4d8de6bd8b8982e",
        outcomeIndex: 0,
        outcomeLabel: "Yes",
        side: "BUY",
        price: 0.5,
        sizeShares: 100,
        sizeUsdc: 50,
        detectedAt: Date.now(),
        source: "POLYMARKET_API",
    };

    // Cas nominal : ask à 0.505 (slippage +1% <= 2%) -> Valide
    const eval1 = evaluator.evaluate(baseTrade, 0.505, config);
    assertEquals(eval1.isValid, true);

    // Slippage excessif : ask à 0.53 (+6% > 2%) -> Rejeté
    const eval2 = evaluator.evaluate(baseTrade, 0.53, config);
    assertEquals(eval2.isValid, false);

    // Cote trop basse (< 0.05) -> Rejeté
    const lowPriceTrade = { ...baseTrade, price: 0.02 };
    const eval3 = evaluator.evaluate(lowPriceTrade, 0.02, config);
    assertEquals(eval3.isValid, false);

    // Cote trop haute (> 0.90) -> Rejeté
    const highPriceTrade = { ...baseTrade, price: 0.95 };
    const eval4 = evaluator.evaluate(highPriceTrade, 0.95, config);
    assertEquals(eval4.isValid, false);

    // ConditionId invalide (adresse Ethereum de contrat, ex: 0xE111...) -> Rejeté
    const contractAddrTrade = {
        ...baseTrade,
        conditionId: "0xE111180000d2663C0091e4f400237545B87B996B",
    };
    const eval5 = evaluator.evaluate(contractAddrTrade, 0.505, config);
    assertEquals(eval5.isValid, false);
    if (!eval5.isValid) {
        assertEquals(eval5.reason.includes("CONDITION_ID_INVALIDE"), true);
    }

    // ConditionId invalide ("0x" ou vide) -> Rejeté
    const emptyConditionTrade = { ...baseTrade, conditionId: "0x" };
    const eval6 = evaluator.evaluate(emptyConditionTrade, 0.505, config);
    assertEquals(eval6.isValid, false);
});

Deno.test("HandleExitUseCase - gère les sorties partielles et totales (ALL)", () => {
    const exitHandler = new HandleExitUseCase();

    const mockPosition: OpenPosition = {
        id: "pos-1",
        conditionId: "cond-1",
        assetAddress: "0x4bfb41d5b3570defd03c39a9a4d8de6bd8b8982e",
        marketSlug: "election",
        marketQuestion: "Will Trump Win?",
        outcomeLabel: "Yes",
        status: "OPEN",
        totalShares: 100,
        avgEntryPrice: 0.5,
        totalInvestedUsdc: 50,
        currentMarketPrice: 0.6,
        currentMarketValueUsdc: 60,
        unrealizedPnlUsdc: 10,
        unrealizedPnlPercent: 20,
        targetAddress: "0x4bfb41d5b3570defd03c39a9a4d8de6bd8b8982e",
        openedAt: Date.now() - 10000,
        updatedAt: Date.now() - 1000,
    };

    const whaleTrade: DetectedTrade = {
        id: "whale-sell-1",
        targetAddress: "0x4bfb41d5b3570defd03c39a9a4d8de6bd8b8982e",
        marketSlug: "election",
        marketQuestion: "Will Trump Win?",
        conditionId: "cond-1",
        assetAddress: "0x4bfb41d5b3570defd03c39a9a4d8de6bd8b8982e",
        outcomeIndex: 0,
        outcomeLabel: "Yes",
        side: "SELL",
        price: 0.6,
        sizeShares: 100, // La baleine vend la totalité de ce qu'on détient
        sizeUsdc: 60,
        detectedAt: Date.now(),
        source: "POLYMARKET_API",
    };

    // Sortie totale (100% liquidé)
    const exit1 = exitHandler.decide(whaleTrade, mockPosition);
    assertEquals(exit1.shouldExit, true);
    if (exit1.shouldExit) {
        assertEquals(exit1.sharesToSell, 100);
        assertEquals(exit1.isFullExit, true);
    }

    // Aucune position détenue
    const exit2 = exitHandler.decide(whaleTrade, null);
    assertEquals(exit2.shouldExit, false);
});

Deno.test("Deduplicator - ignore les doublons et respecte la limite de taille", () => {
    const dedup = new Deduplicator(3);

    assertEquals(dedup.isDuplicate("hash-1"), false);
    dedup.markProcessed("hash-1");
    assertEquals(dedup.isDuplicate("hash-1"), true);

    dedup.markProcessed("hash-2");
    dedup.markProcessed("hash-3");
    dedup.markProcessed("hash-4"); // Éjecte hash-1

    assertEquals(dedup.isDuplicate("hash-1"), false);
    assertEquals(dedup.isDuplicate("hash-4"), true);
});

Deno.test("ReplicateTradeUseCase - bloque strictement les achats si le portefeuille est vide", async () => {
    const { ReplicateTradeUseCase } = await import(
        "../src/application/use-cases/replicate-trade.use-case.ts"
    );

    let recordedTrade: ExecutedTrade | null = null;
    const mockApiClient = {
        getActiveTargets: async () => [],
        getBotConfig: async () => ({
            ...DEFAULT_RISK_CONFIG,
            balancePercentPerTrade: 0.03,
            maxSlippagePercent: 2.0,
            maxCapPerTradeUsdc: 50.0,
            maxExposurePerMarketUsdc: 150.0,
            maxExposurePerTargetUsdc: 300.0,
            minCashReserveUsdc: 5.0,
            minPrice: 0.05,
            maxPrice: 0.9,
            copySellOrders: true,
            dryRun: true,
            maxAllocatedCapitalUsdc: 0,
            profitReinvestmentPercent: 50.0,
            isBotRunning: true,
            isBotOnline: true,
        }),
        getOpenPosition: async () => null,
        getAllOpenPositions: async () => [],
        recordTrade: async (t: ExecutedTrade) => {
            recordedTrade = t;
            return t;
        },
        sendHeartbeat: async () => {},
        sendShutdown: async () => {},
    };

    const mockExecutor = {
        getAvailableBalanceUsdc: async () => 2.5, // Moins que la réserve min (5.0 USDC)
        getCurrentBestPrice: async () => 0.5,
        executeBuy: async () => {
            throw new Error("Ne devrait pas être appelé");
        },
        executeSell: async () => {
            throw new Error("Ne devrait pas être appelé");
        },
    };

    const mockNotifier = {
        sendBuyAlert: async () => {},
        sendSellAlert: async () => {},
        sendRejectionAlert: async () => {},
        sendErrorAlert: async () => {},
    };

    const useCase = new ReplicateTradeUseCase(
        mockApiClient as unknown as IApiClientPort,
        mockExecutor as unknown as IExecutorPort,
        mockNotifier as unknown as INotifierPort
    );
    const target: TargetTrader = {
        id: "target-1",
        address: "0x4bfb41d5b3570defd03c39a9a4d8de6bd8b8982e",
        alias: "Baleine1",
        weightMultiplier: 1.0,
        maxUsdcPerTrade: 50,
        enabled: true,
        stats: {
            totalCopiedTrades: 0,
            totalCopiedVolumeUsdc: 0,
            realizedPnlUsdc: 0,
            winRatePercent: 75,
        },
        createdAt: Date.now(),
        updatedAt: Date.now(),
    };

    const buyTrade: DetectedTrade = {
        id: "dt-1",
        targetAddress: "0x4bfb41d5b3570defd03c39a9a4d8de6bd8b8982e",
        marketSlug: "test",
        marketQuestion: "Question?",
        conditionId: "cond-1",
        assetAddress: "0x4bfb41d5b3570defd03c39a9a4d8de6bd8b8982e",
        outcomeIndex: 0,
        outcomeLabel: "Yes",
        side: "BUY",
        price: 0.5,
        sizeShares: 100,
        sizeUsdc: 50,
        detectedAt: Date.now(),
        source: "POLYMARKET_API",
    };

    const result = await useCase.execute(buyTrade, target);
    assertEquals(result, null);
    const trade = recordedTrade as ExecutedTrade | null;
    assertEquals(trade !== null, true);
    assertEquals(trade?.status, "REJECTED");
    assertEquals(trade?.rejectionReason?.includes("SOLDE_INSUFFISANT"), true);
});

Deno.test("ReplicateTradeUseCase - calcule le capital effectif et le réinvestissement des bénéfices", async () => {
    const mockApiClient = {
        getMetrics: async () => ({
            realizedPnlUsdc: 50.0, // 50 $ de gains réalisés
            availableCashUsdc: 550.0,
            initialCapitalUsdc: 100.0,
        }),
    };

    const useCase = new ReplicateTradeUseCase(
        mockApiClient as unknown as IApiClientPort,
        {} as unknown as IExecutorPort,
        {} as unknown as INotifierPort
    );

    const baseConfig: RiskConfig = {
        ...DEFAULT_RISK_CONFIG,
        balancePercentPerTrade: 0.03,
        maxSlippagePercent: 2.0,
        maxCapPerTradeUsdc: 50.0,
        maxExposurePerMarketUsdc: 150.0,
        maxExposurePerTargetUsdc: 300.0,
        minCashReserveUsdc: 5.0,
        minPrice: 0.05,
        maxPrice: 0.9,
        copySellOrders: true,
        dryRun: true,
        simulatedBalanceUsdc: 1000.0,
        maxAllocatedCapitalUsdc: 100.0, // 100 $ de base alloués
        profitReinvestmentPercent: 50.0, // 50% des bénéfices réinvestis
        isBotRunning: true,
        isBotOnline: true,
    };

    // Scénario 1 : 500 $ sur le portefeuille, 100 $ alloués, 50 $ de gains à 50% -> 125 $ utilisables
    const res50 = await useCase.calculateEffectiveBalance(550.0, baseConfig, []);
    assertEquals(res50.maxBotBudget, 125.0); // 100 $ + (50 * 50%) = 125 $
    assertEquals(res50.effectiveBalance, 125.0);

    // Scénario 2 : 0% de réinvestissement -> les 50 $ de gains sont sanctuarisés, le bot n'a que 100 $
    const config0Percent: RiskConfig = {
        ...baseConfig,
        profitReinvestmentPercent: 0.0,
    };
    const res0 = await useCase.calculateEffectiveBalance(550.0, config0Percent, []);
    assertEquals(res0.maxBotBudget, 100.0); // 100 $ + 0 $
    assertEquals(res0.effectiveBalance, 100.0);

    // Scénario 3 : 100% de réinvestissement -> 100 $ + 50 $ = 150 $
    const config100Percent: RiskConfig = {
        ...baseConfig,
        profitReinvestmentPercent: 100.0,
    };
    const res100 = await useCase.calculateEffectiveBalance(550.0, config100Percent, []);
    assertEquals(res100.maxBotBudget, 150.0);
    assertEquals(res100.effectiveBalance, 150.0);

    // Scénario 3b : maxAllocatedCapitalUsdc = 0 avec 50% de réinvestissement -> prend initialCapitalUsdc (100 $) en base
    const configZeroAllocated: RiskConfig = {
        ...baseConfig,
        maxAllocatedCapitalUsdc: 0,
        profitReinvestmentPercent: 50.0,
    };
    const resZeroAllocated = await useCase.calculateEffectiveBalance(
        550.0,
        configZeroAllocated,
        []
    );
    assertEquals(resZeroAllocated.maxBotBudget, 125.0); // 100 $ initial + (50 * 50%) = 125 $
    assertEquals(resZeroAllocated.effectiveBalance, 125.0);

    // Scénario 4 : Déjà 122 $ investis sur un budget de 125 $ -> reste 3 $ <= réserve (5 $)
    const positions = [
        {
            id: "pos-1",
            conditionId: "c-1",
            targetAddress: "0x123",
            outcomeLabel: "Yes",
            marketQuestion: "Test",
            totalShares: 200,
            totalInvestedUsdc: 122.0,
            avgEntryPrice: 0.61,
            currentPrice: 0.65,
            currentValueUsdc: 130.0,
            unrealizedPnlUsdc: 8.0,
            openedAt: Date.now(),
            updatedAt: Date.now(),
        },
    ];
    const resInvested = await useCase.calculateEffectiveBalance(
        550.0,
        baseConfig,
        positions as unknown as OpenPosition[]
    );
    assertEquals(resInvested.botRemainingCash, 3.0);
    assertEquals(resInvested.effectiveBalance, 3.0);
    assertEquals(resInvested.isAllocatedLimitHit, true);
});

Deno.test("PolymarketClobAdapter - résout le Token ID ERC1155 plutôt que le conditionId", () => {
    const adapter = new PolymarketClobAdapter(
        "https://clob.polymarket.com",
        "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80"
    );

    // Cas 1 : assetAddress est un grand token ID décimal (77 chiffres)
    const tokenDecimal =
        "4764842916462157287738418815193165769775706842468360015637456523413749678364";
    const resolved = adapter.resolveTokenId({
        conditionId: "0xb62f71aef4c9972ddb75ec977b48156e1cc72e30f0e36b0f12c14de7fd94c777",
        assetAddress: tokenDecimal,
    });
    assertEquals(resolved, tokenDecimal);

    // Cas 2 : assetAddress est vide -> fallback sur conditionId
    const fallback = adapter.resolveTokenId({
        conditionId: "0xb62f71aef4c9972ddb75ec977b48156e1cc72e30f0e36b0f12c14de7fd94c777",
    });
    assertEquals(fallback, "0xb62f71aef4c9972ddb75ec977b48156e1cc72e30f0e36b0f12c14de7fd94c777");

    // Cas 3 : assetAddress est une adresse de contrat (40 hex chars) -> non valide comme token ID, fallback
    const contractAddrFallback = adapter.resolveTokenId({
        conditionId: "0xb62f71aef4c9972ddb75ec977b48156e1cc72e30f0e36b0f12c14de7fd94c777",
        assetAddress: "0x4bfb41d5b3570defd03c39a9a4d8de6bd8b8982e",
    });
    assertEquals(
        contractAddrFallback,
        "0xb62f71aef4c9972ddb75ec977b48156e1cc72e30f0e36b0f12c14de7fd94c777"
    );
});

Deno.test("DryRunExecutorAdapter - synchronise le solde avec le callback dynamique", async () => {
    let mockLiveBalance = 1250.0;
    const adapter = new DryRunExecutorAdapter(
        "https://clob.polymarket.com",
        1000.0,
        undefined,
        async () => mockLiveBalance
    );

    const bal1 = await adapter.getAvailableBalanceUsdc();
    assertEquals(bal1, 1250.0);

    // Simulation d'un dépôt virtuel de 500 $
    mockLiveBalance = 1750.0;
    const bal2 = await adapter.getAvailableBalanceUsdc();
    assertEquals(bal2, 1750.0);
});

Deno.test("PolymarketApiTrackerAdapter - isole le curseur par cible et conserve tous les trades d'un même tick", async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const addrA = "0x1111111111111111111111111111111111111111";
    const addrB = "0x2222222222222222222222222222222222222222";

    const makeTarget = (id: string, address: string): TargetTrader => ({
        id,
        address,
        alias: id,
        weightMultiplier: 1,
        maxUsdcPerTrade: 50,
        enabled: true,
        stats: {
            totalCopiedTrades: 0,
            totalCopiedVolumeUsdc: 0,
            realizedPnlUsdc: 0,
            winRatePercent: 0,
        },
        createdAt: Date.now(),
        updatedAt: Date.now(),
    });

    const origFetch = globalThis.fetch;
    try {
        globalThis.fetch = (async (input: string | URL | Request) => {
            const rawUrl =
                typeof input === "string"
                    ? input
                    : input instanceof URL
                      ? input.toString()
                      : input.url;
            const user = new URL(rawUrl).searchParams.get("user");
            if (user === addrA) {
                // Retournés du plus récent au plus ancien : 2 trades dans le même tick
                return new Response(
                    JSON.stringify({
                        data: [
                            {
                                id: "a-new",
                                timestamp: nowSec + 20,
                                side: "BUY",
                                price: 0.5,
                                size: 10,
                                condition_id: "0xcondA2",
                                transaction_hash: "0xtxA2",
                            },
                            {
                                id: "a-old",
                                timestamp: nowSec + 15,
                                side: "BUY",
                                price: 0.4,
                                size: 10,
                                condition_id: "0xcondA1",
                                transaction_hash: "0xtxA1",
                            },
                        ],
                    }),
                    { status: 200, headers: { "content-type": "application/json" } }
                );
            }
            // Cible B a un trade à nowSec + 10 (antérieur au curseur de A : ne doit PAS être sauté)
            return new Response(
                JSON.stringify({
                    data: [
                        {
                            id: "b-1",
                            timestamp: nowSec + 10,
                            side: "BUY",
                            price: 0.6,
                            size: 5,
                            condition_id: "0xcondB1",
                            transaction_hash: "0xtxB1",
                        },
                    ],
                }),
                { status: 200, headers: { "content-type": "application/json" } }
            );
        }) as typeof globalThis.fetch;

        const tracker = new PolymarketApiTrackerAdapter("https://data-api.polymarket.com", 60_000);
        const received: string[] = [];
        let markDone!: () => void;
        const done = new Promise<void>((resolve) => {
            markDone = resolve;
        });

        await tracker.start([makeTarget("A", addrA), makeTarget("B", addrB)], async (t) => {
            received.push(t.id);
            if (received.length === 3) markDone();
        });
        await done;
        await tracker.stop();

        // Round-robin équitable entre cibles (det_a-old, det_b-1, det_a-new) + ordre chronologique préservé pour A
        assertEquals(received, ["det_a-old", "det_b-1", "det_a-new"]);
    } finally {
        globalThis.fetch = origFetch;
    }
});

Deno.test("ApiBackendClientAdapter - conserve les cibles en cache lors d'une erreur API transitoire", async () => {
    const origFetch = globalThis.fetch;
    let shouldFail = false;
    try {
        globalThis.fetch = (async () => {
            if (shouldFail) throw new Error("ECONNREFUSED");
            return new Response(
                JSON.stringify({
                    success: true,
                    data: [{ id: "t1", address: "0x1", alias: "RN1", enabled: true }],
                }),
                { status: 200, headers: { "content-type": "application/json" } }
            );
        }) as typeof globalThis.fetch;

        const client = new ApiBackendClientAdapter("http://api:3000");
        const first = await client.getActiveTargets();
        assertEquals(first.length, 1);

        shouldFail = true;
        const fallback = await client.getActiveTargets();
        assertEquals(fallback.length, 1);
    } finally {
        globalThis.fetch = origFetch;
    }
});

Deno.test("ApiWebSocketClientAdapter - déclenche onConnect à l'ouverture de la connexion", async () => {
    let serverSocket: WebSocket | null = null;
    const server = Deno.serve({ port: 0, onListen() {} }, (req) => {
        const { socket, response } = Deno.upgradeWebSocket(req);
        serverSocket = socket;
        socket.onmessage = () => {};
        return response;
    });

    const port = (server.addr as Deno.NetAddr).port;
    const wsClient = new ApiWebSocketClientAdapter(`ws://127.0.0.1:${port}`, "1.0.0");

    try {
        let connectCount = 0;
        const connected = new Promise<void>((resolve) => {
            wsClient.onConnect(() => {
                connectCount += 1;
                resolve();
            });
        });

        wsClient.connect();
        await connected;
        assertEquals(connectCount, 1);
    } finally {
        wsClient.disconnect();
        const sock = serverSocket as WebSocket | null;
        if (sock && sock.readyState === WebSocket.OPEN) {
            await new Promise<void>((resolve) => {
                sock.onclose = () => resolve();
                sock.close();
            });
        }
        await server.shutdown();
    }
});

Deno.test("EvaluateTradeUseCase - rejette les parlays / combos sports 0x03...0000", () => {
    const evaluator = new EvaluateTradeUseCase();
    const config: RiskConfig = {
        ...DEFAULT_RISK_CONFIG,
        balancePercentPerTrade: 0.03,
        maxSlippagePercent: 2.0,
        maxCapPerTradeUsdc: 50.0,
        maxExposurePerMarketUsdc: 150.0,
        maxExposurePerTargetUsdc: 300.0,
        minCashReserveUsdc: 5.0,
        minPrice: 0.05,
        maxPrice: 0.9,
        copySellOrders: true,
        dryRun: true,
        simulatedBalanceUsdc: 1000.0,
        maxAllocatedCapitalUsdc: 0,
        profitReinvestmentPercent: 50.0,
        isBotRunning: true,
        isBotOnline: true,
    };
    const parlayTrade: DetectedTrade = {
        id: "dt-parlay",
        targetAddress: "0x5a218c7ad04135830a45c41aaed7294df7809318",
        marketSlug: "polymarket-market",
        marketQuestion: "Norway vs. Wales: O/U 2.5 AND Will Norway win?",
        conditionId: "0x0340fc04cb93f6c622ac342db7868f08d70000000000000000000000000000",
        assetAddress: "0x0340fc04cb93f6c622ac342db7868f08d70000000000000000000000000000",
        outcomeIndex: 0,
        outcomeLabel: "Yes",
        side: "BUY",
        price: 0.45,
        sizeShares: 10,
        sizeUsdc: 4.5,
        detectedAt: Date.now(),
        source: "POLYMARKET_API",
    };

    const res = evaluator.evaluate(parlayTrade, null, config);
    assertEquals(res.isValid, false);
    if (!res.isValid) {
        assertEquals(res.reason.includes("COMBO_PARLAY_NON_SUPPORTE"), true);
    }
});

Deno.test("PolymarketApiTrackerAdapter - filtre REDEEM/MERGE/CONVERSION/parlays 0x03 et propage token_id", async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const addr = "0x5a218c7ad04135830a45c41aaed7294df7809318";
    const expectedTokenId =
        "36846838195353411496324646910705814710168117218429397112990127675877131827213";
    let capturedParams: Record<string, unknown> | undefined;

    const target: TargetTrader = {
        id: "balthazar",
        address: addr,
        alias: "Balthazar",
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
    };

    const origFetch = globalThis.fetch;
    try {
        globalThis.fetch = (async (input: string | URL | Request) => {
            const rawUrl =
                typeof input === "string"
                    ? input
                    : input instanceof URL
                      ? input.toString()
                      : input.url;
            capturedParams = Object.fromEntries(new URL(rawUrl).searchParams.entries());
            return new Response(
                JSON.stringify({
                    data: [
                        // 1. REDEEM -> doit être ignoré
                        {
                            id: "redeem-1",
                            type: "REDEEM",
                            timestamp: nowSec + 30,
                            side: "",
                            price: 0,
                            size: 100,
                            condition_id:
                                "0xe47a88a76e5b61551381de57e7e052f272ab492ef9e96ce505dac9684664d63a",
                            token_id: expectedTokenId,
                            outcome: "Yes",
                        },
                        // 2. CONVERSION NegRisk -> doit être ignoré
                        {
                            id: "conv-1",
                            type: "CONVERSION",
                            timestamp: nowSec + 25,
                            side: "",
                            price: 0,
                            size: 10,
                            condition_id:
                                "0x602b2b425851a3a12b048b59e8192e30afc0ae42d7ea0a5f74038d1cf0426c00",
                            token_id: "",
                            outcome_index: 999,
                            outcome: "",
                        },
                        // 3. Parlay 0x03...0000 -> doit être ignoré
                        {
                            id: "parlay-1",
                            type: "TRADE",
                            timestamp: nowSec + 20,
                            side: "BUY",
                            price: 0.46,
                            size: 10,
                            condition_id:
                                "0x0340fc04cb93f6c622ac342db7868f08d70000000000000000000000000000",
                            token_id: expectedTokenId,
                            outcome: "Yes",
                        },
                        // 4. Vrai TRADE -> doit passer avec assetAddress === token_id
                        {
                            id: "real-trade-1",
                            type: "TRADE",
                            timestamp: nowSec + 15,
                            side: "BUY",
                            price: 0.61,
                            size: 30,
                            condition_id:
                                "0xef4a879c31da19e9ec9959c0de93e5bb65c679d6c55e6e958121af0710125739",
                            token_id: expectedTokenId,
                            outcome: "No",
                            outcome_index: 1,
                        },
                    ],
                }),
                { status: 200, headers: { "content-type": "application/json" } }
            );
        }) as typeof globalThis.fetch;

        const tracker = new PolymarketApiTrackerAdapter("https://data-api.polymarket.com", 60_000);
        const received: DetectedTrade[] = [];
        let markDone!: () => void;
        const done = new Promise<void>((resolve) => {
            markDone = resolve;
        });

        await tracker.start([target], async (t) => {
            received.push(t);
            markDone();
        });
        await done;
        await tracker.stop();

        assertEquals(capturedParams?.type, "TRADE");
        assertEquals(received.length, 1);
        assertEquals(received[0]?.id, "det_real-trade-1");
        assertEquals(received[0]?.assetAddress, expectedTokenId);
        assertEquals(received[0]?.outcomeLabel, "No");
    } finally {
        globalThis.fetch = origFetch;
    }
});

Deno.test("ReplicateTradeUseCase - passe token_id au contrôle slippage et throttle les rejets SOLDE_INSUFFISANT", async () => {
    const tokenId = "86238856930269158297633894715344370305155758731248529282208377802102469059377";
    let recordedRejections = 0;
    let priceLookupId = "";

    const mockApiClient = {
        getActiveTargets: async () => [],
        getBotConfig: async () => ({
            ...DEFAULT_RISK_CONFIG,
            balancePercentPerTrade: 0.03,
            maxSlippagePercent: 2.0,
            maxCapPerTradeUsdc: 50.0,
            maxExposurePerMarketUsdc: 150.0,
            maxExposurePerTargetUsdc: 300.0,
            minCashReserveUsdc: 5.0,
            minPrice: 0.05,
            maxPrice: 0.9,
            copySellOrders: true,
            dryRun: false,
            maxAllocatedCapitalUsdc: 0,
            profitReinvestmentPercent: 50.0,
            isBotRunning: true,
            isBotOnline: true,
        }),
        getOpenPosition: async () => null,
        getAllOpenPositions: async () => [],
        recordTrade: async (t: ExecutedTrade) => {
            if (t.status === "REJECTED") {
                recordedRejections++;
                assertEquals(t.isDryRun, false);
            }
            return t;
        },
        sendHeartbeat: async () => {},
        sendShutdown: async () => {},
    };

    let walletBalance = 2.0; // Déclenche SOLDE_INSUFFISANT
    const mockExecutor = {
        getAvailableBalanceUsdc: async () => walletBalance,
        getCurrentBestPrice: async (id: string) => {
            priceLookupId = id;
            return 0.6; // Slippage +20% vs 0.5 -> SLIPPAGE_EXCESSIF
        },
        executeBuy: async () => {
            throw new Error("Ne devrait pas être appelé");
        },
        executeSell: async () => {
            throw new Error("Ne devrait pas être appelé");
        },
    };

    const mockNotifier = {
        sendBuyAlert: async () => {},
        sendSellAlert: async () => {},
        sendRejectionAlert: async () => {},
        sendErrorAlert: async () => {},
    };

    const useCase = new ReplicateTradeUseCase(
        mockApiClient as unknown as IApiClientPort,
        mockExecutor as unknown as IExecutorPort,
        mockNotifier as unknown as INotifierPort
    );

    const target: TargetTrader = {
        id: "t1",
        address: "0x4bfb41d5b3570defd03c39a9a4d8de6bd8b8982e",
        alias: "RN1",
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
    };

    const trade: DetectedTrade = {
        id: "dt-slip-1",
        targetAddress: target.address,
        marketSlug: "test",
        marketQuestion: "Test?",
        conditionId: "0xef4a879c31da19e9ec9959c0de93e5bb65c679d6c55e6e958121af0710125739",
        assetAddress: tokenId,
        outcomeIndex: 0,
        outcomeLabel: "Yes",
        side: "BUY",
        price: 0.5,
        sizeShares: 10,
        sizeUsdc: 5,
        detectedAt: Date.now(),
        source: "POLYMARKET_API",
    };

    // Deux rejets SOLDE_INSUFFISANT consécutifs -> 1 seul persisté grâce au throttle
    await useCase.execute(trade, target);
    await useCase.execute({ ...trade, id: "dt-slip-2" }, target);
    assertEquals(recordedRejections, 1);

    // Avec solde suffisant -> getCurrentBestPrice reçoit bien token_id et rejette sur slippage
    walletBalance = 500;
    await useCase.execute({ ...trade, id: "dt-slip-3" }, target);
    assertEquals(priceLookupId, tokenId);
    assertEquals(recordedRejections, 2);
});

Deno.test("ReplicateTradeUseCase - plafonne maxAllocatedCapitalUsdc au capital initial en Dry-Run et protège le coffre cash", async () => {
    // Scénario réel semi-prod : initial 150$, plafond saisi 250$, gains réalisés +928.33$,
    // positions ouvertes 643.86$, cash portefeuille 434.47$, 50% protégé (464.165$).
    let recordedRejectionReason = "";
    const mockApiClient = {
        getBotConfig: async (): Promise<RiskConfig> => ({
            ...DEFAULT_RISK_CONFIG,
            balancePercentPerTrade: 0.1,
            maxSlippagePercent: 3.0,
            maxCapPerTradeUsdc: 50.0,
            maxExposurePerMarketUsdc: 150.0,
            maxExposurePerTargetUsdc: 300.0,
            minCashReserveUsdc: 5.0,
            minTradeSizeUsdc: 2.0,
            minPrice: 0.05,
            maxPrice: 0.9,
            copySellOrders: true,
            dryRun: true,
            simulatedBalanceUsdc: 150.0,
            maxAllocatedCapitalUsdc: 250.0,
            profitReinvestmentPercent: 50.0,
            isBotRunning: true,
            isBotOnline: true,
        }),
        getMetrics: async () => ({
            initialCapitalUsdc: 150.0,
            realizedPnlUsdc: 928.33,
            peakRealizedPnlUsdc: 928.33,
            availableCashUsdc: 434.47,
        }),
        getAllOpenPositions: async (): Promise<OpenPosition[]> => [
            {
                id: "open-semiprod",
                conditionId: "0xexisting",
                assetAddress: "0x1111111111111111111111111111111111111111",
                marketSlug: "m",
                marketQuestion: "Existing?",
                outcomeLabel: "Yes",
                status: "OPEN",
                totalShares: 1200,
                avgEntryPrice: 0.5,
                totalInvestedUsdc: 643.86,
                currentMarketPrice: 0.5,
                currentMarketValueUsdc: 643.86,
                unrealizedPnlUsdc: 0,
                unrealizedPnlPercent: 0,
                targetAddress: "0x9999999999999999999999999999999999999999",
                openedAt: Date.now(),
                updatedAt: Date.now(),
            } as OpenPosition,
        ],
        recordTrade: async (t: ExecutedTrade) => {
            if (t.status === "REJECTED") {
                recordedRejectionReason = t.rejectionReason ?? "";
            }
            return t;
        },
    };

    const mockExecutor = {
        getAvailableBalanceUsdc: async () => 434.47,
        getCurrentBestPrice: async () => 0.5,
        executeBuy: async () => {
            throw new Error("Ne doit pas acheter dans le coffre protégé");
        },
        executeSell: async () => {
            throw new Error("Ne doit pas vendre");
        },
    };

    const mockNotifier = {
        sendBuyAlert: async () => {},
        sendSellAlert: async () => {},
        sendRejectionAlert: async () => {},
        sendErrorAlert: async () => {},
    };

    const useCase = new ReplicateTradeUseCase(
        mockApiClient as unknown as IApiClientPort,
        mockExecutor as unknown as IExecutorPort,
        mockNotifier as unknown as INotifierPort
    );

    const cfg = await mockApiClient.getBotConfig();
    const openPositions = await mockApiClient.getAllOpenPositions();
    const calc = await useCase.calculateEffectiveBalance(434.47, cfg, openPositions);
    // Base plafonnée à 150$ : 150 + 928.33 - 464.165 = 614.165$ (< 643.86$ ouverts) -> 0$ utilisable
    assertEquals(Math.round(calc.maxBotBudget * 100) / 100, 614.17);
    assertEquals(calc.effectiveBalance, 0);
    assertEquals(calc.botRemainingCash, 0);
    assertEquals(calc.isAllocatedLimitHit, true);

    // En mode Live, le plancher walletSpendableCash (rawWalletBalance - sanctuarized) bloque aussi
    const liveCalc = await useCase.calculateEffectiveBalance(
        434.47,
        { ...cfg, dryRun: false },
        openPositions
    );
    assertEquals(liveCalc.effectiveBalance, 0);
    assertEquals(liveCalc.isAllocatedLimitHit, true);

    // L'exécution d'un nouvel achat est strictement rejetée
    const buyResult = await useCase.execute(
        {
            id: "dt-semiprod-1",
            targetAddress: "0x4bfb41d5b3570defd03c39a9a4d8de6bd8b8982e",
            marketSlug: "new-market",
            marketQuestion: "New market?",
            conditionId: "0xnewcond",
            assetAddress: "123456789012345678901234567890",
            outcomeIndex: 0,
            outcomeLabel: "Yes",
            side: "BUY",
            price: 0.5,
            sizeShares: 20,
            sizeUsdc: 10,
            detectedAt: Date.now(),
            source: "POLYMARKET_API",
        },
        {
            id: "t-semi",
            address: "0x4bfb41d5b3570defd03c39a9a4d8de6bd8b8982e",
            alias: "Whale",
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
        }
    );
    assertEquals(buyResult, null);
    assertEquals(recordedRejectionReason.includes("SOLDE_INSUFFISANT"), true);
    assertEquals(recordedRejectionReason.includes("Protégé: 464.17 USDC"), true);
});

Deno.test("ReplicateTradeUseCase - sérialise les achats concurrents pour éviter de dépasser le budget protégé", async () => {
    let openPositions: OpenPosition[] = [];
    let walletCash = 110.0; // Base 100$ + realized 200$ - open 190$ = 110$ (dont 100$ protégés -> 10$ utilisables)
    const filledTrades: ExecutedTrade[] = [];
    const rejectedTrades: ExecutedTrade[] = [];

    const mockApiClient = {
        getBotConfig: async (): Promise<RiskConfig> => ({
            ...DEFAULT_RISK_CONFIG,
            balancePercentPerTrade: 0.5,
            maxSlippagePercent: 3.0,
            maxCapPerTradeUsdc: 50.0,
            maxExposurePerMarketUsdc: 150.0,
            maxExposurePerTargetUsdc: 300.0,
            minCashReserveUsdc: 5.0,
            minTradeSizeUsdc: 2.0,
            minPrice: 0.05,
            maxPrice: 0.9,
            copySellOrders: true,
            dryRun: true,
            simulatedBalanceUsdc: 100.0,
            maxAllocatedCapitalUsdc: 0,
            profitReinvestmentPercent: 50.0,
            isBotRunning: true,
            isBotOnline: true,
        }),
        getMetrics: async () => ({
            initialCapitalUsdc: 100.0,
            realizedPnlUsdc: 200.0,
            peakRealizedPnlUsdc: 200.0,
            availableCashUsdc: walletCash,
        }),
        getAllOpenPositions: async () => openPositions,
        recordTrade: async (t: ExecutedTrade) => {
            if (t.status === "FILLED") {
                filledTrades.push(t);
                walletCash -= t.costUsdc;
                openPositions = [
                    ...openPositions,
                    {
                        id: t.id,
                        conditionId: t.conditionId,
                        assetAddress: t.assetAddress ?? "1",
                        marketSlug: "m",
                        marketQuestion: "Q?",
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
                        openedAt: t.executedAt,
                        updatedAt: t.executedAt,
                    } as OpenPosition,
                ];
            } else {
                rejectedTrades.push(t);
            }
            return t;
        },
    };

    // Position initiale de 190$ sur un budget max de 200$ (100 + 200 - 100) -> 10$ utilisables
    openPositions = [
        {
            id: "p-init",
            conditionId: "0xinit",
            assetAddress: "1",
            marketSlug: "m",
            marketQuestion: "Init?",
            outcomeLabel: "Yes",
            status: "OPEN",
            totalShares: 380,
            avgEntryPrice: 0.5,
            totalInvestedUsdc: 190.0,
            currentMarketPrice: 0.5,
            currentMarketValueUsdc: 190.0,
            unrealizedPnlUsdc: 0,
            unrealizedPnlPercent: 0,
            targetAddress: "0x9999999999999999999999999999999999999999",
            openedAt: Date.now(),
            updatedAt: Date.now(),
        } as OpenPosition,
    ];

    const mockExecutor = {
        getAvailableBalanceUsdc: async () => {
            await new Promise((r) => setTimeout(r, 15));
            return walletCash;
        },
        getCurrentBestPrice: async () => 0.5,
        executeBuy: async (trade: DetectedTrade, sizeUsdc: number): Promise<ExecutedTrade> => {
            await new Promise((r) => setTimeout(r, 15));
            return {
                id: `buy_${trade.id}`,
                detectedTradeId: trade.id,
                targetAddress: trade.targetAddress,
                conditionId: trade.conditionId,
                assetAddress: trade.assetAddress,
                marketQuestion: trade.marketQuestion,
                outcomeLabel: trade.outcomeLabel,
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
        executeSell: async () => {
            throw new Error("Non appelé");
        },
    };

    const mockNotifier = {
        sendBuyAlert: async () => {},
        sendSellAlert: async () => {},
        sendRejectionAlert: async () => {},
        sendErrorAlert: async () => {},
    };

    const useCase = new ReplicateTradeUseCase(
        mockApiClient as unknown as IApiClientPort,
        mockExecutor as unknown as IExecutorPort,
        mockNotifier as unknown as INotifierPort
    );

    const target: TargetTrader = {
        id: "t-conc",
        address: "0x4bfb41d5b3570defd03c39a9a4d8de6bd8b8982e",
        alias: "Whale",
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
    };

    const makeTrade = (id: string, cond: string): DetectedTrade => ({
        id,
        targetAddress: target.address,
        marketSlug: "m",
        marketQuestion: "Q?",
        conditionId: cond,
        assetAddress: "123456789012345678901234567890",
        outcomeIndex: 0,
        outcomeLabel: "Yes",
        side: "BUY",
        price: 0.5,
        sizeShares: 20,
        sizeUsdc: 10,
        detectedAt: Date.now(),
        source: "POLYMARKET_API",
    });

    // Deux achats lancés exactement en même temps : 10$ utilisables -> 1er prend 5$, reste 5$ (<= réserve 5$) -> 2e rejeté
    const [r1, r2] = await Promise.all([
        useCase.execute(makeTrade("dt-c1", "0xcond1"), target),
        useCase.execute(makeTrade("dt-c2", "0xcond2"), target),
    ]);

    assertEquals(r1 !== null, true);
    assertEquals(r2, null);
    assertEquals(filledTrades.length, 1);
    assertEquals(rejectedTrades.length, 1);
    assertEquals(walletCash >= 100.0, true); // Jamais sous les 100$ protégés !
});

Deno.test("ReplicateTradeUseCase - High-Water Mark empêche une défaite (RESOLVED_LOSS) de débloquer du CASH protégé", async () => {
    let currentMetrics = {
        realizedPnlUsdc: 200.0,
        peakRealizedPnlUsdc: 200.0,
        availableCashUsdc: 104.0,
        initialCapitalUsdc: 250.0,
    };

    const mockApiClient = {
        getMetrics: async () => currentMetrics,
    };

    const useCase = new ReplicateTradeUseCase(
        mockApiClient as unknown as IApiClientPort,
        {} as unknown as IExecutorPort,
        {} as unknown as INotifierPort
    );

    const makePos = (id: string, invested: number): OpenPosition =>
        ({
            id,
            conditionId: `0x${id}`,
            assetAddress: "0x1111111111111111111111111111111111111111",
            marketSlug: "m",
            marketQuestion: "Q?",
            outcomeLabel: "Yes",
            status: "OPEN",
            totalShares: invested * 2,
            avgEntryPrice: 0.5,
            totalInvestedUsdc: invested,
            currentMarketPrice: 0.5,
            currentMarketValueUsdc: invested,
            unrealizedPnlUsdc: 0,
            unrealizedPnlPercent: 0,
            targetAddress: "0x2222222222222222222222222222222222222222",
            openedAt: Date.now(),
            updatedAt: Date.now(),
        }) as OpenPosition;

    const config50: RiskConfig = {
        ...DEFAULT_RISK_CONFIG,
        balancePercentPerTrade: 0.1,
        maxSlippagePercent: 3.0,
        maxCapPerTradeUsdc: 50.0,
        maxExposurePerMarketUsdc: 150.0,
        maxExposurePerTargetUsdc: 300.0,
        minCashReserveUsdc: 5.0,
        minPrice: 0.05,
        maxPrice: 0.9,
        copySellOrders: true,
        dryRun: true,
        simulatedBalanceUsdc: 250.0,
        maxAllocatedCapitalUsdc: 250.0,
        profitReinvestmentPercent: 50.0,
        isBotRunning: true,
        isBotOnline: true,
    };

    // État avant perte : base 250 + realized 200 - sanctuarisé (200 * 50% = 100) = budget 350.
    // Positions ouvertes : 346$ -> cash portefeuille 104$ (100$ protégés + 4$ utilisables <= réserve 5$, bot bloqué).
    const beforeLoss50 = await useCase.calculateEffectiveBalance(104.0, config50, [
        makePos("p1", 326.0),
        makePos("p2", 20.0),
    ]);
    assertEquals(beforeLoss50.maxBotBudget, 350.0);
    assertEquals(beforeLoss50.botRemainingCash, 4.0);

    // Clôture de p2 (20$) en RESOLVED_LOSS (payout = 0$, PnL = -20$) :
    // realizedPnl passe de 200 -> 180, peak reste 200 (sanctuarisé toujours 100$), openInv passe 346 -> 326.
    currentMetrics = {
        realizedPnlUsdc: 180.0,
        peakRealizedPnlUsdc: 200.0,
        availableCashUsdc: 104.0,
        initialCapitalUsdc: 250.0,
    };
    const afterLoss50 = await useCase.calculateEffectiveBalance(104.0, config50, [
        makePos("p1", 326.0),
    ]);
    // Budget baisse exactement de 20$ (350 -> 330), donc botRemainingCash reste strictement à 4$ (delta = 0$) !
    assertEquals(afterLoss50.maxBotBudget, 330.0);
    assertEquals(afterLoss50.botRemainingCash, 4.0);

    // Même vérification en mode 0% réinvestissement (100% gains protégés) :
    const config0: RiskConfig = { ...config50, profitReinvestmentPercent: 0.0 };
    currentMetrics = {
        realizedPnlUsdc: 200.0,
        peakRealizedPnlUsdc: 200.0,
        availableCashUsdc: 200.0,
        initialCapitalUsdc: 250.0,
    };
    const beforeLoss0 = await useCase.calculateEffectiveBalance(200.0, config0, [
        makePos("p1", 230.0),
        makePos("p2", 20.0),
    ]);
    assertEquals(beforeLoss0.maxBotBudget, 250.0);
    assertEquals(beforeLoss0.botRemainingCash, 0.0);

    currentMetrics = {
        realizedPnlUsdc: 180.0,
        peakRealizedPnlUsdc: 200.0,
        availableCashUsdc: 200.0,
        initialCapitalUsdc: 250.0,
    };
    const afterLoss0 = await useCase.calculateEffectiveBalance(200.0, config0, [
        makePos("p1", 230.0),
    ]);
    // Aucune ponction du coffre protégé : budget 250 + 180 - 200 = 230 -> reste toujours 0$ !
    assertEquals(afterLoss0.maxBotBudget, 230.0);
    assertEquals(afterLoss0.botRemainingCash, 0.0);
});

Deno.test("HandleExitUseCase - applique FULL_EXIT, FIXED_PERCENT et PROPORTIONAL sans ratio figé", () => {
    const exitHandler = new HandleExitUseCase();
    const pos: OpenPosition = {
        id: "pos-exit",
        conditionId: "0xcond_exit",
        assetAddress: "123456789012345678901234567890",
        marketSlug: "m",
        marketQuestion: "Exit test?",
        outcomeLabel: "Yes",
        status: "OPEN",
        totalShares: 100,
        avgEntryPrice: 0.5,
        totalInvestedUsdc: 50,
        currentMarketPrice: 0.6,
        currentMarketValueUsdc: 60,
        unrealizedPnlUsdc: 10,
        unrealizedPnlPercent: 20,
        targetAddress: "0x4bfb41d5b3570defd03c39a9a4d8de6bd8b8982e",
        openedAt: Date.now() - 5000,
        updatedAt: Date.now(),
    };
    const whaleSell: DetectedTrade = {
        id: "ws-1",
        targetAddress: pos.targetAddress,
        marketSlug: "m",
        marketQuestion: "Exit test?",
        conditionId: pos.conditionId,
        assetAddress: pos.assetAddress,
        outcomeIndex: 0,
        outcomeLabel: "Yes",
        side: "SELL",
        price: 0.6,
        sizeShares: 25,
        sizeUsdc: 15,
        detectedAt: Date.now(),
        source: "POLYMARKET_API",
    };

    const full = exitHandler.decide(whaleSell, pos, {
        sellExitStrategy: "FULL_EXIT",
        sellExitPercent: 50,
    });
    assertEquals(full.shouldExit, true);
    if (full.shouldExit) {
        assertEquals(full.sharesToSell, 100);
        assertEquals(full.isFullExit, true);
    }

    const fixed = exitHandler.decide(whaleSell, pos, {
        sellExitStrategy: "FIXED_PERCENT",
        sellExitPercent: 50,
    });
    assertEquals(fixed.shouldExit, true);
    if (fixed.shouldExit) {
        assertEquals(fixed.sharesToSell, 50);
        assertEquals(fixed.isFullExit, false);
    }

    const prop = exitHandler.decide(whaleSell, pos, {
        sellExitStrategy: "PROPORTIONAL",
        sellExitPercent: 100,
    });
    assertEquals(prop.shouldExit, true);
    if (prop.shouldExit) {
        assertEquals(prop.sharesToSell, 25); // 25 / 100 = 25% (plus 66.7%)
        assertEquals(prop.isFullExit, false);
    }
});

Deno.test("EvaluateTradeUseCase - respecte les cotes par baleine et rejectWhenOrderbookUnavailable", () => {
    const evaluator = new EvaluateTradeUseCase();
    const trade: DetectedTrade = {
        id: "dt-eval-custom",
        targetAddress: "0x4bfb41d5b3570defd03c39a9a4d8de6bd8b8982e",
        marketSlug: "m",
        marketQuestion: "Q?",
        conditionId: "0xef4a879c31da19e9ec9959c0de93e5bb65c679d6c55e6e958121af0710125739",
        assetAddress: "123456789012345678901234567890",
        outcomeIndex: 0,
        outcomeLabel: "Yes",
        side: "BUY",
        price: 0.7,
        sizeShares: 20,
        sizeUsdc: 14,
        detectedAt: Date.now(),
        source: "POLYMARKET_API",
    };

    // Global 0.05..0.90 accepte 0.70, mais la cible impose maxPrice 0.60 -> rejeté
    const targetOverride = {
        minPrice: 0.1,
        maxPrice: 0.6,
    };
    const resTarget = evaluator.evaluate(trade, 0.7, DEFAULT_RISK_CONFIG, targetOverride);
    assertEquals(resTarget.isValid, false);

    // Carnet indisponible en mode strict -> rejeté
    const resStrict = evaluator.evaluate(trade, null, {
        ...DEFAULT_RISK_CONFIG,
        rejectWhenOrderbookUnavailable: true,
    });
    assertEquals(resStrict.isValid, false);
    if (!resStrict.isValid) {
        assertEquals(resStrict.reason.includes("PRIX_CARNET_INDISPONIBLE"), true);
    }
});

Deno.test("ReplicateTradeUseCase - applique les nouveaux garde-fous (perte/jour, max positions, DCA, min baleine, ventes par cible)", async () => {
    const rejections: string[] = [];
    const filled: ExecutedTrade[] = [];
    let currentConfig: RiskConfig = {
        ...DEFAULT_RISK_CONFIG,
        sizingMode: "FIXED_USDC",
        fixedTradeAmountUsdc: 12,
        maxCapPerTradeUsdc: 50,
        minWhaleTradeUsdc: 20,
        maxOpenPositions: 1,
        maxDailyLossUsdc: 30,
        allowMarketAccumulation: false,
        buyCooldownSeconds: 0,
    };
    let currentDailyPnl = 0;
    let openPositions: OpenPosition[] = [];

    const mockApiClient = {
        getBotConfig: async () => currentConfig,
        getMetrics: async () => ({
            initialCapitalUsdc: 500,
            realizedPnlUsdc: currentDailyPnl,
            dailyRealizedPnlUsdc: currentDailyPnl,
            peakRealizedPnlUsdc: 0,
            availableCashUsdc: 500,
        }),
        getAllOpenPositions: async () => openPositions,
        getOpenPosition: async () => openPositions[0] ?? null,
        recordTrade: async (t: ExecutedTrade) => {
            if (t.status === "REJECTED") rejections.push(t.rejectionReason ?? "");
            if (t.status === "FILLED") filled.push(t);
            return t;
        },
    };
    const mockExecutor = {
        getAvailableBalanceUsdc: async () => 500,
        getCurrentBestPrice: async () => 0.5,
        executeBuy: async (trade: DetectedTrade, sizeUsdc: number): Promise<ExecutedTrade> => ({
            id: `buy_${trade.id}`,
            detectedTradeId: trade.id,
            targetAddress: trade.targetAddress,
            conditionId: trade.conditionId,
            assetAddress: trade.assetAddress,
            marketQuestion: trade.marketQuestion,
            outcomeLabel: trade.outcomeLabel,
            side: "BUY",
            targetPrice: trade.price,
            executedPrice: 0.5,
            slippagePercent: 0,
            shares: sizeUsdc / 0.5,
            costUsdc: sizeUsdc,
            status: "FILLED",
            isDryRun: true,
            executedAt: Date.now(),
        }),
        executeSell: async () => {
            throw new Error("Ne devrait pas vendre quand copySellOrders=false sur la cible");
        },
    };
    const mockNotifier = {
        sendBuyAlert: async () => {},
        sendSellAlert: async () => {},
        sendRejectionAlert: async () => {},
        sendErrorAlert: async () => {},
    };

    const useCase = new ReplicateTradeUseCase(
        mockApiClient as unknown as IApiClientPort,
        mockExecutor as unknown as IExecutorPort,
        mockNotifier as unknown as INotifierPort
    );

    const target: TargetTrader = {
        id: "t-adv",
        address: "0x4bfb41d5b3570defd03c39a9a4d8de6bd8b8982e",
        alias: "WhalePro",
        weightMultiplier: 1,
        enabled: true,
        copySellOrders: false, // Surcharge : ignore les ventes de cette baleine
        stats: {
            totalCopiedTrades: 0,
            totalCopiedVolumeUsdc: 0,
            realizedPnlUsdc: 0,
            winRatePercent: 0,
        },
        createdAt: Date.now(),
        updatedAt: Date.now(),
    };

    const makeBuy = (id: string, cond: string, sizeUsdc: number): DetectedTrade => ({
        id,
        targetAddress: target.address,
        marketSlug: "m",
        marketQuestion: "Q?",
        conditionId: cond,
        assetAddress: "123456789012345678901234567890",
        outcomeIndex: 0,
        outcomeLabel: "Yes",
        side: "BUY",
        price: 0.5,
        sizeShares: sizeUsdc / 0.5,
        sizeUsdc,
        detectedAt: Date.now(),
        source: "POLYMARKET_API",
    });

    // 1. Mise baleine trop petite ($10 < $20)
    await useCase.execute(makeBuy("b1", "0xcondA", 10), target);
    assertEquals(rejections.at(-1)?.includes("TRADE_BALEINE_TROP_PETIT"), true);

    // 2. Mise valide ($50) -> achat exécuté au montant fixe $12
    const bought = await useCase.execute(makeBuy("b2", "0xcondA", 50), target);
    assertEquals(bought?.costUsdc, 12);

    // Position ouverte ajoutée -> test DCA désactivé sur le même marché
    openPositions = [
        {
            id: "posA",
            conditionId: "0xcondA",
            assetAddress: "123456789012345678901234567890",
            marketSlug: "m",
            marketQuestion: "Q?",
            outcomeLabel: "Yes",
            status: "OPEN",
            totalShares: 24,
            avgEntryPrice: 0.5,
            totalInvestedUsdc: 12,
            currentMarketPrice: 0.5,
            currentMarketValueUsdc: 12,
            unrealizedPnlUsdc: 0,
            unrealizedPnlPercent: 0,
            targetAddress: target.address,
            openedAt: Date.now(),
            updatedAt: Date.now(),
        },
    ];
    await useCase.execute(makeBuy("b3", "0xcondA", 50), target);
    assertEquals(rejections.at(-1)?.includes("ACCUMULATION_MARCHE_DESACTIVEE"), true);

    // 3. Max positions ouvertes (1/1) bloque un autre marché
    await useCase.execute(makeBuy("b4", "0xcondB", 50), target);
    assertEquals(rejections.at(-1)?.includes("MAX_POSITIONS_OUVERTES_ATTEINT"), true);

    // 4. Perte max journalière (-35 <= -30)
    openPositions = [];
    currentDailyPnl = -35;
    await useCase.execute(makeBuy("b5", "0xcondC", 50), target);
    assertEquals(rejections.at(-1)?.includes("PERTE_MAX_JOURNALIERE_ATTEINTE"), true);

    // 5. Vente ignorée car target.copySellOrders === false même si global true
    currentConfig = { ...currentConfig, copySellOrders: true };
    const sellIgnored = await useCase.execute(
        { ...makeBuy("s1", "0xcondA", 50), side: "SELL" },
        target
    );
    assertEquals(sellIgnored, null);
});

Deno.test("ReplicateTradeUseCase - persiste tous les trades baleines (pause, rejet throttlé, vente sans position) avec mise théorique", async () => {
    const { ReplicateTradeUseCase } = await import(
        "../src/application/use-cases/replicate-trade.use-case.ts"
    );

    const recordedWhaleTrades: Array<{
        detectedTradeId: string;
        botAction: string;
        intendedOrderUsdc: number;
        rejectionCategory?: string;
    }> = [];
    const recordedBotTrades: ExecutedTrade[] = [];
    let isBotRunning = false;
    let availableBalance = 1.0;

    const target: TargetTrader = {
        id: "t-whale",
        address: "0x4bfb41d5b3570defd03c39a9a4d8de6bd8b8982e",
        alias: "RN1",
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

    const apiClient: IApiClientPort = {
        getActiveTargets: () => Promise.resolve([target]),
        getBotConfig: () =>
            Promise.resolve({
                ...DEFAULT_RISK_CONFIG,
                sizingMode: "FIXED_USDC",
                fixedTradeAmountUsdc: 18,
                maxCapPerTradeUsdc: 50,
                minCashReserveUsdc: 5,
                isBotRunning,
                isBotOnline: true,
                dryRun: true,
            }),
        getOpenPosition: () => Promise.resolve(null),
        getAllOpenPositions: () => Promise.resolve([]),
        recordTrade: (t: ExecutedTrade) => {
            recordedBotTrades.push(t);
            return Promise.resolve(t);
        },
        recordWhaleTrade: (wt) => {
            recordedWhaleTrades.push({
                detectedTradeId: wt.detectedTradeId,
                botAction: wt.botAction,
                intendedOrderUsdc: wt.intendedOrderUsdc,
                rejectionCategory: wt.rejectionCategory,
            });
            return Promise.resolve(wt);
        },
        sendHeartbeat: () => Promise.resolve(),
        sendShutdown: () => Promise.resolve(),
    };

    const executor: IExecutorPort = {
        getAvailableBalanceUsdc: () => Promise.resolve(availableBalance),
        getCurrentBestPrice: () => Promise.resolve(0.5),
        executeBuy: () => Promise.reject(new Error("Ne devrait pas exécuter")),
        executeSell: () => Promise.reject(new Error("Ne devrait pas exécuter")),
    };

    const notifier: INotifierPort = {
        sendBuyAlert: () => Promise.resolve(),
        sendSellAlert: () => Promise.resolve(),
        sendRejectionAlert: () => Promise.resolve(),
        sendErrorAlert: () => Promise.resolve(),
    };

    const useCase = new ReplicateTradeUseCase(apiClient, executor, notifier);
    const makeSignal = (id: string, side: "BUY" | "SELL" = "BUY"): DetectedTrade => ({
        id,
        targetAddress: target.address,
        marketSlug: "btc-up",
        marketQuestion: "BTC Up?",
        conditionId: "0xcond_track",
        assetAddress: "123456789012345678901234567890",
        outcomeIndex: 0,
        outcomeLabel: "Yes",
        side,
        price: 0.5,
        sizeShares: 200,
        sizeUsdc: 100,
        detectedAt: Date.now(),
        source: "POLYMARKET_API",
    });

    // 1. Bot en pause -> enregistré dans whale_trades en PAUSED avec mise théorique $18
    await useCase.execute(makeSignal("w-paused"), target);
    assertEquals(recordedWhaleTrades[0]?.botAction, "PAUSED");
    assertEquals(recordedWhaleTrades[0]?.intendedOrderUsdc, 18);
    assertEquals(recordedBotTrades.length, 0);

    // 2. Bot actif mais SOLDE_INSUFFISANT répété sur le même marché ->
    // 2 rejets dans whale_trades même si le 2ème est throttlé côté trades !
    isBotRunning = true;
    availableBalance = 1.0;
    await useCase.execute(makeSignal("w-rej-1"), target);
    await useCase.execute(makeSignal("w-rej-2"), target);
    assertEquals(recordedWhaleTrades.length, 3);
    assertEquals(recordedWhaleTrades[1]?.botAction, "REJECTED");
    assertEquals(recordedWhaleTrades[1]?.rejectionCategory, "CAPITAL_BALANCE");
    assertEquals(recordedWhaleTrades[1]?.intendedOrderUsdc, 18);
    assertEquals(recordedWhaleTrades[2]?.detectedTradeId, "w-rej-2");
    assertEquals(recordedWhaleTrades[2]?.botAction, "REJECTED");
    assertEquals(recordedBotTrades.length, 1);

    // 3. Vente baleine sans position ouverte -> enregistrée en SKIPPED_SELL
    await useCase.execute(makeSignal("w-sell-1", "SELL"), target);
    assertEquals(recordedWhaleTrades[3]?.botAction, "SKIPPED_SELL");
});

Deno.test("BotRunner version helpers - lit les versions bot et shared avec build", async () => {
    const { readBotVersion, readSharedVersion } = await import("../src/interfaces/bot-runner.ts");
    assertMatch(readBotVersion(), /^\d+\.\d+\.\d+(?: \(build #[1-9]\d*\))?$/);
    assertMatch(readSharedVersion(), /^\d+\.\d+\.\d+(?: \(build #[1-9]\d*\))?$/);
});

Deno.test("PolymarketClobAdapter - lit solde pUSD, exécute BUY/SELL en FAK avec bornes et rejette 0-fill", async () => {
    const capturedOrders: unknown[] = [];
    const mockClient = {
        account: {
            signer: "0x0553E3e4cc3a66077F251A23A8742aE9231ae12B",
            wallet: "0x389baa41824c3d49e9dc9318c16461169a1f9cb9",
            walletType: 3,
        },
        fetchPrice: () => Promise.resolve("0.51"),
        placeMarketOrder: (req: unknown) => {
            capturedOrders.push(req);
            const r = req as { side: string; assetId: string };
            if (r.assetId === "token_unmatched_1234567890") {
                return Promise.resolve({
                    ok: true as const,
                    orderId: "ord_unmatched" as never,
                    status: OrderPostStatus.LIVE,
                    makingAmount: "0" as never,
                    takingAmount: "0" as never,
                    transactionsHashes: [],
                    tradeIds: [],
                });
            }
            if (r.side === OrderSide.BUY) {
                return Promise.resolve({
                    ok: true as const,
                    orderId: "ord_buy_1" as never,
                    status: OrderPostStatus.MATCHED,
                    makingAmount: "10.00" as never,
                    takingAmount: "20.0" as never,
                    transactionsHashes: [`0x${"a".repeat(64)}` as never],
                    tradeIds: ["t1"],
                });
            }
            return Promise.resolve({
                ok: true as const,
                orderId: "ord_sell_1" as never,
                status: OrderPostStatus.MATCHED,
                makingAmount: "19.95" as never,
                takingAmount: "10.97" as never,
                transactionsHashes: [`0x${"b".repeat(64)}` as never],
                tradeIds: ["t2"],
            });
        },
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
            balanceFetcher: (_client, req) => {
                if (req.assetId) {
                    // Solde on-chain légèrement inférieur après frais (19.9512 shares)
                    return Promise.resolve({
                        balance: "19951200",
                        allowances: {},
                    });
                }
                return Promise.resolve({
                    balance: "150000000",
                    allowances: {
                        "0xE111180000d2663C0091e4f400237545B87B996B": 1000000000000n,
                    },
                });
            },
        }
    );

    // 1. Solde pUSD lu en base 1e6
    const cash = await adapter.getAvailableBalanceUsdc();
    assertEquals(cash, 150);

    // 2. BUY en FAK avec maxPrice = 0.50 * 1.03 = 0.515
    const buySignal: DetectedTrade = {
        id: "det_fak_buy",
        targetAddress: "0x1111111111111111111111111111111111111111",
        marketSlug: "slug-fak",
        marketQuestion: "Will FAK work?",
        conditionId: "0xcond_fak",
        assetAddress: "123456789012345678901234567890",
        outcomeIndex: 0,
        outcomeLabel: "Yes",
        side: "BUY",
        price: 0.5,
        sizeShares: 100,
        sizeUsdc: 50,
        detectedAt: Date.now(),
        source: "POLYMARKET_API",
    };
    const buyResult = await adapter.executeBuy(buySignal, 10, {
        maxSlippagePercent: 3,
        targetPrice: 0.5,
        orderType: "FAK",
    });
    assertEquals(buyResult.status, "FILLED");
    assertEquals(buyResult.isDryRun, false);
    assertEquals(buyResult.shares, 20);
    assertEquals(buyResult.costUsdc, 10);
    assertEquals(buyResult.executedPrice, 0.5);
    assertEquals(buyResult.transactionHash, `0x${"a".repeat(64)}`);

    const reqBuy = capturedOrders[0] as Record<string, unknown>;
    assertEquals(reqBuy.orderType, OrderType.FAK);
    assertEquals(reqBuy.maxPrice, 0.515);
    assertEquals(reqBuy.amount, 10);
    assertEquals(reqBuy.maxSpend, 10);

    // 3. Rejet 0-fill sur FAK non matched
    await assertRejects(
        () =>
            adapter.executeBuy({ ...buySignal, assetAddress: "token_unmatched_1234567890" }, 10, {
                maxSlippagePercent: 3,
                targetPrice: 0.5,
                orderType: "FAK",
            }),
        Error,
        "CLOB_REJECTION"
    );

    // 4. SELL en FAK avec clamp sur solde on-chain (20 demandé -> 19.9512 réel) et minPrice
    const openPos: OpenPosition = {
        id: "pos_1",
        conditionId: "0xcond_fak",
        assetAddress: "123456789012345678901234567890",
        marketSlug: "slug-fak",
        marketQuestion: "Will FAK work?",
        outcomeLabel: "Yes",
        status: "OPEN",
        totalShares: 20,
        avgEntryPrice: 0.5,
        totalInvestedUsdc: 10,
        currentMarketPrice: 0.55,
        currentMarketValueUsdc: 11,
        unrealizedPnlUsdc: 1,
        unrealizedPnlPercent: 10,
        targetAddress: "0x1111111111111111111111111111111111111111",
        openedAt: Date.now() - 1000,
        updatedAt: Date.now(),
        isDryRun: false,
    };
    const sellResult = await adapter.executeSell(
        openPos,
        20,
        0.55,
        "0x1111111111111111111111111111111111111111",
        { maxSlippagePercent: 3, targetPrice: 0.55, orderType: "FAK" }
    );
    assertEquals(sellResult.shares, 19.95);
    assertEquals(sellResult.costUsdc, 10.97);
    const reqSell = capturedOrders[2] as Record<string, unknown>;
    assertEquals(reqSell.orderType, OrderType.FAK);
    assertEquals(reqSell.shares, 19.9512);
    assertEquals(reqSell.minPrice, 0.5335);
});

Deno.test("ReplicateTradeUseCase - anti-doublon DB Live, options FAK et capture CLOB_REJECTION", async () => {
    let executedBuys = 0;
    let capturedOptions: ExecutionOptions | undefined;
    let shouldRejectLiquidity = false;
    let alreadyInDb = true;
    const recordedTrades: ExecutedTrade[] = [];

    const apiClient: IApiClientPort = {
        getActiveTargets: () => Promise.resolve([]),
        getBotConfig: () =>
            Promise.resolve({
                ...DEFAULT_RISK_CONFIG,
                dryRun: false,
                isBotRunning: true,
                balancePercentPerTrade: 0.08,
                minTradeSizeUsdc: 5,
                maxCapPerTradeUsdc: 20,
                maxSlippagePercent: 3,
                minCashReserveUsdc: 10,
            }),
        getOpenPosition: () => Promise.resolve(null),
        getAllOpenPositions: () => Promise.resolve([]),
        getMetrics: () =>
            Promise.resolve({
                realizedPnlUsdc: 0,
                dailyRealizedPnlUsdc: 0,
                peakRealizedPnlUsdc: 0,
                availableCashUsdc: 150,
                initialCapitalUsdc: 150,
            }),
        hasExecutedTrade: () => Promise.resolve(alreadyInDb),
        recordTrade: (t) => {
            recordedTrades.push(t);
            return Promise.resolve(t);
        },
        sendHeartbeat: () => Promise.resolve(),
        sendShutdown: () => Promise.resolve(),
    };

    const executor: IExecutorPort = {
        getAvailableBalanceUsdc: () => Promise.resolve(150),
        getCurrentBestPrice: () => Promise.resolve(0.51),
        executeBuy: (trade, sizeUsdc, options) => {
            executedBuys++;
            capturedOptions = options;
            if (shouldRejectLiquidity) {
                return Promise.reject(
                    new Error("CLOB_REJECTION (Ordre FAK non exécuté - liquidité insuffisante)")
                );
            }
            return Promise.resolve({
                id: `buy_${trade.id}`,
                detectedTradeId: trade.id,
                targetAddress: trade.targetAddress,
                conditionId: trade.conditionId,
                assetAddress: trade.assetAddress,
                side: "BUY",
                targetPrice: trade.price,
                executedPrice: 0.51,
                slippagePercent: 2,
                shares: sizeUsdc / 0.51,
                costUsdc: sizeUsdc,
                status: "FILLED",
                isDryRun: false,
                executedAt: Date.now(),
            });
        },
        executeSell: () => Promise.reject(new Error("Ne doit pas vendre")),
    };

    const notifier: INotifierPort = {
        sendBuyAlert: () => Promise.resolve(),
        sendSellAlert: () => Promise.resolve(),
        sendRejectionAlert: () => Promise.resolve(),
        sendErrorAlert: () => Promise.resolve(),
    };

    const useCase = new ReplicateTradeUseCase(apiClient, executor, notifier);
    const target: TargetTrader = {
        id: "target_live_1",
        address: "0x1111111111111111111111111111111111111111",
        alias: "WhaleLive",
        enabled: true,
        weightMultiplier: 1.0,
        stats: {
            totalCopiedTrades: 0,
            totalCopiedVolumeUsdc: 0,
            realizedPnlUsdc: 0,
            winRatePercent: 0,
        },
        createdAt: Date.now() - 10000,
        updatedAt: Date.now(),
    };
    const signal: DetectedTrade = {
        id: "det_live_1",
        targetAddress: target.address,
        marketSlug: "live-market",
        marketQuestion: "Live market?",
        conditionId: "0xcond_live_1",
        assetAddress: "999999999999999999999999999999",
        outcomeIndex: 0,
        outcomeLabel: "Yes",
        side: "BUY",
        price: 0.5,
        sizeShares: 200,
        sizeUsdc: 100,
        detectedAt: Date.now(),
        source: "POLYMARKET_API",
    };

    // 1. Déjà présent en DB -> bloqué avant même executeBuy
    const skippedDup = await useCase.execute(signal, target);
    assertEquals(skippedDup, null);
    assertEquals(executedBuys, 0);

    // 2. Absent en DB -> passe FAK + slippage 3%
    alreadyInDb = false;
    const filled = await useCase.execute(signal, target);
    assertEquals(executedBuys, 1);
    assertEquals(filled?.status, "FILLED");
    assertEquals(capturedOptions?.orderType, "FAK");
    assertEquals(capturedOptions?.maxSlippagePercent, 3);
    assertEquals(capturedOptions?.targetPrice, 0.5);

    // 3. Rejet CLOB_REJECTION -> enregistré comme REJECTED sans throw
    shouldRejectLiquidity = true;
    const rejected = await useCase.execute(
        { ...signal, id: "det_live_2", conditionId: "0xcond_live_2" },
        target
    );
    assertEquals(rejected, null);
    assertEquals(recordedTrades[1]?.status, "REJECTED");
    assertMatch(recordedTrades[1]?.rejectionReason ?? "", /CLOB_REJECTION/);
});

Deno.test("PolymarketApiTrackerAdapter - démarre par défaut à now (lookbackMs = 0) pour éviter de rejouer le passé", async () => {
    const adapter = new PolymarketApiTrackerAdapter("https://data-api.polymarket.com", 60_000);
    const detected: DetectedTrade[] = [];
    const target: TargetTrader = {
        id: "target_nolookback",
        address: "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        alias: "NoLookback",
        enabled: true,
        weightMultiplier: 1.0,
        stats: {
            totalCopiedTrades: 0,
            totalCopiedVolumeUsdc: 0,
            realizedPnlUsdc: 0,
            winRatePercent: 0,
        },
        createdAt: Date.now() - 100000,
        updatedAt: Date.now(),
    };

    const nowSec = Math.floor(Date.now() / 1000);
    const origFetch = globalThis.fetch;
    globalThis.fetch = (() =>
        Promise.resolve(
            new Response(
                JSON.stringify([
                    {
                        id: "old_20s_ago",
                        timestamp: nowSec - 20,
                        side: "BUY",
                        price: 0.5,
                        size: 20,
                        conditionId: "0xold",
                    },
                    {
                        id: "fresh_future",
                        timestamp: nowSec + 5,
                        side: "BUY",
                        price: 0.5,
                        size: 20,
                        conditionId: "0xfresh",
                    },
                ]),
                { status: 200, headers: { "content-type": "application/json" } }
            )
        )) as typeof globalThis.fetch;

    try {
        await adapter.start([target], (t) => {
            detected.push(t);
            return Promise.resolve();
        });
        assertEquals(detected.length, 1);
        assertEquals(detected[0]?.conditionId, "0xfresh");
    } finally {
        await adapter.stop();
        globalThis.fetch = origFetch;
    }
});

Deno.test("ApiBackendClientAdapter & ApiWebSocketClientAdapter - transmettent x-bot-api-key sur HTTP et WebSocket", async () => {
    const origFetch = globalThis.fetch;
    let capturedGetHeader = "";
    let capturedPostHeader = "";

    try {
        globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
            const headers = (init?.headers || {}) as Record<string, string>;
            const method = (init?.method || "GET").toUpperCase();
            if (method === "POST") {
                capturedPostHeader = headers["x-bot-api-key"] || "";
                return new Response(JSON.stringify({ success: true }), {
                    status: 200,
                    headers: { "content-type": "application/json" },
                });
            }
            capturedGetHeader = headers["x-bot-api-key"] || "";
            return new Response(JSON.stringify({ success: true, data: [] }), {
                status: 200,
                headers: { "content-type": "application/json" },
            });
        }) as typeof globalThis.fetch;

        const client = new ApiBackendClientAdapter("http://api:3000", "bot-secret-xyz");
        await client.getActiveTargets();
        await client.sendHeartbeat("1.0.0", true);
        assertEquals(capturedGetHeader, "bot-secret-xyz");
        assertEquals(capturedPostHeader, "bot-secret-xyz");
    } finally {
        globalThis.fetch = origFetch;
    }

    let capturedWsApiKey = "";
    let serverSocket: WebSocket | null = null;
    const server = Deno.serve({ port: 0, onListen() {} }, (req) => {
        capturedWsApiKey = req.headers.get("x-bot-api-key") || "";
        const { socket, response } = Deno.upgradeWebSocket(req);
        serverSocket = socket;
        socket.onmessage = () => {};
        return response;
    });

    const port = (server.addr as Deno.NetAddr).port;
    const wsClient = new ApiWebSocketClientAdapter(
        `ws://127.0.0.1:${port}`,
        "1.0.0",
        true,
        "bot-ws-secret-123"
    );

    try {
        await new Promise<void>((resolve) => {
            wsClient.onConnect(() => resolve());
            wsClient.connect();
        });
        assertEquals(capturedWsApiKey, "bot-ws-secret-123");
    } finally {
        wsClient.disconnect();
        const sock = serverSocket as WebSocket | null;
        if (sock && sock.readyState === WebSocket.OPEN) {
            await new Promise<void>((resolve) => {
                sock.onclose = () => resolve();
                sock.close();
            });
        }
        await server.shutdown();
    }
});

Deno.test("PolymarketApiTrackerAdapter - utilise limit=100, pagine sans boucle infinie (>10 trades) et alterne équitablement en round-robin", async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const addrBurst = "0x1111111111111111111111111111111111111111";
    const addrOther = "0x2222222222222222222222222222222222222222";
    const addrLoop = "0x3333333333333333333333333333333333333333";

    const makeTarget = (id: string, address: string): TargetTrader => ({
        id,
        address,
        alias: id,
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
    });

    const origFetch = globalThis.fetch;
    try {
        // 1. Capture des bursts (>10 trades) sur 2 pages + arrêt au watermark sans fetch page 3 + round-robin équitable
        const capturedUrls: URL[] = [];
        globalThis.fetch = (async (input: string | URL | Request) => {
            const url = new URL(
                typeof input === "string"
                    ? input
                    : input instanceof URL
                      ? input.toString()
                      : input.url
            );
            capturedUrls.push(url);
            const user = url.searchParams.get("user");
            const cursor = url.searchParams.get("cursor");

            if (user === addrBurst) {
                if (!cursor) {
                    const page1 = Array.from({ length: 15 }, (_, idx) => ({
                        id: `burst-${25 - idx}`,
                        timestamp: nowSec + 30 - idx,
                        side: "BUY",
                        price: 0.5,
                        size: 10,
                        condition_id: `0xcond_${25 - idx}`,
                        transaction_hash: `0xtx_${25 - idx}`,
                    }));
                    return new Response(
                        JSON.stringify({
                            data: page1,
                            pagination: { has_more: true, next_cursor: "cursor-page-2" },
                        }),
                        { status: 200, headers: { "content-type": "application/json" } }
                    );
                }
                if (cursor === "cursor-page-2") {
                    const page2Fresh = Array.from({ length: 10 }, (_, idx) => ({
                        id: `burst-${10 - idx}`,
                        timestamp: nowSec + 15 - idx,
                        side: "BUY",
                        price: 0.5,
                        size: 10,
                        condition_id: `0xcond_${10 - idx}`,
                        transaction_hash: `0xtx_${10 - idx}`,
                    }));
                    const staleItem = {
                        id: "burst-stale",
                        timestamp: nowSec - 60,
                        side: "BUY",
                        price: 0.5,
                        size: 10,
                        condition_id: "0xcond_stale",
                        transaction_hash: "0xtx_stale",
                    };
                    return new Response(
                        JSON.stringify({
                            data: [...page2Fresh, staleItem],
                            // Même avec has_more=true, la présence du trade <= watermark doit couper avant page 3
                            pagination: { has_more: true, next_cursor: "cursor-page-3" },
                        }),
                        { status: 200, headers: { "content-type": "application/json" } }
                    );
                }
                throw new Error("Ne devrait jamais fetcher cursor-page-3 après watermark");
            }

            return new Response(
                JSON.stringify({
                    data: [
                        {
                            id: "other-1",
                            timestamp: nowSec + 25,
                            side: "BUY",
                            price: 0.6,
                            size: 10,
                            condition_id: "0xcond_other",
                            transaction_hash: "0xtx_other",
                        },
                    ],
                }),
                { status: 200, headers: { "content-type": "application/json" } }
            );
        }) as typeof globalThis.fetch;

        const tracker = new PolymarketApiTrackerAdapter("https://data-api.polymarket.com", 60_000);
        const dispatchedIds: string[] = [];
        let markDone!: () => void;
        const done = new Promise<void>((resolve) => {
            markDone = resolve;
        });

        await tracker.start(
            [makeTarget("Burst", addrBurst), makeTarget("Other", addrOther)],
            async (t) => {
                dispatchedIds.push(t.id);
                if (dispatchedIds.length === 26) markDone();
            }
        );
        await done;
        await tracker.stop();

        assertEquals(capturedUrls[0]?.searchParams.get("limit"), "20");
        assertEquals(
            capturedUrls
                .find((u) => u.searchParams.get("cursor") === "cursor-page-2")
                ?.searchParams.get("limit"),
            "100"
        );
        assertEquals(
            capturedUrls.some((u) => u.searchParams.get("cursor") === "cursor-page-3"),
            false
        );
        assertEquals(dispatchedIds.length, 26);
        // Round-robin : Burst[0]=det_burst-1, puis Other[0]=det_other-1 AVANT Burst[1..24] !
        assertEquals(dispatchedIds[0], "det_burst-1");
        assertEquals(dispatchedIds[1], "det_other-1");
        assertEquals(dispatchedIds[2], "det_burst-2");
        assertEquals(dispatchedIds[25], "det_burst-25");

        // 2. Garde-fou anti boucle infinie : curseur dupliqué puis dépassement maxPages
        let duplicateCursorCalls = 0;
        globalThis.fetch = (async () => {
            duplicateCursorCalls++;
            return new Response(
                JSON.stringify({
                    data: [
                        {
                            id: `dup-${duplicateCursorCalls}`,
                            timestamp: nowSec + 50,
                            side: "BUY",
                            price: 0.5,
                            size: 10,
                            condition_id: "0xcond_dup",
                            transaction_hash: `0xtx_dup_${duplicateCursorCalls}`,
                        },
                    ],
                    pagination: { has_more: true, next_cursor: "stuck-same-cursor" },
                }),
                { status: 200, headers: { "content-type": "application/json" } }
            );
        }) as typeof globalThis.fetch;

        const loopTracker = new PolymarketApiTrackerAdapter(
            "https://data-api.polymarket.com",
            60_000,
            0,
            1,
            {
                maxPages: 3,
            }
        );
        await loopTracker.start([makeTarget("Loop", addrLoop)], async () => {});
        await loopTracker.stop();
        assertEquals(duplicateCursorCalls, 2); // page 1 sans cursor + page 2 avec "stuck-same-cursor", puis arrêt immédiat

        let uniqueCursorCalls = 0;
        globalThis.fetch = (async () => {
            uniqueCursorCalls++;
            return new Response(
                JSON.stringify({
                    data: [
                        {
                            id: `uniq-${uniqueCursorCalls}`,
                            timestamp: nowSec + 60,
                            side: "BUY",
                            price: 0.5,
                            size: 10,
                            condition_id: "0xcond_uniq",
                            transaction_hash: `0xtx_uniq_${uniqueCursorCalls}`,
                        },
                    ],
                    pagination: { has_more: true, next_cursor: `cursor-${uniqueCursorCalls}` },
                }),
                { status: 200, headers: { "content-type": "application/json" } }
            );
        }) as typeof globalThis.fetch;

        const boundedTracker = new PolymarketApiTrackerAdapter(
            "https://data-api.polymarket.com",
            60_000,
            0,
            1,
            { maxPages: 3 }
        );
        await boundedTracker.start([makeTarget("Bounded", addrLoop)], async () => {});
        await boundedTracker.stop();
        assertEquals(uniqueCursorCalls, 3);
    } finally {
        globalThis.fetch = origFetch;
    }
});
