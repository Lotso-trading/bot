import {
    type BotRuntimeSecretsConfig,
    type DetectedTrade,
    formatBuildVersion,
    parseDenoJsonVersion,
    type RiskConfig,
    type TargetTrader,
} from "@lotso-trading/shared";
import { MakerOrderTracker } from "../application/services/maker-order-tracker.ts";
import { AutoRedeemUseCase } from "../application/use-cases/auto-redeem.use-case.ts";
import { MonitorExitsUseCase } from "../application/use-cases/monitor-exits.use-case.ts";
import { ReplicateTradeUseCase } from "../application/use-cases/replicate-trade.use-case.ts";
import { SettlePositionsUseCase } from "../application/use-cases/settle-positions.use-case.ts";
import { SyncWhaleSnapshotsUseCase } from "../application/use-cases/sync-whale-snapshots.use-case.ts";
import { BotLogger, type BotLogTransport } from "../common/bot-logger.ts";
import {
    closeSharedHttpClient,
    setHttpMetricsObserver,
    startHttpKeepAliveWarmup,
} from "../common/http-client.ts";
import { KeyedLocks } from "../common/keyed-lock.ts";
import { latencyTelemetry } from "../common/latency-telemetry.ts";
import { type BotBootstrapConfig, loadBotBootstrapConfig } from "../config/bot.config.ts";
import type { IApiClientPort } from "../domain/ports/api-client.port.ts";
import type { IExecutorPort } from "../domain/ports/executor.port.ts";
import type { DiscordWebhookConfig, INotifierPort } from "../domain/ports/notifier.port.ts";
import type { ITrackerPort, OnTradeCallback } from "../domain/ports/tracker.port.ts";
import { ApiBackendClientAdapter } from "../infrastructure/adapters/api-backend-client.adapter.ts";
import {
    ApiWebSocketClientAdapter,
    type CheckResolutionsCallback,
    type ConfigChangeCallback,
    type ConnectCallback,
    type PositionClosedCallback,
    type SystemConfigChangeCallback,
    type TargetChangeCallback,
} from "../infrastructure/adapters/api-websocket-client.adapter.ts";
import { ClobOrderBookWsAdapter } from "../infrastructure/adapters/clob-orderbook-ws.adapter.ts";
import { DiscordWebhookAdapter } from "../infrastructure/adapters/discord-webhook.adapter.ts";
import { DryRunExecutorAdapter } from "../infrastructure/adapters/dry-run-executor.adapter.ts";
import { HybridTrackerAdapter } from "../infrastructure/adapters/hybrid-tracker.adapter.ts";
import type { PolygonRpcTrackerAdapter } from "../infrastructure/adapters/polygon-rpc-tracker.adapter.ts";
import { PolymarketApiTrackerAdapter } from "../infrastructure/adapters/polymarket-api-tracker.adapter.ts";

export interface ApiWebSocketClientLike {
    connect(): void;
    disconnect(): void;
    setDryRun?(dryRun: boolean): void;
    onConnect(callback: ConnectCallback): () => void;
    onDisconnect(callback: ConnectCallback): () => void;
    onTargetChange(callback: TargetChangeCallback): () => void;
    onConfigChange(callback: ConfigChangeCallback): () => void;
    onSystemConfigChange(callback: SystemConfigChangeCallback): () => void;
    onPositionClosed(callback: PositionClosedCallback): () => void;
    onCheckResolutionsRequested(callback: CheckResolutionsCallback): () => void;
}

/**
 * Compare deux RiskConfig en ignorant `isBotOnline` (état purement dashboard)
 * afin d'éviter de recharger et logger `RISK_CONFIG_RELOADED` sur des doublons WS.
 */
export function areEffectiveRiskConfigsEqual(prev: RiskConfig | null, next: RiskConfig): boolean {
    if (!prev) return false;
    const prevRec = prev as unknown as Record<string, unknown>;
    const nextRec = next as unknown as Record<string, unknown>;
    const keys = new Set([...Object.keys(prevRec), ...Object.keys(nextRec)]);
    for (const key of keys) {
        if (key === "isBotOnline") continue;
        if (!Object.is(prevRec[key], nextRec[key])) {
            return false;
        }
    }
    return true;
}

export interface BotRunnerBackoffOptions {
    readonly initialDelayMs?: number;
    readonly maxDelayMs?: number;
    readonly multiplier?: number;
    readonly maxAttempts?: number;
}

export interface BotRunnerDeps {
    readonly bootstrapConfig?: BotBootstrapConfig;
    readonly apiClient?: IApiClientPort;
    readonly wsClient?: ApiWebSocketClientLike;
    readonly botLogger?: BotLogger;
    readonly createDryRunExecutor?: (
        runtimeConfig: BotRuntimeSecretsConfig,
        apiClient: IApiClientPort,
        riskConfig: RiskConfig
    ) => IExecutorPort;
    readonly createLiveExecutor?: (
        runtimeConfig: BotRuntimeSecretsConfig
    ) => Promise<IExecutorPort> | IExecutorPort;
    readonly createNotifier?: (runtimeConfig: BotRuntimeSecretsConfig) => INotifierPort;
    readonly createTracker?: (
        runtimeConfig: BotRuntimeSecretsConfig
    ) => Promise<ITrackerPort> | ITrackerPort;
    readonly createOrderBookWs?: (
        runtimeConfig: BotRuntimeSecretsConfig
    ) => ClobOrderBookWsAdapter | null;
    readonly backoff?: BotRunnerBackoffOptions;
    readonly registerSignalListeners?: boolean;
    readonly exitProcess?: (code: number) => void;
    readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
    readonly reconcileIntervalMs?: number;
    readonly exitMonitorIntervalMs?: number;
}

function readVersionFromJson(fileUrl: URL, fallback: string): string {
    try {
        const raw = Deno.readTextFileSync(fileUrl);
        return parseDenoJsonVersion(raw, fallback);
    } catch {
        // Fallback par défaut
    }
    return fallback;
}

export function readBotVersion(): string {
    const envVersion = Deno.env.get("BOT_VERSION")?.trim();
    if (envVersion) return formatBuildVersion(envVersion);
    return readVersionFromJson(new URL("../../deno.json", import.meta.url), "1.0.0");
}

export function readSharedVersion(): string {
    const envVersion = Deno.env.get("SHARED_VERSION")?.trim();
    if (envVersion) return formatBuildVersion(envVersion);

    try {
        const resolvedShared = import.meta.resolve("@lotso-trading/shared");
        if (!resolvedShared.includes("/packages/shared/src/")) {
            const installedVersion = readVersionFromJson(
                new URL("../package.json", resolvedShared),
                ""
            );
            if (installedVersion) return installedVersion;
        }
    } catch {
        // Fallback workspace deno.json
    }

    return readVersionFromJson(
        new URL("../../../../packages/shared/deno.json", import.meta.url),
        "1.0.0"
    );
}

function defaultAbortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
        return Promise.resolve();
    }
    return new Promise((resolve) => {
        const onAbort = () => {
            clearTimeout(timer);
            resolve();
        };
        const timer = setTimeout(() => {
            signal?.removeEventListener("abort", onAbort);
            resolve();
        }, ms);
        signal?.addEventListener("abort", onAbort, { once: true });
    });
}

const DEFAULT_POLYGON_RPC_URL = "https://polygon-bor-rpc.publicnode.com";

