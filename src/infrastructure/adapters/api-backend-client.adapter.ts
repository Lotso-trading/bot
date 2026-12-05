import {
    type BatchWhaleTradeResolutionsInput,
    type ClosePositionInput,
    DEFAULT_RISK_CONFIG,
    type ExecutedTrade,
    type OpenPosition,
    type RiskConfig,
    type TargetTrader,
    type UnresolvedWhaleTradeMarket,
    type WhaleTradeRecord,
} from "@lotso-trading/shared";
import axios, { type AxiosRequestConfig } from "axios";
import type { IApiClientPort } from "../../domain/ports/api-client.port.ts";

export class ApiBackendClientAdapter implements IApiClientPort {
    private lastKnownPositions: OpenPosition[] = [];
    private lastKnownTargets: TargetTrader[] = [];
    private cachedBotConfig: { value: RiskConfig; fetchedAt: number } | null = null;
    private wsConfigSynced = false;
    private targetsInFlight: Promise<TargetTrader[]> | null = null;
    private configInFlight: Promise<RiskConfig> | null = null;
    private positionsInFlight: Promise<OpenPosition[]> | null = null;
    private metricsInFlight: Promise<{
        realizedPnlUsdc: number;
        dailyRealizedPnlUsdc?: number;
        peakRealizedPnlUsdc?: number;
        availableCashUsdc?: number;
        initialCapitalUsdc?: number;
        totalSettledPayoutUsdc?: number;
    } | null> | null = null;

    constructor(
        private readonly baseUrl: string,
        private readonly botApiKey?: string,
        private readonly configCacheTtlMs = 5_000,
        private readonly wsConfigCacheTtlMs = 60_000
    ) {}

    setWsConnected(connected: boolean): void {
        this.wsConfigSynced = connected;
        if (!connected) {
            this.invalidateBotConfigCache();
        }
    }

    setCachedBotConfig(config: RiskConfig, wsLive = true): void {
        this.cachedBotConfig = { value: config, fetchedAt: Date.now() };
        if (wsLive) {
            this.wsConfigSynced = true;
        }
    }

    invalidateBotConfigCache(): void {
        this.cachedBotConfig = null;
    }

    private buildRequestConfig(config: AxiosRequestConfig = {}): AxiosRequestConfig {
        if (!this.botApiKey) {
            return config;
        }
        return {
            ...config,
            headers: {
                ...(config.headers || {}),
                "x-bot-api-key": this.botApiKey,
            },
        };
    }

    async getActiveTargets(): Promise<TargetTrader[]> {
        if (this.targetsInFlight) {
            return await this.targetsInFlight;
        }

        const pending = (async (): Promise<TargetTrader[]> => {
            try {
                const res = await axios.get<{ success: boolean; data: TargetTrader[] }>(
                    `${this.baseUrl}/api/targets`,
                    this.buildRequestConfig({ timeout: 5000 })
                );
                if (res.data?.success && Array.isArray(res.data.data)) {
                    this.lastKnownTargets = res.data.data.filter((t) => t.enabled);
                    return this.lastKnownTargets;
                }
                return this.lastKnownTargets;
            } catch (err: unknown) {
                console.warn(
                    "[ApiClient] Impossible de récupérer les cibles depuis l'API (utilisation du cache):",
                    err instanceof Error ? err.message : String(err)
                );
                return this.lastKnownTargets;
            } finally {
                this.targetsInFlight = null;
            }
        })();

        this.targetsInFlight = pending;
        return await pending;
    }

    async getBotConfig(forceRefresh = false): Promise<RiskConfig> {
        const effectiveTtlMs = this.wsConfigSynced
            ? this.wsConfigCacheTtlMs
            : this.configCacheTtlMs;
        if (
            !forceRefresh &&
            this.cachedBotConfig &&
            Date.now() - this.cachedBotConfig.fetchedAt < effectiveTtlMs
        ) {
            return this.cachedBotConfig.value;
        }

        if (!forceRefresh && this.configInFlight) {
            return await this.configInFlight;
        }

        const pending = (async (): Promise<RiskConfig> => {
            try {
                const res = await axios.get<{
                    success: boolean;
                    data: RiskConfig;
                }>(`${this.baseUrl}/api/config`, this.buildRequestConfig({ timeout: 5000 }));
                if (res.data?.success && res.data.data) {
                    this.cachedBotConfig = { value: res.data.data, fetchedAt: Date.now() };
                    return res.data.data;
                }
            } catch (err: unknown) {
                console.warn(
                    "[ApiClient] Impossible de récupérer la config depuis l'API, utilisation du fallback:",
                    err
                );
            } finally {
                this.configInFlight = null;
            }

            if (this.cachedBotConfig) {
                return this.cachedBotConfig.value;
            }

            return {
                ...DEFAULT_RISK_CONFIG,
                isBotOnline: true,
            };
        })();

        this.configInFlight = pending;
        return await pending;
    }

