import { assertEquals, assertMatch, assertRejects, assertThrows } from "jsr:@std/assert";
import {
    type BotRuntimeSecretsConfig,
    type CreateBotLogInput,
    CreateBotLogsBatchInputSchema,
    type TargetTrader,
} from "@lotso-trading/shared";
import { BotLogger } from "../src/common/bot-logger.ts";
import { loadBotBootstrapConfig } from "../src/config/bot.config.ts";
import { ApiBackendClientAdapter } from "../src/infrastructure/adapters/api-backend-client.adapter.ts";
import {
    ApiWebSocketClientAdapter,
    type WsClientLike,
} from "../src/infrastructure/adapters/api-websocket-client.adapter.ts";

async function computeExpectedHmacHex(
    secret: string,
    timestamp: string,
    method: string,
    pathname: string
): Promise<string> {
    const encoder = new TextEncoder();
    const key = await crypto.subtle.importKey(
        "raw",
        encoder.encode(secret),
        { name: "HMAC", hash: "SHA-256" },
        false,
        ["sign"]
    );
    const sig = await crypto.subtle.sign(
        "HMAC",
        key,
        encoder.encode(`${timestamp}:${method.toUpperCase()}:${pathname}`)
    );
    return Array.from(new Uint8Array(sig))
        .map((b) => b.toString(16).padStart(2, "0"))
        .join("");
}

function withEnvSnapshot(
    overrides: Record<string, string | undefined>,
    fn: () => void | Promise<void>
): Promise<void> {
    const trackedKeys = [
        "API_INTERNAL_URL",
        "API_WS_URL",
        "BOT_INTERNAL_API_KEY",
        "POLYMARKET_PRIVATE_KEY",
        "DRY_RUN",
        "DISCORD_WEBHOOK_URL",
        "DISCORD_BUY_WEBHOOK_URL",
        "POLYGON_RPC_URL",
        "SIMULATED_BALANCE_USDC",
        ...Object.keys(overrides),
    ];
    const uniqueKeys = Array.from(new Set(trackedKeys));
    const previous = new Map<string, string | undefined>();

    for (const key of uniqueKeys) {
        previous.set(key, Deno.env.get(key));
    }

    for (const [key, value] of Object.entries(overrides)) {
        if (value === undefined) {
            Deno.env.delete(key);
        } else {
            Deno.env.set(key, value);
        }
    }

    return Promise.resolve(fn()).finally(() => {
        for (const [key, value] of previous.entries()) {
            if (value === undefined) {
                Deno.env.delete(key);
            } else {
                Deno.env.set(key, value);
            }
        }
    });
}

Deno.test("loadBotBootstrapConfig - lit uniquement API_INTERNAL_URL, API_WS_URL et BOT_INTERNAL_API_KEY", async () => {
    await withEnvSnapshot(
        {
            API_INTERNAL_URL: "http://api:3000/",
            API_WS_URL: "ws://api:3001",
            BOT_INTERNAL_API_KEY: "  super-bot-secret-key  ",
            POLYMARKET_PRIVATE_KEY: "not-even-valid",
            DRY_RUN: "invalid-bool",
            DISCORD_WEBHOOK_URL: "not-a-url",
            DISCORD_BUY_WEBHOOK_URL: "https://discord.com/api/webhooks/111/secret",
        },
        () => {
            const readKeys: string[] = [];
            const origGet = Deno.env.get.bind(Deno.env);
            Deno.env.get = ((key: string): string | undefined => {
                readKeys.push(key);
                return origGet(key);
            }) as typeof Deno.env.get;

            try {
                const cfg = loadBotBootstrapConfig();
                assertEquals(cfg, {
                    apiInternalUrl: "http://api:3000",
                    apiWsUrl: "ws://api:3001",
                    botInternalApiKey: "super-bot-secret-key",
                });
                assertEquals(
                    readKeys.every(
                        (k) =>
                            k === "API_INTERNAL_URL" ||
                            k === "API_WS_URL" ||
                            k === "BOT_INTERNAL_API_KEY"
                    ),
                    true
                );
            } finally {
                Deno.env.get = origGet;
            }
        }
    );
});