function addCustomRpcUrlSecrets(secrets: string[], rawUrl?: string, defaultUrl?: string): void {
    const trimmed = rawUrl?.trim();
    if (!trimmed || (defaultUrl && trimmed === defaultUrl)) {
        return;
    }
    secrets.push(trimmed);
    try {
        const parsed = new URL(trimmed);
        for (const segment of parsed.pathname.split("/")) {
            if (segment.length >= 12) {
                secrets.push(segment);
            }
        }
        for (const val of parsed.searchParams.values()) {
            const v = val.trim();
            if (v.length >= 8) {
                secrets.push(v);
            }
        }
    } catch {
        // URL non standard : le masquage de l'URL complète suffit
    }
}

function collectRedactedSecrets(
    bootstrap: BotBootstrapConfig,
    runtimeConfig?: BotRuntimeSecretsConfig
): string[] {
    const secrets: string[] = [bootstrap.botInternalApiKey];
    if (!runtimeConfig) {
        return secrets;
    }

    const rawKey = runtimeConfig.polymarketPrivateKey?.trim();
    if (rawKey) {
        secrets.push(rawKey);
        const unprefixed = rawKey.replace(/^0x/i, "");
        if (unprefixed.length >= 64) {
            secrets.push(unprefixed);
        }
    }

    const optionalSecrets = [
        runtimeConfig.polymarketRelayerApiKey,
        runtimeConfig.polymarketBuilderApiKey,
        runtimeConfig.polymarketBuilderSecret,
        runtimeConfig.polymarketBuilderPassphrase,
        runtimeConfig.discordBuyWebhookUrl,
        runtimeConfig.discordSellWebhookUrl,
        runtimeConfig.discordClosedPositionsWebhookUrl,
        runtimeConfig.discordAutoRedeemWebhookUrl,
        runtimeConfig.discordWebhookUrl,
    ];
    for (const candidate of optionalSecrets) {
        if (candidate?.trim()) {
            secrets.push(candidate.trim());
        }
    }

    addCustomRpcUrlSecrets(secrets, runtimeConfig.polygonRpcUrl, DEFAULT_POLYGON_RPC_URL);
    addCustomRpcUrlSecrets(secrets, runtimeConfig.polygonWsRpcUrl);

    return secrets;
}

function buildDiscordWebhookConfig(runtimeConfig: BotRuntimeSecretsConfig): DiscordWebhookConfig {
    return {
        buyWebhookUrl: runtimeConfig.discordBuyWebhookUrl,
        sellWebhookUrl: runtimeConfig.discordSellWebhookUrl,
        closedPositionsWebhookUrl: runtimeConfig.discordClosedPositionsWebhookUrl,
        autoRedeemWebhookUrl: runtimeConfig.discordAutoRedeemWebhookUrl,
        webhookUrl: runtimeConfig.discordWebhookUrl,
    };
}

function createFailClosedLiveExecutor(reason: string): IExecutorPort {
    const rejectExecution = (): Promise<never> =>
        Promise.reject(new Error(`LIVE_EXECUTOR_UNAVAILABLE: ${reason}`));
    return {
        getAvailableBalanceUsdc: () => Promise.resolve(0),
        getCurrentBestPrice: () => Promise.resolve(null),
        executeBuy: rejectExecution,
        executeSell: rejectExecution,
        redeemWinningPosition: rejectExecution,
    };
}

function hasValidPrivateKey(runtimeConfig: BotRuntimeSecretsConfig): boolean {
    const raw = runtimeConfig.polymarketPrivateKey?.trim() ?? "";
    return raw.length > 0 && !raw.startsWith("your_");
}

function hasTrackerConfigChanged(
    prev: BotRuntimeSecretsConfig,
    next: BotRuntimeSecretsConfig
): boolean {
    return (
        prev.polymarketDataApiUrl !== next.polymarketDataApiUrl ||
        prev.pollingIntervalMs !== next.pollingIntervalMs ||
        prev.enablePolygonRpcTracker !== next.enablePolygonRpcTracker ||
        prev.polygonRpcUrl !== next.polygonRpcUrl ||
        prev.polygonWsRpcUrl !== next.polygonWsRpcUrl ||
        prev.ctfExchangeAddress !== next.ctfExchangeAddress ||
        prev.negRiskExchangeAddress !== next.negRiskExchangeAddress ||
        prev.debugPolygonRpc !== next.debugPolygonRpc
    );
}

function wrapExecutorWithOrderBookCache(
    executor: IExecutorPort,
    orderBookWs: ClobOrderBookWsAdapter | null
): IExecutorPort {
    if (!orderBookWs || typeof executor.getOrderBookSnapshot !== "function") {
        return executor;
    }
    const baseGetOrderBook = executor.getOrderBookSnapshot.bind(executor);
    const redeemWinningPosition = executor.redeemWinningPosition?.bind(executor);
    const ensureApprovals = executor.ensureApprovals?.bind(executor);
    const getMakerOrderStatus = executor.getMakerOrderStatus?.bind(executor);
    const cancelMakerOrder = executor.cancelMakerOrder?.bind(executor);

    return {
        ...executor,
        getAvailableBalanceUsdc: (forceRefresh) => executor.getAvailableBalanceUsdc(forceRefresh),
        getCurrentBestPrice: (conditionId, side) => executor.getCurrentBestPrice(conditionId, side),
        executeBuy: (trade, sizeUsdc, options) => executor.executeBuy(trade, sizeUsdc, options),
        executeSell: (position, sharesToSell, marketPrice, targetAddress, options) =>
            executor.executeSell(position, sharesToSell, marketPrice, targetAddress, options),
        ...(redeemWinningPosition ? { redeemWinningPosition } : {}),
        ...(ensureApprovals ? { ensureApprovals } : {}),
        ...(getMakerOrderStatus ? { getMakerOrderStatus } : {}),
        ...(cancelMakerOrder ? { cancelMakerOrder } : {}),
        getOrderBookSnapshot: (assetId: string) => {
            orderBookWs.subscribeAssets([assetId]);
            const cached = orderBookWs.getSnapshot(assetId);
            if (cached) {
                latencyTelemetry.increment("orderbookWsHits");
                return Promise.resolve(cached);
            }
            latencyTelemetry.increment("orderbookRestFallbacks");
            return baseGetOrderBook(assetId);
        },
    };
}

function hasLiveExecutorConfigChanged(
    prev: BotRuntimeSecretsConfig,
    next: BotRuntimeSecretsConfig
): boolean {
    return (
        prev.polymarketPrivateKey !== next.polymarketPrivateKey ||
        prev.polymarketFunderAddress !== next.polymarketFunderAddress ||
        prev.polymarketSignatureType !== next.polymarketSignatureType ||
        prev.polymarketClobApiUrl !== next.polymarketClobApiUrl ||
        prev.polymarketDataApiUrl !== next.polymarketDataApiUrl ||
        prev.polymarketRelayerUrl !== next.polymarketRelayerUrl ||
        prev.polymarketRelayerApiKey !== next.polymarketRelayerApiKey ||
        prev.polymarketRelayerApiKeyAddress !== next.polymarketRelayerApiKeyAddress ||
        prev.polymarketBuilderApiKey !== next.polymarketBuilderApiKey ||
        prev.polymarketBuilderSecret !== next.polymarketBuilderSecret ||
        prev.polymarketBuilderPassphrase !== next.polymarketBuilderPassphrase ||
        prev.polygonRpcUrl !== next.polygonRpcUrl ||
        prev.ctfExchangeAddress !== next.ctfExchangeAddress ||
        prev.negRiskExchangeAddress !== next.negRiskExchangeAddress ||
        prev.autoSetupApprovals !== next.autoSetupApprovals
    );
}

