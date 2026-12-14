import { assertEquals, assertMatch } from "jsr:@std/assert";
import {
    type BotRuntimeSecretsConfig,
    type CreateBotLogInput,
    DEFAULT_RISK_CONFIG,
    type DetectedTrade,
    type ExecutedTrade,
    type OpenPosition,
    type RiskConfig,
    type TargetTrader,
} from "@lotso-trading/shared";
import { BotLogger } from "../src/common/bot-logger.ts";
import type { BotBootstrapConfig } from "../src/config/bot.config.ts";
import type { IApiClientPort } from "../src/domain/ports/api-client.port.ts";
import type { ExecutionOptions, IExecutorPort } from "../src/domain/ports/executor.port.ts";
import type { ITrackerPort, OnTradeCallback } from "../src/domain/ports/tracker.port.ts";
import { DiscordWebhookAdapter } from "../src/infrastructure/adapters/discord-webhook.adapter.ts";
import { PolygonRpcTrackerAdapter } from "../src/infrastructure/adapters/polygon-rpc-tracker.adapter.ts";
import { resolveRelayerAuth } from "../src/infrastructure/adapters/polymarket-client.factory.ts";
import { PolymarketRedeemerAdapter } from "../src/infrastructure/adapters/polymarket-redeemer.adapter.ts";
import { BotRunner } from "../src/interfaces/bot-runner.ts";
import { bootstrapBot, registerGlobalErrorHandlers } from "../src/main.ts";

const SIGNER_ADDR = "0x0553E3e4cc3a66077F251A23A8742aE9231ae12B";
const VALID_PRIVATE_KEY = `0x${"1".repeat(64)}`;
const SECOND_PRIVATE_KEY = `0x${"2".repeat(64)}`;
const CONDITION_ID = "0xef4a879c31da19e9ec9959c0de93e5bb65c679d6c55e6e958121af0710125739";
const ASSET_ID = "86238856930269158297633894715344370305155758731248529282208377802102469059377";

function makeBootstrapConfig(): BotBootstrapConfig {
    return {
        apiInternalUrl: "http://api:3000",
        apiWsUrl: "ws://api:3001",
        botInternalApiKey: "bootstrap-internal-key-secret-001",
    };
}

function makeRuntimeConfig(
    overrides: Partial<BotRuntimeSecretsConfig> = {}
): BotRuntimeSecretsConfig {
    return {
        polymarketPrivateKey: VALID_PRIVATE_KEY,
        polymarketSignatureType: 1,
        polymarketClobApiUrl: "https://clob.polymarket.com",
        polymarketDataApiUrl: "https://data-api.polymarket.com",
        polymarketRelayerUrl: "https://relayer-v2.polymarket.com",
        polymarketRelayerApiKey: "relayer-secret-key-initial",
        polymarketBuilderApiKey: "builder-api-key-initial",
        polymarketBuilderSecret: "builder-secret-initial",
        polymarketBuilderPassphrase: "builder-passphrase-initial",
        polygonRpcUrl: "https://polygon-bor-rpc.publicnode.com",
        polygonWsRpcUrl: "",
        ctfExchangeAddress: "0xE111180000d2663C0091e4f400237545B87B996B",
        negRiskExchangeAddress: "0xe2222d279d744050d28e00520010520000310F59",
        autoSetupApprovals: true,
        pollingIntervalMs: 500,
        enablePolygonRpcTracker: false,
        debugPolygonRpc: false,
        discordBuyWebhookUrl: "https://discord.com/api/webhooks/100/buy-initial",
        discordSellWebhookUrl: "https://discord.com/api/webhooks/100/sell-initial",
        discordClosedPositionsWebhookUrl: "https://discord.com/api/webhooks/100/closed-initial",
        discordAutoRedeemWebhookUrl: "https://discord.com/api/webhooks/100/redeem-initial",
        discordWebhookUrl: "https://discord.com/api/webhooks/100/fallback-initial",
        ...overrides,
    };
}