Deno.test("loadBotBootstrapConfig - dérive API_WS_URL et rejette les configurations manquantes ou invalides", async () => {
    await withEnvSnapshot(
        {
            API_INTERNAL_URL: "https://api.lotso.internal",
            API_WS_URL: undefined,
            BOT_INTERNAL_API_KEY: "bot-key-123",
        },
        () => {
            const cfg = loadBotBootstrapConfig();
            assertEquals(cfg.apiInternalUrl, "https://api.lotso.internal");
            assertEquals(cfg.apiWsUrl, "wss://api.lotso.internal");
            assertEquals(cfg.botInternalApiKey, "bot-key-123");
        }
    );

    await withEnvSnapshot(
        {
            API_INTERNAL_URL: "http://api:3000",
            API_WS_URL: undefined,
            BOT_INTERNAL_API_KEY: "   ",
        },
        () => {
            assertThrows(() => loadBotBootstrapConfig(), Error, "BOT_INTERNAL_API_KEY");
        }
    );

    await withEnvSnapshot(
        {
            API_INTERNAL_URL: undefined,
            API_WS_URL: "ws://api:3001",
            BOT_INTERNAL_API_KEY: "bot-key-123",
        },
        () => {
            assertThrows(() => loadBotBootstrapConfig(), Error, "API_INTERNAL_URL");
        }
    );

    await withEnvSnapshot(
        {
            API_INTERNAL_URL: "ftp://invalid-scheme",
            API_WS_URL: "ws://api:3001",
            BOT_INTERNAL_API_KEY: "bot-key-123",
        },
        () => {
            assertThrows(() => loadBotBootstrapConfig(), Error, "API_INTERNAL_URL");
        }
    );

    await withEnvSnapshot(
        {
            API_INTERNAL_URL: "http://api:3000",
            API_WS_URL: "http://wrong-ws-scheme:3001",
            BOT_INTERNAL_API_KEY: "bot-key-123",
        },
        () => {
            assertThrows(() => loadBotBootstrapConfig(), Error, "API_WS_URL");
        }
    );
});