interface LiveExecutorResolution {
    readonly executor: IExecutorPort;
    readonly isValidLive: boolean;
}

export class BotRunner {
    private isRunning = false;
    private tracker: ITrackerPort | null = null;
    private orderBookWs: ClobOrderBookWsAdapter | null = null;
    private orderBookWsTickUnsub: (() => void) | null = null;
    private stopEventLoopMonitor: (() => void) | null = null;
    private stopHttpWarmup: (() => void) | null = null;
    private telemetryTimer: ReturnType<typeof setInterval> | null = null;
    private targetMap: Map<string, TargetTrader> = new Map();
    private wsClient: ApiWebSocketClientLike | null = null;
    private wsUnsubscribers: Array<() => void> = [];
    private autoRedeemTimer: ReturnType<typeof setTimeout> | null = null;
    private isReconciling = false;
    private reconcileRequestedAgain = false;
    private reconcilePromise: Promise<void> | null = null;
    private exitMonitorTimer: ReturnType<typeof setTimeout> | null = null;
    private isMonitoringExits = false;
    private exitMonitorPromise: Promise<void> | null = null;
    private targetSyncPromise: Promise<void> | null = null;
    private targetSyncDirty = false;
    private lastTargetsSyncAt = 0;
    private lastHeartbeatAt = 0;
    private readonly inFlightTradeTasks = new Set<Promise<void>>();

    private bootstrapConfig: BotBootstrapConfig | null = null;
    private runtimeConfig: BotRuntimeSecretsConfig | null = null;
    private currentRiskConfig: RiskConfig | null = null;
    private apiClient: IApiClientPort | null = null;
    private botLogger: BotLogger | null = null;
    private notifier: INotifierPort | null = null;
    private dryRunExecutor: IExecutorPort | null = null;
    private liveExecutor: IExecutorPort | null = null;
    private hasValidLiveExecutor = false;
    private replicateUseCase: ReplicateTradeUseCase | null = null;
    private monitorExitsUseCase: MonitorExitsUseCase | null = null;
    private autoRedeemUseCase: AutoRedeemUseCase | null = null;
    private settlePositionsUseCase: SettlePositionsUseCase | null = null;
    private syncWhaleSnapshotsUseCase: SyncWhaleSnapshotsUseCase | null = null;
    private onTradeCallback: OnTradeCallback | null = null;
    private botVersion = "1.0.0";

    private stopAbortController: AbortController | null = null;
    private stopPromise: Promise<void> | null = null;
    private signalHandler: (() => void) | null = null;
    private configTransitionQueue: Promise<void> = Promise.resolve();
    private pendingSystemConfigReload = false;
    private systemConfigReloadInQueue = false;
    private readonly onStopListeners = new Set<() => void>();

    constructor(private readonly deps: BotRunnerDeps = {}) {}

    getLogger(): BotLogger | null {
        return this.botLogger;
    }

    onStop(listener: () => void): () => void {
        this.onStopListeners.add(listener);
        return () => {
            this.onStopListeners.delete(listener);
        };
    }

    async start(): Promise<void> {
        if (this.isRunning) return;
        this.stopPromise = null;

        const bootstrap = this.deps.bootstrapConfig ?? loadBotBootstrapConfig();
        this.bootstrapConfig = bootstrap;

        const botVersion = readBotVersion();
        const sharedVersion = readSharedVersion();
        this.botVersion = botVersion;

        const apiClient =
            this.deps.apiClient ??
            new ApiBackendClientAdapter(bootstrap.apiInternalUrl, bootstrap.botInternalApiKey);
        this.apiClient = apiClient;

        const logTransport: BotLogTransport = {
            sendLogsBatch: async (entries) => {
                if (apiClient.sendLogsBatch) {
                    await apiClient.sendLogsBatch(entries);
                }
            },
        };
        const botLogger = this.deps.botLogger ?? new BotLogger(logTransport);
        botLogger.setRedactedSecrets(collectRedactedSecrets(bootstrap));
        this.botLogger = botLogger;

        this.isRunning = true;
        this.stopAbortController = new AbortController();
        this.registerProcessSignalListeners();

        try {
            console.log("=================================================");
            console.log("🚀 Démarrage de Lotso Copy-Trading Bot");
            console.log(`Version : v${botVersion} | Shared : v${sharedVersion}`);
            console.log("Configuration : Bootstrap minimal -> API /api/bot-runtime/config");
            console.log("=================================================");

            const startupSignal = this.stopAbortController.signal;
            const runtimeConfig = await this.fetchWithBackoff(
                "chargement de la configuration runtime",
                () => {
                    if (!apiClient.getRuntimeConfig) {
                        throw new Error(
                            "[BotRunner] IApiClientPort.getRuntimeConfig() est requis en v2"
                        );
                    }
                    return apiClient.getRuntimeConfig();
                },
                botLogger,
                startupSignal
            );
            if (!runtimeConfig || !this.isRunning) {
                return;
            }

            this.runtimeConfig = runtimeConfig;
            botLogger.setRedactedSecrets(collectRedactedSecrets(bootstrap, runtimeConfig));

            const [riskConfig, targetsLoaded] = await Promise.all([
                this.fetchWithBackoff(
                    "chargement de la configuration de risque",
                    () => apiClient.getBotConfig(),
                    botLogger,
                    startupSignal
                ),
                this.fetchWithBackoff(
                    "chargement des baleines cibles",
                    () => this.refreshTargets(apiClient),
                    botLogger,
                    startupSignal
                ),
            ]);
            if (!riskConfig || targetsLoaded === null || !this.isRunning) {
                return;
            }
            this.currentRiskConfig = riskConfig;

            console.log(
                `Mode d'exécution : ${riskConfig.dryRun ? "PAPER TRADING (SIMULATION)" : "LIVE CLOB RÉEL"}`
            );

            const notifier = this.buildNotifier(runtimeConfig);
            this.notifier = notifier;

            const orderBookWs = this.createOrderBookWs(runtimeConfig);
            this.orderBookWs = orderBookWs;
            orderBookWs?.start();

            const dryRunExecutor = this.buildDryRunExecutor(runtimeConfig, apiClient, riskConfig);
            this.dryRunExecutor = dryRunExecutor;

            const liveResolution = await this.resolveLiveExecutor(
                runtimeConfig,
                riskConfig.dryRun,
                botLogger
            );
            if (!this.isRunning) {
                return;
            }
            this.liveExecutor = liveResolution.executor;
            this.hasValidLiveExecutor = liveResolution.isValidLive;

            const conditionLocks = new KeyedLocks();
            const makerOrderTracker = new MakerOrderTracker();
            const replicateUseCase = new ReplicateTradeUseCase(
                apiClient,
                liveResolution.executor,
                notifier,
                dryRunExecutor,
                {
                    clobApiUrl: runtimeConfig.polymarketClobApiUrl,
                    conditionLocks,
                    makerOrderTracker,
                }
            );
            this.replicateUseCase = replicateUseCase;

            const monitorExitsUseCase = new MonitorExitsUseCase(
                apiClient,
                liveResolution.executor,
                dryRunExecutor,
                notifier,
                conditionLocks
            );
            this.monitorExitsUseCase = monitorExitsUseCase;

            if (orderBookWs) {
                this.orderBookWsTickUnsub?.();
                this.orderBookWsTickUnsub = orderBookWs.onBookUpdate((assetId, book) => {
                    if (!this.isRunning) return;
                    void monitorExitsUseCase.handleOrderBookTick(assetId, book).catch(() => {});
                });
            }

            setHttpMetricsObserver((info) => latencyTelemetry.recordHttpObservation(info));
            this.stopEventLoopMonitor?.();
            this.stopEventLoopMonitor = latencyTelemetry.startEventLoopLagMonitor(1_000);

            if (
                !this.deps.createDryRunExecutor &&
                !this.deps.createLiveExecutor &&
                !this.deps.createTracker
            ) {
                this.stopHttpWarmup?.();
                const clobBase = runtimeConfig.polymarketClobApiUrl.replace(/\/+$/, "");
                this.stopHttpWarmup = startHttpKeepAliveWarmup([`${clobBase}/time`], 45_000);

                if (this.telemetryTimer === null && apiClient.sendTelemetry) {
                    this.telemetryTimer = setInterval(() => {
                        if (!this.isRunning) return;
                        void apiClient
                            .sendTelemetry?.(latencyTelemetry.buildSnapshot())
                            .catch(() => {});
                    }, 10_000);
                    if (
                        typeof this.telemetryTimer === "number" &&
                        typeof Deno?.unrefTimer === "function"
                    ) {
                        Deno.unrefTimer(this.telemetryTimer);
                    }
                }
            }

            const autoRedeemUseCase = new AutoRedeemUseCase(
                apiClient,
                riskConfig.dryRun ? dryRunExecutor : liveResolution.executor,
                notifier,
                riskConfig.dryRun,
                botLogger,
                dryRunExecutor
            );
            this.autoRedeemUseCase = autoRedeemUseCase;

            const settlePositionsUseCase = new SettlePositionsUseCase(
                apiClient,
                runtimeConfig.polymarketClobApiUrl,
                undefined,
                undefined,
                () => this.currentRiskConfig?.dryRun === false
            );
            this.settlePositionsUseCase = settlePositionsUseCase;

            this.syncWhaleSnapshotsUseCase = new SyncWhaleSnapshotsUseCase(
                apiClient,
                runtimeConfig.polymarketDataApiUrl
            );

            const heartbeatSynced = await this.fetchWithBackoff(
                "synchronisation du heartbeat initial",
                () => this.syncLiveHeartbeat(true),
                botLogger,
                startupSignal
            );
            if (heartbeatSynced === null || !this.isRunning) {
                return;
            }

            const wsClient =
                this.deps.wsClient ??
                new ApiWebSocketClientAdapter(
                    bootstrap.apiWsUrl,
                    botVersion,
                    riskConfig.dryRun,
                    bootstrap.botInternalApiKey
                );
            this.wsClient = wsClient;
            this.bindWebSocketHandlers(wsClient, apiClient, autoRedeemUseCase, botLogger);

            const onTradeDetected = this.createTradeHandler(replicateUseCase, notifier, botLogger);
            this.onTradeCallback = onTradeDetected;

            const tracker = await this.buildTracker(runtimeConfig);
            if (!this.isRunning) {
                await tracker.stop().catch(() => {});
                return;
            }
            this.tracker = tracker;

            this.reconcilePromise = this.reconcileAutoRedeem();
            this.isMonitoringExits = false;
            this.scheduleNextExitMonitor();

            const initialTargets = this.getUniqueTargets();
            await tracker.start(initialTargets, onTradeDetected);
            if (!this.isRunning) {
                return;
            }

            wsClient.connect();
            botLogger.info("BOT_STARTED", "Lotso Copy-Trading Bot démarré", {
                version: botVersion,
                sharedVersion,
                dryRun: riskConfig.dryRun,
                targetCount: initialTargets.length,
                enablePolygonRpcTracker: runtimeConfig.enablePolygonRpcTracker,
                pollingIntervalMs: runtimeConfig.pollingIntervalMs,
            });
        } catch (err: unknown) {
            this.isRunning = false;
            this.unregisterProcessSignalListeners();
            throw err;
        }
    }

