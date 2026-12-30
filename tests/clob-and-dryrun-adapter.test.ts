import { assertEquals, assertExists, assertRejects } from "jsr:@std/assert";
import type { DetectedTrade } from "@lotso-trading/shared";
import { OrderPostStatus, OrderSide } from "@polymarket/client";
import { parseOrderBookSnapshot } from "../src/common/orderbook-slippage.ts";
import type { BuyExecutionResult } from "../src/domain/ports/executor.port.ts";
import { ApiBackendClientAdapter } from "../src/infrastructure/adapters/api-backend-client.adapter.ts";
import { DryRunExecutorAdapter } from "../src/infrastructure/adapters/dry-run-executor.adapter.ts";
import { PolymarketClobAdapter } from "../src/infrastructure/adapters/polymarket-clob.adapter.ts";

function makeTrade(overrides?: Partial<DetectedTrade>): DetectedTrade {
    return {
        id: "det_adapter_1",
        targetAddress: "0x4bfb41d5b3570defd03c39a9a4d8de6bd8b8982e",
        marketSlug: "adapter-test-market",
        marketQuestion: "Will maker GTC work?",
        conditionId: "0xcond_adapter",
        assetAddress: "123456789012345678901234567890",
        outcomeIndex: 0,
        outcomeLabel: "Yes",
        side: "BUY",
        price: 0.52,
        sizeShares: 100,
        sizeUsdc: 52,
        detectedAt: Date.now(),
        source: "POLYMARKET_API",
        ...overrides,
    };
}

Deno.test("parseOrderBookSnapshot & getOrderBookSnapshot - calcule bestBid, bestAsk et spreadPoints", async () => {
    const parsed = parseOrderBookSnapshot(
        {
            bids: [
                { price: "0.49", size: "40" },
                { price: "0.51", size: "20" },
            ],
            asks: [
                { price: "0.56", size: "15" },
                { price: "0.53", size: "30" },
            ],
            tick_size: "0.01",
        },
        "tok_1"
    );

    assertExists(parsed);
    assertEquals(parsed.bestBid, 0.51);
    assertEquals(parsed.bestAsk, 0.53);
    assertEquals(parsed.spreadPoints, 2);

    const adapter = new PolymarketClobAdapter(
        "https://clob.test",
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
                    fetchPrice: () => Promise.resolve("0.53"),
                    fetchOrderBook: () =>
                        Promise.resolve({
                            bids: [{ price: "0.15", size: "100" }],
                            asks: [{ price: "0.16", size: "100" }],
                            tickSize: 0.01,
                        }),
                    placeMarketOrder: () => Promise.reject(new Error("unused")),
                }),
            balanceFetcher: () => Promise.resolve({ balance: "50000000", allowances: {} }),
        }
    );

    const book = await adapter.getOrderBookSnapshot("tok_low");
    assertExists(book);
    assertEquals(book.bestBid, 0.15);
    assertEquals(book.bestAsk, 0.16);
    assertEquals(book.spreadPoints, 1);
});

