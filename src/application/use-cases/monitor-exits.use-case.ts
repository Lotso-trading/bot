import {
    type EffectiveTargetRules,
    type ExecutedTrade,
    type OpenPosition,
    type PositionCloseReason,
    type RiskConfig,
    resolveEffectiveTargetRules,
    type TargetTrader,
} from "@lotso-trading/shared";
import { KeyedLocks } from "../../common/keyed-lock.ts";
import {
    computeBidDepthAtOrAbovePrice,
    MIN_POLYMARKET_ORDER_USDC,
    type OrderBookSnapshot,
} from "../../common/orderbook-slippage.ts";
import type { IApiClientPort, MarkPriceUpdateItem } from "../../domain/ports/api-client.port.ts";
import type { IExecutorPort } from "../../domain/ports/executor.port.ts";
import type { INotifierPort } from "../../domain/ports/notifier.port.ts";

export interface MonitorExitsResult {
    readonly checkedCount: number;
    readonly exitedCount: number;
    readonly markPricesUpdatedCount: number;
    readonly skippedDueToPause: boolean;
}

/**
 * Surveille périodiquement les positions ouvertes pour appliquer :
 * - mise à jour persistée du plus haut (`peakMarketPrice`) pour Trailing Stop survivant aux redémarrages
 * - Auto-Resolve hybride via CLOB (`bestBid >= hybridClobSellMinPrice`)
 * - sorties de protection (`TAKE_PROFIT`, `STOP_LOSS`, `TRAILING_STOP`, `MAX_HOLD`)
 */
export class MonitorExitsUseCase {
    private inFlightPromise: Promise<MonitorExitsResult> | null = null;
    private liveExecutor: IExecutorPort;
    private dryRunExecutor: IExecutorPort;

    constructor(
        private readonly apiClient: IApiClientPort,
        liveExecutor: IExecutorPort,
        dryRunExecutor: IExecutorPort,
        private readonly notifier: INotifierPort,
        private readonly conditionLocks: KeyedLocks = new KeyedLocks()
    ) {
        this.liveExecutor = liveExecutor;
        this.dryRunExecutor = dryRunExecutor;
    }

    setExecutors(liveExecutor: IExecutorPort, dryRunExecutor?: IExecutorPort): void {
        this.liveExecutor = liveExecutor;
        this.dryRunExecutor = dryRunExecutor ?? liveExecutor;
    }

    async execute(): Promise<MonitorExitsResult> {
        if (this.inFlightPromise) {
            return await this.inFlightPromise;
        }
        const task = this.runCycle().finally(() => {
            this.inFlightPromise = null;
        });
        this.inFlightPromise = task;
        return await task;
    }

    private async fetchAllOpenPositionsAcrossModes(config: RiskConfig): Promise<OpenPosition[]> {
        const requests = [this.apiClient.getAllOpenPositions(true)];
        if (!config.dryRun) {
            requests.push(this.apiClient.getAllOpenPositions(false));
        }
        const batches = await Promise.all(requests);
        const byId = new Map<string, OpenPosition>();
        for (const list of batches) {
            for (const pos of list) {
                if (pos.status !== "CLOSED" && pos.totalShares > 0) {
                    byId.set(pos.id, pos);
                }
            }
        }
        return Array.from(byId.values());
    }

    private evaluateExitTrigger(
        pos: OpenPosition,
        bestBid: number,
        book: OrderBookSnapshot | null,
        nextPeak: number,
        config: RiskConfig,
        rules: EffectiveTargetRules,
        nowMs: number
    ): PositionCloseReason | null {
        const hybridEnabled = config.hybridClobSellEnabled !== false;
        const hybridMinPrice = config.hybridClobSellMinPrice ?? 0.99;

        if (hybridEnabled && bestBid >= hybridMinPrice - 1e-9) {
            const minFillShares = pos.totalShares * 0.95;
            if (book && book.bids.length > 0) {
                const depth = computeBidDepthAtOrAbovePrice(book, hybridMinPrice);
                if (
                    depth.fillableShares + 1e-9 >= minFillShares &&
                    depth.fillableUsdc + 1e-9 >= MIN_POLYMARKET_ORDER_USDC
                ) {
                    return "RESOLVED_WIN";
                }
            } else if (pos.totalShares * bestBid >= MIN_POLYMARKET_ORDER_USDC) {
                return "RESOLVED_WIN";
            }
        }

        const pnlPercent =
            pos.avgEntryPrice > 0 ? ((bestBid - pos.avgEntryPrice) / pos.avgEntryPrice) * 100 : 0;

        if (rules.takeProfitPercent > 0 && pnlPercent >= rules.takeProfitPercent - 1e-9) {
            return "TAKE_PROFIT";
        }
        if (rules.stopLossPercent > 0 && pnlPercent <= -rules.stopLossPercent + 1e-9) {
            return "STOP_LOSS";
        }
        if (rules.trailingStopPercent > 0 && nextPeak > 0) {
            const drawdownFromPeakPct = ((nextPeak - bestBid) / nextPeak) * 100;
            if (drawdownFromPeakPct >= rules.trailingStopPercent - 1e-9) {
                return "TRAILING_STOP";
            }
        }
        if (rules.maxHoldHours > 0) {
            const heldHours = (nowMs - pos.openedAt) / 3_600_000;
            if (heldHours >= rules.maxHoldHours) {
                return "MAX_HOLD";
            }
        }
        return null;
    }

