import {
    classifyRejectionCategory,
    computeBotBudgetBreakdown,
    DEFAULT_RISK_CONFIG,
    type DetectedTrade,
    type ExecutedTrade,
    estimateIntendedOrderUsdc,
    type OpenPosition,
    type RejectionCategory,
    type RiskConfig,
    resolveEffectiveTargetRules,
    simulateOrderDecision,
    type TargetNotificationConfig,
    type TargetTrader,
    type WhaleTradeBotAction,
    type WhaleTradeRecord,
} from "@lotso-trading/shared";
import {
    MarketHorizonResolver,
    type RiskConfigWithHorizon,
    resolveEffectiveMaxResolutionDays,
    type TargetWithHorizon,
} from "../../common/market-horizon.ts";
import { type MarketOptionFields, pickMarketOptionFields } from "../../common/market-options.ts";
import {
    evaluateOrderBookSpread,
    floorPriceToTick,
    MIN_POLYMARKET_ORDER_USDC,
    type OrderBookSnapshot,
    walkOrderBookForBuy,
    walkOrderBookForSell,
} from "../../common/orderbook-slippage.ts";
import {
    type RiskConfigWithSlippageGuard,
    resolveBotRejectionCategory,
    resolveEffectiveMaxNegativeSlippagePercent,
    type TargetWithSlippageGuard,
} from "../../common/slippage-guard.ts";
import type { IApiClientPort } from "../../domain/ports/api-client.port.ts";
import type { IExecutorPort } from "../../domain/ports/executor.port.ts";
import type { INotifierPort } from "../../domain/ports/notifier.port.ts";
import { EvaluateTradeUseCase } from "./evaluate-trade.use-case.ts";
import { HandleExitUseCase } from "./handle-exit.use-case.ts";

interface MetricsSnapshot {
    realizedPnlUsdc: number;
    dailyRealizedPnlUsdc?: number;
    peakRealizedPnlUsdc?: number;
    availableCashUsdc?: number;
    initialCapitalUsdc?: number;
    totalSettledPayoutUsdc?: number;
}

export class ReplicateTradeUseCase {
    private readonly evaluateTrade = new EvaluateTradeUseCase();
    private readonly handleExit = new HandleExitUseCase();
    private readonly lastBuyTimestampByTargetCondition: Map<string, number> = new Map();
    private readonly lastRejectionPersistedAt: Map<string, number> = new Map();
    private readonly inFlightBuyByCondition: Map<string, Promise<unknown>> = new Map();
    private readonly rejectionThrottleMs = 5 * 60 * 1000;
    private readonly throttledRejectionPrefixes = [
        "SOLDE_INSUFFISANT",
        "COOLDOWN_ANTI_RAFALE",
        "TAILLE_SOUS_MINIMUM",
        "EXPOSITION_MAX_BALEINE_ATTEINTE",
        "EXPOSITION_MAX_MARCHE_ATTEINTE",
        "HORIZON_TROP_LOINTAIN",
        "SPREAD_EXCESSIF",
        "LIQUIDITE_INSUFFISANTE_SOUS_SLIPPAGE",
    ];
    private maxObservedCooldownMs = 0;
    private lastKnownEffectiveBalanceLive: number | undefined;
    private lastKnownEffectiveBalanceDryRun: number | undefined;
    // ponytail: in-process promise chain lock for BUY; sufficient for single-process bot
    private buyQueue: Promise<unknown> = Promise.resolve();
    private liveExecutor: IExecutorPort;
    private dryRunExecutor: IExecutorPort;
    private readonly horizonResolver: MarketHorizonResolver;

    constructor(
        private readonly apiClient: IApiClientPort,
        liveExecutor: IExecutorPort,
        private readonly notifier: INotifierPort,
        dryRunExecutor?: IExecutorPort,
        options?: {
            clobApiUrl?: string;
            gammaApiUrl?: string;
            horizonResolver?: MarketHorizonResolver;
        }
    ) {
        this.liveExecutor = liveExecutor;
        this.dryRunExecutor = dryRunExecutor ?? liveExecutor;
        this.horizonResolver =
            options?.horizonResolver ??
            new MarketHorizonResolver(options?.clobApiUrl, options?.gammaApiUrl);
    }

    setClobApiUrl(clobApiUrl: string): void {
        this.horizonResolver.setClobApiUrl(clobApiUrl);
    }

