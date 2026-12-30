import { assertEquals, assertExists } from "jsr:@std/assert";
import type { DetectedTrade, TargetTrader } from "@lotso-trading/shared";
import { encodeAbiParameters } from "viem";
import {
    ClobOrderBookWsAdapter,
    type ClobWsClientLike,
} from "../src/infrastructure/adapters/clob-orderbook-ws.adapter.ts";
import {
    DEFAULT_ADDITIONAL_EXCHANGE_ADDRESSES,
    decodeOrderFilledLog,
    ORDER_FILLED_TOPIC_V1,
    ORDER_FILLED_TOPIC_V2,
    PolygonRpcTrackerAdapter,
    padAddressToTopic,
    type RawRpcLog,
    type TokenMarketMetadata,
    type WatchEventParamsLike,
} from "../src/infrastructure/adapters/polygon-rpc-tracker.adapter.ts";

const EXCHANGE_V2 = "0xE111180000d2663C0091e4f400237545B87B996B";
const NEG_RISK_V2 = "0xe2222d279d744050d28e00520010520000310F59";
const WHALE_MAKER = "0x1111111111111111111111111111111111111111";
const WHALE_PROXY = "0x2222222222222222222222222222222222222222";
const WHALE_TAKER = "0x3333333333333333333333333333333333333333";
const OTHER_USER = "0x4444444444444444444444444444444444444444";
const ORDER_HASH = `0x${"a".repeat(64)}` as const;
const TX_HASH = `0x${"b".repeat(64)}` as const;
const CONDITION_ID = `0x${"c".repeat(64)}`;
const TOKEN_ID = 123456789012345678901234567890n;
const ZERO_BYTES32 = `0x${"0".repeat(64)}` as const;

function makeV1Log(params: {
    maker?: string;
    taker?: string;
    makerAssetId: bigint;
    takerAssetId: bigint;
    makerAmountFilled: bigint;
    takerAmountFilled: bigint;
    fee?: bigint;
    logIndex?: number;
}): RawRpcLog {
    const makerTopic = padAddressToTopic(params.maker ?? WHALE_MAKER);
    const takerTopic = padAddressToTopic(params.taker ?? OTHER_USER);
    assertExists(makerTopic);
    assertExists(takerTopic);

    const data = encodeAbiParameters(
        [
            { type: "uint256" },
            { type: "uint256" },
            { type: "uint256" },
            { type: "uint256" },
            { type: "uint256" },
        ],
        [
            params.makerAssetId,
            params.takerAssetId,
            params.makerAmountFilled,
            params.takerAmountFilled,
            params.fee ?? 100_000n,
        ]
    );

    return {
        address: EXCHANGE_V2,
        topics: [ORDER_FILLED_TOPIC_V1, ORDER_HASH, makerTopic, takerTopic],
        data,
        transactionHash: TX_HASH,
        logIndex: params.logIndex ?? 0,
        blockNumber: 70_000_001n,
    };
}

