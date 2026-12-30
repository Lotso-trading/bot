import {
    DEFAULT_MAX_NEGATIVE_SLIPPAGE_PERCENT,
    type DetectedTrade,
    type ExecutedTrade,
    evaluateBuyNegativeSlippage,
    type OpenPosition,
} from "@lotso-trading/shared";
import { fetchJson } from "../../common/http-client.ts";
import { type MarketOptionFields, pickMarketOptionFields } from "../../common/market-options.ts";
import {
    ceilPriceToTick,
    floorPriceToTick,
    MIN_POLYMARKET_ORDER_USDC,
    type OrderBookSnapshot,
    parseOrderBookSnapshot,
    roundPriceToTick,
    walkOrderBookForBuy,
    walkOrderBookForSell,
} from "../../common/orderbook-slippage.ts";
import type {
    BuyExecutionResult,
    ExecutionOptions,
    IExecutorPort,
    MakerOrderStatusResult,
} from "../../domain/ports/executor.port.ts";

export class DryRunExecutorAdapter implements IExecutorPort {
    private simulatedBalanceUsdc: number;
    private readonly initialBalance: number;

    constructor(
        private readonly clobApiUrl: string,
        initialBalance = 1000.0,
        private readonly getOpenPositionsCallback?: () => Promise<OpenPosition[]>,
        private readonly getAvailableBalanceCallback?: () => Promise<number | null | undefined>
    ) {
        this.initialBalance = initialBalance;
        this.simulatedBalanceUsdc = initialBalance;
    }

    async getAvailableBalanceUsdc(): Promise<number> {
        if (this.getAvailableBalanceCallback) {
            try {
                const bal = await this.getAvailableBalanceCallback();
                if (typeof bal === "number" && !Number.isNaN(bal) && bal >= 0) {
                    this.simulatedBalanceUsdc = bal;
                    return bal;
                }
            } catch (_err: unknown) {
                // Fallback sur positions ou mémoire
            }
        }

        if (this.getOpenPositionsCallback) {
            try {
                const positions = await this.getOpenPositionsCallback();
                const totalInvested = positions.reduce(
                    (sum, p) => sum + (p.totalInvestedUsdc || 0),
                    0
                );
                return Math.max(0, this.initialBalance - totalInvested);
            } catch (_err: unknown) {
                // Fallback sur le solde mémoire
            }
        }
        return this.simulatedBalanceUsdc;
    }

    async getCurrentBestPrice(conditionId: string, side: "BUY" | "SELL"): Promise<number | null> {
        try {
            const data = await fetchJson<{ price?: string | number }>(`${this.clobApiUrl}/price`, {
                params: { token_id: conditionId, side: side.toLowerCase() },
                timeoutMs: 3000,
            });
            if (data?.price) {
                return Number(data.price);
            }
        } catch (_err: unknown) {
            // Si le carnet est momentanément indisponible, on renvoie null
        }
        return null;
    }

    async getOrderBookSnapshot(conditionId: string): Promise<OrderBookSnapshot | null> {
        try {
            const raw = await fetchJson<unknown>(`${this.clobApiUrl.replace(/\/+$/, "")}/book`, {
                params: { token_id: conditionId },
                timeoutMs: 3000,
            });
            return parseOrderBookSnapshot(raw, conditionId);
        } catch (_err: unknown) {
            return null;
        }
    }

    private readonly simulatedPendingOrders = new Map<
        string,
        { tokenId: string; limitPrice: number; requestedShares: number }
    >();

