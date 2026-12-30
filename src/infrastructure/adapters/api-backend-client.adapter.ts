import {
    type BatchWhaleTradeResolutionsInput,
    type BotMetricsSnapshot,
    type BotRuntimeSecretsConfig,
    type ClosePositionInput,
    type CreateBotLogInput,
    DEFAULT_RISK_CONFIG,
    type ExecutedTrade,
    type OpenPosition,
    type RiskConfig,
    type TargetTrader,
    type UnresolvedWhaleTradeMarket,
    type WhaleTradeRecord,
} from "@lotso-trading/shared";
import type { WhaleSnapshotPayloadItem } from "../../application/use-cases/sync-whale-snapshots.use-case.ts";
import { BotHmacSigner } from "../../common/bot-hmac.ts";
import { type FetchJsonOptions, fetchJson } from "../../common/http-client.ts";
import { latencyTelemetry, type TelemetrySnapshot } from "../../common/latency-telemetry.ts";
import type {
    ExecutedTradeLookupOptions,
    IApiClientPort,
    MarkPriceUpdateItem,
    OpenPositionLookupOptions,
    RecordTargetFailureInput,
} from "../../domain/ports/api-client.port.ts";

const MAX_LOG_BATCH_API_LIMIT = 100;
const DEFAULT_POSITIONS_CACHE_TTL_MS = 750;
const DEFAULT_METRICS_CACHE_TTL_MS = 1_000;
const MAX_EXECUTED_TRADE_CACHE_SIZE = 5_000;

export interface ApiBackendClientOptions {
    readonly positionsCacheTtlMs?: number;
    readonly metricsCacheTtlMs?: number;
}

export class ApiBackendClientAdapter implements IApiClientPort {
    private readonly normalizedBaseUrl: string;
    private readonly hmacSigner: BotHmacSigner;
    private readonly positionsCacheTtlMs: number;
    private readonly metricsCacheTtlMs: number;
    private lastKnownPositionsByMode = new Map<"all" | "true" | "false", OpenPosition[]>();
    private lastKnownTargets: TargetTrader[] = [];
    private cachedBotConfig: { value: RiskConfig; fetchedAt: number } | null = null;
    private positionsCache = new Map<
        "all" | "true" | "false",
        { value: OpenPosition[]; fetchedAt: number }
    >();
    private metricsCache = new Map<
        "default" | "true" | "false",
        { value: BotMetricsSnapshot; fetchedAt: number }
    >();
    private positionsCacheEpoch = 0;
    private metricsCacheEpoch = 0;
    private executedTradePositiveCache = new Set<string>();
    private wsConfigSynced = false;
    private targetsInFlight: Promise<TargetTrader[]> | null = null;
    private configInFlight: Promise<RiskConfig> | null = null;
    private positionsInFlight = new Map<"all" | "true" | "false", Promise<OpenPosition[]>>();
    private metricsInFlight = new Map<
        "default" | "true" | "false",
        Promise<BotMetricsSnapshot | null>
    >();

    constructor(
        baseUrl: string,
        botApiKey?: string,
        private readonly configCacheTtlMs = 5_000,
        private readonly wsConfigCacheTtlMs = 60_000,
        options?: ApiBackendClientOptions
    ) {
        this.normalizedBaseUrl = baseUrl.trim().replace(/\/+$/, "");
        this.hmacSigner = new BotHmacSigner(botApiKey);
        this.positionsCacheTtlMs = Math.max(
            0,
            options?.positionsCacheTtlMs ?? DEFAULT_POSITIONS_CACHE_TTL_MS
        );
        this.metricsCacheTtlMs = Math.max(
            0,
            options?.metricsCacheTtlMs ?? DEFAULT_METRICS_CACHE_TTL_MS
        );
    }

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

    invalidatePositionsCache(): void {
        this.positionsCacheEpoch++;
        this.positionsCache.clear();
        this.positionsInFlight.clear();
    }

    invalidateMetricsCache(): void {
        this.metricsCacheEpoch++;
        this.metricsCache.clear();
        this.metricsInFlight.clear();
    }

    private rememberExecutedTrade(key: string): void {
        if (this.executedTradePositiveCache.has(key)) {
            return;
        }
        if (this.executedTradePositiveCache.size >= MAX_EXECUTED_TRADE_CACHE_SIZE) {
            const oldestKey = this.executedTradePositiveCache.values().next().value;
            if (oldestKey !== undefined) {
                this.executedTradePositiveCache.delete(oldestKey);
            }
        }
        this.executedTradePositiveCache.add(key);
    }

