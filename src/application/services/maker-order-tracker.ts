import {
    classifyRejectionCategory,
    type EffectiveTargetRules,
    type ExecutedTrade,
    type TargetTrader,
    type WhaleTradeRecord,
} from "@lotso-trading/shared";
import { mapWithConcurrency } from "../../common/async-pool.ts";
import { type MarketOptionFields, pickMarketOptionFields } from "../../common/market-options.ts";
import type { IApiClientPort } from "../../domain/ports/api-client.port.ts";
import type {
    IExecutorPort,
    MakerOrderStatusResult,
    PendingMakerOrder,
} from "../../domain/ports/executor.port.ts";
import type { INotifierPort } from "../../domain/ports/notifier.port.ts";

export interface TrackedMakerContext {
    readonly order: PendingMakerOrder;
    readonly target: TargetTrader;
    readonly rules: EffectiveTargetRules;
    readonly executor: IExecutorPort;
    readonly apiClient: IApiClientPort;
    readonly notifier: INotifierPort;
    readonly onFilled?: (targetAddress: string, conditionId: string) => void;
    readonly onSettled?: () => void;
}

export interface MakerReservationSnapshot {
    readonly reservedCashUsdc: number;
    readonly reservedMarketExposure: ReadonlyMap<string, number>;
    readonly reservedTargetExposure: ReadonlyMap<string, number>;
    readonly reservedConditionIds: ReadonlySet<string>;
}

interface InternalTrackedEntry {
    readonly context: TrackedMakerContext;
    settling: boolean;
}

function unrefTimer(timer: ReturnType<typeof setInterval>): void {
    if (typeof timer === "number" && typeof Deno?.unrefTimer === "function") {
        Deno.unrefTimer(timer);
        return;
    }
    if (timer && typeof (timer as { unref?: () => void }).unref === "function") {
        (timer as { unref: () => void }).unref();
    }
}

function roundUsdc(value: number): number {
    return Math.round(value * 100) / 100;
}

/**
 * Suit de façon asynchrone les ordres limites Maker GTC posés sur le CLOB (ou simulés),
 * sans bloquer le verrou conditionId, tout en conservant les réservations de cash/exposition.
 */
export class MakerOrderTracker {
    private readonly entries = new Map<string, InternalTrackedEntry>();
    private timer: ReturnType<typeof setInterval> | null = null;
    private pollPromise: Promise<void> | null = null;
    private stopped = false;
    private readonly pollIntervalMs: number;
    private readonly pollConcurrency: number;

    constructor(options?: { pollIntervalMs?: number; pollConcurrency?: number }) {
        this.pollIntervalMs = Math.max(20, options?.pollIntervalMs ?? 2_000);
        this.pollConcurrency = Math.max(1, Math.floor(options?.pollConcurrency ?? 6));
    }

    get pendingCount(): number {
        return this.entries.size;
    }

    track(context: TrackedMakerContext): void {
        if (this.stopped) return;
        this.entries.set(context.order.orderId, { context, settling: false });
        this.ensurePolling();
    }

    getReservedMetrics(isDryRun: boolean): MakerReservationSnapshot {
        let reservedCashUsdc = 0;
        const reservedMarketExposure = new Map<string, number>();
        const reservedTargetExposure = new Map<string, number>();
        const reservedConditionIds = new Set<string>();

        for (const entry of this.entries.values()) {
            const { order } = entry.context;
            if (order.isDryRun !== isDryRun) continue;
            reservedCashUsdc += order.reservedUsdc;
            const condId = order.trade.conditionId;
            reservedConditionIds.add(condId);
            reservedMarketExposure.set(
                condId,
                (reservedMarketExposure.get(condId) ?? 0) + order.reservedUsdc
            );
            const tAddr = order.targetAddress.toLowerCase();
            reservedTargetExposure.set(
                tAddr,
                (reservedTargetExposure.get(tAddr) ?? 0) + order.reservedUsdc
            );
        }

        return {
            reservedCashUsdc: roundUsdc(reservedCashUsdc),
            reservedMarketExposure,
            reservedTargetExposure,
            reservedConditionIds,
        };
    }

    private ensurePolling(): void {
        if (this.timer || this.stopped || this.entries.size === 0) return;
        this.timer = setInterval(() => {
            void this.pollOnce();
        }, this.pollIntervalMs);
        unrefTimer(this.timer);
    }

    private stopPollingIfEmpty(): void {
        if (this.entries.size === 0 && this.timer) {
            clearInterval(this.timer);
            this.timer = null;
        }
    }