Deno.test("ApiBackendClientAdapter - signe les requêtes avec HMAC-SHA256 et consomme les endpoints v2", async () => {
    const origFetch = globalThis.fetch;
    const capturedRequests: Array<{
        url: string;
        method: string;
        headers: Record<string, string>;
        body?: string;
    }> = [];

    const mockRuntimeConfig: BotRuntimeSecretsConfig = {
        polymarketPrivateKey: `0x${"a".repeat(64)}`,
        polymarketSignatureType: 1,
        polymarketClobApiUrl: "https://clob.polymarket.com",
        polymarketDataApiUrl: "https://data-api.polymarket.com",
        polymarketRelayerUrl: "https://relayer-v2.polymarket.com",
        polygonRpcUrl: "https://polygon-bor-rpc.publicnode.com",
        polygonWsRpcUrl: "",
        ctfExchangeAddress: "0xE111180000d2663C0091e4f400237545B87B996B",
        negRiskExchangeAddress: "0xe2222d279d744050d28e00520010520000310F59",
        autoSetupApprovals: true,
        pollingIntervalMs: 500,
        enablePolygonRpcTracker: false,
        debugPolygonRpc: false,
        discordBuyWebhookUrl: "https://discord.com/api/webhooks/999/buy-secret",
    };

    const mockTarget: TargetTrader = {
        id: "t-v2-1",
        address: "0x1111111111111111111111111111111111111111",
        alias: "WhaleAlpha",
        enabled: true,
        weightMultiplier: 1,
        notifications: {
            webEnabled: true,
            discordEnabled: true,
            notifyOnBuy: true,
            notifyOnSell: true,
            notifyOnReject: false,
            notifyOnClose: true,
            hasCustomDiscordWebhook: true,
            discordWebhookUrl: "https://discord.com/api/webhooks/777/whale-secret",
        },
        stats: {
            totalCopiedTrades: 0,
            totalCopiedVolumeUsdc: 0,
            realizedPnlUsdc: 0,
            winRatePercent: 0,
        },
        createdAt: Date.now(),
        updatedAt: Date.now(),
    };

    try {
        globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
            const url =
                typeof input === "string"
                    ? input
                    : input instanceof URL
                      ? input.toString()
                      : input.url;
            const method = (init?.method ?? "GET").toUpperCase();
            const headers = (init?.headers ?? {}) as Record<string, string>;
            const body = typeof init?.body === "string" ? init.body : undefined;
            capturedRequests.push({ url, method, headers, body });

            const pathname = new URL(url).pathname;
            if (pathname === "/api/bot-runtime/config") {
                return new Response(JSON.stringify({ success: true, data: mockRuntimeConfig }), {
                    status: 200,
                    headers: { "content-type": "application/json" },
                });
            }
            if (pathname === "/api/bot-runtime/targets") {
                return new Response(
                    JSON.stringify({
                        success: true,
                        data: [mockTarget, { ...mockTarget, id: "t-disabled", enabled: false }],
                    }),
                    { status: 200, headers: { "content-type": "application/json" } }
                );
            }
            if (pathname === "/api/logs/bot") {
                return new Response(JSON.stringify({ success: true, data: { insertedCount: 1 } }), {
                    status: 201,
                    headers: { "content-type": "application/json" },
                });
            }
            return new Response(JSON.stringify({ success: true, data: [] }), {
                status: 200,
                headers: { "content-type": "application/json" },
            });
        }) as typeof globalThis.fetch;

        const apiKey = "hmac-shared-bot-key-2026";
        const client = new ApiBackendClientAdapter("http://api:3000/", apiKey);

        const runtimeCfg = await client.getRuntimeConfig();
        assertEquals(runtimeCfg.polymarketPrivateKey, mockRuntimeConfig.polymarketPrivateKey);
        assertEquals(runtimeCfg.discordBuyWebhookUrl, mockRuntimeConfig.discordBuyWebhookUrl);

        const targets = await client.getActiveTargets();
        assertEquals(targets.length, 1);
        assertEquals(
            targets[0]?.notifications?.discordWebhookUrl,
            "https://discord.com/api/webhooks/777/whale-secret"
        );

        await client.getUnresolvedWhaleTradeMarkets(15);

        const logEntries: CreateBotLogInput[] = [
            {
                source: "BOT",
                level: "WARN",
                category: "TEST_WARN",
                message: "Message test",
                createdAt: Date.now(),
            },
        ];
        await client.sendLogsBatch(logEntries);
        await client.sendLogsBatch([]); // Ne doit émettre aucune requête HTTP

        assertEquals(capturedRequests.length, 4);
        assertEquals(capturedRequests[0]?.url, "http://api:3000/api/bot-runtime/config");
        assertEquals(capturedRequests[1]?.url, "http://api:3000/api/bot-runtime/targets");
        assertEquals(
            capturedRequests[2]?.url,
            "http://api:3000/api/whale-trades/unresolved-markets?limit=15"
        );
        assertEquals(capturedRequests[3]?.url, "http://api:3000/api/logs/bot");
        assertEquals(JSON.parse(capturedRequests[3]?.body ?? "{}"), { entries: logEntries });

        for (const req of capturedRequests) {
            const reqApiKey = req.headers["x-bot-api-key"];
            const reqTs = req.headers["x-bot-timestamp"] ?? "";
            const reqSig = req.headers["x-bot-signature"] ?? "";
            const pathname = new URL(req.url).pathname;

            assertEquals(reqApiKey, apiKey);
            assertMatch(reqTs, /^\d{10,16}$/);
            assertMatch(reqSig, /^[0-9a-f]{64}$/);

            const expectedSig = await computeExpectedHmacHex(apiKey, reqTs, req.method, pathname);
            assertEquals(reqSig, expectedSig);
        }

        // Sans clé API, aucun en-tête bot HMAC ne doit être injecté
        const unauthenticatedClient = new ApiBackendClientAdapter("http://api:3000");
        await unauthenticatedClient.getActiveTargets();
        const lastReq = capturedRequests.at(-1);
        assertEquals(lastReq?.headers["x-bot-api-key"], undefined);
        assertEquals(lastReq?.headers["x-bot-timestamp"], undefined);
        assertEquals(lastReq?.headers["x-bot-signature"], undefined);
    } finally {
        globalThis.fetch = origFetch;
    }
});