    setExecutors(liveExecutor: IExecutorPort, dryRunExecutor?: IExecutorPort): void {
        this.liveExecutor = liveExecutor;
        this.dryRunExecutor = dryRunExecutor ?? liveExecutor;
    }

    private getExecutorForTarget(isTargetDryRun: boolean): IExecutorPort {
        return isTargetDryRun ? this.dryRunExecutor : this.liveExecutor;
    }

    private getCooldownKey(targetAddress: string, conditionId: string): string {
        return `${targetAddress.toLowerCase()}:${conditionId}`;
    }

    private serializeBuy<T>(conditionId: string, task: () => Promise<T>): Promise<T> {
        const run = this.buyQueue.then(task, task);
        const settled = run.catch(() => {});
        this.buyQueue = settled;
        this.inFlightBuyByCondition.set(conditionId, settled);
        settled.finally(() => {
            if (this.inFlightBuyByCondition.get(conditionId) === settled) {
                this.inFlightBuyByCondition.delete(conditionId);
            }
        });
        return run;
    }

    private dispatchNotification(task: () => Promise<void>): void {
        Promise.resolve()
            .then(task)
            .catch((err: unknown) => {
                console.warn("[ReplicateTrade] Échec notification asynchrone:", err);
            });
    }

    private pruneBuyTimestamps(now: number, maxAgeMs: number): void {
        if (this.lastBuyTimestampByTargetCondition.size <= 1000) return;
        for (const [key, ts] of this.lastBuyTimestampByTargetCondition.entries()) {
            if (now - ts > maxAgeMs) {
                this.lastBuyTimestampByTargetCondition.delete(key);
            }
        }
    }