    async stop(): Promise<void> {
        if (this.stopPromise) {
            return await this.stopPromise;
        }

        const shutdown = (async () => {
            const wasRunning = this.isRunning;
            if (wasRunning) {
                console.log("\n[BotRunner] Signal d'arrêt reçu, fermeture propre...");
            }
            this.isRunning = false;
            this.pendingSystemConfigReload = false;
            this.systemConfigReloadInQueue = false;
            this.stopAbortController?.abort();
            this.unregisterProcessSignalListeners();

            if (this.autoRedeemTimer !== null) {
                clearTimeout(this.autoRedeemTimer);
                this.autoRedeemTimer = null;
            }
            if (this.exitMonitorTimer !== null) {
                clearTimeout(this.exitMonitorTimer);
                this.exitMonitorTimer = null;
            }

            if (this.tracker) {
                try {
                    await this.tracker.stop();
                } catch (_err: unknown) {
                    // Ignoré lors de la fermeture
                }
                this.tracker = null;
            }

            if (this.orderBookWsTickUnsub) {
                this.orderBookWsTickUnsub();
                this.orderBookWsTickUnsub = null;
            }
            if (this.telemetryTimer !== null) {
                clearInterval(this.telemetryTimer);
                this.telemetryTimer = null;
            }
            if (this.stopHttpWarmup) {
                this.stopHttpWarmup();
                this.stopHttpWarmup = null;
            }
            if (this.stopEventLoopMonitor) {
                this.stopEventLoopMonitor();
                this.stopEventLoopMonitor = null;
            }
            setHttpMetricsObserver(null);

            if (this.orderBookWs) {
                try {
                    this.orderBookWs.stop();
                } catch (_err: unknown) {
                    // Ignoré lors de la fermeture
                }
                this.orderBookWs = null;
            }

            closeSharedHttpClient();

            if (this.replicateUseCase) {
                try {
                    await this.replicateUseCase.getMakerOrderTracker().cancelAll(2500);
                } catch (_err: unknown) {
                    // Ignoré lors de la fermeture
                }
            }

            if (this.inFlightTradeTasks.size > 0) {
                let drainTimer: ReturnType<typeof setTimeout> | null = null;
                try {
                    await Promise.race([
                        Promise.allSettled(this.inFlightTradeTasks),
                        new Promise<void>((resolve) => {
                            drainTimer = setTimeout(resolve, 2500);
                        }),
                    ]);
                } finally {
                    if (drainTimer !== null) {
                        clearTimeout(drainTimer);
                    }
                }
            }

            for (const unsub of this.wsUnsubscribers) {
                unsub();
            }
            this.wsUnsubscribers = [];

            if (this.wsClient !== null) {
                this.apiClient?.setWsConnected?.(false);
                this.wsClient.disconnect();
                this.wsClient = null;
            }

            await Promise.allSettled(
                [this.reconcilePromise, this.exitMonitorPromise, this.configTransitionQueue].filter(
                    (p): p is Promise<void> => p !== null
                )
            );
            this.monitorExitsUseCase = null;
            this.isMonitoringExits = false;
            this.exitMonitorPromise = null;

            if (this.apiClient) {
                try {
                    await this.apiClient.sendShutdown();
                } catch (_err: unknown) {
                    // Ignoré lors de la fermeture
                }
            }

            if (this.botLogger) {
                if (wasRunning) {
                    this.botLogger.info("BOT_STOPPED", "Bot arrêté proprement");
                }
                await this.botLogger.stop();
            }

            for (const listener of this.onStopListeners) {
                try {
                    listener();
                } catch (_err: unknown) {
                    // Ignoré lors de la fermeture
                }
            }
        })();

        this.stopPromise = shutdown;
        await shutdown;
    }

