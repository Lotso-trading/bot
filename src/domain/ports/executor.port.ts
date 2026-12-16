import type { DetectedTrade, ExecutedTrade, OpenPosition } from "@lotso-trading/shared";

export interface ExecutionOptions {
    maxSlippagePercent?: number;
    maxNegativeSlippagePercent?: number;
    targetPrice?: number;
    orderType?: "FAK" | "FOK";
    currentMarketPrice?: number;
}

export interface IExecutorPort {
    executeBuy(
        trade: DetectedTrade,
        sizeUsdc: number,
        options?: ExecutionOptions
    ): Promise<ExecutedTrade>;
    executeSell(
        position: OpenPosition,
        sharesToSell: number,
        marketPrice: number,
        targetAddress: string,
        options?: ExecutionOptions
    ): Promise<ExecutedTrade>;
    getAvailableBalanceUsdc(forceRefresh?: boolean): Promise<number>;
    getCurrentBestPrice(conditionId: string, side: "BUY" | "SELL"): Promise<number | null>;
    redeemWinningPosition?(conditionId: string): Promise<string>;
    ensureApprovals?(): Promise<void>;
}