Deno.test("ApiBackendClientAdapter.getRuntimeConfig - échoue explicitement si l'API renvoie une erreur", async () => {
    const origFetch = globalThis.fetch;
    try {
        globalThis.fetch = (async () =>
            new Response("Internal Error", {
                status: 500,
                statusText: "Internal Server Error",
            })) as typeof globalThis.fetch;

        const client = new ApiBackendClientAdapter("http://api:3000", "key");
        await assertRejects(() => client.getRuntimeConfig(), Error);
    } finally {
        globalThis.fetch = origFetch;
    }
});

Deno.test("ApiWebSocketClientAdapter - signe l'upgrade WS en HMAC et diffuse system-config:updated", async () => {
    let capturedUrl = "";
    let capturedHeaders: Record<string, string> | undefined;
    const listeners = new Map<string, Array<(...args: unknown[]) => void>>();

    const fakeSocket: WsClientLike = {
        on(event: string, listener: (...args: unknown[]) => void) {
            const list = listeners.get(event) ?? [];
            list.push(listener);
            listeners.set(event, list);
        },
        send() {},
        close() {},
    };

    const wsApiKey = "ws-hmac-secret-999";
    const wsClient = new ApiWebSocketClientAdapter(
        "ws://api:3001/ws",
        "1.0.0",
        false,
        wsApiKey,
        (url, options) => {
            capturedUrl = url;
            capturedHeaders = options?.headers;
            return fakeSocket;
        }
    );

    let sysConfigReloadCount = 0;
    const unsubscribe = wsClient.onSystemConfigChange(() => {
        sysConfigReloadCount += 1;
    });

    wsClient.connect();
    await new Promise((resolve) => setTimeout(resolve, 10));

    assertEquals(capturedUrl.startsWith("ws://api:3001/ws?role=bot"), true);
    const ts = capturedHeaders?.["x-bot-timestamp"] ?? "";
    const sig = capturedHeaders?.["x-bot-signature"] ?? "";
    assertEquals(capturedHeaders?.["x-bot-api-key"], wsApiKey);
    assertMatch(ts, /^\d{10,16}$/);
    assertMatch(sig, /^[0-9a-f]{64}$/);
    const expectedWsSig = await computeExpectedHmacHex(wsApiKey, ts, "GET", "/ws");
    assertEquals(sig, expectedWsSig);

    for (const cb of listeners.get("message") ?? []) {
        await Promise.resolve(
            cb(JSON.stringify({ event: "system-config:updated", data: { updatedAt: Date.now() } }))
        );
    }
    assertEquals(sysConfigReloadCount, 1);

    unsubscribe();
    for (const cb of listeners.get("message") ?? []) {
        await Promise.resolve(
            cb(JSON.stringify({ event: "system-config:updated", data: { updatedAt: Date.now() } }))
        );
    }
    assertEquals(sysConfigReloadCount, 1);

    wsClient.disconnect();
});

