import type { DetectedTrade, ExecutedTrade, OpenPosition } from "@lotso-trading/shared";
import type { OrderBookSnapshot } from "../../common/orderbook-slippage.ts";

export interface ExecutionOptions {
    maxSlippagePercent?: number;
    maxNegativeSlippagePercent?: number;
    targetPrice?: number;
    orderType?: "FAK" | "FOK";
    currentMarketPrice?: number;
    tickSize?: number;
    orderBookSnapshot?: OrderBookSnapshot;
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
    getOrderBookSnapshot?(conditionId: string): Promise<OrderBookSnapshot | null>;
    redeemWinningPosition?(conditionId: string): Promise<string>;
    ensureApprovals?(): Promise<void>;
}