    async sendHeartbeat(
        version?: string,
        dryRun?: boolean,
        liveBalanceUsdc?: number
    ): Promise<void> {
        try {
            const payload: { version?: string; dryRun?: boolean; liveBalanceUsdc?: number } = {};
            if (version) payload.version = version;
            if (typeof dryRun === "boolean") payload.dryRun = dryRun;
            if (
                typeof liveBalanceUsdc === "number" &&
                Number.isFinite(liveBalanceUsdc) &&
                liveBalanceUsdc >= 0
            ) {
                payload.liveBalanceUsdc = liveBalanceUsdc;
            }
            await axios.post(
                `${this.baseUrl}/api/config/heartbeat`,
                payload,
                this.buildRequestConfig({ timeout: 3000 })
            );
        } catch (_err: unknown) {
            // Ignoré si l'API est temporairement indisponible
        }
    }

    async sendShutdown(): Promise<void> {
        try {
            await axios.post(
                `${this.baseUrl}/api/config/shutdown`,
                {},
                this.buildRequestConfig({ timeout: 2000 })
            );
        } catch (_err: unknown) {
            // Ignoré lors de la fermeture
        }
    }

    async getAllOpenPositions(): Promise<OpenPosition[]> {
        if (this.positionsInFlight) {
            return await this.positionsInFlight;
        }

        const pending = (async (): Promise<OpenPosition[]> => {
            try {
                const res = await axios.get<{ success: boolean; data: OpenPosition[] }>(
                    `${this.baseUrl}/api/positions`,
                    this.buildRequestConfig({ timeout: 5000 })
                );
                if (res.data?.success && Array.isArray(res.data.data)) {
                    this.lastKnownPositions = res.data.data;
                    return res.data.data;
                }
                return this.lastKnownPositions;
            } catch (err: unknown) {
                console.warn(
                    "[ApiClient] Échec de récupération des positions ouvertes (utilisation du cache de sécurité):",
                    err instanceof Error ? err.message : String(err)
                );
                return this.lastKnownPositions;
            } finally {
                this.positionsInFlight = null;
            }
        })();

        this.positionsInFlight = pending;
        return await pending;
    }

    async getOpenPosition(conditionId: string): Promise<OpenPosition | null> {
        const positions = await this.getAllOpenPositions();
        return positions.find((p) => p.conditionId === conditionId) || null;
    }

    async getMetrics(): Promise<{
        realizedPnlUsdc: number;
        dailyRealizedPnlUsdc?: number;
        peakRealizedPnlUsdc?: number;
        availableCashUsdc?: number;
        initialCapitalUsdc?: number;
        totalSettledPayoutUsdc?: number;
    } | null> {
        if (this.metricsInFlight) {
            return await this.metricsInFlight;
        }

        const pending = (async () => {
            try {
                const res = await axios.get<{
                    success: boolean;
                    data?: {
                        realizedPnlUsdc: number;
                        dailyRealizedPnlUsdc?: number;
                        peakRealizedPnlUsdc?: number;
                        availableCashUsdc?: number;
                        initialCapitalUsdc?: number;
                        totalSettledPayoutUsdc?: number;
                    };
                }>(`${this.baseUrl}/api/metrics`, this.buildRequestConfig({ timeout: 5000 }));
                if (res.data?.success && res.data.data) {
                    return res.data.data;
                }
                return null;
            } catch (_err: unknown) {
                return null;
            } finally {
                this.metricsInFlight = null;
            }
        })();

        this.metricsInFlight = pending;
        return await pending;
    }

    async hasExecutedTrade(detectedTradeId: string, transactionHash?: string): Promise<boolean> {
        try {
            const res = await axios.get<{ success: boolean; data?: { exists?: boolean } }>(
                `${this.baseUrl}/api/trades/exists`,
                this.buildRequestConfig({
                    params: {
                        detectedTradeId,
                        ...(transactionHash ? { transactionHash } : {}),
                        isDryRun: "false",
                    },
                    timeout: 4000,
                })
            );
            return Boolean(res.data?.data?.exists);
        } catch (err: unknown) {
            console.warn(
                "[ApiClient] Impossible de vérifier l'idempotence anti-doublon:",
                err instanceof Error ? err.message : String(err)
            );
            return false;
        }
    }