    private async fetchWithBackoff<T>(
        operationLabel: string,
        fn: () => Promise<T>,
        botLogger: BotLogger,
        signal: AbortSignal
    ): Promise<T | null> {
        const initialDelayMs = Math.max(1, this.deps.backoff?.initialDelayMs ?? 1_000);
        const maxDelayMs = Math.max(initialDelayMs, this.deps.backoff?.maxDelayMs ?? 30_000);
        const multiplier = Math.max(1, this.deps.backoff?.multiplier ?? 2);
        const maxAttempts = this.deps.backoff?.maxAttempts ?? Number.POSITIVE_INFINITY;
        const sleep = this.deps.sleep ?? defaultAbortableSleep;

        let attempt = 0;
        while (this.isRunning && !signal.aborted) {
            try {
                return await fn();
            } catch (err: unknown) {
                if (!this.isRunning || signal.aborted) {
                    return null;
                }
                attempt += 1;
                if (attempt >= maxAttempts) {
                    botLogger.critical(
                        "BOOTSTRAP_FAILED",
                        `Impossible de terminer '${operationLabel}' auprès de l'API`,
                        err,
                        { details: { attempt, operationLabel } }
                    );
                    throw err;
                }

                const delayMs = Math.min(
                    maxDelayMs,
                    Math.round(initialDelayMs * multiplier ** Math.min(attempt - 1, 10))
                );
                botLogger.warn(
                    "BOOTSTRAP_RETRY",
                    `API indisponible lors de '${operationLabel}' (tentative #${attempt}), nouvelle tentative dans ${delayMs}ms`,
                    {
                        attempt,
                        delayMs,
                        operationLabel,
                        error: err instanceof Error ? err.message : String(err),
                    }
                );

                await sleep(delayMs, signal);
            }
        }

        return null;
    }

    private buildNotifier(runtimeConfig: BotRuntimeSecretsConfig): INotifierPort {
        if (this.deps.createNotifier) {
            return this.deps.createNotifier(runtimeConfig);
        }
        return new DiscordWebhookAdapter(buildDiscordWebhookConfig(runtimeConfig));
    }

    private createOrderBookWs(
        runtimeConfig: BotRuntimeSecretsConfig
    ): ClobOrderBookWsAdapter | null {
        if (this.deps.createOrderBookWs) {
            return this.deps.createOrderBookWs(runtimeConfig);
        }
        // En tests injectés (executors/tracker mockés), éviter d'ouvrir un socket externe réel
        if (
            this.deps.createDryRunExecutor ||
            this.deps.createLiveExecutor ||
            this.deps.createTracker
        ) {
            return null;
        }
        return new ClobOrderBookWsAdapter();
    }

    private buildDryRunExecutor(
        runtimeConfig: BotRuntimeSecretsConfig,
        apiClient: IApiClientPort,
        riskConfig: RiskConfig
    ): IExecutorPort {
        if (this.deps.createDryRunExecutor) {
            return this.deps.createDryRunExecutor(runtimeConfig, apiClient, riskConfig);
        }
        return wrapExecutorWithOrderBookCache(
            new DryRunExecutorAdapter(
                runtimeConfig.polymarketClobApiUrl,
                riskConfig.simulatedBalanceUsdc ?? 1000.0,
                () => apiClient.getAllOpenPositions(true),
                async () => {
                    const m = await apiClient.getMetrics?.(true);
                    return m?.availableCashUsdc;
                }
            ),
            this.orderBookWs
        );
    }

    private async buildTracker(runtimeConfig: BotRuntimeSecretsConfig): Promise<ITrackerPort> {
        if (this.deps.createTracker) {
            return await this.deps.createTracker(runtimeConfig);
        }

        const apiTracker = new PolymarketApiTrackerAdapter(
            runtimeConfig.polymarketDataApiUrl,
            runtimeConfig.pollingIntervalMs
        );
        let polygonTracker: PolygonRpcTrackerAdapter | null = null;
        if (runtimeConfig.enablePolygonRpcTracker) {
            const { PolygonRpcTrackerAdapter } = await import(
                "../infrastructure/adapters/polygon-rpc-tracker.adapter.ts"
            );
            polygonTracker = new PolygonRpcTrackerAdapter(
                runtimeConfig.polygonRpcUrl,
                runtimeConfig.ctfExchangeAddress,
                runtimeConfig.polygonWsRpcUrl,
                runtimeConfig.debugPolygonRpc,
                {
                    negRiskExchangeAddress: runtimeConfig.negRiskExchangeAddress,
                    clobApiUrl: runtimeConfig.polymarketClobApiUrl,
                }
            );
        }
        return new HybridTrackerAdapter(apiTracker, polygonTracker);
    }

    private async resolveLiveExecutor(
        runtimeConfig: BotRuntimeSecretsConfig,
        isDryRun: boolean,
        botLogger: BotLogger
    ): Promise<LiveExecutorResolution> {
        if (isDryRun) {
            return {
                executor: createFailClosedLiveExecutor("Mode global SIMULATION actif"),
                isValidLive: false,
            };
        }

        if (!hasValidPrivateKey(runtimeConfig)) {
            botLogger.critical(
                "LIVE_EXECUTOR_MISSING_KEY",
                "Mode LIVE actif mais aucune clé privée Polymarket valide n'est configurée — exécution LIVE bloquée (fail-closed) ; les baleines simulées restent actives.",
                undefined,
                { source: "TRADING" }
            );
            return {
                executor: createFailClosedLiveExecutor(
                    "Clé privée Polymarket manquante en mode LIVE"
                ),
                isValidLive: false,
            };
        }

        try {
            let liveExec: IExecutorPort;
            if (this.deps.createLiveExecutor) {
                liveExec = await this.deps.createLiveExecutor(runtimeConfig);
            } else {
                const { PolymarketClobAdapter } = await import(
                    "../infrastructure/adapters/polymarket-clob.adapter.ts"
                );
                liveExec = new PolymarketClobAdapter(
                    runtimeConfig.polymarketClobApiUrl,
                    runtimeConfig.polymarketPrivateKey,
                    runtimeConfig.polymarketSignatureType,
                    runtimeConfig.polymarketFunderAddress,
                    runtimeConfig.polymarketRelayerUrl,
                    runtimeConfig.polygonRpcUrl,
                    {
                        clobApiUrl: runtimeConfig.polymarketClobApiUrl,
                        relayerUrl: runtimeConfig.polymarketRelayerUrl,
                        dataApiUrl: runtimeConfig.polymarketDataApiUrl,
                        relayerApiKey: runtimeConfig.polymarketRelayerApiKey,
                        relayerApiKeyAddress: runtimeConfig.polymarketRelayerApiKeyAddress,
                        builderApiKey: runtimeConfig.polymarketBuilderApiKey,
                        builderSecret: runtimeConfig.polymarketBuilderSecret,
                        builderPassphrase: runtimeConfig.polymarketBuilderPassphrase,
                        ctfExchangeAddress: runtimeConfig.ctfExchangeAddress,
                        negRiskExchangeAddress: runtimeConfig.negRiskExchangeAddress,
                    }
                );
            }

            if (runtimeConfig.autoSetupApprovals && liveExec.ensureApprovals) {
                try {
                    await liveExec.ensureApprovals();
                } catch (err: unknown) {
                    botLogger.warn(
                        "APPROVALS_SETUP_FAILED",
                        "Échec non bloquant lors de setupTradingApprovals()",
                        { error: err instanceof Error ? err.message : String(err) },
                        { source: "TRADING" }
                    );
                }
            }

            return {
                executor: wrapExecutorWithOrderBookCache(liveExec, this.orderBookWs),
                isValidLive: true,
            };
        } catch (err: unknown) {
            botLogger.critical(
                "LIVE_EXECUTOR_INIT_FAILED",
                "Impossible d'initialiser l'exécuteur Polymarket LIVE — exécution LIVE verrouillée (fail-closed)",
                err,
                { source: "TRADING" }
            );
            return {
                executor: createFailClosedLiveExecutor(
                    "Échec d'initialisation de PolymarketClobAdapter"
                ),
                isValidLive: false,
            };
        }
    }