    private async runCycle(): Promise<MonitorExitsResult> {
        const [config, targets] = await Promise.all([
            this.apiClient.getBotConfig(),
            this.apiClient.getActiveTargets(),
        ]);

        if (!config.isBotRunning && config.allowExitsWhilePaused === false) {
            return {
                checkedCount: 0,
                exitedCount: 0,
                markPricesUpdatedCount: 0,
                skippedDueToPause: true,
            };
        }

        const openPositions = await this.fetchAllOpenPositionsAcrossModes(config);
        if (openPositions.length === 0) {
            return {
                checkedCount: 0,
                exitedCount: 0,
                markPricesUpdatedCount: 0,
                skippedDueToPause: false,
            };
        }

        const targetByAddr = new Map<string, TargetTrader>();
        for (const t of targets) {
            targetByAddr.set(t.address.toLowerCase(), t);
        }

        const markBatch: MarkPriceUpdateItem[] = [];
        let checkedCount = 0;
        let exitedCount = 0;

        for (const pos of openPositions) {
            const didExit = await this.conditionLocks.withLock(pos.conditionId, async () => {
                checkedCount++;
                const target = targetByAddr.get(pos.targetAddress.toLowerCase()) ?? null;
                const rules = resolveEffectiveTargetRules(config, target);
                const isDryRun =
                    typeof pos.isDryRun === "boolean" ? pos.isDryRun : rules.isSimulationMode;
                const executor = isDryRun ? this.dryRunExecutor : this.liveExecutor;
                const tokenId = pos.assetAddress || pos.conditionId;

                const book = executor.getOrderBookSnapshot
                    ? await executor.getOrderBookSnapshot(tokenId)
                    : null;
                const bestBid =
                    book?.bestBid ??
                    book?.bids[0]?.price ??
                    (await executor.getCurrentBestPrice(tokenId, "SELL"));

                if (bestBid === null || !Number.isFinite(bestBid) || bestBid <= 0) {
                    return false;
                }

                const nowMs = Date.now();
                const basePeak = Math.max(
                    pos.avgEntryPrice,
                    pos.peakMarketPrice ?? pos.avgEntryPrice
                );
                const nextPeak = Math.max(basePeak, bestBid);

                const exitReason = this.evaluateExitTrigger(
                    pos,
                    bestBid,
                    book,
                    nextPeak,
                    config,
                    rules,
                    nowMs
                );

                if (exitReason) {
                    try {
                        const isHybridWin = exitReason === "RESOLVED_WIN";
                        const minHybridPrice = config.hybridClobSellMinPrice ?? 0.99;
                        const executedRaw = await executor.executeSell(
                            pos,
                            pos.totalShares,
                            bestBid,
                            pos.targetAddress,
                            {
                                // Toutes les sorties s'exécutent en FAK immédiat (jamais GTC)
                                orderType: "FAK",
                                exitReason,
                                targetPrice: isHybridWin ? minHybridPrice : bestBid,
                                maxSlippagePercent: isHybridWin ? 0 : rules.maxSlippagePercent,
                                ...(book?.tickSize !== undefined
                                    ? { tickSize: book.tickSize }
                                    : {}),
                                ...(book ? { orderBookSnapshot: book } : {}),
                            }
                        );
                        const executed: ExecutedTrade = {
                            ...executedRaw,
                            exitReason,
                            orderExecutionType: "FAK",
                            isDryRun,
                        };
                        await this.apiClient.recordTrade(executed);

                        if (
                            target &&
                            rules.notifications.discordEnabled &&
                            rules.notifications.notifyOnSell
                        ) {
                            void this.notifier
                                .sendSellAlert(
                                    executed,
                                    target,
                                    pos,
                                    rules.notifications.discordWebhookUrl ?? undefined
                                )
                                .catch(() => {});
                        }
                        return true;
                    } catch (err: unknown) {
                        console.warn(
                            `[MonitorExits] Échec sortie ${exitReason} sur ${pos.conditionId}:`,
                            err instanceof Error ? err.message : String(err)
                        );
                        return false;
                    }
                }

                if (
                    Math.abs(bestBid - pos.currentMarketPrice) > 1e-6 ||
                    nextPeak > (pos.peakMarketPrice ?? 0) + 1e-6
                ) {
                    markBatch.push({
                        conditionId: pos.conditionId,
                        assetAddress: tokenId,
                        isDryRun,
                        currentMarketPrice: bestBid,
                        peakMarketPrice: nextPeak,
                        peakMarketPriceAt:
                            nextPeak > basePeak ? nowMs : (pos.peakMarketPriceAt ?? nowMs),
                    });
                }
                return false;
            });

            if (didExit) {
                exitedCount++;
            }
        }

        let markPricesUpdatedCount = 0;
        if (markBatch.length > 0 && this.apiClient.updatePositionMarkPrices) {
            const res = await this.apiClient
                .updatePositionMarkPrices(markBatch)
                .catch(() => ({ updatedCount: 0 }));
            markPricesUpdatedCount = res.updatedCount;
        }

        return {
            checkedCount,
            exitedCount,
            markPricesUpdatedCount,
            skippedDueToPause: false,
        };
    }
}