    async execute(trade: DetectedTrade, target: TargetTrader): Promise<ExecutedTrade | null> {
        // --- BRANCHE ACHAT (BUY) ---
        if (trade.side === "BUY") {
            return await this.serializeBuy(trade.conditionId, () =>
                this.executeBuyOrder(trade, target)
            );
        }

        // Si un BUY sur le même marché est en cours dans buyQueue, attendre sa persistance avant la vente
        const pendingSameConditionBuy = this.inFlightBuyByCondition.get(trade.conditionId);
        if (pendingSameConditionBuy) {
            await pendingSameConditionBuy;
        }

        const config = await this.apiClient.getBotConfig();
        const effectiveRules = resolveEffectiveTargetRules(config, target);
        const isTargetDryRun = effectiveRules.isSimulationMode;

        if (!config.isBotRunning) {
            console.log(`[ReplicateTrade] Bot en pause, trade ignoré pour ${target.alias}`);
            await this.recordWhaleSignal(trade, target, {
                isDryRun: isTargetDryRun,
                botAction: "PAUSED",
                rejectionReason:
                    "BOT_EN_PAUSE (La copie automatique est actuellement mise en pause)",
                rejectionCategory: "COOLDOWN_PRICE",
            });
            return null;
        }

        // --- BRANCHE VENTE (SELL) ---
        if (trade.side === "SELL") {
            if (!effectiveRules.copySellOrders) {
                console.log(
                    `[ReplicateTrade] Copie des ventes désactivée pour ${target.alias}, trade ignoré`
                );
                await this.recordWhaleSignal(trade, target, {
                    isDryRun: isTargetDryRun,
                    botAction: "SKIPPED_SELL",
                    rejectionReason: "COPIE_VENTES_DESACTIVEE",
                });
                return null;
            }

            const position = await this.apiClient.getOpenPosition(
                trade.conditionId,
                isTargetDryRun
            );
            const exitDecision = this.handleExit.decide(trade, position, config, target);

            if (!exitDecision.shouldExit) {
                console.log(
                    `[ReplicateTrade] Vente ignorée pour ${target.alias} : ${exitDecision.reason}`
                );
                await this.recordWhaleSignal(trade, target, {
                    isDryRun: isTargetDryRun,
                    botAction: "SKIPPED_SELL",
                    rejectionReason: exitDecision.reason,
                });
                return null;
            }

            const targetExecutor = this.getExecutorForTarget(isTargetDryRun);
            const sellPriceTokenId = exitDecision.position.assetAddress || trade.conditionId;
            const sellOrderBook: OrderBookSnapshot | null = targetExecutor.getOrderBookSnapshot
                ? await targetExecutor.getOrderBookSnapshot(sellPriceTokenId)
                : null;
            const bestBidFromBook = sellOrderBook?.bids[0]?.price ?? null;
            const currentPrice =
                bestBidFromBook ??
                (await targetExecutor.getCurrentBestPrice(sellPriceTokenId, "SELL")) ??
                trade.price;

            if (sellOrderBook && sellOrderBook.bids.length > 0) {
                const minSellPrice = currentPrice * (1 - effectiveRules.maxSlippagePercent / 100);
                const sellWalk = walkOrderBookForSell(
                    sellOrderBook,
                    exitDecision.sharesToSell,
                    minSellPrice
                );
                if (sellWalk.isPartial) {
                    console.warn(
                        `[ReplicateTrade] Carnet fin sur VENTE ${target.alias} : ${sellWalk.fillableShares.toFixed(2)} / ${exitDecision.sharesToSell.toFixed(2)} parts disponibles au-dessus de ${minSellPrice.toFixed(4)} (FAK partiel)`
                    );
                }
            }

            console.log(
                `[ReplicateTrade] Exécution VENTE pour ${target.alias} (${exitDecision.sharesToSell} parts vendues)`
            );

            const executedRaw = await targetExecutor.executeSell(
                exitDecision.position,
                exitDecision.sharesToSell,
                currentPrice,
                target.address,
                {
                    maxSlippagePercent: effectiveRules.maxSlippagePercent,
                    targetPrice: currentPrice,
                    // FAK (Fill-And-Kill) : préférable à FOK en copy-trading pour sortir immédiatement sur carnet fin sans tout annuler.
                    orderType: "FAK",
                    ...(sellOrderBook?.tickSize !== undefined
                        ? { tickSize: sellOrderBook.tickSize }
                        : {}),
                    ...(sellOrderBook ? { orderBookSnapshot: sellOrderBook } : {}),
                }
            );
            const executed: ExecutedTrade = {
                ...executedRaw,
                isDryRun: isTargetDryRun,
                whaleShares: executedRaw.whaleShares ?? trade.sizeShares,
                whaleSizeUsdc: executedRaw.whaleSizeUsdc ?? trade.sizeUsdc,
            };

            await Promise.all([
                this.apiClient.recordTrade(executed),
                this.recordWhaleSignal(trade, target, {
                    isDryRun: executed.isDryRun,
                    botAction: "REPLICATED",
                    botTradeId: executed.id,
                    botCostUsdc: executed.costUsdc,
                    botShares: executed.shares,
                    botExecutedPrice: executed.executedPrice,
                }),
            ]);
            if (
                effectiveRules.notifications.discordEnabled &&
                effectiveRules.notifications.notifyOnSell
            ) {
                this.dispatchNotification(() =>
                    this.notifier.sendSellAlert(
                        executed,
                        target,
                        exitDecision.position,
                        effectiveRules.notifications.discordWebhookUrl ?? undefined
                    )
                );
            }
            return executed;
        }

        return null;
    }

