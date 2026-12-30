import { assertEquals, assertRejects } from "jsr:@std/assert";
import {
    DEFAULT_RISK_CONFIG,
    type DetectedTrade,
    type ExecutedTrade,
    type OpenPosition,
    type TargetTrader,
} from "@lotso-trading/shared";
import { OrderPostStatus, OrderSide } from "@polymarket/client";
import { ReplicateTradeUseCase } from "../src/application/use-cases/replicate-trade.use-case.ts";
import {
    ceilPriceToTick,
    evaluateOrderBookSpread,
    floorPriceToTick,
    parseOrderBookSnapshot,
    walkOrderBookForBuy,
    walkOrderBookForSell,
} from "../src/common/orderbook-slippage.ts";
import type { IApiClientPort } from "../src/domain/ports/api-client.port.ts";
import type { IExecutorPort } from "../src/domain/ports/executor.port.ts";
import type { INotifierPort } from "../src/domain/ports/notifier.port.ts";
import { DryRunExecutorAdapter } from "../src/infrastructure/adapters/dry-run-executor.adapter.ts";
import { PolymarketClobAdapter } from "../src/infrastructure/adapters/polymarket-clob.adapter.ts";

function makeTarget(): TargetTrader {
    return {
        id: "t-ob",
        address: "0x4bfb41d5b3570defd03c39a9a4d8de6bd8b8982e",
        alias: "WhaleBook",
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
        id: "dt-ob-1",
        targetAddress: "0x4bfb41d5b3570defd03c39a9a4d8de6bd8b8982e",
        marketSlug: "ob-market",
        marketQuestion: "Orderbook test?",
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

Deno.test("orderbook-slippage - arrondi directionnel au tick (floor BUY / ceil SELL)", () => {
    // 0.3333 * 1.02 = 0.339966 -> floor 0.0001 = 0.3399 (jamais arrondi à 0.3400 au-dessus du cap)
    assertEquals(floorPriceToTick(0.3333 * 1.02, 0.0001), 0.3399);
    assertEquals(floorPriceToTick(0.515, 0.01), 0.51);
    assertEquals(floorPriceToTick(0.515, 0.001), 0.515);

    // 0.5335 -> ceil 0.01 = 0.54 (ne descend jamais sous le plancher vendeur)
    assertEquals(ceilPriceToTick(0.5335, 0.01), 0.54);
    assertEquals(ceilPriceToTick(0.5335, 0.0001), 0.5335);
    assertEquals(ceilPriceToTick(0.50001, 0.0001), 0.5001);
});

Deno.test("orderbook-slippage - trie le carnet, calcule le VWAP BUY/SELL et filtre les spreads pièges", () => {
    const book = parseOrderBookSnapshot(
        {
            asset_id: "tok-1",
            tick_size: "0.01",
            asks: [
                { price: "0.60", size: "50" },
                { price: "0.50", size: "10" }, // 5$ dispo à 0.50
                { price: "0.51", size: "10" }, // 5.10$ dispo à 0.51
            ],
            bids: [
                { price: "0.45", size: "30" },
                { price: "0.49", size: "10" },
            ],
        },
        "fallback"
    );
    assertEquals(book !== null, true);
    if (!book) return;
    assertEquals(book.asks[0]?.price, 0.5);
    assertEquals(book.bids[0]?.price, 0.49);
    assertEquals(book.tickSize, 0.01);

    // Cible 20$ avec maxPrice = 0.515 -> seuls 10.10$ dispo (5$@0.50 + 5.10$@0.51)
    const buyWalk = walkOrderBookForBuy(book, 20, 0.515);
    assertEquals(buyWalk.fillableUsdc, 10.1);
    assertEquals(buyWalk.fillableShares, 20);
    assertEquals(buyWalk.vwapPrice, 0.505);
    assertEquals(buyWalk.isPartial, true);

    // Vente 15 parts avec minPrice = 0.48 -> seules 10 parts vendables à 0.49
    const sellWalk = walkOrderBookForSell(book, 15, 0.48);
    assertEquals(sellWalk.fillableShares, 10);
    assertEquals(sellWalk.fillableUsdc, 4.9);
    assertEquals(sellWalk.vwapPrice, 0.49);
    assertEquals(sellWalk.isPartial, true);

    // Spread 1 tick à basse cote (0.04 / 0.05 = 20% mais 0.01 absolu) -> toléré
    assertEquals(evaluateOrderBookSpread(0.05, 0.04).isValid, true);
    // Spread large piège (0.38 / 0.50 = 24% et 0.12 absolu) -> rejeté
    const badSpread = evaluateOrderBookSpread(0.5, 0.38);
    assertEquals(badSpread.isValid, false);
    if (!badSpread.isValid) {
        assertEquals(badSpread.reason.startsWith("SPREAD_EXCESSIF"), true);
    }
});

Deno.test("ReplicateTradeUseCase - adapte le sizing FAK à la liquidité et rejette spread / poussière en SLIPPAGE", async () => {
    const recordedTrades: ExecutedTrade[] = [];
    const executedSizes: number[] = [];

    const apiClient: IApiClientPort = {
        getActiveTargets: () => Promise.resolve([]),
        getBotConfig: () =>
            Promise.resolve({
                ...DEFAULT_RISK_CONFIG,
                isBotRunning: true,
                dryRun: true,
                simulatedBalanceUsdc: 500,
                balancePercentPerTrade: 0.05, // 25$ demandés
                maxCapPerTradeUsdc: 50,
                maxExposurePerMarketUsdc: 100,
                maxExposurePerTargetUsdc: 200,
                maxSlippagePercent: 3, // maxPrice = 0.515
                minPrice: 0.05,
                maxPrice: 0.95,
                buyCooldownSeconds: 0,
            }),
        getOpenPosition: () => Promise.resolve(null),
        getAllOpenPositions: () => Promise.resolve([]),
        getMetrics: () =>
            Promise.resolve({
                realizedPnlUsdc: 0,
                dailyRealizedPnlUsdc: 0,
                peakRealizedPnlUsdc: 0,
                initialCapitalUsdc: 500,
                availableCashUsdc: 500,
            }),
        recordTrade: (t) => {
            recordedTrades.push(t);
            return Promise.resolve(t);
        },
        recordWhaleTrade: () => Promise.resolve(null),
        sendHeartbeat: () => Promise.resolve(),
        sendShutdown: () => Promise.resolve(),
    };

    const notifier: INotifierPort = {
        sendBuyAlert: () => Promise.resolve(),
        sendSellAlert: () => Promise.resolve(),
        sendRejectionAlert: () => Promise.resolve(),
        sendErrorAlert: () => Promise.resolve(),
    };

    const dryExecutor = new DryRunExecutorAdapter("https://clob.test", 500);
    const makeUseCase = (book: ReturnType<typeof parseOrderBookSnapshot>) => {
        const exec: IExecutorPort = {
            getAvailableBalanceUsdc: () => Promise.resolve(500),
            getCurrentBestPrice: () => Promise.resolve(book?.asks[0]?.price ?? 0.5),
            getOrderBookSnapshot: () => Promise.resolve(book),
            executeBuy: async (t, size, opts) => {
                executedSizes.push(size);
                return await dryExecutor.executeBuy(t, size, opts);
            },
            executeSell: (p, shares, price, addr, opts) =>
                dryExecutor.executeSell(p, shares, price, addr, opts),
        };
        return new ReplicateTradeUseCase(apiClient, exec, notifier);
    };

    // 1. Spread piège (ask=0.50, bid=0.35 -> 30%) -> rejet SPREAD_EXCESSIF
    await makeUseCase(
        parseOrderBookSnapshot(
            { asks: [{ price: 0.5, size: 100 }], bids: [{ price: 0.35, size: 100 }] },
            "t"
        )
    ).execute(makeTrade({ id: "dt-spread" }), makeTarget());
    assertEquals(recordedTrades[0]?.rejectionCategory, "SLIPPAGE");
    assertEquals(recordedTrades[0]?.rejectionReason?.startsWith("SPREAD_EXCESSIF"), true);

    // 2. Liquidité sous maxPrice < 1.00$ -> rejet LIQUIDITE_INSUFFISANTE_SOUS_SLIPPAGE
    await makeUseCase(
        parseOrderBookSnapshot(
            {
                asks: [
                    { price: 0.5, size: 1 }, // 0.50$ seulement !
                    { price: 0.55, size: 100 }, // au-dessus de maxPrice 0.515
                ],
                bids: [{ price: 0.49, size: 100 }],
            },
            "t"
        )
    ).execute(makeTrade({ id: "dt-dust" }), makeTarget());
    assertEquals(recordedTrades[1]?.rejectionCategory, "SLIPPAGE");
    assertEquals(
        recordedTrades[1]?.rejectionReason?.startsWith("LIQUIDITE_INSUFFISANTE_SOUS_SLIPPAGE"),
        true
    );

    // 3. Carnet fin (10.10$ dispo sous 0.515 sur 25$ demandés) -> taille FAK adaptée à 10.10$ + VWAP réel (0.505)
    const filled = await makeUseCase(
        parseOrderBookSnapshot(
            {
                asks: [
                    { price: 0.5, size: 10 }, // 5.00$
                    { price: 0.51, size: 10 }, // 5.10$
                    { price: 0.65, size: 100 }, // ignoré
                ],
                bids: [{ price: 0.49, size: 100 }],
            },
            "t"
        )
    ).execute(makeTrade({ id: "dt-partial" }), makeTarget());
    assertEquals(executedSizes, [10.1]);
    assertEquals(filled?.executedPrice, 0.505);
    assertEquals(filled?.costUsdc, 10.1);
});

Deno.test("DryRunExecutorAdapter.executeSell - simule le VWAP carnet et calcule le vrai slippage de vente", async () => {
    const pos: OpenPosition = {
        id: "pos-sell-1",
        conditionId: "0xcond",
        assetAddress: "123456789012345678901234567890",
        marketSlug: "m",
        marketQuestion: "Q?",
        outcomeLabel: "Yes",
        status: "OPEN",
        totalShares: 20,
        avgEntryPrice: 0.4,
        totalInvestedUsdc: 8,
        currentMarketPrice: 0.5,
        currentMarketValueUsdc: 10,
        unrealizedPnlUsdc: 2,
        unrealizedPnlPercent: 25,
        targetAddress: "0x1111111111111111111111111111111111111111",
        openedAt: Date.now() - 1000,
        updatedAt: Date.now(),
    };
    const book = parseOrderBookSnapshot(
        {
            bids: [
                { price: 0.5, size: 10 },
                { price: 0.49, size: 10 },
            ],
            asks: [{ price: 0.51, size: 20 }],
        },
        pos.assetAddress
    );
    const adapter = new DryRunExecutorAdapter("https://clob.test", 100);
    const sell = await adapter.executeSell(pos, 20, 0.5, pos.targetAddress, {
        maxSlippagePercent: 3,
        targetPrice: 0.5,
        orderBookSnapshot: book ?? undefined,
    });
    assertEquals(sell.executedPrice, 0.495);
    assertEquals(sell.slippagePercent, 1);
    assertEquals(sell.costUsdc, 9.9);
});

Deno.test("PolymarketClobAdapter - applique floorPriceToTick sur BUY et ceilPriceToTick sur SELL", async () => {
    const captured: Array<Record<string, unknown>> = [];
    const mockClient = {
        account: {
            signer: "0x0553E3e4cc3a66077F251A23A8742aE9231ae12B",
            wallet: "0x389baa41824c3d49e9dc9318c16461169a1f9cb9",
            walletType: 3,
        },
        fetchPrice: () => Promise.resolve("0.5"),
        placeMarketOrder: (req: unknown) => {
            const r = req as Record<string, unknown>;
            captured.push(r);
            return Promise.resolve({
                ok: true as const,
                orderId: "ord_tick_1" as never,
                status: OrderPostStatus.MATCHED,
                makingAmount: (r.side === OrderSide.BUY ? "10.00" : "10.00") as never,
                takingAmount: (r.side === OrderSide.BUY ? "20.00" : "5.00") as never,
                transactionsHashes: [],
                tradeIds: [],
            });
        },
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
            balanceFetcher: () => Promise.resolve({ balance: "10000000", allowances: {} }),
        }
    );

    await adapter.executeBuy(makeTrade({ price: 0.3333 }), 10, {
        maxSlippagePercent: 2,
        targetPrice: 0.3333,
        tickSize: 0.01,
    });
    assertEquals(captured[0]?.maxPrice, 0.33);

    await adapter.executeSell(
        {
            id: "p1",
            conditionId: "0xc",
            assetAddress: "123456789012345678901234567890",
            marketSlug: "m",
            marketQuestion: "Q?",
            outcomeLabel: "Yes",
            status: "OPEN",
            totalShares: 10,
            avgEntryPrice: 0.5,
            totalInvestedUsdc: 5,
            currentMarketPrice: 0.55,
            currentMarketValueUsdc: 5.5,
            unrealizedPnlUsdc: 0.5,
            unrealizedPnlPercent: 10,
            targetAddress: "0x1",
            openedAt: Date.now(),
            updatedAt: Date.now(),
        },
        10,
        0.55,
        "0x1",
        { maxSlippagePercent: 3, targetPrice: 0.55, tickSize: 0.01 }
    );
    assertEquals(captured[1]?.minPrice, 0.54);

    await assertRejects(
        () => adapter.executeBuy(makeTrade(), 0, { maxSlippagePercent: 2 }),
        Error,
        "CLOB_REJECTION"
    );
});

Deno.test("WHALE_SELL Option A - exécute autour du bestBid tout en mesurant le vrai slippage face au prix baleine", async () => {
    const pos: OpenPosition = {
        id: "pos-whale-sell-1",
        conditionId: "0xef4a879c31da19e9ec9959c0de93e5bb65c679d6c55e6e958121af0710125739",
        assetAddress: "123456789012345678901234567890",
        marketSlug: "wjc-fin-usa",
        marketQuestion: "World Juniors: Finland U20 vs. USA U20",
        outcomeLabel: "USA U20",
        status: "OPEN",
        totalShares: 15.91,
        avgEntryPrice: 0.629,
        totalInvestedUsdc: 10,
        currentMarketPrice: 0.227,
        currentMarketValueUsdc: 3.61,
        unrealizedPnlUsdc: -6.39,
        unrealizedPnlPercent: -63.9,
        targetAddress: "0x4bfb41d5b3570defd03c39a9a4d8de6bd8b8982e",
        openedAt: Date.now() - 10_000,
        updatedAt: Date.now(),
    };
    const book = parseOrderBookSnapshot(
        {
            tick_size: "0.001",
            bids: [{ price: "0.227", size: "100" }],
            asks: [{ price: "0.240", size: "100" }],
        },
        pos.assetAddress
    );

    // 1. ReplicateTradeUseCase + DryRunExecutorAdapter : exécute à 0.227, enregistre targetPrice=0.600 & slip=+62.1667%
    const recorded: ExecutedTrade[] = [];
    const dry = new DryRunExecutorAdapter("https://clob.test", 100);
    const apiClient: IApiClientPort = {
        getActiveTargets: () => Promise.resolve([]),
        getBotConfig: () =>
            Promise.resolve({
                ...DEFAULT_RISK_CONFIG,
                isBotRunning: true,
                dryRun: true,
                copySellOrders: true,
                maxSlippagePercent: 5,
            }),
        getOpenPosition: () => Promise.resolve(pos),
        getAllOpenPositions: () => Promise.resolve([pos]),
        getMetrics: () =>
            Promise.resolve({
                realizedPnlUsdc: 0,
                dailyRealizedPnlUsdc: 0,
                peakRealizedPnlUsdc: 0,
                initialCapitalUsdc: 100,
                availableCashUsdc: 100,
            }),
        recordTrade: (t) => {
            recorded.push(t);
            return Promise.resolve(t);
        },
        recordWhaleTrade: () => Promise.resolve(null),
        sendHeartbeat: () => Promise.resolve(),
        sendShutdown: () => Promise.resolve(),
    };
    const notifier: INotifierPort = {
        sendBuyAlert: () => Promise.resolve(),
        sendSellAlert: () => Promise.resolve(),
        sendRejectionAlert: () => Promise.resolve(),
        sendErrorAlert: () => Promise.resolve(),
    };
    const exec: IExecutorPort = {
        getAvailableBalanceUsdc: () => Promise.resolve(100),
        getCurrentBestPrice: () => Promise.resolve(0.227),
        getOrderBookSnapshot: () => Promise.resolve(book),
        executeBuy: (t, s, o) => dry.executeBuy(t, s, o),
        executeSell: (p, sh, mp, addr, o) => dry.executeSell(p, sh, mp, addr, o),
    };
    const useCase = new ReplicateTradeUseCase(apiClient, exec, notifier);
    const sell = await useCase.execute(
        makeTrade({
            id: "dt-whale-sell",
            side: "SELL",
            price: 0.6,
            sizeShares: 1000,
            sizeUsdc: 600,
        }),
        makeTarget()
    );
    assertEquals(sell?.status, "FILLED");
    assertEquals(sell?.targetPrice, 0.6);
    assertEquals(sell?.executedPrice, 0.227);
    assertEquals(sell?.slippagePercent, 62.1667);
    assertEquals(recorded[0]?.targetPrice, 0.6);
    assertEquals(recorded[0]?.slippagePercent, 62.1667);

    // 2. Sans minPriceReference (ex. RESOLVED_WIN hybride minHybridPrice=0.99), le garde-fou bloque toujours
    await assertRejects(
        () =>
            dry.executeSell(pos, 10, 0.5, pos.targetAddress, {
                maxSlippagePercent: 0,
                targetPrice: 0.99,
            }),
        Error,
        "CLOB_REJECTION"
    );

    // 3. PolymarketClobAdapter : minPrice calculé depuis minPriceReference (0.227), targetPrice/slippage depuis 0.600
    const captured: Array<Record<string, unknown>> = [];
    const mockClient = {
        account: {
            signer: "0x0553E3e4cc3a66077F251A23A8742aE9231ae12B",
            wallet: "0x389baa41824c3d49e9dc9318c16461169a1f9cb9",
            walletType: 3,
        },
        fetchPrice: () => Promise.resolve("0.227"),
        placeMarketOrder: (req: unknown) => {
            captured.push(req as Record<string, unknown>);
            return Promise.resolve({
                ok: true as const,
                orderId: "ord_whale_sell" as never,
                status: OrderPostStatus.MATCHED,
                makingAmount: "10.00" as never,
                takingAmount: "2.27" as never,
                transactionsHashes: [],
                tradeIds: [],
            });
        },
    };
    const clob = new PolymarketClobAdapter(
        "https://clob.test",
        "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80",
        1,
        undefined,
        undefined,
        undefined,
        {
            clientFactory: () => Promise.resolve(mockClient),
            balanceFetcher: () => Promise.resolve({ balance: "10000000", allowances: {} }),
        }
    );
    const liveSell = await clob.executeSell(pos, 10, 0.227, pos.targetAddress, {
        maxSlippagePercent: 5,
        targetPrice: 0.6,
        minPriceReference: 0.227,
        tickSize: 0.001,
    });
    assertEquals(captured[0]?.minPrice, 0.216); // ceil(0.227 * 0.95, 0.001) = 0.216
    assertEquals(liveSell.targetPrice, 0.6);
    assertEquals(liveSell.executedPrice, 0.227);
    assertEquals(Math.round(liveSell.slippagePercent * 100) / 100, 62.17);
});