Deno.test("BotLogger - met en buffer, masque les secrets, tronque les stacks et envoie en batch sans bloquer", async () => {
    const sentBatches: CreateBotLogInput[][] = [];
    const mockClient = {
        sendLogsBatch: async (entries: CreateBotLogInput[]): Promise<void> => {
            sentBatches.push(entries);
        },
    };

    const rawPrivateKey = `0x${"b".repeat(64)}`;
    const rawApiKey = "bot-secret-token-xyz-98765";
    const logger = new BotLogger(mockClient, {
        maxBatchSize: 50,
        flushIntervalMs: 40,
        consoleEcho: false,
        redactSecrets: [rawApiKey],
    });

    try {
        const longStack = `Error: Boom\n${"at step()\n".repeat(600)}`;
        const err = new Error(
            `Échec avec clé ${rawPrivateKey} et Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9`
        );
        err.stack = longStack;

        logger.warn(
            "DISCORD_WARN",
            `Rate limit sur https://discord.com/api/webhooks/123456789/secretTokenAbcdef avec clé ${rawApiKey}`,
            {
                privateKey: rawPrivateKey,
                builderSecret: "my-builder-secret",
                webhookUrl: "https://discordapp.com/api/webhooks/987/anotherSecret",
                txHash: `0x${"c".repeat(64)}`,
                nested: {
                    apiKey: rawApiKey,
                    note: `Inline token Bearer SuperSecretTokenValue123`,
                },
            }
        );

        logger.error("CLOB_ERROR", "Signature impossible", err, {
            targetAddress: "0xAbCdEf0123456789012345678901234567890123",
            conditionId: `0x${"d".repeat(64)}`,
            requestId: "req-42",
        });

        // Attend le flush automatique (40ms)
        await new Promise((resolve) => setTimeout(resolve, 90));

        assertEquals(sentBatches.length, 1);
        assertEquals(sentBatches[0]?.length, 2);

        const warnEntry = sentBatches[0]?.[0];
        assertEquals(warnEntry?.level, "WARN");
        assertEquals(warnEntry?.source, "BOT");
        assertEquals(warnEntry?.category, "DISCORD_WARN");
        assertEquals(warnEntry?.message.includes("secretTokenAbcdef"), false);
        assertEquals(warnEntry?.message.includes(rawApiKey), false);
        assertEquals(warnEntry?.details?.privateKey, "[REDACTED]");
        assertEquals(warnEntry?.details?.builderSecret, "[REDACTED]");
        assertEquals(warnEntry?.details?.webhookUrl, "[REDACTED]");
        assertEquals(warnEntry?.details?.txHash, `0x${"c".repeat(64)}`);
        const nested = warnEntry?.details?.nested as Record<string, unknown>;
        assertEquals(nested.apiKey, "[REDACTED]");
        assertEquals(String(nested.note).includes("SuperSecretTokenValue123"), false);

        const errEntry = sentBatches[0]?.[1];
        assertEquals(errEntry?.level, "ERROR");
        assertEquals(errEntry?.targetAddress, "0xabcdef0123456789012345678901234567890123");
        assertEquals(errEntry?.conditionId, `0x${"d".repeat(64)}`);
        assertEquals(errEntry?.requestId, "req-42");
        assertEquals((errEntry?.stack?.length ?? 0) <= 4000, true);
        assertEquals(String(errEntry?.details?.errorMessage).includes(rawPrivateKey), false);
        assertEquals(String(errEntry?.details?.errorMessage).includes("eyJhbGciOi"), false);
    } finally {
        await logger.stop();
    }
});

