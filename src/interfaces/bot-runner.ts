import {
    type DetectedTrade,
    formatBuildVersion,
    parseDenoJsonVersion,
    type TargetTrader,
} from "@lotso-trading/shared";
import { AutoRedeemUseCase } from "../application/use-cases/auto-redeem.use-case.ts";
import { ReplicateTradeUseCase } from "../application/use-cases/replicate-trade.use-case.ts";
import { SettlePositionsUseCase } from "../application/use-cases/settle-positions.use-case.ts";
import { type BotRuntimeConfig, loadBotConfig } from "../config/bot.config.ts";
import type { IExecutorPort } from "../domain/ports/executor.port.ts";
import { ApiBackendClientAdapter } from "../infrastructure/adapters/api-backend-client.adapter.ts";
import { ApiWebSocketClientAdapter } from "../infrastructure/adapters/api-websocket-client.adapter.ts";
import { DiscordWebhookAdapter } from "../infrastructure/adapters/discord-webhook.adapter.ts";
import { DryRunExecutorAdapter } from "../infrastructure/adapters/dry-run-executor.adapter.ts";
import { HybridTrackerAdapter } from "../infrastructure/adapters/hybrid-tracker.adapter.ts";
import type { PolygonRpcTrackerAdapter } from "../infrastructure/adapters/polygon-rpc-tracker.adapter.ts";
import { PolymarketApiTrackerAdapter } from "../infrastructure/adapters/polymarket-api-tracker.adapter.ts";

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

export class BotRunner {
    private config: BotRuntimeConfig;
    private isRunning = false;
    private tracker: HybridTrackerAdapter | null = null;
    private targetMap: Map<string, TargetTrader> = new Map();
    private wsClient: ApiWebSocketClientAdapter | null = null;
    private autoRedeemTimer: ReturnType<typeof setTimeout> | null = null;
    private isReconciling = false;
    private reconcileRequestedAgain = false;
    private targetSyncPromise: Promise<void> | null = null;
    private targetSyncDirty = false;
    private lastTargetsSyncAt = 0;
    private lastHeartbeatAt = 0;
    private readonly inFlightTradeTasks = new Set<Promise<void>>();

    constructor() {
        this.config = loadBotConfig();
    }