    private async executeBuyOrder(
        trade: DetectedTrade,
        target: TargetTrader
    ): Promise<ExecutedTrade | null> {
        const config = await this.apiClient.getBotConfig();
        const rules = resolveEffectiveTargetRules(config, target);
        const isTargetDryRun = rules.isSimulationMode;
        const targetExecutor = this.getExecutorForTarget(isTargetDryRun);

        if (!config.isBotRunning) {
            console.log(`[ReplicateTrade] Bot en pause, trade ignoré pour ${target.alias}`);
            const pausedEstimate = estimateIntendedOrderUsdc({
                config,
                target,
                effectiveBalanceUsdc: config.simulatedBalanceUsdc ?? 0,
                referenceCapitalUsdc:
                    config.maxAllocatedCapitalUsdc && config.maxAllocatedCapitalUsdc > 0
                        ? config.maxAllocatedCapitalUsdc
                        : config.simulatedBalanceUsdc,
                whaleTradeUsdc: trade.sizeUsdc,
                intendedPrice: trade.price,
            });
            await this.recordWhaleSignal(trade, target, {
                isDryRun: isTargetDryRun,
                botAction: "PAUSED",
                rejectionReason:
                    "BOT_EN_PAUSE (La copie automatique est actuellement mise en pause)",
                rejectionCategory: "COOLDOWN_PRICE",
                intendedOrderUsdc: pausedEstimate.intendedOrderUsdc,
                intendedShares: pausedEstimate.intendedShares,
                intendedPrice: trade.price,
            });
            return null;
        }

        // Validation locale sans I/O (conditionId, parlays, bornes de cote) avant d'interroger API/CLOB
        const preCheck = this.evaluateTrade.preValidate(trade, config, target);
        if (!preCheck.isValid) {
            const cachedBalance = isTargetDryRun
                ? this.lastKnownEffectiveBalanceDryRun
                : this.lastKnownEffectiveBalanceLive;
            const earlyBalance = cachedBalance ?? config.simulatedBalanceUsdc ?? 0;
            const earlyIntended = {
                ...estimateIntendedOrderUsdc({
                    config,
                    target,
                    effectiveBalanceUsdc: earlyBalance,
                    referenceCapitalUsdc:
                        config.maxAllocatedCapitalUsdc && config.maxAllocatedCapitalUsdc > 0
                            ? config.maxAllocatedCapitalUsdc
                            : config.simulatedBalanceUsdc,
                    whaleTradeUsdc: trade.sizeUsdc,
                    intendedPrice: trade.price,
                }),
                intendedPrice: trade.price,
            };
            await this.handleRejection(
                trade,
                target,
                preCheck.reason,
                isTargetDryRun,
                earlyIntended,
                rules.notifications
            );
            return null;
        }

        const [allPositions, rawWalletBalance, metrics] = await Promise.all([
            this.apiClient.getAllOpenPositions(isTargetDryRun),
            targetExecutor.getAvailableBalanceUsdc(),
            this.apiClient.getMetrics?.(isTargetDryRun) ?? Promise.resolve(null),
        ]);

        const minReserve = config.minCashReserveUsdc ?? 5.0;
        const {
            effectiveBalance,
            isAllocatedLimitHit,
            maxBotBudget,
            botRemainingCash,
            sanctuarizedProfit,
        } = this.computeEffectiveBalanceFromMetrics(
            rawWalletBalance,
            config,
            allPositions,
            metrics,
            isTargetDryRun
        );
        if (isTargetDryRun) {
            this.lastKnownEffectiveBalanceDryRun = effectiveBalance;
        } else {
            this.lastKnownEffectiveBalanceLive = effectiveBalance;
        }

        const buildIntendedSnapshot = (intendedPrice = trade.price) => ({
            ...estimateIntendedOrderUsdc({
                config,
                target,
                effectiveBalanceUsdc: effectiveBalance,
                referenceCapitalUsdc: maxBotBudget > 0 ? maxBotBudget : metrics?.initialCapitalUsdc,
                whaleTradeUsdc: trade.sizeUsdc,
                intendedPrice,
            }),
            intendedPrice,
        });

        if (effectiveBalance <= minReserve) {
            const isSanctuarizedBudgetHit = isAllocatedLimitHit && botRemainingCash <= minReserve;
            const reason = isSanctuarizedBudgetHit
                ? `SOLDE_INSUFFISANT : Capital alloué au bot atteint (Utilisable: ${botRemainingCash.toFixed(2)} USDC <= Réserve: ${minReserve.toFixed(2)} USDC, Protégé: ${sanctuarizedProfit.toFixed(2)} USDC, Plafond max: ${maxBotBudget.toFixed(2)} USDC)`
                : `SOLDE_INSUFFISANT : Portefeuille vide (Cash disponible: ${effectiveBalance.toFixed(2)} USDC <= Réserve min: ${minReserve.toFixed(2)} USDC)`;
            await this.handleRejection(
                trade,
                target,
                reason,
                isTargetDryRun,
                buildIntendedSnapshot(),
                rules.notifications
            );
            return null;
        }

        const cooldownKey = this.getCooldownKey(target.address, trade.conditionId);
        const lastBuyTime = this.lastBuyTimestampByTargetCondition.get(cooldownKey) ?? 0;
        const secondsSinceLastMarketBuy =
            lastBuyTime > 0 ? (Date.now() - lastBuyTime) / 1000 : null;

        const existingMarketPositions = allPositions.filter(
            (p) => p.conditionId === trade.conditionId && p.totalShares > 0
        );
        const currentMarketExposure = existingMarketPositions.reduce(
            (sum, p) => sum + (p.totalInvestedUsdc || 0),
            0
        );
        const currentWhaleExposure = allPositions
            .filter((p) => p.targetAddress.toLowerCase() === target.address.toLowerCase())
            .reduce((sum, p) => sum + (p.totalInvestedUsdc || 0), 0);

        const simulation = simulateOrderDecision({
            config,
            target,
            effectiveBalanceUsdc: effectiveBalance,
            whaleTradeUsdc: trade.sizeUsdc,
            marketPrice: trade.price,
            currentMarketExposureUsdc: currentMarketExposure,
            currentTargetExposureUsdc: currentWhaleExposure,
            openPositionsCount: allPositions.filter((p) => p.totalShares > 0).length,
            hasExistingPositionOnMarket: existingMarketPositions.length > 0,
            dailyRealizedPnlUsdc: metrics?.dailyRealizedPnlUsdc ?? 0,
            secondsSinceLastMarketBuy,
        });

        if (!simulation.accepted) {
            const reason = simulation.rejectionReason ?? "ORDRE_REJETE";
            await this.handleRejection(
                trade,
                target,
                reason,
                isTargetDryRun,
                buildIntendedSnapshot(),
                rules.notifications
            );
            return null;
        }

        const maxResolutionDays = resolveEffectiveMaxResolutionDays(
            config as RiskConfigWithHorizon,
            target as TargetWithHorizon
        );
        const priceTokenId = trade.assetAddress || trade.conditionId;
        // 1. Résoudre l'anti-doublon et l'échéance AVANT de lire le carnet afin d'éviter un prix périmé
        const [alreadyExecuted, resolvedEndDate] = await Promise.all([
            !isTargetDryRun && this.apiClient.hasExecutedTrade
                ? this.apiClient.hasExecutedTrade(trade.id, trade.transactionHash)
                : Promise.resolve(false),
            !trade.endDate && maxResolutionDays > 0
                ? this.horizonResolver.resolveEndDate(trade.conditionId)
                : Promise.resolve(trade.endDate),
        ]);
        const effectiveTrade: DetectedTrade =
            !trade.endDate && resolvedEndDate ? { ...trade, endDate: resolvedEndDate } : trade;

        if (alreadyExecuted) {
            console.log(
                `[ReplicateTrade] Anti-doublon DB : trade ${trade.id} déjà exécuté, achat ignoré pour ${target.alias}.`
            );
            return null;
        }

        // 2. Lecture fraîche du carnet complet (/book) pour VWAP/spread/liquidité ; fallback /price
        const orderBookSnapshot: OrderBookSnapshot | null = targetExecutor.getOrderBookSnapshot
            ? await targetExecutor.getOrderBookSnapshot(priceTokenId)
            : null;
        const currentPrice =
            orderBookSnapshot?.asks[0]?.price ??
            (await targetExecutor.getCurrentBestPrice(priceTokenId, "BUY"));
        const evaluation = this.evaluateTrade.evaluate(
            effectiveTrade,
            currentPrice,
            config,
            target
        );

        if (!evaluation.isValid) {
            await this.handleRejection(
                effectiveTrade,
                target,
                evaluation.reason,
                isTargetDryRun,
                buildIntendedSnapshot(currentPrice ?? trade.price),
                rules.notifications
            );
            return null;
        }

        const allocatedSizeUsdc = simulation.finalOrderUsdc;
        let effectiveOrderUsdc = allocatedSizeUsdc;

        // 3. Garde-fous carnet anti-slippage : spread excessif, liquidité disponible sous maxPrice & sizing FAK
        if (orderBookSnapshot && orderBookSnapshot.asks.length > 0) {
            const bestAsk = orderBookSnapshot.asks[0]?.price ?? null;
            const bestBid = orderBookSnapshot.bids[0]?.price ?? null;
            const spreadCheck = evaluateOrderBookSpread(bestAsk, bestBid);
            if (!spreadCheck.isValid) {
                await this.handleRejection(
                    effectiveTrade,
                    target,
                    spreadCheck.reason,
                    isTargetDryRun,
                    buildIntendedSnapshot(bestAsk ?? trade.price),
                    rules.notifications
                );
                return null;
            }

            const maxAllowedPrice = floorPriceToTick(
                effectiveTrade.price * (1 + rules.maxSlippagePercent / 100),
                orderBookSnapshot.tickSize
            );
            const depthWalk = walkOrderBookForBuy(
                orderBookSnapshot,
                allocatedSizeUsdc,
                maxAllowedPrice
            );
            if (depthWalk.fillableUsdc < MIN_POLYMARKET_ORDER_USDC) {
                await this.handleRejection(
                    effectiveTrade,
                    target,
                    `LIQUIDITE_INSUFFISANTE_SOUS_SLIPPAGE (Disponible: ${depthWalk.fillableUsdc.toFixed(2)} USDC < Min: ${MIN_POLYMARKET_ORDER_USDC.toFixed(2)} USDC sous maxPrice=${maxAllowedPrice.toFixed(4)})`,
                    isTargetDryRun,
                    buildIntendedSnapshot(bestAsk ?? trade.price),
                    rules.notifications
                );
                return null;
            }
            if (depthWalk.fillableUsdc < allocatedSizeUsdc) {
                effectiveOrderUsdc = Math.floor(depthWalk.fillableUsdc * 100) / 100;
                console.log(
                    `[ReplicateTrade] Carnet fin sur ACHAT ${target.alias} : taille adaptée ${allocatedSizeUsdc.toFixed(2)} -> ${effectiveOrderUsdc.toFixed(2)} USDC (VWAP=${depthWalk.vwapPrice?.toFixed(4) ?? "—"}, maxPrice=${maxAllowedPrice.toFixed(4)})`
                );
            }
        }

        console.log(
            `[ReplicateTrade] Exécution ACHAT pour ${target.alias} sur ${effectiveTrade.marketQuestion} (${effectiveOrderUsdc.toFixed(2)} USDC)`
        );

        const maxNegativeSlippagePercent = resolveEffectiveMaxNegativeSlippagePercent(
            config as RiskConfigWithSlippageGuard,
            target as TargetWithSlippageGuard
        );
        let executedRaw: ExecutedTrade;
        try {
            executedRaw = await targetExecutor.executeBuy(effectiveTrade, effectiveOrderUsdc, {
                maxSlippagePercent: rules.maxSlippagePercent,
                maxNegativeSlippagePercent,
                targetPrice: effectiveTrade.price,
                // FAK (Fill-And-Kill) : remplit ce qui est dispo sous maxPrice et annule le reste immédiatement.
                orderType: "FAK",
                ...(currentPrice !== null ? { currentMarketPrice: currentPrice } : {}),
                ...(orderBookSnapshot?.tickSize !== undefined
                    ? { tickSize: orderBookSnapshot.tickSize }
                    : {}),
                ...(orderBookSnapshot ? { orderBookSnapshot } : {}),
            });
        } catch (err: unknown) {
            const msg = err instanceof Error ? err.message : String(err);
            if (msg.startsWith("CLOB_REJECTION")) {
                await this.handleRejection(
                    effectiveTrade,
                    target,
                    msg,
                    isTargetDryRun,
                    buildIntendedSnapshot(currentPrice ?? effectiveTrade.price),
                    rules.notifications
                );
                return null;
            }
            throw err;
        }
        const executed: ExecutedTrade = {
            ...executedRaw,
            isDryRun: isTargetDryRun,
            whaleShares: executedRaw.whaleShares ?? effectiveTrade.sizeShares,
            whaleSizeUsdc: executedRaw.whaleSizeUsdc ?? effectiveTrade.sizeUsdc,
        };
        const now = Date.now();
        const cooldownMs = rules.buyCooldownSeconds * 1000;
        this.maxObservedCooldownMs = Math.max(this.maxObservedCooldownMs, cooldownMs);
        this.lastBuyTimestampByTargetCondition.set(cooldownKey, now);
        this.pruneBuyTimestamps(
            now,
            Math.max(this.rejectionThrottleMs, this.maxObservedCooldownMs)
        );
        await Promise.all([
            this.apiClient.recordTrade(executed),
            this.recordWhaleSignal(effectiveTrade, target, {
                isDryRun: executed.isDryRun,
                botAction: "REPLICATED",
                botTradeId: executed.id,
                botCostUsdc: executed.costUsdc,
                botShares: executed.shares,
                botExecutedPrice: executed.executedPrice,
            }),
        ]);
        if (rules.notifications.discordEnabled && rules.notifications.notifyOnBuy) {
            this.dispatchNotification(() =>
                this.notifier.sendBuyAlert(
                    executed,
                    target,
                    rules.notifications.discordWebhookUrl ?? undefined
                )
            );
        }
        return executed;
    }

