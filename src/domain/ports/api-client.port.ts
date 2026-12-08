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

export interface IApiClientPort {
    getActiveTargets(): Promise<TargetTrader[]>;
    getBotConfig(): Promise<RiskConfig>;
    getRuntimeConfig?(): Promise<BotRuntimeSecretsConfig>;
    getOpenPosition(conditionId: string): Promise<OpenPosition | null>;
    getAllOpenPositions(): Promise<OpenPosition[]>;
    getMetrics?(): Promise<{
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
    getUnredeemedWinningPositions?(): Promise<OpenPosition[]>;
    recordPositionRedeemed?(
        conditionId: string,
        txHash: string
    ): Promise<OpenPosition | null | undefined>;
    closePosition?(conditionId: string, payload: ClosePositionInput): Promise<OpenPosition | null>;
    sendHeartbeat(version?: string, dryRun?: boolean, liveBalanceUsdc?: number): Promise<void>;
    sendShutdown(): Promise<void>;
    sendLogsBatch?(entries: CreateBotLogInput[]): Promise<void>;
    setWsConnected?(connected: boolean): void;
    setCachedBotConfig?(config: RiskConfig, wsLive?: boolean): void;
    invalidateBotConfigCache?(): void;
}