    private bindWebSocketHandlers(
        wsClient: ApiWebSocketClientLike,
        apiClient: IApiClientPort,
        autoRedeemUseCase: AutoRedeemUseCase,
        botLogger: BotLogger
    ): void {
        const unsubs: Array<() => void> = [];

        unsubs.push(
            wsClient.onConnect(async () => {
                apiClient.setWsConnected?.(true);
                const now = Date.now();
                if (now - this.lastHeartbeatAt > 5_000) {
                    await this.syncLiveHeartbeat(false);
                }
                if (now - this.lastTargetsSyncAt > 5_000) {
                    await this.syncTargets(apiClient);
                }
            })
        );

        unsubs.push(
            wsClient.onDisconnect(() => {
                apiClient.setWsConnected?.(false);
            })
        );

        unsubs.push(
            wsClient.onConfigChange((updatedConfig) =>
                this.enqueueConfigTransition(async () => {
                    await this.applyRiskConfigReload(updatedConfig);
                })
            )
        );

        unsubs.push(
            wsClient.onSystemConfigChange(() => {
                this.pendingSystemConfigReload = true;
                if (this.systemConfigReloadInQueue) {
                    return Promise.resolve();
                }
                this.systemConfigReloadInQueue = true;
                return this.enqueueConfigTransition(async () => {
                    try {
                        while (this.pendingSystemConfigReload && this.isRunning) {
                            this.pendingSystemConfigReload = false;
                            await this.applySystemConfigReload();
                        }
                    } finally {
                        this.systemConfigReloadInQueue = false;
                    }
                });
            })
        );

        unsubs.push(
            wsClient.onTargetChange(async () => {
                try {
                    console.log(
                        "[BotRunner] Notification WebSocket de changement de cibles, mise à jour..."
                    );
                    await this.syncTargets(apiClient);
                } catch (err: unknown) {
                    botLogger.error(
                        "TARGETS_SYNC_ERROR",
                        "Erreur lors de la synchronisation des cibles",
                        err
                    );
                }
            })
        );

        unsubs.push(
            wsClient.onPositionClosed(async (data) => {
                if (apiClient instanceof ApiBackendClientAdapter) {
                    apiClient.invalidatePositionsCache();
                    apiClient.invalidateMetricsCache();
                }
                try {
                    const isRedeemable =
                        data.closeReason === "RESOLVED_WIN" ||
                        (data.closeReason === "RESOLVED_CANCELLED" &&
                            (data.settledPayoutUsdc ?? 0) > 0);
                    if (!isRedeemable) return;

                    const cfg = await apiClient.getBotConfig();
                    if (!cfg.autoRedeemEnabled) {
                        console.log(
                            `[BotRunner] Auto-Redeem désactivé dans la configuration, réclamation ignorée pour ${data.conditionId.slice(0, 16)}...`
                        );
                        return;
                    }
                    console.log(
                        `\n[BotRunner] Notification temps réel : Marché clôturé (${data.closeReason}) pour conditionId=${data.conditionId.slice(0, 16)}...`
                    );
                    const eventIsDryRun =
                        typeof data.position?.isDryRun === "boolean"
                            ? data.position.isDryRun
                            : typeof data.isDryRun === "boolean"
                              ? data.isDryRun
                              : undefined;
                    await autoRedeemUseCase.execute(data.conditionId, {
                        ...(data.position ? { knownPosition: data.position } : {}),
                        ...(eventIsDryRun !== undefined ? { isDryRun: eventIsDryRun } : {}),
                    });
                } catch (err: unknown) {
                    botLogger.error(
                        "POSITION_CLOSED_REDEEM_ERROR",
                        "Erreur lors du traitement position:closed",
                        err,
                        { source: "TRADING", conditionId: data.conditionId }
                    );
                }
            })
        );

        unsubs.push(
            wsClient.onCheckResolutionsRequested(async () => {
                await this.reconcileAutoRedeem();
            })
        );

        this.wsUnsubscribers = unsubs;
    }

    private enqueueConfigTransition(task: () => Promise<void>): Promise<void> {
        const next = this.configTransitionQueue.then(async () => {
            if (!this.isRunning) return;
            await task();
        });
        this.configTransitionQueue = next.catch(() => {});
        return next;
    }

    private async applyRiskConfigReload(updatedConfig: RiskConfig): Promise<void> {
        const apiClient = this.apiClient;
        const botLogger = this.botLogger;
        const runtimeConfig = this.runtimeConfig;
        const replicateUseCase = this.replicateUseCase;
        const autoRedeemUseCase = this.autoRedeemUseCase;
        const dryRunExecutor = this.dryRunExecutor;

        if (
            !apiClient ||
            !botLogger ||
            !runtimeConfig ||
            !replicateUseCase ||
            !autoRedeemUseCase ||
            !dryRunExecutor
        ) {
            return;
        }

        const prevConfig = this.currentRiskConfig;
        const prevDryRun = prevConfig?.dryRun ?? true;
        const nextDryRun = updatedConfig.dryRun;
        const dryRunChanged = prevDryRun !== nextDryRun;
        const alreadyUsingLiveExecutor =
            !nextDryRun && (this.hasValidLiveExecutor || !hasValidPrivateKey(runtimeConfig));

        if (
            areEffectiveRiskConfigsEqual(prevConfig, updatedConfig) &&
            !dryRunChanged &&
            (nextDryRun || alreadyUsingLiveExecutor)
        ) {
            return;
        }

        try {
            if (nextDryRun) {
                // Transition vers SIMU (ou maintien SIMU) : bascule atomique fail-closed sur liveExecutor
                const nextLiveExecutor =
                    prevDryRun && this.liveExecutor
                        ? this.liveExecutor
                        : createFailClosedLiveExecutor("Mode global SIMULATION actif");

                this.liveExecutor = nextLiveExecutor;
                this.hasValidLiveExecutor = false;
                this.currentRiskConfig = updatedConfig;
                this.wsClient?.setDryRun?.(true);
                replicateUseCase.setExecutors(nextLiveExecutor, dryRunExecutor);
                this.monitorExitsUseCase?.setExecutors(nextLiveExecutor, dryRunExecutor);
                autoRedeemUseCase.updateRuntime(dryRunExecutor, true, dryRunExecutor);
                apiClient.setCachedBotConfig?.(updatedConfig, true);
            } else {
                const needLiveBuild =
                    prevDryRun || (!this.hasValidLiveExecutor && hasValidPrivateKey(runtimeConfig));
                if (needLiveBuild) {
                    const liveResolution = await this.resolveLiveExecutor(
                        runtimeConfig,
                        false,
                        botLogger
                    );
                    if (!this.isRunning) return;
                    this.liveExecutor = liveResolution.executor;
                    this.hasValidLiveExecutor = liveResolution.isValidLive;
                }

                const activeLive =
                    this.liveExecutor ??
                    createFailClosedLiveExecutor("Exécuteur LIVE non initialisé");
                this.currentRiskConfig = updatedConfig;
                this.wsClient?.setDryRun?.(false);
                replicateUseCase.setExecutors(activeLive, dryRunExecutor);
                this.monitorExitsUseCase?.setExecutors(activeLive, dryRunExecutor);
                autoRedeemUseCase.updateRuntime(activeLive, false, dryRunExecutor);
                apiClient.setCachedBotConfig?.(updatedConfig, true);
            }

            if (dryRunChanged) {
                await this.syncLiveHeartbeat(true);
            }

            botLogger.info("RISK_CONFIG_RELOADED", "Configuration RiskConfig rechargée à chaud", {
                previousDryRun: prevDryRun,
                dryRun: nextDryRun,
                isBotRunning: updatedConfig.isBotRunning,
                autoRedeemEnabled: updatedConfig.autoRedeemEnabled,
            });
        } catch (err: unknown) {
            botLogger.error(
                "RISK_CONFIG_RELOAD_FAILED",
                "Erreur lors du rechargement à chaud de RiskConfig",
                err
            );
        }
    }