Deno.test("BotLogger - découpe les lots à 50 entrées max et évite toute boucle infinie / récursion si fetch échoue", async () => {
    const batchSizes: number[] = [];
    let sendCalls = 0;
    let loggerRef: BotLogger | null = null;

    const failingClient = {
        sendLogsBatch: async (entries: CreateBotLogInput[]): Promise<void> => {
            sendCalls += 1;
            batchSizes.push(entries.length);
            // Simule un hook d'erreur récursif qui tenterait de relogger pendant l'échec d'envoi
            loggerRef?.error("RECURSIVE_LOG", "Ne doit pas provoquer de récursion");
            throw new Error("API unreachable");
        },
    };

    const logger = new BotLogger(failingClient, {
        maxBatchSize: 50,
        maxBufferSize: 120,
        flushIntervalMs: 5_000,
        consoleEcho: false,
    });
    loggerRef = logger;

    try {
        for (let i = 0; i < 65; i++) {
            logger.info("LOAD_TEST", `Message #${i}`);
        }

        // Le dépassement de 50 doit avoir déclenché au plus 1 flush non bloquant sans boucler
        await logger.flush();

        // Pas de boucle infinie, taille de lot plafonnée à 50
        assertEquals(sendCalls <= 2, true);
        assertEquals(
            batchSizes.every((size) => size <= 50),
            true
        );

        // Si le buffer reçoit plus que maxBufferSize hors-ligne, la mémoire reste bornée
        for (let i = 0; i < 200; i++) {
            logger.warn("OFFLINE_WARN", `Buffered #${i}`);
        }
        assertEquals(logger.getPendingCount() <= 120, true);
    } finally {
        await logger.stop();
    }
});

Deno.test("BotLogger - valide CreateBotLogsBatchInputSchema, supporte critical(), setRedactedSecrets() et draine >50 entrées par lots de 50", async () => {
    const sentBatches: CreateBotLogInput[][] = [];
    const mockClient = {
        sendLogsBatch: async (entries: CreateBotLogInput[]): Promise<void> => {
            CreateBotLogsBatchInputSchema.parse({ entries });
            sentBatches.push(entries);
        },
    };

    const logger = new BotLogger(mockClient, {
        maxBatchSize: 50,
        maxBufferSize: 500,
        flushIntervalMs: 5_000,
        consoleEcho: false,
    });

    try {
        logger.setRedactedSecrets(["dynamic-runtime-secret-token"]);
        logger.critical(
            "FATAL_TEST",
            "Échec critique avec dynamic-runtime-secret-token",
            new Error("Crash critique"),
            {
                source: "TRADING",
                targetAddress: "adresse-invalide",
                conditionId: "",
            }
        );

        for (let i = 0; i < 114; i++) {
            logger.info("DRAIN_TEST", `Entrée #${i}`);
        }

        await logger.flush();

        const totalEntries = sentBatches.reduce((sum, batch) => sum + batch.length, 0);
        assertEquals(totalEntries, 115);
        assertEquals(
            sentBatches.map((b) => b.length),
            [50, 50, 15]
        );

        const first = sentBatches[0]?.[0];
        assertEquals(first?.level, "CRITICAL");
        assertEquals(first?.source, "TRADING");
        assertEquals(first?.message.includes("dynamic-runtime-secret-token"), false);
        assertEquals(first?.targetAddress, undefined);
        assertEquals(first?.conditionId, undefined);
    } finally {
        await logger.stop();
    }
});

Deno.test("loadBotBootstrapConfig - normalise le slash final d'API_INTERNAL_URL lors de la dérivation WS", async () => {
    await withEnvSnapshot(
        {
            API_INTERNAL_URL: "https://api.lotso.internal/",
            API_WS_URL: undefined,
            BOT_INTERNAL_API_KEY: "bootstrap-key-with-trailing-slash-test",
        },
        () => {
            const cfgHttps = loadBotBootstrapConfig();
            assertEquals(cfgHttps.apiInternalUrl, "https://api.lotso.internal");
            assertEquals(cfgHttps.apiWsUrl, "wss://api.lotso.internal");
        }
    );

    await withEnvSnapshot(
        {
            API_INTERNAL_URL: "http://api:3000/",
            API_WS_URL: undefined,
            BOT_INTERNAL_API_KEY: "bootstrap-key-with-trailing-slash-port-test",
        },
        () => {
            const cfgHttpPort = loadBotBootstrapConfig();
            assertEquals(cfgHttpPort.apiInternalUrl, "http://api:3000");
            assertEquals(cfgHttpPort.apiWsUrl, "ws://api:3001");
        }
    );
});