    async executeBuy(
        trade: DetectedTrade,
        sizeUsdc: number,
        options?: ExecutionOptions
    ): Promise<BuyExecutionResult> {
        const priceTokenId = trade.assetAddress || trade.conditionId;
        const book = options?.orderBookSnapshot;

        if (options?.orderType === "GTC") {
            const tickSize = options.tickSize ?? book?.tickSize ?? 0.01;
            const postOnly = options.makerPostOnly ?? true;
            const offsetTicks = options.makerPriceOffsetTicks ?? 0;
            const bestBid = book?.bestBid ?? book?.bids[0]?.price ?? null;
            const bestAsk =
                book?.bestAsk ??
                book?.asks[0]?.price ??
                (await this.getCurrentBestPrice(priceTokenId, "BUY"));
            const basePrice = postOnly ? (bestBid ?? trade.price) : trade.price;
            const limitPrice = roundPriceToTick(basePrice + offsetTicks * tickSize, tickSize);
            const requestedShares =
                limitPrice > 0 ? Math.floor((sizeUsdc / limitPrice) * 100) / 100 : 0;
            const now = Date.now();
            const orderId = `sim_gtc_${now}_${Math.random().toString(36).substring(2, 7)}`;

            if (bestAsk !== null && bestAsk <= limitPrice + 1e-9 && requestedShares > 0) {
                const execPrice = Math.min(limitPrice, bestAsk);
                const actualCost = Math.round(requestedShares * execPrice * 100) / 100;
                this.simulatedBalanceUsdc = Math.max(0, this.simulatedBalanceUsdc - actualCost);
                return {
                    id: `sim_buy_${now}_${Math.random().toString(36).substring(2, 7)}`,
                    detectedTradeId: trade.id,
                    targetAddress: trade.targetAddress,
                    conditionId: trade.conditionId,
                    assetAddress: trade.assetAddress,
                    marketSlug: trade.marketSlug,
                    eventSlug: trade.eventSlug,
                    marketQuestion: trade.marketQuestion,
                    outcomeLabel: trade.outcomeLabel,
                    ...pickMarketOptionFields(trade as Partial<MarketOptionFields>),
                    endDate: trade.endDate,
                    side: "BUY",
                    targetPrice: trade.price,
                    executedPrice: execPrice,
                    slippagePercent:
                        trade.price > 0 ? ((execPrice - trade.price) / trade.price) * 100 : 0,
                    shares: requestedShares,
                    costUsdc: actualCost,
                    whaleShares: trade.sizeShares,
                    whaleSizeUsdc: trade.sizeUsdc,
                    orderId,
                    orderExecutionType: "GTC",
                    status: "FILLED",
                    isDryRun: true,
                    executedAt: now,
                };
            }

            const reservedUsdc = Math.round(requestedShares * limitPrice * 100) / 100;
            this.simulatedPendingOrders.set(orderId, {
                tokenId: priceTokenId,
                limitPrice,
                requestedShares,
            });
            return {
                id: orderId,
                detectedTradeId: trade.id,
                targetAddress: trade.targetAddress,
                conditionId: trade.conditionId,
                assetAddress: trade.assetAddress,
                marketSlug: trade.marketSlug,
                eventSlug: trade.eventSlug,
                marketQuestion: trade.marketQuestion,
                outcomeLabel: trade.outcomeLabel,
                ...pickMarketOptionFields(trade as Partial<MarketOptionFields>),
                endDate: trade.endDate,
                side: "BUY",
                targetPrice: trade.price,
                executedPrice: limitPrice,
                slippagePercent:
                    trade.price > 0 ? ((limitPrice - trade.price) / trade.price) * 100 : 0,
                shares: requestedShares,
                costUsdc: reservedUsdc,
                whaleShares: trade.sizeShares,
                whaleSizeUsdc: trade.sizeUsdc,
                orderId,
                orderExecutionType: "GTC",
                status: "EXECUTING",
                isDryRun: true,
                executedAt: now,
                pendingMakerOrder: {
                    orderId,
                    tokenId: priceTokenId,
                    side: "BUY",
                    limitPrice,
                    requestedShares,
                    reservedUsdc,
                    targetAddress: trade.targetAddress,
                    trade,
                    isDryRun: true,
                    makerPostOnly: postOnly,
                    createdAt: now,
                    timeoutSeconds: Math.max(0, options.makerRestTimeoutSeconds ?? 30),
                },
            };
        }
        const marketPrice =
            book?.asks[0]?.price ??
            options?.currentMarketPrice ??
            (await this.getCurrentBestPrice(priceTokenId, "BUY")) ??
            trade.price;
        const referencePrice =
            options?.targetPrice && options.targetPrice > 0 ? options.targetPrice : trade.price;
        const tickSize = options?.tickSize ?? book?.tickSize;
        let maxAllowedPrice: number | undefined;
        if (
            options?.maxSlippagePercent !== undefined &&
            Number.isFinite(options.maxSlippagePercent) &&
            options.maxSlippagePercent >= 0 &&
            referencePrice > 0
        ) {
            maxAllowedPrice = floorPriceToTick(
                referencePrice * (1 + options.maxSlippagePercent / 100),
                tickSize
            );
            if (marketPrice > maxAllowedPrice + 1e-9) {
                const observedSlippage = ((marketPrice - referencePrice) / referencePrice) * 100;
                throw new Error(
                    `CLOB_REJECTION (Slippage excessif en simulation: +${observedSlippage.toFixed(2)}% > Max: +${options.maxSlippagePercent.toFixed(2)}%)`
                );
            }
        }
        const maxNegativeSlippagePercent =
            options?.maxNegativeSlippagePercent !== undefined &&
            Number.isFinite(options.maxNegativeSlippagePercent) &&
            options.maxNegativeSlippagePercent >= 0
                ? Math.min(100, options.maxNegativeSlippagePercent)
                : DEFAULT_MAX_NEGATIVE_SLIPPAGE_PERCENT;
        if (referencePrice > 0) {
            const negCheck = evaluateBuyNegativeSlippage(
                marketPrice,
                referencePrice,
                maxNegativeSlippagePercent
            );
            if (!negCheck.isValid) {
                throw new Error(
                    `CLOB_REJECTION (Slippage négatif excessif en simulation: ${negCheck.observedSlippagePercent.toFixed(2)}% < Min: -${maxNegativeSlippagePercent.toFixed(2)}%)`
                );
            }
        }

        let executedPrice: number;
        let shares: number;
        let actualCost: number;

        if (book && book.asks.length > 0) {
            const effectiveMaxPrice = maxAllowedPrice ?? 0.999;
            const walk = walkOrderBookForBuy(book, sizeUsdc, effectiveMaxPrice);
            if (walk.vwapPrice === null || walk.fillableUsdc < MIN_POLYMARKET_ORDER_USDC) {
                throw new Error(
                    `CLOB_REJECTION (Liquidité insuffisante en simulation sous maxPrice=${effectiveMaxPrice.toFixed(4)}: $${walk.fillableUsdc.toFixed(2)} dispo)`
                );
            }
            executedPrice = Math.min(0.999, Math.max(0.001, Number(walk.vwapPrice.toFixed(6))));
            shares = Math.floor(walk.fillableShares * 100) / 100;
            actualCost = Math.round(walk.fillableUsdc * 100) / 100;
        } else {
            // Fallback : simulation d'un micro-slippage de marché (0.2%) plafonné au maxPrice toléré
            const simulatedPrice = marketPrice * 1.002;
            const boundedPrice =
                maxAllowedPrice !== undefined
                    ? Math.min(simulatedPrice, maxAllowedPrice)
                    : simulatedPrice;
            executedPrice = Math.min(0.99, Math.max(0.001, Number(boundedPrice.toFixed(6))));
            shares = Math.floor((sizeUsdc / executedPrice) * 100) / 100;
            actualCost = Math.round(shares * executedPrice * 100) / 100;
        }
        const slippagePercent = ((executedPrice - trade.price) / trade.price) * 100;

        this.simulatedBalanceUsdc = Math.max(0, this.simulatedBalanceUsdc - actualCost);

        return {
            id: `sim_buy_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`,
            detectedTradeId: trade.id,
            targetAddress: trade.targetAddress,
            conditionId: trade.conditionId,
            assetAddress: trade.assetAddress,
            marketSlug: trade.marketSlug,
            eventSlug: trade.eventSlug,
            marketQuestion: trade.marketQuestion,
            outcomeLabel: trade.outcomeLabel,
            ...pickMarketOptionFields(trade as Partial<MarketOptionFields>),
            endDate: trade.endDate,
            side: "BUY",
            targetPrice: trade.price,
            executedPrice,
            slippagePercent,
            shares,
            costUsdc: actualCost,
            whaleShares: trade.sizeShares,
            whaleSizeUsdc: trade.sizeUsdc,
            orderExecutionType: options?.orderType ?? "FAK",
            status: "FILLED",
            isDryRun: true,
            executedAt: Date.now(),
        };
    }