    private async fetchSignedJson<T>(url: string, options: FetchJsonOptions = {}): Promise<T> {
        if (!this.hmacSigner.isEnabled()) {
            return await fetchJson<T>(url, options);
        }

        const authHeaders = await this.hmacSigner.buildHeaders(options.method ?? "GET", url);
        return await fetchJson<T>(url, {
            ...options,
            headers: {
                ...(options.headers || {}),
                ...authHeaders,
            },
        });
    }

    async getRuntimeConfig(): Promise<BotRuntimeSecretsConfig> {
        const res = await this.fetchSignedJson<{
            success: boolean;
            data?: BotRuntimeSecretsConfig;
        }>(`${this.normalizedBaseUrl}/api/bot-runtime/config`, { timeoutMs: 5000 });
        if (!res?.success || !res.data) {
            throw new Error(
                "[ApiClient] Réponse invalide reçue depuis GET /api/bot-runtime/config"
            );
        }
        return res.data;
    }

    async getActiveTargets(): Promise<TargetTrader[]> {
        if (this.targetsInFlight) {
            return await this.targetsInFlight;
        }

        const pending = (async (): Promise<TargetTrader[]> => {
            try {
                const payload = await this.fetchSignedJson<{
                    success: boolean;
                    data: TargetTrader[];
                }>(`${this.normalizedBaseUrl}/api/bot-runtime/targets`, { timeoutMs: 5000 });
                if (payload?.success && Array.isArray(payload.data)) {
                    this.lastKnownTargets = payload.data.filter((t) => t.enabled);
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
                const res = await this.fetchSignedJson<{
                    success: boolean;
                    data: RiskConfig;
                }>(`${this.normalizedBaseUrl}/api/config`, { timeoutMs: 5000 });
                if (res?.success && res.data) {
                    this.cachedBotConfig = { value: res.data, fetchedAt: Date.now() };
                    return res.data;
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

    async sendLogsBatch(entries: CreateBotLogInput[]): Promise<void> {
        if (entries.length === 0) {
            return;
        }

        for (let offset = 0; offset < entries.length; offset += MAX_LOG_BATCH_API_LIMIT) {
            const chunk = entries.slice(offset, offset + MAX_LOG_BATCH_API_LIMIT);
            await this.fetchSignedJson(`${this.normalizedBaseUrl}/api/logs/bot`, {
                method: "POST",
                body: { entries: chunk },
                timeoutMs: 5000,
            });
        }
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
            await this.fetchSignedJson(`${this.normalizedBaseUrl}/api/config/heartbeat`, {
                method: "POST",
                body: payload,
                timeoutMs: 3000,
            });
        } catch (_err: unknown) {
            // Ignoré si l'API est temporairement indisponible
        }
    }

    async sendTelemetry(snapshot: TelemetrySnapshot): Promise<void> {
        try {
            await this.fetchSignedJson(`${this.normalizedBaseUrl}/api/metrics/telemetry`, {
                method: "POST",
                body: snapshot,
                timeoutMs: 3000,
            });
        } catch (_err: unknown) {
            // Non bloquant : la télémétrie ne doit jamais perturber le trading
        }
    }

    async sendShutdown(): Promise<void> {
        try {
            await this.fetchSignedJson(`${this.normalizedBaseUrl}/api/config/shutdown`, {
                method: "POST",
                body: {},
                timeoutMs: 2000,
            });
        } catch (_err: unknown) {
            // Ignoré lors de la fermeture
        }
    }

    async getAllOpenPositions(isDryRun?: boolean): Promise<OpenPosition[]> {
        const modeKey: "all" | "true" | "false" =
            typeof isDryRun === "boolean" ? (isDryRun ? "true" : "false") : "all";
        const cached = this.positionsCache.get(modeKey);
        if (
            cached &&
            this.positionsCacheTtlMs > 0 &&
            Date.now() - cached.fetchedAt < this.positionsCacheTtlMs
        ) {
            latencyTelemetry.increment("apiCacheHits");
            return cached.value;
        }

        const existingInFlight = this.positionsInFlight.get(modeKey);
        if (existingInFlight) {
            latencyTelemetry.increment("apiCacheHits");
            return await existingInFlight;
        }
        latencyTelemetry.increment("apiCacheMisses");

        const reqEpoch = this.positionsCacheEpoch;
        const pending = (async (): Promise<OpenPosition[]> => {
            try {
                const res = await this.fetchSignedJson<{ success: boolean; data: OpenPosition[] }>(
                    `${this.normalizedBaseUrl}/api/positions`,
                    {
                        ...(typeof isDryRun === "boolean"
                            ? { params: { isDryRun: String(isDryRun) } }
                            : {}),
                        timeoutMs: 5000,
                    }
                );
                if (res?.success && Array.isArray(res.data)) {
                    if (reqEpoch === this.positionsCacheEpoch) {
                        this.lastKnownPositionsByMode.set(modeKey, res.data);
                        if (this.positionsCacheTtlMs > 0) {
                            this.positionsCache.set(modeKey, {
                                value: res.data,
                                fetchedAt: Date.now(),
                            });
                        }
                    }
                    return res.data;
                }
                return this.lastKnownPositionsByMode.get(modeKey) ?? [];
            } catch (err: unknown) {
                console.warn(
                    "[ApiClient] Échec de récupération des positions ouvertes (utilisation du cache de sécurité):",
                    err instanceof Error ? err.message : String(err)
                );
                return this.lastKnownPositionsByMode.get(modeKey) ?? [];
            } finally {
                if (reqEpoch === this.positionsCacheEpoch) {
                    this.positionsInFlight.delete(modeKey);
                }
            }
        })();

        this.positionsInFlight.set(modeKey, pending);
        return await pending;
    }

    async getOpenPosition(
        conditionId: string,
        isDryRun?: boolean,
        options?: OpenPositionLookupOptions
    ): Promise<OpenPosition | null> {
        const positions = await this.getAllOpenPositions(isDryRun);
        const candidates = positions.filter((p) => p.conditionId === conditionId);
        if (candidates.length === 0) return null;

        const targetAddr = options?.targetAddress?.trim().toLowerCase();
        const assetAddr = options?.assetAddress?.trim().toLowerCase();

        // Lorsque la vente provient d'une cible précise, ne jamais liquider la position d'une autre baleine
        let filtered = targetAddr
            ? candidates.filter((p) => p.targetAddress.toLowerCase() === targetAddr)
            : candidates;

        if (assetAddr) {
            filtered = filtered.filter((p) => p.assetAddress.toLowerCase() === assetAddr);
        }

        return filtered[0] ?? null;
    }

    async getMetrics(isDryRun?: boolean): Promise<BotMetricsSnapshot | null> {
        const modeKey: "default" | "true" | "false" =
            typeof isDryRun === "boolean" ? (isDryRun ? "true" : "false") : "default";
        const cached = this.metricsCache.get(modeKey);
        if (
            cached &&
            this.metricsCacheTtlMs > 0 &&
            Date.now() - cached.fetchedAt < this.metricsCacheTtlMs
        ) {
            latencyTelemetry.increment("apiCacheHits");
            return cached.value;
        }

        const existingInFlight = this.metricsInFlight.get(modeKey);
        if (existingInFlight) {
            latencyTelemetry.increment("apiCacheHits");
            return await existingInFlight;
        }
        latencyTelemetry.increment("apiCacheMisses");

        const reqEpoch = this.metricsCacheEpoch;
        const pending = (async () => {
            try {
                const res = await this.fetchSignedJson<{
                    success: boolean;
                    data?: BotMetricsSnapshot;
                }>(`${this.normalizedBaseUrl}/api/metrics`, {
                    ...(typeof isDryRun === "boolean"
                        ? { params: { isDryRun: String(isDryRun) } }
                        : {}),
                    timeoutMs: 5000,
                });
                if (res?.success && res.data) {
                    if (reqEpoch === this.metricsCacheEpoch && this.metricsCacheTtlMs > 0) {
                        this.metricsCache.set(modeKey, {
                            value: res.data,
                            fetchedAt: Date.now(),
                        });
                    }
                    return res.data;
                }
                return null;
            } catch (_err: unknown) {
                return null;
            } finally {
                if (reqEpoch === this.metricsCacheEpoch) {
                    this.metricsInFlight.delete(modeKey);
                }
            }
        })();

        this.metricsInFlight.set(modeKey, pending);
        return await pending;
    }

    async hasExecutedTrade(
        detectedTradeId: string,
        transactionHash?: string,
        options?: ExecutedTradeLookupOptions
    ): Promise<boolean> {
        const normalizedTarget = options?.targetAddress?.trim().toLowerCase();
        const normalizedAsset = options?.assetAddress?.trim().toLowerCase();
        const normalizedTxHash = transactionHash?.trim().toLowerCase();
        const cacheKey = `${detectedTradeId}|${normalizedTxHash ?? ""}|${normalizedTarget ?? ""}|${normalizedAsset ?? ""}`;

        if (this.executedTradePositiveCache.has(cacheKey)) {
            latencyTelemetry.increment("apiCacheHits");
            return true;
        }
        latencyTelemetry.increment("apiCacheMisses");

        try {
            const res = await this.fetchSignedJson<{
                success: boolean;
                data?: { exists?: boolean };
            }>(`${this.normalizedBaseUrl}/api/trades/exists`, {
                params: {
                    detectedTradeId,
                    ...(transactionHash ? { transactionHash } : {}),
                    ...(normalizedTarget ? { targetAddress: normalizedTarget } : {}),
                    ...(normalizedAsset ? { assetAddress: normalizedAsset } : {}),
                    isDryRun: "false",
                },
                timeoutMs: 4000,
            });
            const exists = Boolean(res?.data?.exists);
            if (exists) {
                this.rememberExecutedTrade(cacheKey);
            }
            return exists;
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
            const res = await this.fetchSignedJson<{ success: boolean; data: ExecutedTrade }>(
                `${this.normalizedBaseUrl}/api/trades`,
                { method: "POST", body: trade, timeoutMs: 5000 }
            );
            if (res?.success && res.data) {
                return res.data;
            }
            return trade;
        } catch (err: unknown) {
            console.warn("[ApiClient] Erreur lors de l'enregistrement du trade sur l'API:", err);
            return trade;
        } finally {
            this.invalidatePositionsCache();
            this.invalidateMetricsCache();
        }
    }

    async getUnredeemedWinningPositions(isDryRun?: boolean): Promise<OpenPosition[]> {
        try {
            const res = await this.fetchSignedJson<{ success: boolean; data: OpenPosition[] }>(
                `${this.normalizedBaseUrl}/api/positions/unredeemed`,
                {
                    ...(typeof isDryRun === "boolean"
                        ? { params: { isDryRun: String(isDryRun) } }
                        : {}),
                    timeoutMs: 5000,
                }
            );
            if (res?.success && Array.isArray(res.data)) {
                return res.data;
            }
            return [];
        } catch (err: unknown) {
            console.warn("[ApiClient] Erreur récupération des positions non réclamées:", err);
            return [];
        }
    }

    async recordPositionRedeemed(
        conditionId: string,
        txHash: string,
        isDryRun?: boolean
    ): Promise<OpenPosition | null> {
        try {
            const res = await this.fetchSignedJson<{ success: boolean; data?: OpenPosition }>(
                `${this.normalizedBaseUrl}/api/positions/${conditionId}/redeem`,
                {
                    method: "POST",
                    ...(typeof isDryRun === "boolean"
                        ? { params: { isDryRun: String(isDryRun) } }
                        : {}),
                    body: { txHash },
                    timeoutMs: 5000,
                }
            );
            return res?.data ?? null;
        } catch (err: unknown) {
            console.warn(
                `[ApiClient] Erreur notification rachat pour conditionId=${conditionId}:`,
                err
            );
            return null;
        } finally {
            this.invalidatePositionsCache();
            this.invalidateMetricsCache();
        }
    }

    async closePosition(
        conditionId: string,
        payload: ClosePositionInput,
        isDryRun?: boolean
    ): Promise<OpenPosition | null> {
        try {
            const res = await this.fetchSignedJson<{
                success: boolean;
                data?: OpenPosition | null;
            }>(`${this.normalizedBaseUrl}/api/positions/${conditionId}/close`, {
                method: "POST",
                ...(typeof isDryRun === "boolean"
                    ? { params: { isDryRun: String(isDryRun) } }
                    : {}),
                body: payload,
                timeoutMs: 8000,
            });
            return res?.data ?? null;
        } catch (err: unknown) {
            console.warn(
                `[ApiClient] Erreur lors de la clôture de position conditionId=${conditionId}:`,
                err
            );
            return null;
        } finally {
            this.invalidatePositionsCache();
            this.invalidateMetricsCache();
        }
    }

    async recordWhaleTrade(trade: WhaleTradeRecord): Promise<WhaleTradeRecord | null> {
        try {
            const res = await this.fetchSignedJson<{ success: boolean; data?: WhaleTradeRecord }>(
                `${this.normalizedBaseUrl}/api/whale-trades`,
                { method: "POST", body: trade, timeoutMs: 5000 }
            );
            return res?.data ?? null;
        } catch (err: unknown) {
            console.warn("[ApiClient] Erreur lors de l'enregistrement du trade baleine:", err);
            return null;
        }
    }

    async getUnresolvedWhaleTradeMarkets(limit = 30): Promise<UnresolvedWhaleTradeMarket[]> {
        try {
            const res = await this.fetchSignedJson<{
                success: boolean;
                data?: UnresolvedWhaleTradeMarket[];
            }>(`${this.normalizedBaseUrl}/api/whale-trades/unresolved-markets`, {
                params: { limit },
                timeoutMs: 5000,
            });
            return Array.isArray(res?.data) ? res.data : [];
        } catch (err: unknown) {
            console.warn("[ApiClient] Erreur récupération marchés ouverts des baleines:", err);
            return [];
        }
    }

    async syncWhaleTradeResolutions(
        payload: BatchWhaleTradeResolutionsInput
    ): Promise<{ updatedCount: number }> {
        try {
            const res = await this.fetchSignedJson<{
                success: boolean;
                data?: { updatedCount: number };
            }>(`${this.normalizedBaseUrl}/api/whale-trades/resolutions`, {
                method: "POST",
                body: payload,
                timeoutMs: 8000,
            });
            return res?.data ?? { updatedCount: 0 };
        } catch (err: unknown) {
            console.warn("[ApiClient] Erreur synchronisation résolutions des baleines:", err);
            return { updatedCount: 0 };
        }
    }

    async recordWhaleSnapshots(payload: {
        items: WhaleSnapshotPayloadItem[];
    }): Promise<{ upsertedCount: number; modifiedCount: number }> {
        try {
            const res = await this.fetchSignedJson<{
                success: boolean;
                data?: { upsertedCount: number; modifiedCount: number };
            }>(`${this.normalizedBaseUrl}/api/whale-trades/snapshots`, {
                method: "POST",
                body: payload,
                timeoutMs: 10000,
            });
            return res?.data ?? { upsertedCount: 0, modifiedCount: 0 };
        } catch (err: unknown) {
            console.warn("[ApiClient] Erreur enregistrement snapshots officiels baleines:", err);
            return { upsertedCount: 0, modifiedCount: 0 };
        }
    }

    async recordTargetFailure(
        address: string,
        input: RecordTargetFailureInput
    ): Promise<TargetTrader | null> {
        try {
            const res = await this.fetchSignedJson<{ success: boolean; data?: TargetTrader }>(
                `${this.normalizedBaseUrl}/api/targets/bot/${encodeURIComponent(address.toLowerCase())}/circuit-breaker/failure`,
                {
                    method: "POST",
                    body: input,
                    timeoutMs: 5000,
                }
            );
            return res?.data ?? null;
        } catch (err: unknown) {
            console.warn("[ApiClient] Erreur recordTargetFailure:", err);
            return null;
        }
    }

    async recordTargetSuccess(
        address: string,
        input: { readonly isDryRun: boolean }
    ): Promise<TargetTrader | null> {
        try {
            const res = await this.fetchSignedJson<{ success: boolean; data?: TargetTrader }>(
                `${this.normalizedBaseUrl}/api/targets/bot/${encodeURIComponent(address.toLowerCase())}/circuit-breaker/success`,
                {
                    method: "POST",
                    body: input,
                    timeoutMs: 5000,
                }
            );
            return res?.data ?? null;
        } catch (err: unknown) {
            console.warn("[ApiClient] Erreur recordTargetSuccess:", err);
            return null;
        }
    }

    async updatePositionMarkPrices(
        items: readonly MarkPriceUpdateItem[]
    ): Promise<{ updatedCount: number }> {
        if (items.length === 0) return { updatedCount: 0 };
        try {
            const res = await this.fetchSignedJson<{
                success: boolean;
                data?: { updatedCount: number };
            }>(`${this.normalizedBaseUrl}/api/positions/mark-prices`, {
                method: "PATCH",
                body: { items },
                timeoutMs: 8000,
            });
            return res?.data ?? { updatedCount: 0 };
        } catch (err: unknown) {
            console.warn("[ApiClient] Erreur updatePositionMarkPrices:", err);
            return { updatedCount: 0 };
        }
    }
}