    async pollOnce(): Promise<void> {
        if (this.stopped) return;
        if (this.pollPromise) {
            return await this.pollPromise;
        }
        const task = (async () => {
            const snapshot = [...this.entries.entries()].filter(([, entry]) => !entry.settling);
            await mapWithConcurrency(snapshot, this.pollConcurrency, async ([orderId, entry]) => {
                if (this.stopped || entry.settling) return;
                await this.checkEntry(orderId, entry);
            });
            this.stopPollingIfEmpty();
        })().finally(() => {
            this.pollPromise = null;
        });
        this.pollPromise = task;
        return await task;
    }

    private async checkEntry(orderId: string, entry: InternalTrackedEntry): Promise<void> {
        const { order, executor } = entry.context;
        let status: MakerOrderStatusResult;
        try {
            if (!executor.getMakerOrderStatus) {
                this.releaseEntry(orderId, entry);
                return;
            }
            status = await executor.getMakerOrderStatus(
                order.orderId,
                order.tokenId,
                order.limitPrice
            );
        } catch (err: unknown) {
            console.warn(`[MakerTracker] Erreur statut GTC ${orderId}:`, err);
            return;
        }

        const upperStatus = status.status.toUpperCase();
        const isFullyMatched =
            upperStatus === "MATCHED" || status.filledShares >= order.requestedShares * 0.999;

        if (isFullyMatched && status.filledShares > 0) {
            await this.persistFillAndRelease(orderId, entry, status);
            return;
        }

        const isTimedOut =
            order.timeoutSeconds > 0 && Date.now() - order.createdAt >= order.timeoutSeconds * 1000;
        const isClosedRemotely =
            upperStatus === "CANCELED" || upperStatus === "CANCELLED" || upperStatus === "EXPIRED";

        if (isTimedOut || isClosedRemotely) {
            await this.cancelAndCapturePartialFill(
                orderId,
                entry,
                isTimedOut ? "MAKER_GTC_TIMEOUT" : `MAKER_GTC_${upperStatus}`
            );
        }
    }

    private async cancelAndCapturePartialFill(
        orderId: string,
        entry: InternalTrackedEntry,
        expirationReason: string
    ): Promise<void> {
        entry.settling = true;
        const { order, executor } = entry.context;
        try {
            if (executor.cancelMakerOrder) {
                await executor.cancelMakerOrder(order.orderId).catch(() => {});
            }
            const finalStatus = executor.getMakerOrderStatus
                ? await executor.getMakerOrderStatus(order.orderId, order.tokenId, order.limitPrice)
                : null;

            if (finalStatus && finalStatus.filledShares > 0) {
                await this.persistFillAndRelease(orderId, entry, finalStatus);
                return;
            }

            await this.recordExpiredSignal(entry.context, expirationReason);
        } catch (err: unknown) {
            console.warn(`[MakerTracker] Erreur annulation GTC ${orderId}:`, err);
        } finally {
            this.releaseEntry(orderId, entry);
        }
    }