    async getMakerOrderStatus(
        orderId: string,
        tokenId?: string,
        limitPrice?: number
    ): Promise<MakerOrderStatusResult> {
        const stored = this.simulatedPendingOrders.get(orderId);
        const effToken = tokenId ?? stored?.tokenId;
        const effLimit = limitPrice ?? stored?.limitPrice ?? 0;
        const reqShares = stored?.requestedShares ?? 0;
        if (effToken && effLimit > 0) {
            const book = await this.getOrderBookSnapshot(effToken);
            const bestAsk = book?.bestAsk ?? book?.asks[0]?.price ?? null;
            if (bestAsk !== null && bestAsk <= effLimit + 1e-9) {
                this.simulatedPendingOrders.delete(orderId);
                return {
                    orderId,
                    status: "MATCHED",
                    filledShares: reqShares,
                    limitPrice: effLimit,
                    filledUsdc: Math.round(reqShares * effLimit * 100) / 100,
                };
            }
        }
        return {
            orderId,
            status: stored ? "LIVE" : "CANCELED",
            filledShares: 0,
            limitPrice: effLimit,
            filledUsdc: 0,
        };
    }

    async cancelMakerOrder(orderId: string): Promise<void> {
        this.simulatedPendingOrders.delete(orderId);
    }

    async executeSell(
        position: OpenPosition,
        sharesToSell: number,
        marketPrice: number,
        targetAddress: string,
        options?: ExecutionOptions
    ): Promise<ExecutedTrade> {
        const book = options?.orderBookSnapshot;
        const recordedTargetPrice =
            options?.targetPrice && options.targetPrice > 0 ? options.targetPrice : marketPrice;
        const floorReferencePrice =
            options?.minPriceReference && options.minPriceReference > 0
                ? options.minPriceReference
                : recordedTargetPrice;
        const tickSize = options?.tickSize ?? book?.tickSize;
        let minAllowedPrice: number | undefined;
        if (
            options?.maxSlippagePercent !== undefined &&
            Number.isFinite(options.maxSlippagePercent) &&
            options.maxSlippagePercent >= 0 &&
            floorReferencePrice > 0
        ) {
            minAllowedPrice = ceilPriceToTick(
                floorReferencePrice * (1 - options.maxSlippagePercent / 100),
                tickSize
            );
            if (marketPrice < minAllowedPrice - 1e-9) {
                const observedSlippage =
                    ((floorReferencePrice - marketPrice) / floorReferencePrice) * 100;
                throw new Error(
                    `CLOB_REJECTION (Slippage vente excessif en simulation: -${observedSlippage.toFixed(2)}% > Max: ${options.maxSlippagePercent.toFixed(2)}%)`
                );
            }
        }

        let executedPrice: number;
        let actualShares: number;
        let proceeds: number;

        if (book && book.bids.length > 0) {
            const effectiveMinPrice = minAllowedPrice ?? 0.001;
            const walk = walkOrderBookForSell(book, sharesToSell, effectiveMinPrice);
            if (walk.vwapPrice === null || walk.fillableShares <= 0) {
                throw new Error(
                    `CLOB_REJECTION (Liquidité vente insuffisante en simulation au-dessus de minPrice=${effectiveMinPrice.toFixed(4)})`
                );
            }
            executedPrice = Math.min(0.999, Math.max(0.001, Number(walk.vwapPrice.toFixed(6))));
            actualShares = Math.floor(walk.fillableShares * 100) / 100;
            proceeds = Math.round(walk.fillableUsdc * 100) / 100;
        } else {
            const simulatedPrice = marketPrice * 0.998; // Micro slippage vente
            const boundedPrice =
                minAllowedPrice !== undefined
                    ? Math.max(simulatedPrice, minAllowedPrice)
                    : simulatedPrice;
            executedPrice = Math.min(0.999, Math.max(0.001, Number(boundedPrice.toFixed(6))));
            actualShares = sharesToSell;
            proceeds = Math.round(sharesToSell * executedPrice * 100) / 100;
        }

        const targetPrice = Math.min(1, Math.max(0, recordedTargetPrice));
        const slippagePercent =
            targetPrice > 0
                ? Math.round(((targetPrice - executedPrice) / targetPrice) * 100 * 10000) / 10000
                : 0;

        this.simulatedBalanceUsdc += proceeds;

        return {
            id: `sim_sell_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`,
            detectedTradeId: `exit_${position.conditionId}_${Date.now()}`,
            targetAddress,
            conditionId: position.conditionId,
            assetAddress: position.assetAddress,
            marketSlug: position.marketSlug,
            eventSlug: position.eventSlug,
            marketQuestion: position.marketQuestion,
            outcomeLabel: position.outcomeLabel,
            ...pickMarketOptionFields(position as Partial<MarketOptionFields>),
            side: "SELL",
            targetPrice,
            executedPrice,
            slippagePercent,
            shares: actualShares,
            costUsdc: proceeds,
            ...(options?.exitReason ? { exitReason: options.exitReason } : {}),
            orderExecutionType: options?.orderType ?? "FAK",
            status: "FILLED",
            isDryRun: true,
            executedAt: Date.now(),
        };
    }

    async redeemWinningPosition(conditionId: string): Promise<string> {
        return `sim_tx_redeem_${Date.now()}_${conditionId.slice(0, 10)}`;
    }
}