Deno.test("PolymarketClobAdapter - GTC placeLimitOrder (postOnly, tick offset, MATCHED vs LIVE/DELAYED), getMakerOrderStatus & cancelMakerOrder", async () => {
    const limitRequests: Array<Record<string, unknown>> = [];
    const canceledIds: string[] = [];
    let nextStatus = OrderPostStatus.LIVE;
    let nextMaking = "0";
    let nextTaking = "0";
    let orderStatusLookup = {
        id: "ord_gtc_1",
        status: "LIVE",
        price: "0.52",
        originalSize: "19.23",
        sizeMatched: "10.00",
    };

    const mockClient = {
        account: {
            signer: "0x0553E3e4cc3a66077F251A23A8742aE9231ae12B",
            wallet: "0x389baa41824c3d49e9dc9318c16461169a1f9cb9",
            walletType: 3,
        },
        fetchPrice: () => Promise.resolve("0.53"),
        placeMarketOrder: () =>
            Promise.resolve({
                ok: true as const,
                orderId: "ord_fak_unmatched" as never,
                status: OrderPostStatus.LIVE,
                makingAmount: "0" as never,
                takingAmount: "0" as never,
                transactionsHashes: [],
                tradeIds: [],
            }),
        placeLimitOrder: (req: unknown) => {
            limitRequests.push(req as Record<string, unknown>);
            return Promise.resolve({
                ok: true as const,
                orderId: "ord_gtc_1" as never,
                status: nextStatus,
                makingAmount: nextMaking as never,
                takingAmount: nextTaking as never,
                transactionsHashes: nextStatus === OrderPostStatus.MATCHED ? ["0xmatched"] : [],
                tradeIds: [],
            });
        },
        fetchOrder: (req: { orderId: string }) =>
            Promise.resolve({ ...orderStatusLookup, id: req.orderId }),
        cancelOrder: (req: { orderId: string }) => {
            canceledIds.push(req.orderId);
            return Promise.resolve({ canceled: [req.orderId], notCanceled: {} });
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
            clientFactory: () => Promise.resolve(mockClient as never),
            balanceFetcher: () => Promise.resolve({ balance: "50000000", allowances: {} }),
        }
    );

    const book = parseOrderBookSnapshot(
        {
            bids: [{ price: "0.51", size: "50" }],
            asks: [{ price: "0.54", size: "50" }],
            tick_size: "0.01",
        },
        "123456789012345678901234567890"
    );
    assertExists(book);

    // 1. GTC postOnly=true + offset +1 tick -> 0.51 + 0.01 = 0.52, LIVE -> pendingMakerOrder
    const resting: BuyExecutionResult = await adapter.executeBuy(makeTrade(), 10, {
        orderType: "GTC",
        makerPostOnly: true,
        makerPriceOffsetTicks: 1,
        makerRestTimeoutSeconds: 30,
        orderBookSnapshot: book,
        tickSize: 0.01,
    });
    assertEquals(limitRequests[0]?.side, OrderSide.BUY);
    assertEquals(limitRequests[0]?.price, 0.52);
    assertEquals(limitRequests[0]?.postOnly, true);
    assertEquals(resting.status, "EXECUTING");
    assertEquals(resting.orderExecutionType, "GTC");
    assertExists(resting.pendingMakerOrder);
    assertEquals(resting.pendingMakerOrder.orderId, "ord_gtc_1");
    assertEquals(resting.pendingMakerOrder.limitPrice, 0.52);
    assertEquals(resting.pendingMakerOrder.timeoutSeconds, 30);

    // 2. GTC immediate MATCHED -> FILLED sans pendingMakerOrder
    nextStatus = OrderPostStatus.MATCHED;
    nextMaking = "10.00";
    nextTaking = "19.23";
    const immediate = await adapter.executeBuy(makeTrade({ price: 0.54 }), 10, {
        orderType: "GTC",
        makerPostOnly: false,
        makerPriceOffsetTicks: -1,
        orderBookSnapshot: book,
        tickSize: 0.01,
    });
    assertEquals(limitRequests[1]?.price, 0.53); // trade.price (0.54) - 0.01
    assertEquals(limitRequests[1]?.postOnly, false);
    assertEquals(immediate.status, "FILLED");
    assertEquals(immediate.orderExecutionType, "GTC");
    assertEquals(immediate.pendingMakerOrder, undefined);

    // 3. getMakerOrderStatus & cancelMakerOrder
    const status = await adapter.getMakerOrderStatus("ord_gtc_1");
    assertEquals(status.filledShares, 10);
    assertEquals(status.limitPrice, 0.52);
    await adapter.cancelMakerOrder("ord_gtc_1");
    assertEquals(canceledIds, ["ord_gtc_1"]);

    // 4. FAK non rempli taggé FAK_NOT_FILLED vs erreur technique taggée CLOB_EXECUTION_ERROR
    await assertRejects(
        () => adapter.executeBuy(makeTrade(), 10, { orderType: "FAK", maxSlippagePercent: 2 }),
        Error,
        "FAK_NOT_FILLED"
    );

    mockClient.placeLimitOrder = () =>
        Promise.resolve({
            ok: false as const,
            code: "market_not_ready" as never,
            message: "Upstream error",
        } as never);
    await assertRejects(
        () => adapter.executeBuy(makeTrade(), 10, { orderType: "GTC", orderBookSnapshot: book }),
        Error,
        "CLOB_EXECUTION_ERROR"
    );

    orderStatusLookup = { ...orderStatusLookup };
});