    private computeEffectiveBalanceFromMetrics(
        rawWalletBalance: number,
        config: RiskConfig,
        allPositions: OpenPosition[],
        metrics: MetricsSnapshot | null,
        isTargetDryRun = Boolean(config.dryRun)
    ): {
        effectiveBalance: number;
        isAllocatedLimitHit: boolean;
        maxBotBudget: number;
        botRemainingCash: number;
        sanctuarizedProfit: number;
    } {
        const totalInvested = allPositions.reduce((sum, p) => sum + (p.totalInvestedUsdc || 0), 0);
        const fallbackCapital = isTargetDryRun
            ? (config.simulatedBalanceUsdc ?? 0)
            : Math.max(0, rawWalletBalance) + totalInvested;
        const walletInitialCapital = metrics?.initialCapitalUsdc ?? fallbackCapital;
        const realizedPnl = metrics?.realizedPnlUsdc ?? 0;
        const peakRealizedPnl = Math.max(
            0,
            realizedPnl,
            metrics?.peakRealizedPnlUsdc ?? realizedPnl
        );

        const breakdown = computeBotBudgetBreakdown({
            dryRun: isTargetDryRun,
            initialCapitalUsdc: walletInitialCapital,
            maxAllocatedCapitalUsdc: config.maxAllocatedCapitalUsdc ?? 0,
            profitReinvestmentPercent: config.profitReinvestmentPercent ?? 50.0,
            realizedPnlUsdc: realizedPnl,
            peakRealizedPnlUsdc: peakRealizedPnl,
            totalInvestedUsdc: totalInvested,
            availableCashUsdc: rawWalletBalance,
        });

        const safeRaw = Math.max(0, rawWalletBalance);
        return {
            effectiveBalance: breakdown.botUsableCashUsdc,
            isAllocatedLimitHit: breakdown.botUsableCashUsdc < safeRaw,
            maxBotBudget: breakdown.maxBotBudgetUsdc,
            botRemainingCash: breakdown.botUsableCashUsdc,
            sanctuarizedProfit: breakdown.sanctuarizedProfitUsdc,
        };
    }

