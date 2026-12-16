import type { DetectedTrade, ExecutedTrade, OpenPosition } from "@lotso-trading/shared";
import { fetchJson } from "../../common/http-client.ts";
import { type MarketOptionFields, pickMarketOptionFields } from "../../common/market-options.ts";
import {
    DEFAULT_MAX_NEGATIVE_SLIPPAGE_PERCENT,
    evaluateBuyNegativeSlippage,
} from "../../common/slippage-guard.ts";
import type { ExecutionOptions, IExecutorPort } from "../../domain/ports/executor.port.ts";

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

    async executeBuy(
        trade: DetectedTrade,
        sizeUsdc: number,
        options?: ExecutionOptions
    ): Promise<ExecutedTrade> {
        const priceTokenId = trade.assetAddress || trade.conditionId;
        const marketPrice =
            options?.currentMarketPrice ??
            (await this.getCurrentBestPrice(priceTokenId, "BUY")) ??
            trade.price;
        const referencePrice =
            options?.targetPrice && options.targetPrice > 0 ? options.targetPrice : trade.price;
        let maxAllowedPrice: number | undefined;
        if (
            options?.maxSlippagePercent !== undefined &&
            Number.isFinite(options.maxSlippagePercent) &&
            options.maxSlippagePercent >= 0 &&
            referencePrice > 0
        ) {
            maxAllowedPrice = referencePrice * (1 + options.maxSlippagePercent / 100);
            if (marketPrice > maxAllowedPrice) {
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

        // Simulation d'un micro-slippage de marché (0.2%) plafonné au maxPrice toléré
        const simulatedPrice = marketPrice * 1.002;
        const boundedPrice =
            maxAllowedPrice !== undefined
                ? Math.min(simulatedPrice, maxAllowedPrice)
                : simulatedPrice;
        const executedPrice = Math.min(0.99, Math.max(0.001, Number(boundedPrice.toFixed(6))));
        const shares = Math.floor((sizeUsdc / executedPrice) * 100) / 100;
        const actualCost = Math.round(shares * executedPrice * 100) / 100;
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
            status: "FILLED",
            isDryRun: true,
            executedAt: Date.now(),
        };
    }

    async executeSell(
        position: OpenPosition,
        sharesToSell: number,
        marketPrice: number,
        targetAddress: string,
        options?: ExecutionOptions
    ): Promise<ExecutedTrade> {
        const referencePrice =
            options?.targetPrice && options.targetPrice > 0 ? options.targetPrice : marketPrice;
        let minAllowedPrice: number | undefined;
        if (
            options?.maxSlippagePercent !== undefined &&
            Number.isFinite(options.maxSlippagePercent) &&
            options.maxSlippagePercent >= 0 &&
            referencePrice > 0
        ) {
            minAllowedPrice = referencePrice * (1 - options.maxSlippagePercent / 100);
            if (marketPrice < minAllowedPrice) {
                const observedSlippage = ((referencePrice - marketPrice) / referencePrice) * 100;
                throw new Error(
                    `CLOB_REJECTION (Slippage vente excessif en simulation: -${observedSlippage.toFixed(2)}% > Max: ${options.maxSlippagePercent.toFixed(2)}%)`
                );
            }
        }

        const simulatedPrice = marketPrice * 0.998; // Micro slippage vente
        const boundedPrice =
            minAllowedPrice !== undefined
                ? Math.max(simulatedPrice, minAllowedPrice)
                : simulatedPrice;
        const executedPrice = Math.min(0.999, Math.max(0.01, Number(boundedPrice.toFixed(6))));
        const proceeds = Math.round(sharesToSell * executedPrice * 100) / 100;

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
            targetPrice: marketPrice,
            executedPrice,
            slippagePercent: 0,
            shares: sharesToSell,
            costUsdc: proceeds,
            status: "FILLED",
            isDryRun: true,
            executedAt: Date.now(),
        };
    }

    async redeemWinningPosition(conditionId: string): Promise<string> {
        return `sim_tx_redeem_${Date.now()}_${conditionId.slice(0, 10)}`;
    }
}
