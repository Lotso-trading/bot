import type {
    DetectedTrade,
    ExecutedTrade,
    OpenPosition,
    OrderExecutionType,
    PositionCloseReason,
} from "@lotso-trading/shared";
import type { OrderBookSnapshot } from "../../common/orderbook-slippage.ts";

export interface ExecutionOptions {
    maxSlippagePercent?: number;
    maxNegativeSlippagePercent?: number;
    targetPrice?: number;
    minPriceReference?: number;
    orderType?: OrderExecutionType;
    makerPostOnly?: boolean;
    makerPriceOffsetTicks?: number;
    makerRestTimeoutSeconds?: number;
    exitReason?: PositionCloseReason;
    currentMarketPrice?: number;
    tickSize?: number;
    orderBookSnapshot?: OrderBookSnapshot;
}

export interface PendingMakerOrder {
    readonly orderId: string;
    readonly tokenId: string;
    readonly side: "BUY";
    readonly limitPrice: number;
    readonly requestedShares: number;
    readonly reservedUsdc: number;
    readonly targetAddress: string;
    readonly trade: DetectedTrade;
    readonly isDryRun: boolean;
    readonly makerPostOnly: boolean;
    readonly createdAt: number;
    readonly timeoutSeconds: number;
}

export interface MakerOrderStatusResult {
    readonly orderId: string;
    readonly status: string;
    readonly filledShares: number;
    readonly limitPrice: number;
    readonly filledUsdc: number;
    readonly transactionHash?: string;
}

export type BuyExecutionResult = ExecutedTrade & {
    readonly pendingMakerOrder?: PendingMakerOrder;
};

export interface IExecutorPort {
    executeBuy(
        trade: DetectedTrade,
        sizeUsdc: number,
        options?: ExecutionOptions
    ): Promise<BuyExecutionResult>;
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
    getMakerOrderStatus?(
        orderId: string,
        tokenId?: string,
        limitPrice?: number
    ): Promise<MakerOrderStatusResult>;
    cancelMakerOrder?(orderId: string): Promise<void>;
    redeemWinningPosition?(conditionId: string): Promise<string>;
    ensureApprovals?(): Promise<void>;
}