    async calculateEffectiveBalance(
        rawWalletBalance: number,
        config: RiskConfig,
        allPositions: OpenPosition[],
        isTargetDryRun = Boolean(config.dryRun)
    ): Promise<{
        effectiveBalance: number;
        isAllocatedLimitHit: boolean;
        maxBotBudget: number;
        botRemainingCash: number;
        sanctuarizedProfit: number;
    }> {
        const metrics = (await this.apiClient.getMetrics?.(isTargetDryRun)) ?? null;
        return this.computeEffectiveBalanceFromMetrics(
            rawWalletBalance,
            config,
            allPositions,
            metrics,
            isTargetDryRun
        );
    }

    private async recordWhaleSignal(
        trade: DetectedTrade,
        target: TargetTrader,
        details: {
            isDryRun: boolean;
            botAction: WhaleTradeBotAction;
            botTradeId?: string;
            botCostUsdc?: number;
            botShares?: number;
            botExecutedPrice?: number;
            rejectionReason?: string;
            rejectionCategory?: RejectionCategory;
            intendedOrderUsdc?: number;
            intendedShares?: number;
            intendedPrice?: number;
        }
    ): Promise<void> {
        if (!this.apiClient.recordWhaleTrade) return;
        const payload: WhaleTradeRecord = {
            detectedTradeId: trade.id,
            targetAddress: target.address,
            conditionId: trade.conditionId,
            assetAddress: trade.assetAddress,
            marketSlug: trade.marketSlug,
            eventSlug: trade.eventSlug,
            marketQuestion: trade.marketQuestion,
            outcomeLabel: trade.outcomeLabel,
            ...pickMarketOptionFields(trade as Partial<MarketOptionFields>),
            endDate: trade.endDate,
            side: trade.side,
            price: trade.price,
            sizeShares: trade.sizeShares,
            sizeUsdc: trade.sizeUsdc,
            transactionHash: trade.transactionHash,
            detectedAt: trade.detectedAt,
            source: trade.source,
            isDryRun: details.isDryRun,
            botAction: details.botAction,
            botTradeId: details.botTradeId,
            botCostUsdc: details.botCostUsdc ?? 0,
            botShares: details.botShares ?? 0,
            botExecutedPrice: details.botExecutedPrice,
            rejectionReason: details.rejectionReason,
            rejectionCategory: details.rejectionCategory,
            intendedOrderUsdc: details.intendedOrderUsdc ?? 0,
            intendedShares: details.intendedShares ?? 0,
            intendedPrice: details.intendedPrice,
            resolutionStatus: "OPEN",
        };
        try {
            await this.apiClient.recordWhaleTrade(payload);
        } catch (err: unknown) {
            console.warn("[ReplicateTrade] Échec persistance whale_trade:", err);
        }
    }