    async recordTrade(trade: ExecutedTrade): Promise<ExecutedTrade> {
        try {
            const res = await axios.post<{ success: boolean; data: ExecutedTrade }>(
                `${this.baseUrl}/api/trades`,
                trade,
                this.buildRequestConfig({ timeout: 5000 })
            );
            if (res.data?.success && res.data.data) {
                return res.data.data;
            }
            return trade;
        } catch (err: unknown) {
            console.warn("[ApiClient] Erreur lors de l'enregistrement du trade sur l'API:", err);
            return trade;
        }
    }

    async getUnredeemedWinningPositions(): Promise<OpenPosition[]> {
        try {
            const res = await axios.get<{ success: boolean; data: OpenPosition[] }>(
                `${this.baseUrl}/api/positions/unredeemed`,
                this.buildRequestConfig({ timeout: 5000 })
            );
            if (res.data?.success && Array.isArray(res.data.data)) {
                return res.data.data;
            }
            return [];
        } catch (err: unknown) {
            console.warn("[ApiClient] Erreur récupération des positions non réclamées:", err);
            return [];
        }
    }

    async recordPositionRedeemed(
        conditionId: string,
        txHash: string
    ): Promise<OpenPosition | null> {
        try {
            const res = await axios.post<{ success: boolean; data?: OpenPosition }>(
                `${this.baseUrl}/api/positions/${conditionId}/redeem`,
                { txHash },
                this.buildRequestConfig({ timeout: 5000 })
            );
            return res.data?.data ?? null;
        } catch (err: unknown) {
            console.warn(
                `[ApiClient] Erreur notification rachat pour conditionId=${conditionId}:`,
                err
            );
            return null;
        }
    }

    async closePosition(
        conditionId: string,
        payload: ClosePositionInput
    ): Promise<OpenPosition | null> {
        try {
            const res = await axios.post<{ success: boolean; data?: OpenPosition | null }>(
                `${this.baseUrl}/api/positions/${conditionId}/close`,
                payload,
                this.buildRequestConfig({ timeout: 8000 })
            );
            return res.data?.data ?? null;
        } catch (err: unknown) {
            console.warn(
                `[ApiClient] Erreur lors de la clôture de position conditionId=${conditionId}:`,
                err
            );
            return null;
        }
    }

    async recordWhaleTrade(trade: WhaleTradeRecord): Promise<WhaleTradeRecord | null> {
        try {
            const res = await axios.post<{ success: boolean; data?: WhaleTradeRecord }>(
                `${this.baseUrl}/api/whale-trades`,
                trade,
                this.buildRequestConfig({ timeout: 5000 })
            );
            return res.data?.data ?? null;
        } catch (err: unknown) {
            console.warn("[ApiClient] Erreur lors de l'enregistrement du trade baleine:", err);
            return null;
        }
    }

    async getUnresolvedWhaleTradeMarkets(limit = 30): Promise<UnresolvedWhaleTradeMarket[]> {
        try {
            const res = await axios.get<{
                success: boolean;
                data?: UnresolvedWhaleTradeMarket[];
            }>(
                `${this.baseUrl}/api/whale-trades/unresolved-markets`,
                this.buildRequestConfig({
                    params: { limit },
                    timeout: 5000,
                })
            );
            return Array.isArray(res.data?.data) ? res.data.data : [];
        } catch (err: unknown) {
            console.warn("[ApiClient] Erreur récupération marchés ouverts des baleines:", err);
            return [];
        }
    }

    async syncWhaleTradeResolutions(
        payload: BatchWhaleTradeResolutionsInput
    ): Promise<{ updatedCount: number }> {
        try {
            const res = await axios.post<{
                success: boolean;
                data?: { updatedCount: number };
            }>(
                `${this.baseUrl}/api/whale-trades/resolutions`,
                payload,
                this.buildRequestConfig({ timeout: 8000 })
            );
            return res.data?.data ?? { updatedCount: 0 };
        } catch (err: unknown) {
            console.warn("[ApiClient] Erreur synchronisation résolutions des baleines:", err);
            return { updatedCount: 0 };
        }
    }
}