function makeTarget(overrides: Partial<TargetTrader> = {}): TargetTrader {
    return {
        id: overrides.id ?? "tgt-1",
        address: overrides.address ?? "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        alias: overrides.alias ?? "WhaleTest",
        enabled: true,
        weightMultiplier: 1,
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
        targetAddress: overrides.targetAddress ?? "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        marketSlug: "hot-reload-market",
        marketQuestion: "Will hot-reload work cleanly?",
        conditionId: CONDITION_ID,
        assetAddress: ASSET_ID,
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

class MockWsClient {
    connectCount = 0;
    disconnectCount = 0;
    dryRunUpdates: boolean[] = [];

    private connectCbs = new Set<() => void | Promise<void>>();
    private disconnectCbs = new Set<() => void | Promise<void>>();
    private targetCbs = new Set<() => void | Promise<void>>();
    private configCbs = new Set<(config: RiskConfig) => void | Promise<void>>();
    private systemConfigCbs = new Set<() => void | Promise<void>>();
    private positionClosedCbs = new Set<
        (data: {
            conditionId: string;
            closeReason?: string;
            settledPayoutUsdc?: number;
            isDryRun?: boolean;
            position?: OpenPosition;
        }) => void | Promise<void>
    >();
    private checkResolutionsCbs = new Set<() => void | Promise<void>>();

    connect(): void {
        this.connectCount++;
        for (const cb of this.connectCbs) {
            void cb();
        }
    }

    disconnect(): void {
        this.disconnectCount++;
    }

    setDryRun(dryRun: boolean): void {
        this.dryRunUpdates.push(dryRun);
    }

    onConnect(cb: () => void | Promise<void>): () => void {
        this.connectCbs.add(cb);
        return () => this.connectCbs.delete(cb);
    }

    onDisconnect(cb: () => void | Promise<void>): () => void {
        this.disconnectCbs.add(cb);
        return () => this.disconnectCbs.delete(cb);
    }

    onTargetChange(cb: () => void | Promise<void>): () => void {
        this.targetCbs.add(cb);
        return () => this.targetCbs.delete(cb);
    }

    onConfigChange(cb: (config: RiskConfig) => void | Promise<void>): () => void {
        this.configCbs.add(cb);
        return () => this.configCbs.delete(cb);
    }

    onSystemConfigChange(cb: () => void | Promise<void>): () => void {
        this.systemConfigCbs.add(cb);
        return () => this.systemConfigCbs.delete(cb);
    }

    onPositionClosed(
        cb: (data: {
            conditionId: string;
            closeReason?: string;
            settledPayoutUsdc?: number;
            isDryRun?: boolean;
            position?: OpenPosition;
        }) => void | Promise<void>
    ): () => void {
        this.positionClosedCbs.add(cb);
        return () => this.positionClosedCbs.delete(cb);
    }

    onCheckResolutionsRequested(cb: () => void | Promise<void>): () => void {
        this.checkResolutionsCbs.add(cb);
        return () => this.checkResolutionsCbs.delete(cb);
    }

    async emitConfigUpdated(config: RiskConfig): Promise<void> {
        for (const cb of this.configCbs) {
            await cb(config);
        }
    }

    async emitSystemConfigUpdated(): Promise<void> {
        for (const cb of this.systemConfigCbs) {
            await cb();
        }
    }

    async emitPositionClosed(data: {
        conditionId: string;
        closeReason?: string;
        settledPayoutUsdc?: number;
        isDryRun?: boolean;
        position?: OpenPosition;
    }): Promise<void> {
        for (const cb of this.positionClosedCbs) {
            await cb(data);
        }
    }
}

function makeExecutorMock(
    tag: "LIVE" | "DRY",
    balance = 500
): IExecutorPort & {
    buys: Array<{ tradeId: string; sizeUsdc: number }>;
    redeems: string[];
    approvalsCalls: number;
} {
    const buys: Array<{ tradeId: string; sizeUsdc: number }> = [];
    const redeems: string[] = [];
    const exec = {
        buys,
        redeems,
        approvalsCalls: 0,
        getAvailableBalanceUsdc: () => Promise.resolve(balance),
        getCurrentBestPrice: () => Promise.resolve(0.5),
        ensureApprovals: () => {
            exec.approvalsCalls++;
            return Promise.resolve();
        },
        executeBuy: (trade: DetectedTrade, sizeUsdc: number, _options?: ExecutionOptions) => {
            buys.push({ tradeId: trade.id, sizeUsdc });
            const res: ExecutedTrade = {
                id: `${tag.toLowerCase()}_buy_${trade.id}`,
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
                isDryRun: tag === "DRY",
                executedAt: Date.now(),
            };
            return Promise.resolve(res);
        },
        executeSell: (
            pos: OpenPosition,
            sharesToSell: number,
            marketPrice: number,
            targetAddress: string
        ) =>
            Promise.resolve({
                id: `${tag.toLowerCase()}_sell_${pos.conditionId}`,
                detectedTradeId: "exit",
                targetAddress,
                conditionId: pos.conditionId,
                assetAddress: pos.assetAddress,
                side: "SELL" as const,
                targetPrice: marketPrice,
                executedPrice: marketPrice,
                slippagePercent: 0,
                shares: sharesToSell,
                costUsdc: sharesToSell * marketPrice,
                status: "FILLED" as const,
                isDryRun: tag === "DRY",
                executedAt: Date.now(),
            }),
        redeemWinningPosition: (conditionId: string) => {
            redeems.push(conditionId);
            return Promise.resolve(`${tag.toLowerCase()}_tx_redeem_${conditionId}`);
        },
    };
    return exec;
}

Deno.test("polymarket-client.factory, polymarket-redeemer.adapter & polygon-rpc-tracker.adapter - zéro lecture .env et params strictement depuis la BDD", async () => {
    const tracked = [
        "POLYMARKET_PRIVATE_KEY",
        "POLYMARKET_RELAYER_API_KEY",
        "POLYMARKET_RELAYER_API_KEY_ADDRESS",
        "POLYMARKET_BUILDER_API_KEY",
        "POLY_BUILDER_API_KEY",
        "POLYMARKET_BUILDER_SECRET",
        "POLY_BUILDER_SECRET",
        "POLYMARKET_BUILDER_PASSPHRASE",
        "POLY_BUILDER_PASSPHRASE",
        "DEBUG_POLYGON_RPC",
    ];
    const previous = new Map<string, string | undefined>();
    for (const k of tracked) {
        previous.set(k, Deno.env.get(k));
    }

    Deno.env.set("POLYMARKET_PRIVATE_KEY", VALID_PRIVATE_KEY);
    Deno.env.set("POLYMARKET_RELAYER_API_KEY", "env-relayer-key-forbidden");
    Deno.env.set("POLYMARKET_RELAYER_API_KEY_ADDRESS", SIGNER_ADDR);
    Deno.env.set("POLYMARKET_BUILDER_API_KEY", "env-builder-key-forbidden");
    Deno.env.set("POLY_BUILDER_API_KEY", "env-poly-builder-key-forbidden");
    Deno.env.set("POLYMARKET_BUILDER_SECRET", "env-builder-secret-forbidden");
    Deno.env.set("POLY_BUILDER_SECRET", "env-poly-builder-secret-forbidden");
    Deno.env.set("POLYMARKET_BUILDER_PASSPHRASE", "env-builder-pass-forbidden");
    Deno.env.set("POLY_BUILDER_PASSPHRASE", "env-poly-builder-pass-forbidden");
    Deno.env.set("DEBUG_POLYGON_RPC", "true");

    const envReads: string[] = [];
    const origGet = Deno.env.get.bind(Deno.env);
    Deno.env.get = ((key: string): string | undefined => {
        envReads.push(key);
        return origGet(key);
    }) as typeof Deno.env.get;

    try {
        // 1. Sans params relayer/builder explicites, resolveRelayerAuth DOIT retourner undefined même si .env est peuplé
        const noParamsAuth = resolveRelayerAuth(
            { privateKeyValue: VALID_PRIVATE_KEY },
            SIGNER_ADDR
        );
        assertEquals(noParamsAuth, undefined);

        // 2. Avec params relayer explicites, resolveRelayerAuth utilise exclusivement params
        const withRelayerParams = resolveRelayerAuth(
            {
                privateKeyValue: VALID_PRIVATE_KEY,
                relayerApiKey: "db-relayer-key",
                relayerApiKeyAddress: "0x2222222222222222222222222222222222222222",
            },
            SIGNER_ADDR
        );
        assertEquals(withRelayerParams !== undefined, true);

        // 3. Avec params builder explicites, resolveRelayerAuth utilise exclusivement params
        const withBuilderParams = resolveRelayerAuth(
            {
                privateKeyValue: VALID_PRIVATE_KEY,
                builderApiKey: "db-builder-key",
                builderSecret: "db-builder-secret",
                builderPassphrase: "db-builder-passphrase",
            },
            SIGNER_ADDR
        );
        assertEquals(withBuilderParams !== undefined, true);

        // 4. PolymarketRedeemerAdapter sans aucun appel Deno.env
        const redeemer = new PolymarketRedeemerAdapter(
            VALID_PRIVATE_KEY,
            undefined,
            1,
            "https://polygon-bor-rpc.publicnode.com",
            "https://relayer-v2.polymarket.com",
            false,
            () =>
                Promise.resolve({
                    account: { signer: SIGNER_ADDR, wallet: SIGNER_ADDR, walletType: 0 },
                    fetchPrice: () => Promise.resolve("0.5"),
                    placeMarketOrder: () => Promise.reject(new Error("unused")),
                    redeemPositions: () =>
                        Promise.resolve({
                            transactionHash: `0x${"f".repeat(64)}`,
                            transactionId: "relayer-tx-1",
                            wait: () =>
                                Promise.resolve({
                                    transactionHash: `0x${"f".repeat(64)}`,
                                    transactionId: "relayer-tx-1",
                                }),
                        }),
                })
        );
        const txHash = await redeemer.redeemWinningPosition(CONDITION_ID);
        assertEquals(txHash, `0x${"f".repeat(64)}`);

        // 5. PolygonRpcTrackerAdapter lit debugLogging depuis son 4e paramètre constructeur (pas DEBUG_POLYGON_RPC)
        const rpcTrackerDefault = new PolygonRpcTrackerAdapter(
            "https://polygon-bor-rpc.publicnode.com",
            "0xE111180000d2663C0091e4f400237545B87B996B"
        );
        const rpcTrackerDebug = new PolygonRpcTrackerAdapter(
            "https://polygon-bor-rpc.publicnode.com",
            "0xE111180000d2663C0091e4f400237545B87B996B",
            "",
            true
        );
        await rpcTrackerDefault.stop();
        await rpcTrackerDebug.stop();

        assertEquals(envReads, []);
    } finally {
        Deno.env.get = origGet;
        for (const [k, v] of previous.entries()) {
            if (v === undefined) {
                Deno.env.delete(k);
            } else {
                Deno.env.set(k, v);
            }
        }
    }
});

Deno.test("BotRunner - retry backoff au démarrage si API temporairement indisponible puis démarrage nominal et arrêt propre", async () => {
    let runtimeAttempts = 0;
    const sentLogs: CreateBotLogInput[] = [];
    const heartbeats: Array<{ version?: string; dryRun?: boolean; liveBalanceUsdc?: number }> = [];
    const runtimeConfig = makeRuntimeConfig();
    const riskConfig: RiskConfig = {
        ...DEFAULT_RISK_CONFIG,
        dryRun: true,
        isBotRunning: true,
    };

    const wsClient = new MockWsClient();
    const apiClient: IApiClientPort & {
        setWsConnected: (c: boolean) => void;
        setCachedBotConfig: (c: RiskConfig, wsLive?: boolean) => void;
    } = {
        getRuntimeConfig: () => {
            runtimeAttempts++;
            if (runtimeAttempts < 3) {
                return Promise.reject(new Error(`API starting up (attempt ${runtimeAttempts})`));
            }
            return Promise.resolve(runtimeConfig);
        },
        getActiveTargets: () => Promise.resolve([]),
        getBotConfig: () => Promise.resolve(riskConfig),
        getOpenPosition: () => Promise.resolve(null),
        getAllOpenPositions: () => Promise.resolve([]),
        recordTrade: (t) => Promise.resolve(t),
        sendHeartbeat: (version, dryRun, liveBalanceUsdc) => {
            heartbeats.push({ version, dryRun, liveBalanceUsdc });
            return Promise.resolve();
        },
        sendShutdown: () => Promise.resolve(),
        sendLogsBatch: (entries) => {
            sentLogs.push(...entries);
            return Promise.resolve();
        },
        setWsConnected: () => {},
        setCachedBotConfig: () => {},
    };

    const botLogger = new BotLogger(
        {
            sendLogsBatch: async (entries) => {
                await apiClient.sendLogsBatch?.(entries);
            },
        },
        { consoleEcho: false, flushIntervalMs: 10_000 }
    );

    let liveExecCalls = 0;
    const dryExec = makeExecutorMock("DRY", 1000);
    const tracker: ITrackerPort = {
        start: () => Promise.resolve(),
        updateTargets: () => {},
        stop: () => Promise.resolve(),
    };

    const runner = new BotRunner({
        bootstrapConfig: makeBootstrapConfig(),
        apiClient,
        wsClient,
        botLogger,
        createDryRunExecutor: () => dryExec,
        createLiveExecutor: () => {
            liveExecCalls++;
            return makeExecutorMock("LIVE", 250);
        },
        createTracker: () => tracker,
        backoff: { initialDelayMs: 5, maxDelayMs: 15, multiplier: 2 },
        registerSignalListeners: false,
        reconcileIntervalMs: 60_000,
    });

    await runner.start();

    assertEquals(runtimeAttempts, 3);
    assertEquals(liveExecCalls, 0); // En dryRun: true, pas d'initialisation liveExecutor
    assertEquals(wsClient.connectCount, 1);
    assertEquals(heartbeats.length >= 1, true);
    assertEquals(heartbeats[0]?.dryRun, true);

    // Log avec un secret pour vérifier que le runtimeConfig a bien alimenté setRedactedSecrets
    botLogger.warn("LEAK_CHECK", `Test fuite ${runtimeConfig.polymarketBuilderSecret}`);
    await runner.stop();

    const categories = sentLogs.map((l) => l.category);
    assertEquals(categories.includes("BOOTSTRAP_RETRY"), true);
    assertEquals(categories.includes("BOT_STARTED"), true);
    const leakLog = sentLogs.find((l) => l.category === "LEAK_CHECK");
    assertEquals(leakLog?.message.includes("builder-secret-initial"), false);
});

Deno.test("BotRunner - interrompt proprement le backoff de démarrage si stop() est appelé avant disponibilité de l'API", async () => {
    let runtimeAttempts = 0;
    let trackerCreated = false;
    const wsClient = new MockWsClient();

    const apiClient: IApiClientPort = {
        getRuntimeConfig: () => {
            runtimeAttempts++;
            return Promise.reject(new Error("API still booting"));
        },
        getActiveTargets: () => Promise.resolve([]),
        getBotConfig: () => Promise.resolve({ ...DEFAULT_RISK_CONFIG, dryRun: true }),
        getOpenPosition: () => Promise.resolve(null),
        getAllOpenPositions: () => Promise.resolve([]),
        recordTrade: (t) => Promise.resolve(t),
        sendHeartbeat: () => Promise.resolve(),
        sendShutdown: () => Promise.resolve(),
        sendLogsBatch: () => Promise.resolve(),
    };

    const botLogger = new BotLogger(
        { sendLogsBatch: () => Promise.resolve() },
        { consoleEcho: false, flushIntervalMs: 10_000 }
    );

    const runner = new BotRunner({
        bootstrapConfig: makeBootstrapConfig(),
        apiClient,
        wsClient,
        botLogger,
        createTracker: () => {
            trackerCreated = true;
            return {
                start: () => Promise.resolve(),
                updateTargets: () => {},
                stop: () => Promise.resolve(),
            };
        },
        backoff: { initialDelayMs: 5_000, maxDelayMs: 10_000, multiplier: 2 },
        registerSignalListeners: false,
    });

    const startPromise = runner.start();
    await new Promise((r) => setTimeout(r, 20));
    await runner.stop();
    await startPromise;

    assertEquals(runtimeAttempts, 1);
    assertEquals(trackerCreated, false);
    assertEquals(wsClient.connectCount, 0);
});

Deno.test("BotRunner - hot-reload webhooks Discord, tracker & credentials sur system-config:updated et bascule SIMU <-> LIVE sur config:updated sans redémarrage", async () => {
    let currentRuntimeConfig = makeRuntimeConfig({
        discordBuyWebhookUrl: "https://discord.com/api/webhooks/1/buy-v1",
        discordSellWebhookUrl: "https://discord.com/api/webhooks/1/sell-v1",
        discordAutoRedeemWebhookUrl: "https://discord.com/api/webhooks/1/redeem-v1",
        pollingIntervalMs: 500,
        enablePolygonRpcTracker: false,
        debugPolygonRpc: false,
    });

    let currentRiskConfig: RiskConfig = {
        ...DEFAULT_RISK_CONFIG,
        dryRun: true, // Démarre en SIMU
        isBotRunning: true,
        sizingMode: "FIXED_USDC",
        fixedTradeAmountUsdc: 15,
        maxCapPerTradeUsdc: 50,
        buyCooldownSeconds: 0,
        autoRedeemEnabled: true,
        copySellOrders: true,
    };

    const simuWhale = makeTarget({
        id: "w-simu",
        address: "0x1111111111111111111111111111111111111111",
        alias: "SimuWhale",
        simulationMode: true,
    });
    const liveWhale = makeTarget({
        id: "w-live",
        address: "0x2222222222222222222222222222222222222222",
        alias: "LiveWhale",
        simulationMode: false,
    });

    const postedDiscordUrls: string[] = [];
    const mockFetch = (input: string | URL | Request): Promise<Response> => {
        postedDiscordUrls.push(String(input));
        return Promise.resolve(new Response(null, { status: 204 }));
    };

    const sentLogs: CreateBotLogInput[] = [];
    const heartbeats: Array<{ dryRun?: boolean; liveBalanceUsdc?: number }> = [];
    const liveExecutorBuilds: string[] = [];
    const trackerStarts: Array<{
        pollingIntervalMs: number;
        enablePolygonRpcTracker: boolean;
        debugPolygonRpc: boolean;
    }> = [];
    let trackerStops = 0;
    const trackerState: { onTrade: OnTradeCallback | null } = { onTrade: null };

    const dryExec = makeExecutorMock("DRY", 1000);
    const liveExecV1 = makeExecutorMock("LIVE", 350);
    const liveExecV2 = makeExecutorMock("LIVE", 450);

    const wsClient = new MockWsClient();
    const apiClient: IApiClientPort & {
        setWsConnected: (c: boolean) => void;
        setCachedBotConfig: (c: RiskConfig, wsLive?: boolean) => void;
    } = {
        getRuntimeConfig: () => Promise.resolve(currentRuntimeConfig),
        getActiveTargets: () => Promise.resolve([simuWhale, liveWhale]),
        getBotConfig: () => Promise.resolve(currentRiskConfig),
        getOpenPosition: (conditionId: string) =>
            Promise.resolve({
                id: "pos-1",
                conditionId,
                assetAddress: ASSET_ID,
                marketSlug: "hot-reload-market",
                marketQuestion: "Will hot-reload work cleanly?",
                outcomeLabel: "Yes",
                status: "OPEN",
                totalShares: 50,
                avgEntryPrice: 0.5,
                totalInvestedUsdc: 25,
                currentMarketPrice: 0.5,
                currentMarketValueUsdc: 25,
                unrealizedPnlUsdc: 0,
                unrealizedPnlPercent: 0,
                targetAddress: liveWhale.address,
                openedAt: Date.now() - 5000,
                updatedAt: Date.now(),
            }),
        getAllOpenPositions: () => Promise.resolve([]),
        recordTrade: (t) => Promise.resolve(t),
        recordPositionRedeemed: (conditionId) =>
            Promise.resolve({
                id: "pos-redeemed",
                conditionId,
                assetAddress: ASSET_ID,
                marketSlug: "hot-reload-market",
                marketQuestion: "Will hot-reload work cleanly?",
                outcomeLabel: "Yes",
                status: "CLOSED",
                closeReason: "RESOLVED_WIN",
                settledPayoutUsdc: 50,
                realizedPnlUsdc: 25,
                totalShares: 50,
                avgEntryPrice: 0.5,
                totalInvestedUsdc: 25,
                currentMarketPrice: 1,
                currentMarketValueUsdc: 50,
                unrealizedPnlUsdc: 0,
                unrealizedPnlPercent: 0,
                targetAddress: liveWhale.address,
                openedAt: Date.now() - 5000,
                updatedAt: Date.now(),
            }),
        sendHeartbeat: (_v, dryRun, liveBalanceUsdc) => {
            heartbeats.push({ dryRun, liveBalanceUsdc });
            return Promise.resolve();
        },
        sendShutdown: () => Promise.resolve(),
        sendLogsBatch: (entries) => {
            sentLogs.push(...entries);
            return Promise.resolve();
        },
        setWsConnected: () => {},
        setCachedBotConfig: (next) => {
            currentRiskConfig = next;
        },
    };

    const botLogger = new BotLogger(
        {
            sendLogsBatch: async (entries) => {
                await apiClient.sendLogsBatch?.(entries);
            },
        },
        { consoleEcho: false, flushIntervalMs: 10_000 }
    );

    const runner = new BotRunner({
        bootstrapConfig: makeBootstrapConfig(),
        apiClient,
        wsClient,
        botLogger,
        createDryRunExecutor: () => dryExec,
        createLiveExecutor: (rt) => {
            liveExecutorBuilds.push(rt.polymarketPrivateKey);
            return rt.polymarketPrivateKey === SECOND_PRIVATE_KEY ? liveExecV2 : liveExecV1;
        },
        createNotifier: (rt) =>
            new DiscordWebhookAdapter(
                {
                    buyWebhookUrl: rt.discordBuyWebhookUrl,
                    sellWebhookUrl: rt.discordSellWebhookUrl,
                    closedPositionsWebhookUrl: rt.discordClosedPositionsWebhookUrl,
                    autoRedeemWebhookUrl: rt.discordAutoRedeemWebhookUrl,
                    webhookUrl: rt.discordWebhookUrl,
                },
                mockFetch as unknown as typeof fetch
            ),
        createTracker: (rt) => ({
            start: (_targets, onTrade) => {
                trackerStarts.push({
                    pollingIntervalMs: rt.pollingIntervalMs,
                    enablePolygonRpcTracker: rt.enablePolygonRpcTracker,
                    debugPolygonRpc: rt.debugPolygonRpc,
                });
                trackerState.onTrade = onTrade;
                return Promise.resolve();
            },
            updateTargets: () => {},
            stop: () => {
                trackerStops++;
                return Promise.resolve();
            },
        }),
        backoff: { initialDelayMs: 5, maxDelayMs: 15, multiplier: 2 },
        registerSignalListeners: false,
        reconcileIntervalMs: 60_000,
    });

    await runner.start();

    // 1. Démarrage en SIMU : liveExecutor non instancié, trade liveWhale routé vers dryExec
    assertEquals(liveExecutorBuilds.length, 0);
    assertEquals(trackerStarts.length, 1);
    await trackerState.onTrade?.(makeTrade({ id: "t-simu-1", targetAddress: liveWhale.address }));
    await new Promise((r) => setTimeout(r, 20));
    assertEquals(dryExec.buys.length, 1);
    assertEquals(liveExecV1.buys.length, 0);
    assertEquals(postedDiscordUrls[0], "https://discord.com/api/webhooks/1/buy-v1");

    // 2. Basculement SIMU -> LIVE via config:updated (sans redémarrage)
    await wsClient.emitConfigUpdated({ ...currentRiskConfig, dryRun: false });
    assertEquals(liveExecutorBuilds, [VALID_PRIVATE_KEY]);
    assertEquals(liveExecV1.approvalsCalls, 1);
    assertEquals(heartbeats.at(-1)?.dryRun, false);
    assertEquals(heartbeats.at(-1)?.liveBalanceUsdc, 350);

    // En LIVE : liveWhale -> liveExecV1, simuWhale -> dryExec, auto-redeem -> liveExecV1
    await trackerState.onTrade?.(makeTrade({ id: "t-live-1", targetAddress: liveWhale.address }));
    await trackerState.onTrade?.(
        makeTrade({
            id: "t-simu-2",
            targetAddress: simuWhale.address,
            conditionId: `0x${"9".repeat(64)}`,
        })
    );
    await new Promise((r) => setTimeout(r, 20));
    assertEquals(liveExecV1.buys.length, 1);
    assertEquals(dryExec.buys.length, 2);

    await wsClient.emitPositionClosed({
        conditionId: "0xredeem_live_1",
        closeReason: "RESOLVED_WIN",
        settledPayoutUsdc: 50,
    });
    await new Promise((r) => setTimeout(r, 20));
    assertEquals(liveExecV1.redeems, ["0xredeem_live_1"]);
    assertEquals(postedDiscordUrls.at(-1), "https://discord.com/api/webhooks/1/redeem-v1");

    // 3. Hot-reload system-config:updated (nouveaux webhooks Discord + tracker RPC + nouvelle clé privée)
    currentRuntimeConfig = makeRuntimeConfig({
        polymarketPrivateKey: SECOND_PRIVATE_KEY,
        polymarketBuilderSecret: "builder-secret-v2-rotated",
        discordBuyWebhookUrl: "https://discord.com/api/webhooks/2/buy-v2",
        discordSellWebhookUrl: "https://discord.com/api/webhooks/2/sell-v2",
        discordClosedPositionsWebhookUrl: "https://discord.com/api/webhooks/2/closed-v2",
        discordAutoRedeemWebhookUrl: "https://discord.com/api/webhooks/2/redeem-v2",
        pollingIntervalMs: 1200,
        enablePolygonRpcTracker: true,
        debugPolygonRpc: true,
    });

    await wsClient.emitSystemConfigUpdated();

    assertEquals(trackerStops, 1);
    assertEquals(trackerStarts.length, 2);
    assertEquals(trackerStarts[1], {
        pollingIntervalMs: 1200,
        enablePolygonRpcTracker: true,
        debugPolygonRpc: true,
    });
    assertEquals(liveExecutorBuilds, [VALID_PRIVATE_KEY, SECOND_PRIVATE_KEY]);
    assertEquals(liveExecV2.approvalsCalls, 1);

    // Vérifier nouveaux webhooks + liveExecV2 utilisés sans redémarrage
    await trackerState.onTrade?.(
        makeTrade({
            id: "t-live-2",
            targetAddress: liveWhale.address,
            conditionId: `0x${"8".repeat(64)}`,
        })
    );
    await new Promise((r) => setTimeout(r, 20));
    assertEquals(liveExecV2.buys.length, 1);
    assertEquals(postedDiscordUrls.includes("https://discord.com/api/webhooks/2/buy-v2"), true);

    // Vérifier que le nouveau secret est bien masqué dans les logs après system-config:updated
    botLogger.info("ROTATED_SECRET_TEST", `fuite builder-secret-v2-rotated`);

    // 4. Basculement LIVE -> SIMU via config:updated
    await wsClient.emitConfigUpdated({ ...currentRiskConfig, dryRun: true });
    assertEquals(heartbeats.at(-1)?.dryRun, true);

    await trackerState.onTrade?.(
        makeTrade({
            id: "t-back-simu",
            targetAddress: liveWhale.address,
            conditionId: `0x${"7".repeat(64)}`,
        })
    );
    await new Promise((r) => setTimeout(r, 20));
    await wsClient.emitPositionClosed({
        conditionId: "0xredeem_simu_back",
        closeReason: "RESOLVED_WIN",
        settledPayoutUsdc: 50,
    });
    await new Promise((r) => setTimeout(r, 20));
    assertEquals(dryExec.buys.length, 3);
    assertEquals(liveExecV2.buys.length, 1); // Inchangé !
    assertEquals(dryExec.redeems, ["0xredeem_simu_back"]);
    assertEquals(postedDiscordUrls.at(-1), "https://discord.com/api/webhooks/2/redeem-v2");

    await runner.stop();

    const categories = sentLogs.map((l) => l.category);
    assertEquals(categories.includes("SYSTEM_CONFIG_RELOADED"), true);
    assertEquals(categories.includes("RISK_CONFIG_RELOADED"), true);
    const rotatedLog = sentLogs.find((l) => l.category === "ROTATED_SECRET_TEST");
    assertEquals(rotatedLog?.message.includes("builder-secret-v2-rotated"), false);
});

Deno.test("BotRunner - mode LIVE avec clé privée absente applique un exécuteur fail-closed sans crasher les baleines simulées", async () => {
    const sentLogs: CreateBotLogInput[] = [];
    const runtimeConfig = makeRuntimeConfig({ polymarketPrivateKey: "" });
    const riskConfig: RiskConfig = {
        ...DEFAULT_RISK_CONFIG,
        dryRun: false,
        isBotRunning: true,
        sizingMode: "FIXED_USDC",
        fixedTradeAmountUsdc: 10,
        maxCapPerTradeUsdc: 50,
        buyCooldownSeconds: 0,
    };

    const simuWhale = makeTarget({
        id: "w-simu",
        address: "0x1111111111111111111111111111111111111111",
        alias: "SimuWhale",
        simulationMode: true,
    });
    const liveWhale = makeTarget({
        id: "w-live",
        address: "0x2222222222222222222222222222222222222222",
        alias: "LiveWhale",
        simulationMode: false,
    });

    const dryExec = makeExecutorMock("DRY", 1000);
    const recordedTrades: ExecutedTrade[] = [];
    let liveExecBuilt = 0;
    const missingKeyTrackerState: { onTrade: OnTradeCallback | null } = { onTrade: null };
    const wsClient = new MockWsClient();

    const apiClient: IApiClientPort = {
        getRuntimeConfig: () => Promise.resolve(runtimeConfig),
        getActiveTargets: () => Promise.resolve([simuWhale, liveWhale]),
        getBotConfig: () => Promise.resolve(riskConfig),
        getOpenPosition: () => Promise.resolve(null),
        getAllOpenPositions: () => Promise.resolve([]),
        recordTrade: (t) => {
            recordedTrades.push(t);
            return Promise.resolve(t);
        },
        sendHeartbeat: () => Promise.resolve(),
        sendShutdown: () => Promise.resolve(),
        sendLogsBatch: (entries) => {
            sentLogs.push(...entries);
            return Promise.resolve();
        },
    };

    const botLogger = new BotLogger(
        {
            sendLogsBatch: async (entries) => {
                await apiClient.sendLogsBatch?.(entries);
            },
        },
        { consoleEcho: false, flushIntervalMs: 10_000 }
    );

    const runner = new BotRunner({
        bootstrapConfig: makeBootstrapConfig(),
        apiClient,
        wsClient,
        botLogger,
        createDryRunExecutor: () => dryExec,
        createLiveExecutor: () => {
            liveExecBuilt++;
            return makeExecutorMock("LIVE", 500);
        },
        createNotifier: () =>
            new DiscordWebhookAdapter(undefined, () =>
                Promise.resolve(new Response(null, { status: 204 }))
            ),
        createTracker: () => ({
            start: (_targets, onTrade) => {
                missingKeyTrackerState.onTrade = onTrade;
                return Promise.resolve();
            },
            updateTargets: () => {},
            stop: () => Promise.resolve(),
        }),
        registerSignalListeners: false,
        reconcileIntervalMs: 60_000,
    });

    await runner.start();

    assertEquals(liveExecBuilt, 0);

    // Baleine simulée continue de tourner normalement
    await missingKeyTrackerState.onTrade?.(
        makeTrade({ id: "simu-ok", targetAddress: simuWhale.address })
    );
    // Baleine live refusée proprement (fail-closed)
    await missingKeyTrackerState.onTrade?.(
        makeTrade({
            id: "live-blocked",
            targetAddress: liveWhale.address,
            conditionId: `0x${"6".repeat(64)}`,
        })
    );
    await new Promise((r) => setTimeout(r, 20));

    assertEquals(dryExec.buys.length, 1);
    assertEquals(
        recordedTrades.some((t) => t.status === "FILLED" && t.isDryRun === true),
        true
    );
    assertEquals(
        recordedTrades.some((t) => t.status === "FILLED" && t.isDryRun === false),
        false
    );

    await runner.stop();

    const criticalLog = sentLogs.find((l) => l.level === "CRITICAL");
    assertEquals(criticalLog !== undefined, true);
});

Deno.test("BotLogger, DiscordWebhookAdapter & main.ts - préserve tokenId/signatureType, masque URL webhook en erreur et capture erreurs globales", async () => {
    // 1. SENSITIVE_KEY_REGEX : préserve tokenId, outcomeTokenId, signatureType mais masque les vrais secrets
    const capturedBatches: CreateBotLogInput[][] = [];
    const logger = new BotLogger(
        {
            sendLogsBatch: (entries) => {
                capturedBatches.push(entries);
                return Promise.resolve();
            },
        },
        { consoleEcho: false, flushIntervalMs: 10_000 }
    );

    logger.info("TRADING_DETAILS", "Inspection détails trade", {
        tokenId: "12345678901234567890",
        outcomeTokenId: "99999999999999999999",
        signatureType: 1,
        polymarketSignatureType: 2,
        token: "raw-token-secret",
        accessToken: "access-token-secret",
        authToken: "auth-token-secret",
        sessionToken: "session-token-secret",
        bearerToken: "bearer-token-secret",
        signature: "0xdeadbeefsignature",
        apiKey: "api-key-secret",
        secret: "top-secret",
        privateKey: VALID_PRIVATE_KEY,
        password: "pw",
        passphrase: "pp",
        webhook: "https://discord.com/api/webhooks/1/x",
        authorization: "Bearer abc",
        cookie: "sid=123",
        totp: "123456",
        credentials: { user: "a" },
    });

    // 2. DiscordWebhookAdapter : ne jamais afficher le token webhook dans console.warn si fetch échoue
    const secretWebhookUrl = "https://discord.com/api/webhooks/987654321/TopSecretWebhookToken";
    const warnMessages: string[] = [];
    const origWarn = console.warn;
    console.warn = (...args: unknown[]) => {
        warnMessages.push(args.map((a) => String(a)).join(" "));
    };
    try {
        const adapter = new DiscordWebhookAdapter({ buyWebhookUrl: secretWebhookUrl }, (() =>
            Promise.reject(
                new TypeError(`error sending request for url (${secretWebhookUrl})`)
            )) as unknown as typeof fetch);
        await adapter.sendErrorAlert("Test", "Boom");
    } finally {
        console.warn = origWarn;
    }
    assertEquals(warnMessages.length, 1);
    assertEquals(warnMessages[0]?.includes("TopSecretWebhookToken"), false);
    assertMatch(warnMessages[0] ?? "", /discord\.com\/api\/webhooks\/\[REDACTED\]/);

    // 3. registerGlobalErrorHandlers : capture error et unhandledrejection via BotLogger sans fuite ni boucle
    const eventTarget = new EventTarget();
    const unregister = registerGlobalErrorHandlers(() => logger, eventTarget);
    try {
        const errEvt = new ErrorEvent("error", {
            message: `Uncaught failure with ${secretWebhookUrl}`,
            error: new Error(`Boom with ${VALID_PRIVATE_KEY}`),
        });
        eventTarget.dispatchEvent(errEvt);

        const rejEvt = new PromiseRejectionEvent("unhandledrejection", {
            promise: Promise.resolve(),
            reason: new Error(`Rejected with ${secretWebhookUrl}`),
        });
        eventTarget.dispatchEvent(rejEvt);

        await logger.flush();
    } finally {
        unregister();
        await logger.stop();
    }

    const allLogs = capturedBatches.flat();
    const detailLog = allLogs.find((l) => l.category === "TRADING_DETAILS");
    assertEquals(detailLog?.details?.tokenId, "12345678901234567890");
    assertEquals(detailLog?.details?.outcomeTokenId, "99999999999999999999");
    assertEquals(detailLog?.details?.signatureType, 1);
    assertEquals(detailLog?.details?.polymarketSignatureType, 2);
    for (const secretKey of [
        "token",
        "accessToken",
        "authToken",
        "sessionToken",
        "bearerToken",
        "signature",
        "apiKey",
        "secret",
        "privateKey",
        "password",
        "passphrase",
        "webhook",
        "authorization",
        "cookie",
        "totp",
        "credentials",
    ]) {
        assertEquals(detailLog?.details?.[secretKey], "[REDACTED]");
    }

    const uncaughtLog = allLogs.find((l) => l.category === "UNCAUGHT_ERROR");
    const rejectionLog = allLogs.find((l) => l.category === "UNHANDLED_REJECTION");
    assertEquals(uncaughtLog?.level, "CRITICAL");
    assertEquals(uncaughtLog?.message.includes("TopSecretWebhookToken"), false);
    assertEquals(String(uncaughtLog?.details?.errorMessage).includes(VALID_PRIVATE_KEY), false);
    assertEquals(rejectionLog?.level, "ERROR");
    assertEquals(
        String(rejectionLog?.details?.errorMessage).includes("TopSecretWebhookToken"),
        false
    );
});

Deno.test("BotRunner - sérialise/coalesce les hot-reloads concurrents et bootstrapBot capture les erreurs globales", async () => {
    let runtimeFetches = 0;
    let currentRuntime = makeRuntimeConfig();
    const riskConfig: RiskConfig = { ...DEFAULT_RISK_CONFIG, dryRun: true, isBotRunning: true };
    const sentLogs: CreateBotLogInput[] = [];
    const wsClient = new MockWsClient();
    const order: string[] = [];

    const apiClient: IApiClientPort = {
        getRuntimeConfig: async () => {
            runtimeFetches++;
            const fetchIdx = runtimeFetches;
            order.push(`runtime-start-${fetchIdx}`);
            await new Promise((r) => setTimeout(r, 15));
            order.push(`runtime-end-${fetchIdx}`);
            return currentRuntime;
        },
        getActiveTargets: () => Promise.resolve([]),
        getBotConfig: () => Promise.resolve(riskConfig),
        getOpenPosition: () => Promise.resolve(null),
        getAllOpenPositions: () => Promise.resolve([]),
        recordTrade: (t) => Promise.resolve(t),
        sendHeartbeat: () => Promise.resolve(),
        sendShutdown: () => Promise.resolve(),
        sendLogsBatch: (entries) => {
            sentLogs.push(...entries);
            return Promise.resolve();
        },
    };

    const botLogger = new BotLogger(
        {
            sendLogsBatch: async (entries) => {
                await apiClient.sendLogsBatch?.(entries);
            },
        },
        { consoleEcho: false, flushIntervalMs: 10_000 }
    );

    const eventTarget = new EventTarget();
    let liveBuilds = 0;

    const runner = await bootstrapBot(
        {
            bootstrapConfig: makeBootstrapConfig(),
            apiClient,
            wsClient,
            botLogger,
            createDryRunExecutor: () => makeExecutorMock("DRY", 1000),
            createLiveExecutor: () => {
                liveBuilds++;
                order.push(`live-build-${liveBuilds}`);
                return makeExecutorMock("LIVE", 400);
            },
            createNotifier: () =>
                new DiscordWebhookAdapter(undefined, () =>
                    Promise.resolve(new Response(null, { status: 204 }))
                ),
            createTracker: () => ({
                start: () => Promise.resolve(),
                updateTargets: () => {},
                stop: () => Promise.resolve(),
            }),
            backoff: { initialDelayMs: 1, maxDelayMs: 5, maxAttempts: 4 },
            registerSignalListeners: false,
            reconcileIntervalMs: 60_000,
        },
        eventTarget
    );

    // 3 system-config:updated simultanés + 1 config:updated (SIMU -> LIVE)
    currentRuntime = makeRuntimeConfig({ polymarketPrivateKey: SECOND_PRIVATE_KEY });
    await Promise.all([
        wsClient.emitSystemConfigUpdated(),
        wsClient.emitSystemConfigUpdated(),
        wsClient.emitSystemConfigUpdated(),
        wsClient.emitConfigUpdated({ ...riskConfig, dryRun: false }),
    ]);

    // Les 3 system-config:updated sont coalescés en <= 2 reloads et exécutés AVANT la bascule LIVE
    assertEquals(runtimeFetches <= 3, true); // 1 boot + 1 ou 2 coalesced
    assertEquals(liveBuilds, 1);
    assertEquals(order.at(-1), "live-build-1");

    // Capture globale via bootstrapBot avec masquage du secret runtime courant
    eventTarget.dispatchEvent(
        new PromiseRejectionEvent("unhandledrejection", {
            promise: Promise.resolve(),
            reason: new Error(`Crash runtime avec ${SECOND_PRIVATE_KEY}`),
        })
    );

    await runner.stop();

    const uncaughtRej = sentLogs.find((l) => l.category === "UNHANDLED_REJECTION");
    assertEquals(uncaughtRej !== undefined, true);
    assertEquals(String(uncaughtRej?.details?.errorMessage).includes(SECOND_PRIVATE_KEY), false);

    // Après runner.stop(), le listener global doit être désinscrit
    const countBefore = sentLogs.length;
    eventTarget.dispatchEvent(
        new ErrorEvent("error", { message: "After stop should not log to stopped runner" })
    );
    assertEquals(sentLogs.length, countBefore);
});

Deno.test("BotRunner.start - réessaie getBotConfig, getActiveTargets et sendHeartbeat avec backoff en cas d'échec transitoire", async () => {
    let runtimeCalls = 0;
    let configCalls = 0;
    let targetsCalls = 0;
    let heartbeatCalls = 0;

    const apiClient: IApiClientPort = {
        getRuntimeConfig: () => {
            runtimeCalls++;
            return Promise.resolve(makeRuntimeConfig());
        },
        getBotConfig: () => {
            configCalls++;
            if (configCalls === 1) {
                return Promise.reject(new Error("Transient config timeout"));
            }
            return Promise.resolve({ ...DEFAULT_RISK_CONFIG, dryRun: true, isBotRunning: false });
        },
        getActiveTargets: () => {
            targetsCalls++;
            if (targetsCalls === 1) {
                return Promise.reject(new Error("Transient targets timeout"));
            }
            return Promise.resolve([]);
        },
        getOpenPosition: () => Promise.resolve(null),
        getAllOpenPositions: () => Promise.resolve([]),
        recordTrade: (t) => Promise.resolve(t),
        sendHeartbeat: () => {
            heartbeatCalls++;
            if (heartbeatCalls === 1) {
                return Promise.reject(new Error("Transient heartbeat timeout"));
            }
            return Promise.resolve();
        },
        sendShutdown: () => Promise.resolve(),
    };

    const wsClient = new MockWsClient();
    const runner = await bootstrapBot(
        {
            bootstrapConfig: makeBootstrapConfig(),
            apiClient,
            wsClient,
            createDryRunExecutor: () => makeExecutorMock("DRY", 1000),
            createLiveExecutor: () => makeExecutorMock("LIVE", 500),
            createNotifier: () =>
                new DiscordWebhookAdapter(undefined, () =>
                    Promise.resolve(new Response(null, { status: 204 }))
                ),
            createTracker: () => ({
                start: () => Promise.resolve(),
                updateTargets: () => {},
                stop: () => Promise.resolve(),
            }),
            backoff: { initialDelayMs: 1, maxDelayMs: 5, maxAttempts: 4 },
            registerSignalListeners: false,
            reconcileIntervalMs: 60_000,
        },
        new EventTarget()
    );

    await runner.stop();

    assertEquals(runtimeCalls, 1);
    assertEquals(configCalls >= 2, true);
    assertEquals(targetsCalls >= 2, true);
    assertEquals(heartbeatCalls >= 2, true);
});

Deno.test("BotRunner - masque polygonRpcUrl / polygonWsRpcUrl personnalisés dans les logs et garde le RPC public intact", async () => {
    const customHttpRpc = "https://polygon-mainnet.g.alchemy.com/v2/alchemySecretToken999";
    const customWsRpc = "wss://polygon-ws.example.com/ws/wsSecretToken888?apiKey=paramSecret777";
    const defaultHttpRpc = "https://polygon-bor-rpc.publicnode.com";

    const sentLogs: CreateBotLogInput[] = [];
    const apiClient: IApiClientPort = {
        getRuntimeConfig: () =>
            Promise.resolve(
                makeRuntimeConfig({
                    polygonRpcUrl: customHttpRpc,
                    polygonWsRpcUrl: customWsRpc,
                })
            ),
        getActiveTargets: () => Promise.resolve([]),
        getBotConfig: () => Promise.resolve({ ...DEFAULT_RISK_CONFIG, dryRun: true }),
        getOpenPosition: () => Promise.resolve(null),
        getAllOpenPositions: () => Promise.resolve([]),
        recordTrade: (t) => Promise.resolve(t),
        sendHeartbeat: () => Promise.resolve(),
        sendShutdown: () => Promise.resolve(),
        sendLogsBatch: (entries) => {
            sentLogs.push(...entries);
            return Promise.resolve();
        },
    };

    const botLogger = new BotLogger(
        {
            sendLogsBatch: async (entries) => {
                await apiClient.sendLogsBatch?.(entries);
            },
        },
        { consoleEcho: false, flushIntervalMs: 10_000 }
    );

    const eventTarget = new EventTarget();
    const runner = await bootstrapBot(
        {
            bootstrapConfig: makeBootstrapConfig(),
            apiClient,
            wsClient: new MockWsClient(),
            botLogger,
            createDryRunExecutor: () => makeExecutorMock("DRY", 1000),
            createLiveExecutor: () => makeExecutorMock("LIVE", 500),
            createNotifier: () =>
                new DiscordWebhookAdapter(undefined, () =>
                    Promise.resolve(new Response(null, { status: 204 }))
                ),
            createTracker: () => ({
                start: () => Promise.resolve(),
                updateTargets: () => {},
                stop: () => Promise.resolve(),
            }),
            backoff: { initialDelayMs: 1, maxDelayMs: 5, maxAttempts: 4 },
            registerSignalListeners: false,
            reconcileIntervalMs: 60_000,
        },
        eventTarget
    );

    eventTarget.dispatchEvent(
        new ErrorEvent("error", {
            message: `RPC fail ${customHttpRpc} & ${customWsRpc} (public ${defaultHttpRpc})`,
        })
    );

    await runner.stop();

    const errLog = sentLogs.find((l) => l.category === "UNCAUGHT_ERROR");
    assertEquals(errLog !== undefined, true);
    const loggedMessage = String(errLog?.message ?? "");
    assertEquals(loggedMessage.includes("alchemySecretToken999"), false);
    assertEquals(loggedMessage.includes("wsSecretToken888"), false);
    assertEquals(loggedMessage.includes("paramSecret777"), false);
    assertEquals(loggedMessage.includes(defaultHttpRpc), true);
});

Deno.test("BotRunner - route position:closed(isDryRun=true) vers dryRunExecutor en LIVE et buildDryRunExecutor isole les lectures", async () => {
    const liveExec = makeExecutorMock("LIVE", 500);
    const dryExec = makeExecutorMock("DRY", 1000);
    const redeemedCalls: Array<{ conditionId: string; isDryRun?: boolean }> = [];
    const getAllOpenPositionsCalls: Array<boolean | undefined> = [];
    const getMetricsCalls: Array<boolean | undefined> = [];

    let capturedOnTrade: OnTradeCallback | undefined;
    const wsClient = new MockWsClient();

    const simuTarget = makeTarget({
        address: "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
        simulationMode: true,
    });

    const apiClient: IApiClientPort = {
        getRuntimeConfig: () => Promise.resolve(makeRuntimeConfig()),
        getActiveTargets: () => Promise.resolve([simuTarget]),
        getBotConfig: () =>
            Promise.resolve({
                ...DEFAULT_RISK_CONFIG,
                dryRun: false,
                isBotRunning: true,
                sizingMode: "PERCENT_BALANCE",
                balancePercentPerTrade: 0.1,
                buyCooldownSeconds: 0,
                simulatedBalanceUsdc: 300,
            }),
        getOpenPosition: () => Promise.resolve(null),
        getAllOpenPositions: (isDryRun) => {
            getAllOpenPositionsCalls.push(isDryRun);
            return Promise.resolve([]);
        },
        getMetrics: (isDryRun) => {
            getMetricsCalls.push(isDryRun);
            return Promise.resolve({
                initialCapitalUsdc: 300,
                realizedPnlUsdc: 0,
                peakRealizedPnlUsdc: 0,
                availableCashUsdc: 300,
            });
        },
        recordTrade: (t) => Promise.resolve(t),
        recordPositionRedeemed: (conditionId, _txHash, isDryRun) => {
            redeemedCalls.push({ conditionId, isDryRun });
            return Promise.resolve(null);
        },
        sendHeartbeat: () => Promise.resolve(),
        sendShutdown: () => Promise.resolve(),
    };

    // 1. Vérifier que wsClient.onPositionClosed({ isDryRun: true }) en mode LIVE utilise dryExec
    const runnerCustomDry = await bootstrapBot(
        {
            bootstrapConfig: makeBootstrapConfig(),
            apiClient,
            wsClient,
            createDryRunExecutor: () => dryExec,
            createLiveExecutor: () => liveExec,
            createNotifier: () =>
                new DiscordWebhookAdapter(undefined, () =>
                    Promise.resolve(new Response(null, { status: 204 }))
                ),
            createTracker: () => ({
                start: () => Promise.resolve(),
                updateTargets: () => {},
                stop: () => Promise.resolve(),
            }),
            backoff: { initialDelayMs: 1, maxDelayMs: 5, maxAttempts: 4 },
            registerSignalListeners: false,
            reconcileIntervalMs: 60_000,
        },
        new EventTarget()
    );

    await wsClient.emitPositionClosed({
        conditionId: CONDITION_ID,
        closeReason: "RESOLVED_WIN",
        isDryRun: true,
    });
    await runnerCustomDry.stop();

    assertEquals(liveExec.redeems, []);
    assertEquals(dryExec.redeems, [CONDITION_ID]);
    assertEquals(redeemedCalls, [{ conditionId: CONDITION_ID, isDryRun: true }]);

    // 2. Vérifier que buildDryRunExecutor par défaut interroge getMetrics(true) (et non global)
    const origFetch = globalThis.fetch;
    globalThis.fetch = (() =>
        Promise.resolve(
            new Response(
                JSON.stringify({
                    bids: [{ price: "0.49", size: "500" }],
                    asks: [{ price: "0.50", size: "500" }],
                }),
                { status: 200, headers: { "content-type": "application/json" } }
            )
        )) as typeof globalThis.fetch;

    try {
        getAllOpenPositionsCalls.length = 0;
        getMetricsCalls.length = 0;

        const runnerDefaultDry = await bootstrapBot(
            {
                bootstrapConfig: makeBootstrapConfig(),
                apiClient,
                wsClient: new MockWsClient(),
                createLiveExecutor: () => liveExec,
                createNotifier: () =>
                    new DiscordWebhookAdapter(undefined, () =>
                        Promise.resolve(new Response(null, { status: 204 }))
                    ),
                createTracker: () => ({
                    start: (_targets, onTrade) => {
                        capturedOnTrade = onTrade;
                        return Promise.resolve();
                    },
                    updateTargets: () => {},
                    stop: () => Promise.resolve(),
                }),
                registerSignalListeners: false,
                reconcileIntervalMs: 60_000,
            },
            new EventTarget()
        );

        await capturedOnTrade?.(
            makeTrade({ id: "sim-built-dry", targetAddress: simuTarget.address })
        );
        await runnerDefaultDry.stop();

        assertEquals(getMetricsCalls.every((v) => v === true) && getMetricsCalls.length > 0, true);
        assertEquals(
            getAllOpenPositionsCalls.every((v) => v === true) &&
                getAllOpenPositionsCalls.length > 0,
            true
        );
    } finally {
        globalThis.fetch = origFetch;
    }
});

Deno.test("BotRunner - ignore les config:updated redondants et n'émet pas de heartbeat en boucle", async () => {
    const riskConfig: RiskConfig = {
        ...DEFAULT_RISK_CONFIG,
        dryRun: true,
        isBotRunning: true,
        maxCapPerTradeUsdc: 20,
    };

    const heartbeats: Array<{ dryRun?: boolean }> = [];
    const sentLogs: CreateBotLogInput[] = [];
    const wsClient = new MockWsClient();

    const apiClient: IApiClientPort & {
        setWsConnected: (c: boolean) => void;
        setCachedBotConfig: (c: RiskConfig, wsLive?: boolean) => void;
    } = {
        getRuntimeConfig: () => Promise.resolve(makeRuntimeConfig({ polymarketPrivateKey: "" })),
        getActiveTargets: () => Promise.resolve([]),
        getBotConfig: () => Promise.resolve(riskConfig),
        getOpenPosition: () => Promise.resolve(null),
        getAllOpenPositions: () => Promise.resolve([]),
        recordTrade: (t) => Promise.resolve(t),
        sendHeartbeat: (_v, dryRun) => {
            heartbeats.push({ dryRun });
            return Promise.resolve();
        },
        sendShutdown: () => Promise.resolve(),
        sendLogsBatch: (entries) => {
            sentLogs.push(...entries);
            return Promise.resolve();
        },
        setWsConnected: () => {},
        setCachedBotConfig: () => {},
    };

    const botLogger = new BotLogger(
        {
            sendLogsBatch: async (entries) => {
                await apiClient.sendLogsBatch?.(entries);
            },
        },
        { consoleEcho: false, flushIntervalMs: 10_000 }
    );

    const runner = new BotRunner({
        bootstrapConfig: makeBootstrapConfig(),
        apiClient,
        wsClient,
        botLogger,
        createNotifier: () =>
            new DiscordWebhookAdapter(undefined, () =>
                Promise.resolve(new Response(null, { status: 204 }))
            ),
        createTracker: () => ({
            start: () => Promise.resolve(),
            updateTargets: () => {},
            stop: () => Promise.resolve(),
        }),
        registerSignalListeners: false,
        reconcileIntervalMs: 60_000,
    });
    await runner.start();

    const heartbeatsAfterBoot = heartbeats.length;
    await botLogger.flush();
    const reloadsAfterBoot = sentLogs.filter((l) => l.category === "RISK_CONFIG_RELOADED").length;

    // 1. Doublon exact + changement isBotOnline uniquement -> 0 reload, 0 heartbeat
    await wsClient.emitConfigUpdated({ ...riskConfig });
    await wsClient.emitConfigUpdated({ ...riskConfig, isBotOnline: true });
    await botLogger.flush();
    assertEquals(heartbeats.length, heartbeatsAfterBoot);
    assertEquals(
        sentLogs.filter((l) => l.category === "RISK_CONFIG_RELOADED").length,
        reloadsAfterBoot
    );

    // 2. Changement réel de paramètre sans bascule dryRun -> 1 reload loggé, 0 heartbeat écho
    await wsClient.emitConfigUpdated({ ...riskConfig, maxCapPerTradeUsdc: 35 });
    await botLogger.flush();
    assertEquals(heartbeats.length, heartbeatsAfterBoot);
    assertEquals(
        sentLogs.filter((l) => l.category === "RISK_CONFIG_RELOADED").length,
        reloadsAfterBoot + 1
    );

    await runner.stop();
});