Deno.test("DryRunExecutorAdapter & ApiBackendClientAdapter - GTC dry-run + endpoints circuit breaker / mark-prices / streaks", async () => {
    const origFetch = globalThis.fetch;
    const calls: Array<{ url: string; method: string; body?: string }> = [];

    try {
        globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
            const url = String(input);
            calls.push({
                url,
                method: init?.method ?? "GET",
                body: typeof init?.body === "string" ? init.body : undefined,
            });
            if (url.includes("/book")) {
                return Promise.resolve(
                    new Response(
                        JSON.stringify({
                            bids: [{ price: "0.50", size: "100" }],
                            asks: [{ price: "0.55", size: "100" }],
                            tick_size: "0.01",
                        }),
                        { status: 200, headers: { "content-type": "application/json" } }
                    )
                );
            }
            if (url.includes("/api/metrics")) {
                return Promise.resolve(
                    new Response(
                        JSON.stringify({
                            success: true,
                            data: { realizedPnlUsdc: 10, consecutiveWins: 4, consecutiveLosses: 0 },
                        }),
                        { status: 200, headers: { "content-type": "application/json" } }
                    )
                );
            }
            return Promise.resolve(
                new Response(JSON.stringify({ success: true, data: { updatedCount: 1 } }), {
                    status: 200,
                    headers: { "content-type": "application/json" },
                })
            );
        }) as typeof fetch;

        const dry = new DryRunExecutorAdapter("https://clob.test", 500);
        const book = await dry.getOrderBookSnapshot("tok_dry");
        assertExists(book);
        assertEquals(book.spreadPoints, 5);

        // GTC en dryRun où bestAsk (0.55) > limitPrice (0.50) -> pendingMakerOrder sans débiter le solde tout de suite
        const resting = await dry.executeBuy(makeTrade(), 10, {
            orderType: "GTC",
            makerPostOnly: true,
            makerPriceOffsetTicks: 0,
            makerRestTimeoutSeconds: 20,
            orderBookSnapshot: book,
            tickSize: 0.01,
        });
        assertEquals(resting.status, "EXECUTING");
        assertExists(resting.pendingMakerOrder);
        assertEquals(resting.pendingMakerOrder.limitPrice, 0.5);
        assertEquals(await dry.getAvailableBalanceUsdc(), 500);

        // GTC en dryRun où bestAsk (0.55) <= limitPrice (0.56) -> rempli immédiatement
        const filled = await dry.executeBuy(makeTrade({ price: 0.56 }), 10, {
            orderType: "GTC",
            makerPostOnly: false,
            orderBookSnapshot: book,
            tickSize: 0.01,
        });
        assertEquals(filled.status, "FILLED");
        assertEquals(filled.pendingMakerOrder, undefined);

        // ApiBackendClientAdapter nouveaux endpoints
        const client = new ApiBackendClientAdapter("http://api:3000", "bot-key");
        const metrics = await client.getMetrics(true);
        assertEquals(metrics?.consecutiveWins, 4);
        assertEquals(metrics?.consecutiveLosses, 0);

        await client.recordTargetFailure("0x4bfb41d5b3570defd03c39a9a4d8de6bd8b8982e", {
            isDryRun: true,
            reason: "NET_ERR",
            maxConsecutiveFailures: 3,
            cooldownMinutes: 30,
        });
        await client.recordTargetSuccess("0x4bfb41d5b3570defd03c39a9a4d8de6bd8b8982e", {
            isDryRun: true,
        });
        await client.updatePositionMarkPrices([
            {
                conditionId: "0xc1",
                assetAddress: "123",
                isDryRun: true,
                currentMarketPrice: 0.7,
                peakMarketPrice: 0.75,
                peakMarketPriceAt: Date.now(),
            },
        ]);

        assertEquals(
            calls.some((c) => c.url.includes("/circuit-breaker/failure") && c.method === "POST"),
            true
        );
        assertEquals(
            calls.some((c) => c.url.includes("/circuit-breaker/success") && c.method === "POST"),
            true
        );
        assertEquals(
            calls.some((c) => c.url.includes("/api/positions/mark-prices") && c.method === "PATCH"),
            true
        );
    } finally {
        globalThis.fetch = origFetch;
    }
});