function makeV2Log(params: {
    maker?: string;
    taker?: string;
    side: 0 | 1;
    tokenId?: bigint;
    makerAmountFilled: bigint;
    takerAmountFilled: bigint;
    fee?: bigint;
    logIndex?: number;
}): RawRpcLog {
    const makerTopic = padAddressToTopic(params.maker ?? WHALE_MAKER);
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
            params.tokenId ?? TOKEN_ID,
            params.makerAmountFilled,
            params.takerAmountFilled,
            params.fee ?? 50_000n,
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

function makeTarget(address: string, proxyAddress?: string, enabled = true): TargetTrader {
    return {
        id: `tgt_${address.slice(2, 8)}`,
        address,
        proxyAddress,
        alias: "TestWhale",
        enabled,
        weightMultiplier: 1,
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

class FakeWsSocket implements ClobWsClientLike {
    readonly sent: string[] = [];
    closed = false;
    private readonly listeners = new Map<string, Array<(...args: unknown[]) => void>>();

    on(event: string, listener: (...args: unknown[]) => void): unknown {
        const current = this.listeners.get(event) ?? [];
        current.push(listener);
        this.listeners.set(event, current);
        return this;
    }

    send(data: string): void {
        this.sent.push(data);
    }

    close(): void {
        this.closed = true;
        this.emit("close");
    }

    emit(event: string, ...args: unknown[]): void {
        for (const listener of this.listeners.get(event) ?? []) {
            listener(...args);
        }
    }
}

Deno.test("decodeOrderFilledLog - décode V1 et V2 BUY/SELL (maker & taker) et vérifie topics[1..3]", () => {
    // V1 : makerAssetId = 0 => maker BUY, taker SELL
    const v1Buy = decodeOrderFilledLog(
        makeV1Log({
            makerAssetId: 0n,
            takerAssetId: TOKEN_ID,
            makerAmountFilled: 25_000_000n, // 25 USDC
            takerAmountFilled: 50_000_000n, // 50 shares -> price 0.50
            fee: 250_000n,
        })
    );
    assertExists(v1Buy);
    assertEquals(v1Buy.version, "V1");
    assertEquals(v1Buy.orderHash, ORDER_HASH);
    assertEquals(v1Buy.maker, WHALE_MAKER);
    assertEquals(v1Buy.taker, OTHER_USER);
    assertEquals(v1Buy.tokenId, TOKEN_ID.toString());
    assertEquals(v1Buy.makerSide, "BUY");
    assertEquals(v1Buy.takerSide, "SELL");
    assertEquals(v1Buy.sizeUsdc, 25);
    assertEquals(v1Buy.sizeShares, 50);
    assertEquals(v1Buy.price, 0.5);
    assertEquals(v1Buy.feeUsdc, 0.25);

    // V1 : takerAssetId = 0 => maker SELL, taker BUY
    const v1Sell = decodeOrderFilledLog(
        makeV1Log({
            makerAssetId: TOKEN_ID,
            takerAssetId: 0n,
            makerAmountFilled: 40_000_000n, // 40 shares
            takerAmountFilled: 30_000_000n, // 30 USDC -> price 0.75
        })
    );
    assertExists(v1Sell);
    assertEquals(v1Sell.makerSide, "SELL");
    assertEquals(v1Sell.takerSide, "BUY");
    assertEquals(v1Sell.sizeShares, 40);
    assertEquals(v1Sell.sizeUsdc, 30);
    assertEquals(v1Sell.price, 0.75);

    // V2 : side = 0 => maker BUY, taker SELL
    const v2Buy = decodeOrderFilledLog(
        makeV2Log({
            side: 0,
            makerAmountFilled: 12_000_000n, // 12 USDC
            takerAmountFilled: 30_000_000n, // 30 shares -> price 0.40
        })
    );
    assertExists(v2Buy);
    assertEquals(v2Buy.version, "V2");
    assertEquals(v2Buy.makerSide, "BUY");
    assertEquals(v2Buy.takerSide, "SELL");
    assertEquals(v2Buy.price, 0.4);
    assertEquals(v2Buy.sizeUsdc, 12);
    assertEquals(v2Buy.sizeShares, 30);

    // V2 : side = 1 => maker SELL, taker BUY
    const v2Sell = decodeOrderFilledLog(
        makeV2Log({
            side: 1,
            makerAmountFilled: 20_000_000n, // 20 shares
            takerAmountFilled: 5_000_000n, // 5 USDC -> price 0.25
        })
    );
    assertExists(v2Sell);
    assertEquals(v2Sell.makerSide, "SELL");
    assertEquals(v2Sell.takerSide, "BUY");
    assertEquals(v2Sell.price, 0.25);
});

Deno.test("decodeOrderFilledLog - rejette prix invalides (<=0, >=1), tailles nulles et layouts invalides", () => {
    // Prix = 1.0 (invalide)
    assertEquals(
        decodeOrderFilledLog(
            makeV1Log({
                makerAssetId: 0n,
                takerAssetId: TOKEN_ID,
                makerAmountFilled: 10_000_000n,
                takerAmountFilled: 10_000_000n,
            })
        ),
        null
    );

    // Prix > 1 (invalide)
    assertEquals(
        decodeOrderFilledLog(
            makeV2Log({
                side: 0,
                makerAmountFilled: 12_000_000n,
                takerAmountFilled: 10_000_000n,
            })
        ),
        null
    );

    // Taille nulle
    assertEquals(
        decodeOrderFilledLog(
            makeV2Log({
                side: 1,
                makerAmountFilled: 0n,
                takerAmountFilled: 5_000_000n,
            })
        ),
        null
    );

    // Trop peu de topics (ancien bug topic[1]/topic[2])
    const truncated = makeV1Log({
        makerAssetId: 0n,
        takerAssetId: TOKEN_ID,
        makerAmountFilled: 5_000_000n,
        takerAmountFilled: 10_000_000n,
    });
    assertEquals(
        decodeOrderFilledLog({ ...truncated, topics: truncated.topics.slice(0, 3) }),
        null
    );

    // V1 sans assetId collateral (0)
    assertEquals(
        decodeOrderFilledLog(
            makeV1Log({
                makerAssetId: TOKEN_ID,
                takerAssetId: TOKEN_ID + 1n,
                makerAmountFilled: 5_000_000n,
                takerAmountFilled: 10_000_000n,
            })
        ),
        null
    );

    // Topic0 inconnu
    assertEquals(
        decodeOrderFilledLog({
            ...truncated,
            topics: [ZERO_BYTES32, ...truncated.topics.slice(1)],
        }),
        null
    );
});

Deno.test("PolygonRpcTrackerAdapter - filtrage watchEvent, rebind updateTargets, metadata cache & émission maker/taker", async () => {
    const watchCalls: WatchEventParamsLike[] = [];
    let unwatchCount = 0;
    let resolverCalls = 0;
    const emitted: DetectedTrade[] = [];

    const metadata: TokenMarketMetadata = {
        conditionId: CONDITION_ID,
        marketSlug: "btc-100k",
        eventSlug: "crypto-2026",
        marketQuestion: "Will BTC hit 100k?",
        outcomeIndex: 0,
        outcomeLabel: "Yes",
        groupItemTitle: "BTC",
        eventTitle: "Crypto 2026",
        outcomeOptions: ["Yes", "No"],
    };

    const adapter = new PolygonRpcTrackerAdapter(
        "https://polygon-rpc.test",
        EXCHANGE_V2,
        "wss://polygon-ws.test",
        false,
        {
            negRiskExchangeAddress: NEG_RISK_V2,
            metadataResolver: (tokenId) => {
                resolverCalls++;
                assertEquals(tokenId, TOKEN_ID.toString());
                return Promise.resolve(metadata);
            },
            clientFactory: () => ({
                watchEvent: (params) => {
                    watchCalls.push(params);
                    return () => {
                        unwatchCount++;
                    };
                },
            }),
            now: () => 1_750_000_000_000,
        }
    );

    const target1 = makeTarget(WHALE_MAKER, WHALE_PROXY);
    const target2 = makeTarget(WHALE_TAKER);

    await adapter.start([target1], (trade) => {
        emitted.push(trade);
        return Promise.resolve();
    });

    // 4 souscriptions typées : V2 maker/taker + V1 maker/taker sur CTF + NegRisk + exchanges V2 additionnels (0xe333...)
    assertEquals(watchCalls.length, 4);
    assertEquals(watchCalls[0]?.address, [
        EXCHANGE_V2.toLowerCase() as `0x${string}`,
        NEG_RISK_V2.toLowerCase() as `0x${string}`,
        ...DEFAULT_ADDITIONAL_EXCHANGE_ADDRESSES,
    ]);
    assertEquals("maker" in (watchCalls[0]?.args ?? {}), true);
    assertEquals("taker" in (watchCalls[1]?.args ?? {}), true);
    assertEquals("maker" in (watchCalls[2]?.args ?? {}), true);
    assertEquals("taker" in (watchCalls[3]?.args ?? {}), true);

    // Log proxy maker BUY -> émis avec canonical targetAddress = target1.address, metadata résolues
    watchCalls[0]?.onLogs([
        makeV2Log({
            maker: WHALE_PROXY,
            taker: OTHER_USER,
            side: 0,
            makerAmountFilled: 10_000_000n,
            takerAmountFilled: 25_000_000n,
            logIndex: 7,
        }),
    ]);
    await new Promise((r) => setTimeout(r, 20));
    assertEquals(emitted.length, 1);
    assertEquals(emitted[0]?.source, "POLYGON_RPC");
    assertEquals(emitted[0]?.targetAddress, WHALE_MAKER);
    assertEquals(emitted[0]?.side, "BUY");
    assertEquals(emitted[0]?.price, 0.4);
    assertEquals(emitted[0]?.conditionId, CONDITION_ID);
    assertEquals(emitted[0]?.outcomeLabel, "Yes");
    assertEquals(resolverCalls, 1);

    // Rebind uniquement si la liste de cibles change
    adapter.updateTargets([target1]);
    assertEquals(watchCalls.length, 4);
    assertEquals(unwatchCount, 0);

    adapter.updateTargets([target1, target2]);
    assertEquals(watchCalls.length, 8);
    assertEquals(unwatchCount, 4);

    // Log whale-vs-whale (maker = target1 SELL, taker = target2 BUY) :
    // doit émettre les DEUX trades en réutilisant le cache métadonnées (resolverCalls reste à 1)
    const sharedLog = makeV2Log({
        maker: WHALE_MAKER,
        taker: WHALE_TAKER,
        side: 1,
        makerAmountFilled: 50_000_000n,
        takerAmountFilled: 30_000_000n,
        logIndex: 8,
    });
    watchCalls[4]?.onLogs([sharedLog]);
    watchCalls[5]?.onLogs([sharedLog]);
    await new Promise((r) => setTimeout(r, 20));

    assertEquals(resolverCalls, 1);
    assertEquals(emitted.length, 3);
    const sellTrade = emitted.find((t) => t.targetAddress === WHALE_MAKER && t.side === "SELL");
    const buyTrade = emitted.find((t) => t.targetAddress === WHALE_TAKER && t.side === "BUY");
    assertExists(sellTrade);
    assertExists(buyTrade);
    assertEquals(sellTrade.price, 0.6);
    assertEquals(buyTrade.price, 0.6);

    // Ignorer un fill où maker/taker est le contrat exchange lui-même
    const selfCount = await adapter.handleLog(
        makeV2Log({
            maker: EXCHANGE_V2,
            taker: EXCHANGE_V2,
            side: 0,
            makerAmountFilled: 10_000_000n,
            takerAmountFilled: 20_000_000n,
        }),
        (trade) => {
            emitted.push(trade);
            return Promise.resolve();
        }
    );
    assertEquals(selfCount, 0);

    await adapter.stop();
    assertEquals(unwatchCount, 8);
});

Deno.test("PolygonRpcTrackerAdapter - cache métadonnées (single-flight, negative TTL, Gamma API)", async () => {
    let fakeNow = 2_000_000;
    let fetchCount = 0;
    let failGamma = true;
    const origFetch = globalThis.fetch;
    const emitted: DetectedTrade[] = [];

    globalThis.fetch = ((input: string | URL | Request) => {
        fetchCount++;
        const url = String(input);
        assertEquals(url.includes("clob_token_ids="), true);
        if (failGamma) {
            return Promise.resolve(new Response("error", { status: 503 }));
        }
        return Promise.resolve(
            new Response(
                JSON.stringify([
                    {
                        conditionId: CONDITION_ID,
                        slug: "eth-5k",
                        question: "Will ETH hit 5k?",
                        clobTokenIds: JSON.stringify(["99999", TOKEN_ID.toString()]),
                        outcomes: JSON.stringify(["Yes", "No"]),
                        groupItemTitle: "ETH 5k",
                        events: [{ slug: "crypto-targets", title: "Crypto Targets" }],
                    },
                ]),
                { status: 200, headers: { "content-type": "application/json" } }
            )
        );
    }) as typeof fetch;

    try {
        const adapter = new PolygonRpcTrackerAdapter(
            "https://polygon-rpc.test",
            EXCHANGE_V2,
            undefined,
            false,
            {
                gammaApiUrl: "https://gamma.test",
                negativeCacheTtlMs: 10_000,
                now: () => fakeNow,
                clientFactory: () => ({ watchEvent: () => () => {} }),
            }
        );

        await adapter.start([makeTarget(WHALE_MAKER)], (trade) => {
            emitted.push(trade);
            return Promise.resolve();
        });

        const log1 = makeV2Log({
            maker: WHALE_MAKER,
            taker: OTHER_USER,
            side: 0,
            makerAmountFilled: 5_000_000n,
            takerAmountFilled: 10_000_000n,
            logIndex: 10,
        });
        const log2 = makeV2Log({
            maker: WHALE_MAKER,
            taker: OTHER_USER,
            side: 0,
            makerAmountFilled: 6_000_000n,
            takerAmountFilled: 12_000_000n,
            logIndex: 11,
        });

        // 2 logs simultanés -> 1 seul appel Gamma (single-flight), erreur mise en cache négatif
        const [r1, r2] = await Promise.all([
            adapter.handleLog(log1, (t) => {
                emitted.push(t);
                return Promise.resolve();
            }),
            adapter.handleLog(log2, (t) => {
                emitted.push(t);
                return Promise.resolve();
            }),
        ]);
        assertEquals(r1, 0);
        assertEquals(r2, 0);
        assertEquals(fetchCount, 1);

        // Pendant le TTL négatif -> pas de nouvel appel
        fakeNow += 5_000;
        await adapter.handleLog(log1, (t) => {
            emitted.push(t);
            return Promise.resolve();
        });
        assertEquals(fetchCount, 1);

        // Après expiration du TTL négatif -> Gamma réussit, index 1 ("No") résolu
        failGamma = false;
        fakeNow += 6_000;
        const r3 = await adapter.handleLog(log1, (t) => {
            emitted.push(t);
            return Promise.resolve();
        });
        assertEquals(r3, 1);
        assertEquals(fetchCount, 2);
        assertEquals(emitted[0]?.outcomeIndex, 1);
        assertEquals(emitted[0]?.outcomeLabel, "No");
        assertEquals(emitted[0]?.eventSlug, "crypto-targets");
        assertEquals(emitted[0]?.marketSlug, "eth-5k");

        await adapter.stop();
    } finally {
        globalThis.fetch = origFetch;
    }
});

Deno.test("ClobOrderBookWsAdapter - snapshot book, price_change (add/update/remove), last_trade_price, staleness & reconnect", async () => {
    let fakeNow = 1_000_000;
    const sockets: FakeWsSocket[] = [];

    const wsAdapter = new ClobOrderBookWsAdapter({
        maxAssets: 2,
        pingIntervalMs: 60_000,
        defaultMaxAgeMs: 5_000,
        reconnectBaseDelayMs: 100,
        reconnectMaxDelayMs: 500,
        now: () => fakeNow,
        socketFactory: () => {
            const s = new FakeWsSocket();
            sockets.push(s);
            return s;
        },
    });

    wsAdapter.subscribeAssets(["tok_1", "tok_2", "tok_3"]); // tok_3 bloqué par maxAssets=2
    assertEquals(wsAdapter.getSubscribedAssets(), ["tok_1", "tok_2"]);

    wsAdapter.start();
    assertEquals(sockets.length, 1);
    sockets[0]?.emit("open");
    assertEquals(JSON.parse(sockets[0]?.sent[0] ?? "{}"), {
        assets_ids: ["tok_1", "tok_2"],
        type: "market",
    });

    // Ignorer PONG et last_trade_price
    sockets[0]?.emit("message", "PONG");
    sockets[0]?.emit(
        "message",
        JSON.stringify({
            event_type: "last_trade_price",
            asset_id: "tok_1",
            price: "0.51",
            size: "10",
        })
    );
    assertEquals(wsAdapter.getSnapshot("tok_1"), null);

    // Snapshot initial sous forme de tableau JSON
    sockets[0]?.emit(
        "message",
        JSON.stringify([
            {
                event_type: "book",
                asset_id: "tok_1",
                bids: [
                    { price: "0.48", size: "50" },
                    { price: "0.50", size: "25" },
                ],
                asks: [
                    { price: "0.55", size: "40" },
                    { price: "0.53", size: "20" },
                ],
                tick_size: "0.01",
            },
        ])
    );

    const snap1 = wsAdapter.getSnapshot("tok_1");
    assertExists(snap1);
    assertEquals(snap1.bestBid, 0.5);
    assertEquals(snap1.bestAsk, 0.53);
    assertEquals(snap1.spreadPoints, 3);

    // price_change : update bid 0.50 -> 100, add ask 0.52 -> 15, remove bid 0.48 -> 0
    fakeNow += 1_000;
    wsAdapter.handleRawMessage(
        JSON.stringify({
            event_type: "price_change",
            price_changes: [
                { asset_id: "tok_1", side: "BUY", price: "0.50", size: "100" },
                { asset_id: "tok_1", side: "SELL", price: "0.52", size: "15" },
                { asset_id: "tok_1", side: "BUY", price: "0.48", size: "0" },
            ],
        })
    );

    const snap2 = wsAdapter.getSnapshot("tok_1");
    assertExists(snap2);
    assertEquals(snap2.bids, [{ price: 0.5, size: 100 }]);
    assertEquals(snap2.asks, [
        { price: 0.52, size: 15 },
        { price: 0.53, size: 20 },
        { price: 0.55, size: 40 },
    ]);
    assertEquals(snap2.bestBid, 0.5);
    assertEquals(snap2.bestAsk, 0.52);
    assertEquals(snap2.spreadPoints, 2);

    // Expiration staleness
    fakeNow += 6_000;
    assertEquals(wsAdapter.getSnapshot("tok_1"), null);
    assertExists(wsAdapter.getSnapshot("tok_1", 10_000));

    // Unsubscribe puis subscribe dynamique après ouverture
    wsAdapter.unsubscribeAssets(["tok_2"]);
    assertEquals(JSON.parse(sockets[0]?.sent[1] ?? "{}"), {
        assets_ids: ["tok_2"],
        operation: "unsubscribe",
    });
    wsAdapter.subscribeAssets(["tok_3"]);
    assertEquals(JSON.parse(sockets[0]?.sent[2] ?? "{}"), {
        assets_ids: ["tok_3"],
        operation: "subscribe",
    });

    // Reconnexion automatique + ré-abonnement de tous les actifs suivis
    sockets[0]?.emit("close");
    await new Promise((r) => setTimeout(r, 180));
    assertEquals(sockets.length, 2);
    sockets[1]?.emit("open");
    assertEquals(JSON.parse(sockets[1]?.sent[0] ?? "{}"), {
        assets_ids: ["tok_1", "tok_3"],
        type: "market",
    });

    wsAdapter.stop();
});
