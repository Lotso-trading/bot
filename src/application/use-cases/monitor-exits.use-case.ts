import {
    type EffectiveTargetRules,
    type ExecutedTrade,
    type OpenPosition,
    type PositionCloseReason,
    type RiskConfig,
    resolveEffectiveTargetRules,
    type TargetTrader,
} from "@lotso-trading/shared";
import { mapWithConcurrency } from "../../common/async-pool.ts";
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

export interface MonitorExitsOptions {
    readonly concurrency?: number;
}

const DEFAULT_MONITOR_EXITS_CONCURRENCY = 8;

/**
 * Surveille périodiquement les positions ouvertes pour appliquer :
 * - mise à jour persistée du plus haut (`peakMarketPrice`) pour Trailing Stop survivant aux redémarrages
 * - Auto-Resolve hybride via CLOB (`bestBid >= hybridClobSellMinPrice`)
 * - sorties de protection (`TAKE_PROFIT`, `STOP_LOSS`, `TRAILING_STOP`, `MAX_HOLD`)
 * - déclenchement immédiat sur flux WebSocket via `handleOrderBookTick`
 */
export class MonitorExitsUseCase {
    private inFlightPromise: Promise<MonitorExitsResult> | null = null;
    private liveExecutor: IExecutorPort;
    private dryRunExecutor: IExecutorPort;
    private readonly concurrency: number;
    private openPositionsByToken = new Map<string, OpenPosition[]>();
    private lastConfig: RiskConfig | null = null;
    private lastTargetsByAddr = new Map<string, TargetTrader>();

    constructor(
        private readonly apiClient: IApiClientPort,
        liveExecutor: IExecutorPort,
        dryRunExecutor: IExecutorPort,
        private readonly notifier: INotifierPort,
        private readonly conditionLocks: KeyedLocks = new KeyedLocks(),
        options?: MonitorExitsOptions
    ) {
        this.liveExecutor = liveExecutor;
        this.dryRunExecutor = dryRunExecutor;
        this.concurrency = Math.max(
            1,
            Math.floor(options?.concurrency ?? DEFAULT_MONITOR_EXITS_CONCURRENCY)
        );
    }

    setExecutors(liveExecutor: IExecutorPort, dryRunExecutor?: IExecutorPort): void {
        this.liveExecutor = liveExecutor;
        this.dryRunExecutor = dryRunExecutor ?? liveExecutor;
    }

    getOpenPositionAssetIds(): string[] {
        return Array.from(this.openPositionsByToken.keys());
    }

