import type {
    BatchWhaleTradeResolutionsInput,
    BotMetricsSnapshot,
    BotRuntimeSecretsConfig,
    ClosePositionInput,
    CreateBotLogInput,
    ExecutedTrade,
    OpenPosition,
    RiskConfig,
    TargetTrader,
    UnresolvedWhaleTradeMarket,
    WhaleTradeRecord,
} from "@lotso-trading/shared";

import type { WhaleSnapshotPayloadItem } from "../../application/use-cases/sync-whale-snapshots.use-case.ts";
import type { TelemetrySnapshot } from "../../common/latency-telemetry.ts";

export interface OpenPositionLookupOptions {
    readonly assetAddress?: string;
    readonly targetAddress?: string;
}

export interface ExecutedTradeLookupOptions {
    readonly targetAddress?: string;
    readonly assetAddress?: string;
}

export interface RecordTargetFailureInput {
    readonly isDryRun: boolean;
    readonly reason: string;
    readonly maxConsecutiveFailures: number;
    readonly cooldownMinutes: number;
}

export interface MarkPriceUpdateItem {
    readonly conditionId: string;
    readonly assetAddress: string;
    readonly isDryRun: boolean;
    readonly currentMarketPrice: number;
    readonly peakMarketPrice: number;
    readonly peakMarketPriceAt: number;
}

export interface IApiClientPort {
    getActiveTargets(): Promise<TargetTrader[]>;
    getBotConfig(): Promise<RiskConfig>;
    getRuntimeConfig?(): Promise<BotRuntimeSecretsConfig>;
    getOpenPosition(
        conditionId: string,
        isDryRun?: boolean,
        options?: OpenPositionLookupOptions
    ): Promise<OpenPosition | null>;
    getAllOpenPositions(isDryRun?: boolean): Promise<OpenPosition[]>;
    getMetrics?(isDryRun?: boolean): Promise<BotMetricsSnapshot | null>;
    recordTrade(trade: ExecutedTrade): Promise<ExecutedTrade>;
    hasExecutedTrade?(
        detectedTradeId: string,
        transactionHash?: string,
        options?: ExecutedTradeLookupOptions
    ): Promise<boolean>;
    recordWhaleTrade?(trade: WhaleTradeRecord): Promise<WhaleTradeRecord | null>;
    getUnresolvedWhaleTradeMarkets?(limit?: number): Promise<UnresolvedWhaleTradeMarket[]>;
    syncWhaleTradeResolutions?(
        payload: BatchWhaleTradeResolutionsInput
    ): Promise<{ updatedCount: number }>;
    recordWhaleSnapshots?(payload: {
        items: WhaleSnapshotPayloadItem[];
    }): Promise<{ upsertedCount: number; modifiedCount: number }>;
    getUnredeemedWinningPositions?(isDryRun?: boolean): Promise<OpenPosition[]>;
    recordPositionRedeemed?(
        conditionId: string,
        txHash: string,
        isDryRun?: boolean
    ): Promise<OpenPosition | null | undefined>;
    closePosition?(
        conditionId: string,
        payload: ClosePositionInput,
        isDryRun?: boolean
    ): Promise<OpenPosition | null>;
    recordTargetFailure?(
        address: string,
        input: RecordTargetFailureInput
    ): Promise<TargetTrader | null>;
    recordTargetSuccess?(
        address: string,
        input: { readonly isDryRun: boolean }
    ): Promise<TargetTrader | null>;
    updatePositionMarkPrices?(
        items: readonly MarkPriceUpdateItem[]
    ): Promise<{ updatedCount: number }>;
    sendHeartbeat(version?: string, dryRun?: boolean, liveBalanceUsdc?: number): Promise<void>;
    sendTelemetry?(snapshot: TelemetrySnapshot): Promise<void>;
    sendShutdown(): Promise<void>;
    sendLogsBatch?(entries: CreateBotLogInput[]): Promise<void>;
    setWsConnected?(connected: boolean): void;
    setCachedBotConfig?(config: RiskConfig, wsLive?: boolean): void;
    invalidateBotConfigCache?(): void;
}