    async start(): Promise<void> {
        const botVersion = readBotVersion();
        const sharedVersion = readSharedVersion();

        console.log("=================================================");
        console.log("🚀 Démarrage de Lotso Copy-Trading Bot");
        console.log(`Version : v${botVersion} | Shared : v${sharedVersion}`);
        console.log(
            `Mode d'exécution : ${this.config.dryRun ? "PAPER TRADING (SIMULATION)" : "LIVE CLOB RÉEL"}`
        );
        console.log("=================================================");

        this.isRunning = true;

        if (!this.config.botInternalApiKey) {
            throw new Error(
                "[BotRunner] Démarrage refusé — variable d'environnement obligatoire manquante : BOT_INTERNAL_API_KEY"
            );
        }

        const apiClient = new ApiBackendClientAdapter(
            this.config.apiInternalUrl,
            this.config.botInternalApiKey
        );
        const notifier = new DiscordWebhookAdapter({
            buyWebhookUrl: this.config.discordBuyWebhookUrl,
            sellWebhookUrl: this.config.discordSellWebhookUrl,
            closedPositionsWebhookUrl: this.config.discordClosedPositionsWebhookUrl,
            autoRedeemWebhookUrl: this.config.discordAutoRedeemWebhookUrl,
        });

        // Sélection paresseuse de l'exécuteur selon le mode configuré (évite de charger @polymarket/client + viem en DRY_RUN)
        let executor: IExecutorPort;
        if (this.config.dryRun) {
            executor = new DryRunExecutorAdapter(
                this.config.polymarketClobApiUrl,
                this.config.defaultSimulatedBalanceUsdc,
                () => apiClient.getAllOpenPositions(),
                async () => {
                    const m = await apiClient.getMetrics();
                    return m?.availableCashUsdc;
                }
            );
        } else {
            const { PolymarketClobAdapter } = await import(
                "../infrastructure/adapters/polymarket-clob.adapter.ts"
            );
            executor = new PolymarketClobAdapter(
                this.config.polymarketClobApiUrl,
                this.config.polymarketPrivateKey,
                this.config.polymarketSignatureType,
                this.config.polymarketFunderAddress,
                this.config.polymarketRelayerUrl,
                this.config.polygonRpcUrl
            );
        }

        const syncLiveHeartbeat = async (forceRefresh = false): Promise<void> => {
            let liveBalanceUsdc: number | undefined;
            if (!this.config.dryRun) {
                try {
                    liveBalanceUsdc = await executor.getAvailableBalanceUsdc(forceRefresh);
                } catch (err: unknown) {
                    console.warn(
                        "[BotRunner] Impossible de synchroniser le solde pUSD Live:",
                        err instanceof Error ? err.message : String(err)
                    );
                }
            }
            this.lastHeartbeatAt = Date.now();
            await apiClient.sendHeartbeat(botVersion, this.config.dryRun, liveBalanceUsdc);
        };

        if (!this.config.dryRun && this.config.autoSetupApprovals && executor.ensureApprovals) {
            try {
                await executor.ensureApprovals();
            } catch (err: unknown) {
                console.warn(
                    "[BotRunner] Échec non bloquant lors de setupTradingApprovals():",
                    err instanceof Error ? err.message : String(err)
                );
            }
        }

        await syncLiveHeartbeat(true);

        // Connexion WebSocket persistante à l'API pour les événements temps réel & présence
        this.wsClient = new ApiWebSocketClientAdapter(
            this.config.apiWsUrl,
            botVersion,
            this.config.dryRun,
            this.config.botInternalApiKey
        );

        // Resynchronisation des cibles + config + heartbeat à chaque (re)connexion WebSocket
        this.wsClient.onConnect(async () => {
            apiClient.setWsConnected(true);
            const now = Date.now();
            if (now - this.lastHeartbeatAt > 5_000) {
                await syncLiveHeartbeat(false);
            }
            if (now - this.lastTargetsSyncAt > 5_000) {
                await this.syncTargets(apiClient);
            }
        });

        this.wsClient.onDisconnect(() => {
            apiClient.setWsConnected(false);
        });

        // Mise à jour instantanée du cache RiskConfig poussée par l'API (zéro polling config par trade)
        this.wsClient.onConfigChange((updatedConfig) => {
            apiClient.setCachedBotConfig(updatedConfig, true);
        });

        // Réaction instantanée (0 ms) dès qu'une cible est créée, modifiée ou supprimée
        this.wsClient.onTargetChange(async () => {
            console.log(
                "[BotRunner] Notification WebSocket de changement de cibles, mise à jour..."
            );
            await this.syncTargets(apiClient);
        });

        const replicateUseCase = new ReplicateTradeUseCase(apiClient, executor, notifier);
        const autoRedeemUseCase = new AutoRedeemUseCase(
            apiClient,
            executor,
            notifier,
            this.config.dryRun
        );
        const settlePositionsUseCase = new SettlePositionsUseCase(
            apiClient,
            this.config.polymarketClobApiUrl
        );

        // Réaction instantanée (WebSocket) dès qu'un marché est résolu avec payout > 0 -> Auto-Redeem
        this.wsClient.onPositionClosed(async (data) => {
            const isRedeemable =
                data.closeReason === "RESOLVED_WIN" ||
                (data.closeReason === "RESOLVED_CANCELLED" && (data.settledPayoutUsdc ?? 0) > 0);
            if (isRedeemable) {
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
                await autoRedeemUseCase.execute(data.conditionId);
            }
        });

        // Boucle de réconciliation périodique (60s non chevauchante) & sur commande WS dashboard :
        // Le Bot vérifie lui-même les marchés résolus sur Polymarket puis persiste via l'API et rattrape les rachats en attente.
        const scheduleNextReconcile = () => {
            if (!this.isRunning) return;
            if (this.autoRedeemTimer !== null) {
                clearTimeout(this.autoRedeemTimer);
            }
            this.autoRedeemTimer = setTimeout(() => {
                void reconcileAutoRedeem();
            }, 60_000);
        };

        const reconcileAutoRedeem = async () => {
            if (!this.isRunning) return;
            if (this.isReconciling) {
                this.reconcileRequestedAgain = true;
                return;
            }
            this.isReconciling = true;
            try {
                if (this.targetMap.size === 0) {
                    await this.syncTargets(apiClient);
                }
                await settlePositionsUseCase.execute();
                const cfg = await apiClient.getBotConfig();
                if (cfg.autoRedeemEnabled) {
                    await autoRedeemUseCase.redeemAllPending();
                }
                if (!this.config.dryRun) {
                    await syncLiveHeartbeat(false);
                }
            } catch (err: unknown) {
                console.warn("[BotRunner] Erreur lors de la réconciliation Auto-Redeem:", err);
            } finally {
                this.isReconciling = false;
                if (this.reconcileRequestedAgain && this.isRunning) {
                    this.reconcileRequestedAgain = false;
                    void reconcileAutoRedeem();
                } else {
                    scheduleNextReconcile();
                }
            }
        };

        this.wsClient.onCheckResolutionsRequested(async () => {
            await reconcileAutoRedeem();
        });

        // Exécution initiale puis planification récursive
        void reconcileAutoRedeem();

        // Initialisation des trackers
        const apiTracker = new PolymarketApiTrackerAdapter(
            this.config.polymarketDataApiUrl,
            this.config.pollingIntervalMs
        );
        let polygonTracker: PolygonRpcTrackerAdapter | null = null;
        if (this.config.enablePolygonRpcTracker) {
            const { PolygonRpcTrackerAdapter } = await import(
                "../infrastructure/adapters/polygon-rpc-tracker.adapter.ts"
            );
            polygonTracker = new PolygonRpcTrackerAdapter(
                this.config.polygonRpcUrl,
                this.config.ctfExchangeAddress,
                this.config.polygonWsRpcUrl
            );
        }

        this.tracker = new HybridTrackerAdapter(apiTracker, polygonTracker);

        // Chargement initial des cibles + préchauffage du cache config avant le démarrage des trackers
        await Promise.all([this.refreshTargets(apiClient), apiClient.getBotConfig()]);

        // Callback déclenché à chaque détection de trade : découplé du polling pour ne pas figer les autres cibles
        const onTradeDetected = (trade: DetectedTrade): Promise<void> => {
            const target = this.targetMap.get(trade.targetAddress.toLowerCase());
            if (!target?.enabled) return Promise.resolve();

            console.log(
                `\n[Signal] Trade détecté pour ${target.alias} sur ${trade.source} : ${trade.side} ${trade.sizeShares} parts @ ${trade.price.toFixed(3)} USDC`
            );

            const task = (async () => {
                try {
                    const executed = await replicateUseCase.execute(trade, target);
                    if (executed && !this.config.dryRun) {
                        void syncLiveHeartbeat(true).catch(() => {});
                    }
                } catch (err: unknown) {
                    console.error("[Signal] Erreur critique lors de la réplication:", err);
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

        const initialTargets = this.getUniqueTargets();
        await this.tracker.start(initialTargets, onTradeDetected);
        this.wsClient.connect();

        this.setupGracefulShutdown(apiClient);
    }

    private getUniqueTargets(): TargetTrader[] {
        return Array.from(new Set(this.targetMap.values()));
    }

    private async syncTargets(apiClient: ApiBackendClientAdapter): Promise<void> {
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

    private async refreshTargets(apiClient: ApiBackendClientAdapter): Promise<void> {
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

    private setupGracefulShutdown(apiClient: ApiBackendClientAdapter): void {
        const shutdown = async () => {
            if (!this.isRunning) return;
            console.log("\n[BotRunner] Signal d'arrêt reçu, fermeture propre...");
            this.isRunning = false;
            if (this.autoRedeemTimer !== null) {
                clearTimeout(this.autoRedeemTimer);
                this.autoRedeemTimer = null;
            }
            if (this.tracker) {
                await this.tracker.stop();
            }
            if (this.inFlightTradeTasks.size > 0) {
                await Promise.race([
                    Promise.allSettled(this.inFlightTradeTasks),
                    new Promise((resolve) => setTimeout(resolve, 2500)),
                ]);
            }
            if (this.wsClient !== null) {
                apiClient.setWsConnected(false);
                this.wsClient.disconnect();
                this.wsClient = null;
            }
            try {
                await apiClient.sendShutdown();
            } catch (_err: unknown) {
                // Ignoré lors de la fermeture
            }
            Deno.exit(0);
        };

        Deno.addSignalListener("SIGINT", shutdown);
        Deno.addSignalListener("SIGTERM", shutdown);
    }
}