Deno.test("ApiBackendClientAdapter - isole ?isDryRun=true|false et les caches par mode d'exécution", async () => {
    const requestedUrls: string[] = [];
    const origFetch = globalThis.fetch;

    try {
        globalThis.fetch = (async (input: string | URL | Request): Promise<Response> => {
            const url =
                typeof input === "string"
                    ? input
                    : input instanceof URL
                      ? input.toString()
                      : input.url;
            requestedUrls.push(url);
            const parsed = new URL(url);

            if (parsed.pathname === "/api/positions") {
                const isDryRun = parsed.searchParams.get("isDryRun") === "true";
                return new Response(
                    JSON.stringify({
                        success: true,
                        data: [
                            {
                                id: isDryRun ? "pos-sim" : "pos-live",
                                conditionId: "0xabc",
                                assetAddress: "123",
                                marketSlug: "m",
                                marketQuestion: "q",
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
                                isDryRun,
                                openedAt: Date.now(),
                                updatedAt: Date.now(),
                            },
                        ],
                    }),
                    { status: 200, headers: { "content-type": "application/json" } }
                );
            }

            if (parsed.pathname === "/api/metrics") {
                const isDryRun = parsed.searchParams.get("isDryRun") === "true";
                return new Response(
                    JSON.stringify({
                        success: true,
                        data: {
                            initialCapitalUsdc: isDryRun ? 100 : 500,
                            realizedPnlUsdc: 0,
                        },
                    }),
                    { status: 200, headers: { "content-type": "application/json" } }
                );
            }

            return new Response(JSON.stringify({ success: true, data: null }), {
                status: 200,
                headers: { "content-type": "application/json" },
            });
        }) as typeof globalThis.fetch;

        const client = new ApiBackendClientAdapter("http://api:3000", "key-isolation-test");

        const [simPosList, livePosList] = await Promise.all([
            client.getAllOpenPositions(true),
            client.getAllOpenPositions(false),
        ]);
        assertEquals(simPosList[0]?.id, "pos-sim");
        assertEquals(livePosList[0]?.id, "pos-live");

        const [simMetrics, liveMetrics] = await Promise.all([
            client.getMetrics(true),
            client.getMetrics(false),
        ]);
        assertEquals(simMetrics?.initialCapitalUsdc, 100);
        assertEquals(liveMetrics?.initialCapitalUsdc, 500);

        await client.getOpenPosition("0xabc", true);
        await client.getUnredeemedWinningPositions(true);
        await client.recordPositionRedeemed("0xabc", "0xtx", true);
        await client.closePosition(
            "0xabc",
            {
                closeReason: "RESOLVED_WIN",
                settledPayoutUsdc: 10,
                payoutPricePerShare: 1,
            },
            true
        );

        assertEquals(requestedUrls.includes("http://api:3000/api/positions?isDryRun=true"), true);
        assertEquals(requestedUrls.includes("http://api:3000/api/positions?isDryRun=false"), true);
        assertEquals(requestedUrls.includes("http://api:3000/api/metrics?isDryRun=true"), true);
        assertEquals(requestedUrls.includes("http://api:3000/api/metrics?isDryRun=false"), true);
        assertEquals(
            requestedUrls.includes("http://api:3000/api/positions/unredeemed?isDryRun=true"),
            true
        );
        assertEquals(
            requestedUrls.includes("http://api:3000/api/positions/0xabc/redeem?isDryRun=true"),
            true
        );
        assertEquals(
            requestedUrls.includes("http://api:3000/api/positions/0xabc/close?isDryRun=true"),
            true
        );
    } finally {
        globalThis.fetch = origFetch;
    }
});