    private async applySystemConfigReload(): Promise<void> {
        const apiClient = this.apiClient;
        const botLogger = this.botLogger;
        const bootstrap = this.bootstrapConfig;
        const prevRuntime = this.runtimeConfig;
        const riskConfig = this.currentRiskConfig;
        const replicateUseCase = this.replicateUseCase;
        const autoRedeemUseCase = this.autoRedeemUseCase;

        if (
            !apiClient?.getRuntimeConfig ||
            !botLogger ||
            !bootstrap ||
            !prevRuntime ||
            !riskConfig ||
            !replicateUseCase ||
            !autoRedeemUseCase
        ) {
            return;
        }

        try {
            const nextRuntime = await apiClient.getRuntimeConfig();
            if (!this.isRunning) return;

            botLogger.setRedactedSecrets(collectRedactedSecrets(bootstrap, nextRuntime));
            this.notifier?.updateConfig?.(buildDiscordWebhookConfig(nextRuntime));

            if (nextRuntime.polymarketClobApiUrl !== prevRuntime.polymarketClobApiUrl) {
                this.settlePositionsUseCase?.setClobApiUrl(nextRuntime.polymarketClobApiUrl);
                this.replicateUseCase?.setClobApiUrl(nextRuntime.polymarketClobApiUrl);
                this.dryRunExecutor = this.buildDryRunExecutor(nextRuntime, apiClient, riskConfig);
            }
            if (nextRuntime.polymarketDataApiUrl !== prevRuntime.polymarketDataApiUrl) {
                this.syncWhaleSnapshotsUseCase?.setDataApiUrl(nextRuntime.polymarketDataApiUrl);
            }

            const dryRunExec =
                this.dryRunExecutor ?? this.buildDryRunExecutor(nextRuntime, apiClient, riskConfig);
            this.dryRunExecutor = dryRunExec;

            const shouldRebuildLive =
                !riskConfig.dryRun &&
                (hasLiveExecutorConfigChanged(prevRuntime, nextRuntime) ||
                    !this.hasValidLiveExecutor);

            if (riskConfig.dryRun) {
                this.liveExecutor = createFailClosedLiveExecutor("Mode global SIMULATION actif");
                this.hasValidLiveExecutor = false;
            } else if (shouldRebuildLive) {
                const liveResolution = await this.resolveLiveExecutor(
                    nextRuntime,
                    false,
                    botLogger
                );
                if (!this.isRunning) return;
                this.liveExecutor = liveResolution.executor;
                this.hasValidLiveExecutor = liveResolution.isValidLive;
            }

            const activeLive =
                this.liveExecutor ?? createFailClosedLiveExecutor("Exécuteur LIVE non initialisé");
            replicateUseCase.setExecutors(activeLive, dryRunExec);
            this.monitorExitsUseCase?.setExecutors(activeLive, dryRunExec);
            autoRedeemUseCase.updateRuntime(
                riskConfig.dryRun ? dryRunExec : activeLive,
                riskConfig.dryRun,
                dryRunExec
            );

            if (hasTrackerConfigChanged(prevRuntime, nextRuntime) && this.onTradeCallback) {
                if (this.tracker) {
                    await this.tracker.stop();
                    this.tracker = null;
                }
                if (!this.isRunning) return;
                const nextTracker = await this.buildTracker(nextRuntime);
                if (!this.isRunning) {
                    await nextTracker.stop().catch(() => {});
                    return;
                }
                this.tracker = nextTracker;
                await nextTracker.start(this.getUniqueTargets(), this.onTradeCallback);
            }

            this.runtimeConfig = nextRuntime;

            if (!riskConfig.dryRun) {
                await this.syncLiveHeartbeat(true);
            }

            botLogger.info(
                "SYSTEM_CONFIG_RELOADED",
                "Configuration système rechargée à chaud depuis l'API",
                {
                    dryRun: riskConfig.dryRun,
                    enablePolygonRpcTracker: nextRuntime.enablePolygonRpcTracker,
                    debugPolygonRpc: nextRuntime.debugPolygonRpc,
                    pollingIntervalMs: nextRuntime.pollingIntervalMs,
                    hasPrivateKey: hasValidPrivateKey(nextRuntime),
                }
            );
        } catch (err: unknown) {
            botLogger.error(
                "SYSTEM_CONFIG_RELOAD_FAILED",
                "Erreur lors du rechargement à chaud de SystemConfig",
                err
            );
        }
    }

    private async syncLiveHeartbeat(forceRefresh = false): Promise<void> {
        const apiClient = this.apiClient;
        const riskConfig = this.currentRiskConfig;
        if (!apiClient || !riskConfig) return;

        let liveBalanceUsdc: number | undefined;
        if (!riskConfig.dryRun && this.hasValidLiveExecutor && this.liveExecutor) {
            try {
                liveBalanceUsdc = await this.liveExecutor.getAvailableBalanceUsdc(forceRefresh);
            } catch (err: unknown) {
                this.botLogger?.warn(
                    "LIVE_BALANCE_SYNC_FAILED",
                    "Impossible de synchroniser le solde pUSD Live",
                    { error: err instanceof Error ? err.message : String(err) },
                    { source: "TRADING" }
                );
            }
        }
        this.lastHeartbeatAt = Date.now();
        await apiClient.sendHeartbeat(this.botVersion, riskConfig.dryRun, liveBalanceUsdc);
    }