    /**
     * Évalue un tick WebSocket de carnet en O(1) avec zéro appel API si aucun seuil n'est franchi.
     * Si une sortie est déclenchée, acquiert le verrou par `conditionId` et exécute la vente FAK.
     */
    async handleOrderBookTick(assetId: string, book: OrderBookSnapshot): Promise<number> {
        const positions = this.openPositionsByToken.get(assetId);
        if (!positions || positions.length === 0) {
            return 0;
        }

        const config = this.lastConfig;
        if (!config || (!config.isBotRunning && config.allowExitsWhilePaused === false)) {
            return 0;
        }

        const bestBid = book.bestBid ?? book.bids[0]?.price ?? null;
        if (bestBid === null || !Number.isFinite(bestBid) || bestBid <= 0) {
            return 0;
        }

        const nowMs = Date.now();
        const snapshot = positions.slice();
        let exitedCount = 0;

        for (const pos of snapshot) {
            const target = this.lastTargetsByAddr.get(pos.targetAddress.toLowerCase()) ?? null;
            const rules = resolveEffectiveTargetRules(config, target);
            const basePeak = Math.max(pos.avgEntryPrice, pos.peakMarketPrice ?? pos.avgEntryPrice);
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

            if (!exitReason) {
                if (nextPeak > basePeak) {
                    this.updateCachedPositionPeak(assetId, pos.id, nextPeak, nowMs);
                }
                continue;
            }

            const didExit = await this.conditionLocks.withLock(pos.conditionId, async () => {
                if (!this.hasOpenPosition(assetId, pos.id)) {
                    return false;
                }
                const currentConfig = this.lastConfig;
                if (
                    !currentConfig ||
                    (!currentConfig.isBotRunning && currentConfig.allowExitsWhilePaused === false)
                ) {
                    return false;
                }
                const currentTarget =
                    this.lastTargetsByAddr.get(pos.targetAddress.toLowerCase()) ?? null;
                const currentRules = resolveEffectiveTargetRules(currentConfig, currentTarget);
                const isDryRun =
                    typeof pos.isDryRun === "boolean"
                        ? pos.isDryRun
                        : currentRules.isSimulationMode;
                return await this.executePositionExit(
                    pos,
                    assetId,
                    bestBid,
                    book,
                    exitReason,
                    currentConfig,
                    currentTarget,
                    currentRules,
                    isDryRun
                );
            });

            if (didExit) {
                exitedCount++;
            }
        }

        return exitedCount;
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

    private hasOpenPosition(tokenId: string, positionId: string): boolean {
        const list = this.openPositionsByToken.get(tokenId);
        return Boolean(list?.some((p) => p.id === positionId));
    }

    private removeOpenPosition(tokenId: string, positionId: string): void {
        const list = this.openPositionsByToken.get(tokenId);
        if (!list) return;
        const next = list.filter((p) => p.id !== positionId);
        if (next.length === 0) {
            this.openPositionsByToken.delete(tokenId);
        } else {
            this.openPositionsByToken.set(tokenId, next);
        }
    }

    private updateCachedPositionPeak(
        tokenId: string,
        positionId: string,
        nextPeak: number,
        nowMs: number
    ): void {
        const list = this.openPositionsByToken.get(tokenId);
        if (!list) return;
        const idx = list.findIndex((p) => p.id === positionId);
        if (idx < 0) return;
        const current = list[idx];
        if (!current) return;
        const currentPeak = Math.max(
            current.avgEntryPrice,
            current.peakMarketPrice ?? current.avgEntryPrice
        );
        if (nextPeak <= currentPeak) return;
        const next = list.slice();
        next[idx] = {
            ...current,
            peakMarketPrice: nextPeak,
            peakMarketPriceAt: nowMs,
        };
        this.openPositionsByToken.set(tokenId, next);
    }

    private async executePositionExit(
        pos: OpenPosition,
        tokenId: string,
        bestBid: number,
        book: OrderBookSnapshot | null,
        exitReason: PositionCloseReason,
        config: RiskConfig,
        target: TargetTrader | null,
        rules: EffectiveTargetRules,
        isDryRun: boolean
    ): Promise<boolean> {
        const executor = isDryRun ? this.dryRunExecutor : this.liveExecutor;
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
                    ...(book?.tickSize !== undefined ? { tickSize: book.tickSize } : {}),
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
            this.removeOpenPosition(tokenId, pos.id);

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

    private async runCycle(): Promise<MonitorExitsResult> {
        const [config, targets] = await Promise.all([
            this.apiClient.getBotConfig(),
            this.apiClient.getActiveTargets(),
        ]);

        const targetByAddr = new Map<string, TargetTrader>();
        for (const t of targets) {
            targetByAddr.set(t.address.toLowerCase(), t);
        }
        this.lastConfig = config;
        this.lastTargetsByAddr = targetByAddr;

        if (!config.isBotRunning && config.allowExitsWhilePaused === false) {
            return {
                checkedCount: 0,
                exitedCount: 0,
                markPricesUpdatedCount: 0,
                skippedDueToPause: true,
            };
        }

        const openPositions = await this.fetchAllOpenPositionsAcrossModes(config);
        const nextByToken = new Map<string, OpenPosition[]>();
        for (const pos of openPositions) {
            const tokenId = pos.assetAddress || pos.conditionId;
            const list = nextByToken.get(tokenId);
            if (list) {
                list.push(pos);
            } else {
                nextByToken.set(tokenId, [pos]);
            }
        }
        this.openPositionsByToken = nextByToken;

        if (openPositions.length === 0) {
            return {
                checkedCount: 0,
                exitedCount: 0,
                markPricesUpdatedCount: 0,
                skippedDueToPause: false,
            };
        }

        const outcomes = await mapWithConcurrency(openPositions, this.concurrency, async (pos) => {
            return await this.conditionLocks.withLock(pos.conditionId, async () => {
                const tokenId = pos.assetAddress || pos.conditionId;
                if (!this.hasOpenPosition(tokenId, pos.id)) {
                    return {
                        checked: false,
                        exited: false,
                        markUpdate: null as MarkPriceUpdateItem | null,
                    };
                }

                const target = targetByAddr.get(pos.targetAddress.toLowerCase()) ?? null;
                const rules = resolveEffectiveTargetRules(config, target);
                const isDryRun =
                    typeof pos.isDryRun === "boolean" ? pos.isDryRun : rules.isSimulationMode;
                const executor = isDryRun ? this.dryRunExecutor : this.liveExecutor;

                const book = executor.getOrderBookSnapshot
                    ? await executor.getOrderBookSnapshot(tokenId)
                    : null;
                const bestBid =
                    book?.bestBid ??
                    book?.bids[0]?.price ??
                    (await executor.getCurrentBestPrice(tokenId, "SELL"));

                if (bestBid === null || !Number.isFinite(bestBid) || bestBid <= 0) {
                    return {
                        checked: true,
                        exited: false,
                        markUpdate: null as MarkPriceUpdateItem | null,
                    };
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
                    const exited = await this.executePositionExit(
                        pos,
                        tokenId,
                        bestBid,
                        book,
                        exitReason,
                        config,
                        target,
                        rules,
                        isDryRun
                    );
                    return {
                        checked: true,
                        exited,
                        markUpdate: null as MarkPriceUpdateItem | null,
                    };
                }

                if (nextPeak > basePeak) {
                    this.updateCachedPositionPeak(tokenId, pos.id, nextPeak, nowMs);
                }

                let markUpdate: MarkPriceUpdateItem | null = null;
                if (
                    Math.abs(bestBid - pos.currentMarketPrice) > 1e-6 ||
                    nextPeak > (pos.peakMarketPrice ?? 0) + 1e-6
                ) {
                    markUpdate = {
                        conditionId: pos.conditionId,
                        assetAddress: tokenId,
                        isDryRun,
                        currentMarketPrice: bestBid,
                        peakMarketPrice: nextPeak,
                        peakMarketPriceAt:
                            nextPeak > basePeak ? nowMs : (pos.peakMarketPriceAt ?? nowMs),
                    };
                }
                return { checked: true, exited: false, markUpdate };
            });
        });

        const markBatch: MarkPriceUpdateItem[] = [];
        let checkedCount = 0;
        let exitedCount = 0;
        for (const outcome of outcomes) {
            if (outcome.checked) checkedCount++;
            if (outcome.exited) exitedCount++;
            if (outcome.markUpdate) markBatch.push(outcome.markUpdate);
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
