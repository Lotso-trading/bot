import type {
    BatchWhaleTradeResolutionsInput,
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

export interface IApiClientPort {
    getActiveTargets(): Promise<TargetTrader[]>;
    getBotConfig(): Promise<RiskConfig>;
    getRuntimeConfig?(): Promise<BotRuntimeSecretsConfig>;
    getOpenPosition(conditionId: string, isDryRun?: boolean): Promise<OpenPosition | null>;
    getAllOpenPositions(isDryRun?: boolean): Promise<OpenPosition[]>;
    getMetrics?(isDryRun?: boolean): Promise<{
        realizedPnlUsdc: number;
        dailyRealizedPnlUsdc?: number;
        peakRealizedPnlUsdc?: number;
        availableCashUsdc?: number;
        initialCapitalUsdc?: number;
        totalSettledPayoutUsdc?: number;
    } | null>;
    recordTrade(trade: ExecutedTrade): Promise<ExecutedTrade>;
    hasExecutedTrade?(detectedTradeId: string, transactionHash?: string): Promise<boolean>;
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
    sendHeartbeat(version?: string, dryRun?: boolean, liveBalanceUsdc?: number): Promise<void>;
    sendShutdown(): Promise<void>;
    sendLogsBatch?(entries: CreateBotLogInput[]): Promise<void>;
    setWsConnected?(connected: boolean): void;
    setCachedBotConfig?(config: RiskConfig, wsLive?: boolean): void;
    invalidateBotConfigCache?(): void;
}