    private async persistFillAndRelease(
        orderId: string,
        entry: InternalTrackedEntry,
        status: MakerOrderStatusResult
    ): Promise<void> {
        entry.settling = true;
        const { order, target, rules, apiClient, notifier, onFilled } = entry.context;
        const executedPrice = status.limitPrice > 0 ? status.limitPrice : order.limitPrice;
        const shares = status.filledShares;
        const costUsdc =
            status.filledUsdc > 0 ? status.filledUsdc : roundUsdc(shares * executedPrice);
        const now = Date.now();
        const slippagePercent =
            order.trade.price > 0
                ? ((executedPrice - order.trade.price) / order.trade.price) * 100
                : 0;

        const executed: ExecutedTrade = {
            id: `gtc_fill_${order.orderId}_${now}`,
            detectedTradeId: order.trade.id,
            targetAddress: order.targetAddress,
            conditionId: order.trade.conditionId,
            assetAddress: order.trade.assetAddress,
            marketSlug: order.trade.marketSlug,
            eventSlug: order.trade.eventSlug,
            marketQuestion: order.trade.marketQuestion,
            outcomeLabel: order.trade.outcomeLabel,
            ...pickMarketOptionFields(order.trade as Partial<MarketOptionFields>),
            endDate: order.trade.endDate,
            side: "BUY",
            targetPrice: order.trade.price,
            executedPrice,
            slippagePercent,
            shares,
            costUsdc,
            orderId: order.orderId,
            ...(status.transactionHash ? { transactionHash: status.transactionHash } : {}),
            orderExecutionType: "GTC",
            status: "FILLED",
            whaleShares: order.trade.sizeShares,
            whaleSizeUsdc: order.trade.sizeUsdc,
            isDryRun: order.isDryRun,
            executedAt: now,
        };

        try {
            const whalePayload: WhaleTradeRecord = {
                detectedTradeId: order.trade.id,
                targetAddress: target.address,
                conditionId: order.trade.conditionId,
                assetAddress: order.trade.assetAddress,
                marketSlug: order.trade.marketSlug,
                eventSlug: order.trade.eventSlug,
                marketQuestion: order.trade.marketQuestion,
                outcomeLabel: order.trade.outcomeLabel,
                ...pickMarketOptionFields(order.trade as Partial<MarketOptionFields>),
                endDate: order.trade.endDate,
                side: "BUY",
                price: order.trade.price,
                sizeShares: order.trade.sizeShares,
                sizeUsdc: order.trade.sizeUsdc,
                transactionHash: order.trade.transactionHash,
                detectedAt: order.trade.detectedAt,
                source: order.trade.source,
                isDryRun: order.isDryRun,
                botAction: "REPLICATED",
                botTradeId: executed.id,
                botCostUsdc: executed.costUsdc,
                botShares: executed.shares,
                botExecutedPrice: executed.executedPrice,
                intendedOrderUsdc: order.reservedUsdc,
                intendedShares: order.requestedShares,
                intendedPrice: order.limitPrice,
                resolutionStatus: "OPEN",
            };

            await Promise.all([
                apiClient.recordTrade(executed),
                apiClient.recordWhaleTrade?.(whalePayload).catch(() => null),
                apiClient
                    .recordTargetSuccess?.(target.address, { isDryRun: order.isDryRun })
                    .catch(() => null),
            ]);

            onFilled?.(target.address, order.trade.conditionId);

            if (rules.notifications.discordEnabled && rules.notifications.notifyOnBuy) {
                void notifier
                    .sendBuyAlert(
                        executed,
                        target,
                        rules.notifications.discordWebhookUrl ?? undefined
                    )
                    .catch(() => {});
            }
        } finally {
            this.releaseEntry(orderId, entry);
        }
    }

    private async recordExpiredSignal(context: TrackedMakerContext, reason: string): Promise<void> {
        const { order, target, apiClient } = context;
        if (!apiClient.recordWhaleTrade) return;
        const payload: WhaleTradeRecord = {
            detectedTradeId: order.trade.id,
            targetAddress: target.address,
            conditionId: order.trade.conditionId,
            assetAddress: order.trade.assetAddress,
            marketSlug: order.trade.marketSlug,
            eventSlug: order.trade.eventSlug,
            marketQuestion: order.trade.marketQuestion,
            outcomeLabel: order.trade.outcomeLabel,
            ...pickMarketOptionFields(order.trade as Partial<MarketOptionFields>),
            endDate: order.trade.endDate,
            side: "BUY",
            price: order.trade.price,
            sizeShares: order.trade.sizeShares,
            sizeUsdc: order.trade.sizeUsdc,
            transactionHash: order.trade.transactionHash,
            detectedAt: order.trade.detectedAt,
            source: order.trade.source,
            isDryRun: order.isDryRun,
            botAction: "REJECTED",
            rejectionReason: reason,
            rejectionCategory: classifyRejectionCategory(reason),
            botCostUsdc: 0,
            botShares: 0,
            intendedOrderUsdc: order.reservedUsdc,
            intendedShares: order.requestedShares,
            intendedPrice: order.limitPrice,
            resolutionStatus: "OPEN",
        };
        await apiClient.recordWhaleTrade(payload).catch(() => null);
    }

    private releaseEntry(orderId: string, entry: InternalTrackedEntry): void {
        if (this.entries.delete(orderId)) {
            entry.context.onSettled?.();
        }
        this.stopPollingIfEmpty();
    }

    async cancelAll(timeoutMs = 5_000): Promise<void> {
        this.stopped = true;
        if (this.timer) {
            clearInterval(this.timer);
            this.timer = null;
        }
        if (this.pollPromise) {
            await this.pollPromise.catch(() => {});
        }
        const pending = [...this.entries.entries()].filter(([, entry]) => !entry.settling);
        if (pending.length === 0) {
            this.entries.clear();
            return;
        }

        const drain = Promise.all(
            pending.map(([orderId, entry]) =>
                this.cancelAndCapturePartialFill(orderId, entry, "MAKER_GTC_SHUTDOWN")
            )
        );
        let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
        try {
            await Promise.race([
                drain,
                new Promise<void>((resolve) => {
                    timeoutHandle = setTimeout(resolve, timeoutMs);
                }),
            ]);
        } finally {
            if (timeoutHandle !== undefined) clearTimeout(timeoutHandle);
            this.entries.clear();
        }
    }
}