    private async handleRejection(
        trade: DetectedTrade,
        target: TargetTrader,
        reason: string,
        isDryRun = true,
        intended?: { intendedOrderUsdc: number; intendedShares: number; intendedPrice: number },
        notifications?: TargetNotificationConfig
    ): Promise<void> {
        const now = Date.now();
        const rejectionCategory = resolveBotRejectionCategory(reason, classifyRejectionCategory);
        const rejectedTradeId = `rej_${now}_${Math.random().toString(36).substring(2, 7)}`;

        const matchedPrefix = this.throttledRejectionPrefixes.find((prefix) =>
            reason.startsWith(prefix)
        );
        let isThrottled = false;
        if (matchedPrefix) {
            const throttleKey = `${target.address.toLowerCase()}:${trade.conditionId}:${matchedPrefix}`;
            const lastSent = this.lastRejectionPersistedAt.get(throttleKey) ?? 0;
            if (now - lastSent < this.rejectionThrottleMs) {
                isThrottled = true;
            } else {
                this.lastRejectionPersistedAt.set(throttleKey, now);
                if (this.lastRejectionPersistedAt.size > 1000) {
                    for (const [k, ts] of this.lastRejectionPersistedAt.entries()) {
                        if (now - ts > this.rejectionThrottleMs) {
                            this.lastRejectionPersistedAt.delete(k);
                        }
                    }
                }
            }
        }

        const signalPromise = this.recordWhaleSignal(trade, target, {
            isDryRun,
            botAction: "REJECTED",
            botTradeId: isThrottled ? undefined : rejectedTradeId,
            rejectionReason: reason,
            rejectionCategory,
            intendedOrderUsdc: intended?.intendedOrderUsdc ?? 0,
            intendedShares: intended?.intendedShares ?? 0,
            intendedPrice: intended?.intendedPrice ?? trade.price,
        });

        if (isThrottled) {
            await signalPromise;
            return;
        }

        console.warn(`[ReplicateTrade] REJET pour ${target.alias} : ${reason}`);

        const rejectedTrade: ExecutedTrade = {
            id: rejectedTradeId,
            detectedTradeId: trade.id,
            targetAddress: target.address,
            conditionId: trade.conditionId,
            assetAddress: trade.assetAddress,
            marketSlug: trade.marketSlug,
            eventSlug: trade.eventSlug,
            marketQuestion: trade.marketQuestion,
            outcomeLabel: trade.outcomeLabel,
            ...pickMarketOptionFields(trade as Partial<MarketOptionFields>),
            side: trade.side,
            targetPrice: trade.price,
            executedPrice: intended?.intendedPrice ?? trade.price,
            slippagePercent: 0,
            shares: 0,
            costUsdc: 0,
            whaleShares: trade.sizeShares,
            whaleSizeUsdc: trade.sizeUsdc,
            intendedOrderUsdc: intended?.intendedOrderUsdc,
            intendedShares: intended?.intendedShares,
            status: "REJECTED",
            rejectionReason: reason,
            rejectionCategory,
            isDryRun,
            executedAt: now,
        };

        await Promise.all([signalPromise, this.apiClient.recordTrade(rejectedTrade)]);
        const notif =
            notifications ?? resolveEffectiveTargetRules(DEFAULT_RISK_CONFIG, target).notifications;
        if (notif.discordEnabled && notif.notifyOnReject) {
            this.dispatchNotification(() =>
                this.notifier.sendRejectionAlert(
                    trade,
                    target,
                    reason,
                    notif.discordWebhookUrl ?? undefined
                )
            );
        }
    }
}