    private createTradeHandler(
        replicateUseCase: ReplicateTradeUseCase,
        notifier: INotifierPort,
        botLogger: BotLogger
    ): OnTradeCallback {
        return (trade: DetectedTrade): Promise<void> => {
            const target = this.targetMap.get(trade.targetAddress.toLowerCase());
            if (!target?.enabled) return Promise.resolve();

            this.orderBookWs?.subscribeAssets([trade.assetAddress || trade.conditionId]);
            if (trade.detectedAt > 0) {
                latencyTelemetry.recordDuration(
                    "detectionLagMs",
                    Math.max(0, Date.now() - trade.detectedAt)
                );
            }

            console.log(
                `\n[Signal] Trade détecté pour ${target.alias} sur ${trade.source} : ${trade.side} ${trade.sizeShares} parts @ ${trade.price.toFixed(3)} USDC`
            );

            const task = (async () => {
                try {
                    const executed = await replicateUseCase.execute(trade, target);
                    if (executed && !executed.isDryRun) {
                        void this.syncLiveHeartbeat(true).catch(() => {});
                    }
                } catch (err: unknown) {
                    botLogger.error(
                        "TRADE_EXECUTION_ERROR",
                        `Erreur critique lors de la réplication pour ${target.alias}`,
                        err,
                        {
                            source: "TRADING",
                            targetAddress: target.address,
                            conditionId: trade.conditionId,
                        }
                    );
                    void notifier
                        .sendErrorAlert(
                            "Erreur d'exécution de trade",
                            err instanceof Error ? err.stack || err.message : String(err)
                        )
                        .catch(() => {});
                }
            })();

            this.inFlightTradeTasks.add(task);
            task.finally(() => {
                this.inFlightTradeTasks.delete(task);
            });

            return Promise.resolve();
        };
    }

    private scheduleNextReconcile(): void {
        if (!this.isRunning) return;
        if (this.autoRedeemTimer !== null) {
            clearTimeout(this.autoRedeemTimer);
        }
        const delayMs = this.deps.reconcileIntervalMs ?? 60_000;
        this.autoRedeemTimer = setTimeout(() => {
            this.reconcilePromise = this.reconcileAutoRedeem();
        }, delayMs);
    }

    private scheduleNextExitMonitor(): void {
        if (!this.isRunning) return;
        if (this.exitMonitorTimer !== null) {
            clearTimeout(this.exitMonitorTimer);
        }
        const delayMs = this.deps.exitMonitorIntervalMs ?? 15_000;
        this.exitMonitorTimer = setTimeout(() => {
            this.exitMonitorPromise = this.runExitMonitorCycle();
        }, delayMs);
    }

    private async runExitMonitorCycle(): Promise<void> {
        if (!this.isRunning || this.isMonitoringExits) return;
        const monitorExitsUseCase = this.monitorExitsUseCase;
        if (!monitorExitsUseCase) return;

        this.isMonitoringExits = true;
        try {
            const result = await monitorExitsUseCase.execute();
            const openAssetIds = monitorExitsUseCase.getOpenPositionAssetIds();
            if (openAssetIds.length > 0) {
                this.orderBookWs?.subscribeAssets(openAssetIds);
            }
            if (result.exitedCount > 0) {
                this.botLogger?.info(
                    "EXIT_MONITOR_EXECUTED",
                    `${result.exitedCount} sortie(s) automatique(s) exécutée(s) (${result.checkedCount} positions vérifiées)`,
                    {
                        source: "TRADING",
                        checkedCount: result.checkedCount,
                        exitedCount: result.exitedCount,
                        markPricesUpdatedCount: result.markPricesUpdatedCount,
                    }
                );
            }
        } catch (err: unknown) {
            this.botLogger?.error(
                "EXIT_MONITOR_ERROR",
                "Erreur lors de la surveillance automatique des sorties (TP/SL/Trailing/Hybrid)",
                err,
                { source: "TRADING" }
            );
        } finally {
            this.isMonitoringExits = false;
            this.scheduleNextExitMonitor();
        }
    }

    private async reconcileAutoRedeem(): Promise<void> {
        if (!this.isRunning) return;
        if (this.isReconciling) {
            this.reconcileRequestedAgain = true;
            return;
        }
        const apiClient = this.apiClient;
        const settlePositionsUseCase = this.settlePositionsUseCase;
        const autoRedeemUseCase = this.autoRedeemUseCase;
        if (!apiClient || !settlePositionsUseCase || !autoRedeemUseCase) return;

        this.isReconciling = true;
        try {
            if (this.targetMap.size === 0) {
                await this.syncTargets(apiClient);
            }
            await settlePositionsUseCase.execute();
            void this.syncWhaleSnapshotsUseCase?.execute().catch((err: unknown) => {
                this.botLogger?.warn(
                    "WHALE_SNAPSHOTS_SYNC_FAILED",
                    "Échec non bloquant de synchronisation des snapshots officiels Polymarket",
                    { error: err instanceof Error ? err.message : String(err) }
                );
            });
            const cfg = await apiClient.getBotConfig();
            if (cfg.autoRedeemEnabled) {
                await autoRedeemUseCase.redeemAllPending();
            }
            if (this.currentRiskConfig && !this.currentRiskConfig.dryRun) {
                await this.syncLiveHeartbeat(false);
            }
        } catch (err: unknown) {
            this.botLogger?.error(
                "RECONCILE_ERROR",
                "Erreur lors de la réconciliation Auto-Redeem",
                err,
                { source: "TRADING" }
            );
        } finally {
            this.isReconciling = false;
            if (this.reconcileRequestedAgain && this.isRunning) {
                this.reconcileRequestedAgain = false;
                this.reconcilePromise = this.reconcileAutoRedeem();
            } else {
                this.scheduleNextReconcile();
            }
        }
    }

    private getUniqueTargets(): TargetTrader[] {
        return Array.from(new Set(this.targetMap.values()));
    }

    private async syncTargets(apiClient: IApiClientPort): Promise<void> {
        if (this.targetSyncPromise) {
            this.targetSyncDirty = true;
            await this.targetSyncPromise;
            return;
        }

        const run = (async () => {
            do {
                this.targetSyncDirty = false;
                await this.refreshTargets(apiClient);
                if (this.tracker) {
                    this.tracker.updateTargets(this.getUniqueTargets());
                }
            } while (this.targetSyncDirty && this.isRunning);
        })();

        this.targetSyncPromise = run;
        try {
            await run;
        } finally {
            this.targetSyncPromise = null;
        }
    }

    private async refreshTargets(apiClient: IApiClientPort): Promise<void> {
        const targets = await apiClient.getActiveTargets();
        this.targetMap.clear();
        for (const t of targets) {
            this.targetMap.set(t.address.toLowerCase(), t);
            if (t.proxyAddress) {
                this.targetMap.set(t.proxyAddress.toLowerCase(), t);
            }
        }
        this.lastTargetsSyncAt = Date.now();
    }

    private registerProcessSignalListeners(): void {
        if (this.deps.registerSignalListeners === false || this.signalHandler) {
            return;
        }

        const handler = () => {
            void this.stop().finally(() => {
                const exitFn = this.deps.exitProcess ?? ((code: number) => Deno.exit(code));
                exitFn(0);
            });
        };

        this.signalHandler = handler;
        Deno.addSignalListener("SIGINT", handler);
        Deno.addSignalListener("SIGTERM", handler);
    }

    private unregisterProcessSignalListeners(): void {
        if (!this.signalHandler) return;
        const handler = this.signalHandler;
        this.signalHandler = null;
        try {
            Deno.removeSignalListener("SIGINT", handler);
        } catch (_err: unknown) {
            // Ignoré si déjà retiré
        }
        try {
            Deno.removeSignalListener("SIGTERM", handler);
        } catch (_err: unknown) {
            // Ignoré si déjà retiré
        }
    }
}
