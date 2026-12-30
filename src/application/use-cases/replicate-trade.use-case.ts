import {
    type BotMetricsSnapshot,
    classifyRejectionCategory,
    computeBotBudgetBreakdown,
    DEFAULT_RISK_CONFIG,
    type DetectedTrade,
    type ExecutedTrade,
    estimateIntendedOrderUsdc,
    evaluateResolutionHorizon,
    filterActiveExposurePositions,
    type OpenPosition,
    type RejectionCategory,
    type RiskConfig,
    resolveEffectiveTargetRules,
    simulateOrderDecision,
    type TargetCircuitBreakerModeState,
    type TargetNotificationConfig,
    type TargetTrader,
    type WhaleTradeBotAction,
    type WhaleTradeRecord,
} from "@lotso-trading/shared";
import { KeyedLocks } from "../../common/keyed-lock.ts";
import { latencyTelemetry } from "../../common/latency-telemetry.ts";
import { MarketHorizonResolver } from "../../common/market-horizon.ts";
import { type MarketOptionFields, pickMarketOptionFields } from "../../common/market-options.ts";
import {
    evaluateOrderBookSpread,
    floorPriceToTick,
    getOrderBookSpreadPoints,
    MIN_POLYMARKET_ORDER_USDC,
    type OrderBookSnapshot,
    roundPriceToTick,
    walkOrderBookForBuy,
    walkOrderBookForSell,
} from "../../common/orderbook-slippage.ts";
import type { IApiClientPort } from "../../domain/ports/api-client.port.ts";
import type { BuyExecutionResult, IExecutorPort } from "../../domain/ports/executor.port.ts";
import type { INotifierPort } from "../../domain/ports/notifier.port.ts";
import { MakerOrderTracker } from "../services/maker-order-tracker.ts";
import { EvaluateTradeUseCase } from "./evaluate-trade.use-case.ts";
import { HandleExitUseCase } from "./handle-exit.use-case.ts";

interface InFlightReservation {
    readonly id: string;
    readonly isDryRun: boolean;
    readonly conditionId: string;
    readonly targetAddress: string;
    cashUsdc: number;
}

export class ReplicateTradeUseCase {
    private readonly evaluateTrade = new EvaluateTradeUseCase();
    private readonly handleExit = new HandleExitUseCase();
    private readonly lastBuyTimestampByTargetCondition: Map<string, number> = new Map();
    private readonly lastRejectionPersistedAt: Map<string, number> = new Map();
    private readonly inFlightReservations: Map<string, InFlightReservation> = new Map();
    private readonly localCircuitBreakerByTargetMode: Map<string, TargetCircuitBreakerModeState> =
        new Map();
    private readonly allocationLocks = new KeyedLocks();
    private readonly conditionLocks: KeyedLocks;
    private readonly makerOrderTracker: MakerOrderTracker;
    private fillCommitVersionLive = 0;
    private fillCommitVersionDryRun = 0;
    private readonly rejectionThrottleMs = 5 * 60 * 1000;
    private readonly throttledRejectionPrefixes = [
        "SOLDE_INSUFFISANT",
        "COOLDOWN_ANTI_RAFALE",
        "TAILLE_SOUS_MINIMUM",
        "EXPOSITION_MAX_BALEINE_ATTEINTE",
        "EXPOSITION_MAX_MARCHE_ATTEINTE",
        "HORIZON_TROP_LOINTAIN",
        "SIGNAL_TROP_ANCIEN",
        "SPREAD_EXCESSIF",
        "SPREAD_TROP_LARGE",
        "LIQUIDITE_INSUFFISANTE_SOUS_SLIPPAGE",
        "LIQUIDITE_CARNET_INSUFFISANTE",
    ];
    private maxObservedCooldownMs = 0;
    private lastKnownEffectiveBalanceLive: number | undefined;
    private lastKnownEffectiveBalanceDryRun: number | undefined;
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
            conditionLocks?: KeyedLocks;
            makerOrderTracker?: MakerOrderTracker;
        }
    ) {
        this.liveExecutor = liveExecutor;
        this.dryRunExecutor = dryRunExecutor ?? liveExecutor;
        this.horizonResolver =
            options?.horizonResolver ??
            new MarketHorizonResolver(options?.clobApiUrl, options?.gammaApiUrl);
        this.conditionLocks = options?.conditionLocks ?? new KeyedLocks();
        this.makerOrderTracker = options?.makerOrderTracker ?? new MakerOrderTracker();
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

    getMakerOrderTracker(): MakerOrderTracker {
        return this.makerOrderTracker;
    }

    getConditionLocks(): KeyedLocks {
        return this.conditionLocks;
    }

    private getTargetModeKey(targetAddress: string, isDryRun: boolean): string {
        return `${targetAddress.toLowerCase()}:${isDryRun ? "dry" : "live"}`;
    }

    private getFillCommitVersion(isDryRun: boolean): number {
        return isDryRun ? this.fillCommitVersionDryRun : this.fillCommitVersionLive;
    }

    private bumpFillCommitVersion(isDryRun: boolean): void {
        if (isDryRun) {
            this.fillCommitVersionDryRun++;
        } else {
            this.fillCommitVersionLive++;
        }
    }

    private resolveTargetCircuitBreakerMode(
        target: TargetTrader,
        isDryRun: boolean
    ): TargetCircuitBreakerModeState | undefined {
        const fromTarget = isDryRun ? target.circuitBreaker?.dryRun : target.circuitBreaker?.live;
        const fromLocal = this.localCircuitBreakerByTargetMode.get(
            this.getTargetModeKey(target.address, isDryRun)
        );
        if (!fromLocal) return fromTarget;
        if (!fromTarget) return fromLocal;
        return (fromLocal.lastFailureAt ?? 0) >= (fromTarget.lastFailureAt ?? 0)
            ? fromLocal
            : fromTarget;
    }

    private getCombinedReservations(isDryRun: boolean): {
        reservedCashUsdc: number;
        reservedMarketExposure: Map<string, number>;
        reservedTargetExposure: Map<string, number>;
        reservedConditionIds: Set<string>;
    } {
        const makerSnapshot = this.makerOrderTracker.getReservedMetrics(isDryRun);
        let reservedCashUsdc = makerSnapshot.reservedCashUsdc;
        const reservedMarketExposure = new Map<string, number>(
            makerSnapshot.reservedMarketExposure
        );
        const reservedTargetExposure = new Map<string, number>(
            makerSnapshot.reservedTargetExposure
        );
        const reservedConditionIds = new Set<string>(makerSnapshot.reservedConditionIds);

        for (const res of this.inFlightReservations.values()) {
            if (res.isDryRun !== isDryRun) continue;
            reservedCashUsdc += res.cashUsdc;
            reservedConditionIds.add(res.conditionId);
            reservedMarketExposure.set(
                res.conditionId,
                (reservedMarketExposure.get(res.conditionId) ?? 0) + res.cashUsdc
            );
            const tAddr = res.targetAddress.toLowerCase();
            reservedTargetExposure.set(
                tAddr,
                (reservedTargetExposure.get(tAddr) ?? 0) + res.cashUsdc
            );
        }

        return {
            reservedCashUsdc: Math.round(reservedCashUsdc * 100) / 100,
            reservedMarketExposure,
            reservedTargetExposure,
            reservedConditionIds,
        };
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
        return await this.conditionLocks.withLock(trade.conditionId, async () => {
            // --- BRANCHE ACHAT (BUY) ---
            if (trade.side === "BUY") {
                return await this.executeBuyOrder(trade, target);
            }

            const config = await this.apiClient.getBotConfig();
            const effectiveRules = resolveEffectiveTargetRules(config, target);
            const isTargetDryRun = effectiveRules.isSimulationMode;

            if (!config.isBotRunning && config.allowExitsWhilePaused === false) {
                console.log(
                    `[ReplicateTrade] Bot en pause (sorties bloquées), vente ignorée pour ${target.alias}`
                );
                await this.recordWhaleSignal(trade, target, {
                    isDryRun: isTargetDryRun,
                    botAction: "PAUSED",
                    rejectionReason: "BOT_EN_PAUSE (Les sorties pendant la pause sont désactivées)",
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
                    isTargetDryRun,
                    {
                        assetAddress: trade.assetAddress,
                        targetAddress: target.address,
                    }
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
                    const minSellPrice =
                        currentPrice * (1 - effectiveRules.maxSlippagePercent / 100);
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
                        // Mesure le vrai écart face au prix de la baleine tout en exécutant
                        // autour du bestBid pour ne pas rester bloqué sur un retournement.
                        targetPrice: trade.price,
                        minPriceReference: currentPrice,
                        // FAK (Fill-And-Kill) : toutes les sorties restent immédiates pour sécuriser la liquidité.
                        orderType: "FAK",
                        exitReason: "WHALE_SELL",
                        ...(sellOrderBook?.tickSize !== undefined
                            ? { tickSize: sellOrderBook.tickSize }
                            : {}),
                        ...(sellOrderBook ? { orderBookSnapshot: sellOrderBook } : {}),
                    }
                );
                const executed: ExecutedTrade = {
                    ...executedRaw,
                    exitReason: executedRaw.exitReason ?? "WHALE_SELL",
                    isDryRun: isTargetDryRun,
                    whaleShares: executedRaw.whaleShares ?? trade.sizeShares,
                    whaleSizeUsdc: executedRaw.whaleSizeUsdc ?? trade.sizeUsdc,
                };
                if (executed.slippagePercent > effectiveRules.maxSlippagePercent) {
                    console.warn(
                        `[ReplicateTrade] Slippage VENTE élevé pour ${target.alias} : baleine=${trade.price.toFixed(4)}, exécuté=${executed.executedPrice.toFixed(4)} (${executed.slippagePercent >= 0 ? "+" : ""}${executed.slippagePercent.toFixed(2)}% > seuil +${effectiveRules.maxSlippagePercent.toFixed(2)}%)`
                    );
                }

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
                this.apiClient
                    .recordTargetSuccess?.(target.address, { isDryRun: isTargetDryRun })
                    .then(() => {
                        this.localCircuitBreakerByTargetMode.delete(
                            this.getTargetModeKey(target.address, isTargetDryRun)
                        );
                    })
                    .catch(() => null);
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
        });
    }

    private async executeBuyOrder(
        trade: DetectedTrade,
        target: TargetTrader
    ): Promise<ExecutedTrade | null> {
        const buyStartedAtPerf = performance.now();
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

        // Circuit breaker par baleine (isolé par mode LIVE vs DRY_RUN)
        const cbState = this.resolveTargetCircuitBreakerMode(target, isTargetDryRun);
        if (
            rules.maxConsecutiveTargetFailures > 0 &&
            cbState?.pausedUntil &&
            cbState.pausedUntil > Date.now()
        ) {
            const cbReason = `CIRCUIT_BREAKER_BALEINE (Baleine en pause jusqu'à ${new Date(
                cbState.pausedUntil
            ).toISOString()} : ${cbState.lastFailureReason ?? "erreurs consécutives"})`;
            await this.handleRejection(
                trade,
                target,
                cbReason,
                isTargetDryRun,
                undefined,
                rules.notifications
            );
            return null;
        }

        const priceTokenId = trade.assetAddress || trade.conditionId;
        // 1. Préchargement parallèle (carnet CLOB + anti-doublon + échéance + lectures d'allocation)
        // lancé immédiatement après preValidate et circuit breaker pour masquer les RTT réseau.
        let orderBookPromise: Promise<OrderBookSnapshot | null>;
        if (targetExecutor.getOrderBookSnapshot) {
            try {
                orderBookPromise = targetExecutor
                    .getOrderBookSnapshot(priceTokenId)
                    .catch(() => null);
            } catch {
                orderBookPromise = Promise.resolve(null);
            }
        } else {
            orderBookPromise = Promise.resolve(null);
        }

        const fetchVersionBeforeReads = this.getFillCommitVersion(isTargetDryRun);
        const [
            alreadyExecuted,
            resolvedEndDate,
            prefetchedPositions,
            prefetchedBalance,
            prefetchedMetrics,
        ] = await Promise.all([
            !isTargetDryRun && this.apiClient.hasExecutedTrade
                ? this.apiClient.hasExecutedTrade(trade.id, trade.transactionHash, {
                      targetAddress: target.address,
                      assetAddress: trade.assetAddress,
                  })
                : Promise.resolve(false),
            !trade.endDate && rules.maxResolutionDays > 0
                ? this.horizonResolver.resolveEndDate(trade.conditionId)
                : Promise.resolve(trade.endDate),
            this.apiClient.getAllOpenPositions(isTargetDryRun),
            targetExecutor.getAvailableBalanceUsdc(),
            this.apiClient.getMetrics?.(isTargetDryRun) ?? Promise.resolve(null),
        ]);
        const effectiveTrade: DetectedTrade =
            !trade.endDate && resolvedEndDate ? { ...trade, endDate: resolvedEndDate } : trade;

        if (alreadyExecuted) {
            console.log(
                `[ReplicateTrade] Anti-doublon DB : trade ${trade.id} déjà exécuté, achat ignoré pour ${target.alias}.`
            );
            return null;
        }

        if (!trade.endDate && resolvedEndDate && rules.maxResolutionDays > 0) {
            const resolvedHorizonCheck = evaluateResolutionHorizon(
                effectiveTrade.endDate,
                rules.maxResolutionDays
            );
            if (!resolvedHorizonCheck.isValid) {
                await this.handleRejection(
                    effectiveTrade,
                    target,
                    resolvedHorizonCheck.reason,
                    isTargetDryRun,
                    undefined,
                    rules.notifications
                );
                return null;
            }
        }

        const cooldownKey = this.getCooldownKey(target.address, trade.conditionId);
        const reservationId = `res_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

        // 2. Micro-verrou par mode d'exécution : calcul synchrone + réservation atomique.
        // Relecture uniquement si un autre fill a été commité et libéré depuis le préchargement.
        const allocation = await this.allocationLocks.withLock(
            isTargetDryRun ? "dry" : "live",
            async () => {
                let rawAllPositions = prefetchedPositions;
                let rawWalletBalance = prefetchedBalance;
                let metrics = prefetchedMetrics;
                if (this.getFillCommitVersion(isTargetDryRun) !== fetchVersionBeforeReads) {
                    [rawAllPositions, rawWalletBalance, metrics] = await Promise.all([
                        this.apiClient.getAllOpenPositions(isTargetDryRun),
                        targetExecutor.getAvailableBalanceUsdc(),
                        this.apiClient.getMetrics?.(isTargetDryRun) ?? Promise.resolve(null),
                    ]);
                }

                const combinedReservations = this.getCombinedReservations(isTargetDryRun);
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
                    rawAllPositions,
                    metrics,
                    isTargetDryRun,
                    combinedReservations.reservedCashUsdc
                );

                if (isTargetDryRun) {
                    this.lastKnownEffectiveBalanceDryRun = effectiveBalance;
                } else {
                    this.lastKnownEffectiveBalanceLive = effectiveBalance;
                }

                const buildIntendedSnapshot = (intendedPrice = effectiveTrade.price) => ({
                    ...estimateIntendedOrderUsdc({
                        config,
                        target,
                        effectiveBalanceUsdc: effectiveBalance,
                        referenceCapitalUsdc:
                            maxBotBudget > 0 ? maxBotBudget : metrics?.initialCapitalUsdc,
                        whaleTradeUsdc: effectiveTrade.sizeUsdc,
                        intendedPrice,
                    }),
                    intendedPrice,
                });

                if (effectiveBalance <= minReserve) {
                    const isSanctuarizedBudgetHit =
                        isAllocatedLimitHit && botRemainingCash <= minReserve;
                    const reason = isSanctuarizedBudgetHit
                        ? `SOLDE_INSUFFISANT : Capital alloué au bot atteint (Utilisable: ${botRemainingCash.toFixed(2)} USDC <= Réserve: ${minReserve.toFixed(2)} USDC, Protégé: ${sanctuarizedProfit.toFixed(2)} USDC, Plafond max: ${maxBotBudget.toFixed(2)} USDC)`
                        : `SOLDE_INSUFFISANT : Portefeuille vide (Cash disponible: ${effectiveBalance.toFixed(2)} USDC <= Réserve min: ${minReserve.toFixed(2)} USDC)`;
                    return {
                        accepted: false as const,
                        reason,
                        intendedSnapshot: buildIntendedSnapshot(),
                        effectiveBalance,
                        maxBotBudget,
                        initialCapitalUsdc: metrics?.initialCapitalUsdc,
                    };
                }

                const lastBuyTime = this.lastBuyTimestampByTargetCondition.get(cooldownKey) ?? 0;
                const secondsSinceLastMarketBuy =
                    lastBuyTime > 0 ? (Date.now() - lastBuyTime) / 1000 : null;

                // Libération de l'exposition des marchés expirés (#7)
                const activePositions = filterActiveExposurePositions(
                    rawAllPositions,
                    config.expiredPositionReleaseMinutes ?? 60,
                    Date.now()
                );

                const normalizedTargetAddr = target.address.toLowerCase();
                const normalizedAssetAddr = (
                    effectiveTrade.assetAddress || effectiveTrade.conditionId
                )
                    .trim()
                    .toLowerCase();
                const existingMarketPositions = activePositions.filter((p) => {
                    if (p.conditionId !== effectiveTrade.conditionId || p.totalShares <= 0) {
                        return false;
                    }
                    const isSameTarget = p.targetAddress.toLowerCase() === normalizedTargetAddr;
                    const posAsset = p.assetAddress?.trim().toLowerCase() ?? "";
                    const isSameAsset =
                        normalizedAssetAddr.length > 0 && posAsset === normalizedAssetAddr;
                    return isSameTarget || isSameAsset;
                });

                const reservedMarket =
                    combinedReservations.reservedMarketExposure.get(effectiveTrade.conditionId) ??
                    0;
                const currentMarketExposure =
                    existingMarketPositions.reduce(
                        (sum, p) => sum + (p.totalInvestedUsdc || 0),
                        0
                    ) + reservedMarket;

                const reservedTarget =
                    combinedReservations.reservedTargetExposure.get(normalizedTargetAddr) ?? 0;
                const currentWhaleExposure =
                    activePositions
                        .filter(
                            (p) =>
                                p.targetAddress.toLowerCase() === normalizedTargetAddr &&
                                p.totalShares > 0
                        )
                        .reduce((sum, p) => sum + (p.totalInvestedUsdc || 0), 0) + reservedTarget;

                const openCondIds = new Set(
                    activePositions.filter((p) => p.totalShares > 0).map((p) => p.conditionId)
                );
                let extraReservedPositions = 0;
                for (const condId of combinedReservations.reservedConditionIds) {
                    if (!openCondIds.has(condId)) {
                        extraReservedPositions++;
                    }
                }
                const openPositionsCount =
                    activePositions.filter((p) => p.totalShares > 0).length +
                    extraReservedPositions;

                const simulation = simulateOrderDecision({
                    config,
                    target,
                    effectiveBalanceUsdc: effectiveBalance,
                    whaleTradeUsdc: effectiveTrade.sizeUsdc,
                    marketPrice: effectiveTrade.price,
                    currentMarketExposureUsdc: currentMarketExposure,
                    currentTargetExposureUsdc: currentWhaleExposure,
                    openPositionsCount,
                    hasExistingPositionOnMarket: existingMarketPositions.length > 0,
                    dailyRealizedPnlUsdc: metrics?.dailyRealizedPnlUsdc ?? 0,
                    secondsSinceLastMarketBuy,
                    consecutiveWins: metrics?.consecutiveWins,
                    consecutiveLosses: metrics?.consecutiveLosses,
                });

                if (!simulation.accepted) {
                    return {
                        accepted: false as const,
                        reason: simulation.rejectionReason ?? "ORDRE_REJETE",
                        intendedSnapshot: buildIntendedSnapshot(),
                        effectiveBalance,
                        maxBotBudget,
                        initialCapitalUsdc: metrics?.initialCapitalUsdc,
                    };
                }

                // Commit immédiat de la réservation atomique avant de libérer allocationLocks
                this.inFlightReservations.set(reservationId, {
                    id: reservationId,
                    isDryRun: isTargetDryRun,
                    conditionId: effectiveTrade.conditionId,
                    targetAddress: normalizedTargetAddr,
                    cashUsdc: simulation.finalOrderUsdc,
                });

                return {
                    accepted: true as const,
                    allocatedSizeUsdc: simulation.finalOrderUsdc,
                    effectiveBalance,
                    maxBotBudget,
                    initialCapitalUsdc: metrics?.initialCapitalUsdc,
                };
            }
        );

        const buildIntendedSnapshot = (intendedPrice = effectiveTrade.price) => ({
            ...estimateIntendedOrderUsdc({
                config,
                target,
                effectiveBalanceUsdc: allocation.effectiveBalance,
                referenceCapitalUsdc:
                    allocation.maxBotBudget > 0
                        ? allocation.maxBotBudget
                        : allocation.initialCapitalUsdc,
                whaleTradeUsdc: effectiveTrade.sizeUsdc,
                intendedPrice,
            }),
            intendedPrice,
        });

        if (!allocation.accepted) {
            await this.handleRejection(
                effectiveTrade,
                target,
                allocation.reason,
                isTargetDryRun,
                allocation.intendedSnapshot,
                rules.notifications
            );
            return null;
        }

        const releaseReservation = () => {
            this.inFlightReservations.delete(reservationId);
        };

        try {
            // 3. Récupération du carnet complet (/book) préchargé en parallèle ; fallback /price
            const orderBookSnapshot: OrderBookSnapshot | null = await orderBookPromise;
            const tickForMaker = orderBookSnapshot?.tickSize ?? 0.01;
            const makerCheckPrice =
                rules.orderExecutionType === "GTC"
                    ? roundPriceToTick(
                          (rules.makerPostOnly
                              ? (orderBookSnapshot?.bestBid ??
                                orderBookSnapshot?.bids[0]?.price ??
                                effectiveTrade.price)
                              : effectiveTrade.price) +
                              rules.makerPriceOffsetTicks * tickForMaker,
                          tickForMaker
                      )
                    : null;
            const currentPrice =
                makerCheckPrice ??
                orderBookSnapshot?.bestAsk ??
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
                    buildIntendedSnapshot(currentPrice ?? effectiveTrade.price),
                    rules.notifications
                );
                return null;
            }

            const allocatedSizeUsdc = allocation.allocatedSizeUsdc;
            let effectiveOrderUsdc = allocatedSizeUsdc;

            // 4. Garde-fous carnet : spreadPoints (#3) ou spread piège legacy, liquidité % (#3) & sizing FAK
            if (orderBookSnapshot && orderBookSnapshot.asks.length > 0) {
                const bestAsk =
                    orderBookSnapshot.bestAsk ?? orderBookSnapshot.asks[0]?.price ?? null;
                const bestBid =
                    orderBookSnapshot.bestBid ?? orderBookSnapshot.bids[0]?.price ?? null;

                if (rules.maxSpreadPoints > 0) {
                    const spreadPts = getOrderBookSpreadPoints(orderBookSnapshot);
                    if (spreadPts !== null && spreadPts > rules.maxSpreadPoints + 1e-9) {
                        await this.handleRejection(
                            effectiveTrade,
                            target,
                            `SPREAD_TROP_LARGE (Spread: ${spreadPts.toFixed(1)} pts > Max: ${rules.maxSpreadPoints.toFixed(1)} pts, bid=${bestBid?.toFixed(3)}, ask=${bestAsk?.toFixed(3)})`,
                            isTargetDryRun,
                            buildIntendedSnapshot(bestAsk ?? effectiveTrade.price),
                            rules.notifications
                        );
                        return null;
                    }
                } else {
                    const spreadCheck = evaluateOrderBookSpread(bestAsk, bestBid);
                    if (!spreadCheck.isValid) {
                        await this.handleRejection(
                            effectiveTrade,
                            target,
                            spreadCheck.reason,
                            isTargetDryRun,
                            buildIntendedSnapshot(bestAsk ?? effectiveTrade.price),
                            rules.notifications
                        );
                        return null;
                    }
                }

                const maxAllowedPrice = floorPriceToTick(
                    effectiveTrade.price * (1 + rules.maxSlippagePercent / 100),
                    orderBookSnapshot.tickSize
                );

                if (rules.minOrderbookLiquidityPercent > 0) {
                    const totalDepth = walkOrderBookForBuy(
                        orderBookSnapshot,
                        Number.MAX_SAFE_INTEGER,
                        maxAllowedPrice
                    );
                    const requiredUsdc =
                        allocatedSizeUsdc * (rules.minOrderbookLiquidityPercent / 100);
                    if (totalDepth.fillableUsdc + 1e-9 < requiredUsdc) {
                        await this.handleRejection(
                            effectiveTrade,
                            target,
                            `LIQUIDITE_CARNET_INSUFFISANTE (Dispo ask: ${totalDepth.fillableUsdc.toFixed(2)} USDC < ${rules.minOrderbookLiquidityPercent}% de ${allocatedSizeUsdc.toFixed(2)} USDC [${requiredUsdc.toFixed(2)} USDC])`,
                            isTargetDryRun,
                            buildIntendedSnapshot(bestAsk ?? effectiveTrade.price),
                            rules.notifications
                        );
                        return null;
                    }
                }

                if (rules.orderExecutionType !== "GTC") {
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
                            buildIntendedSnapshot(bestAsk ?? effectiveTrade.price),
                            rules.notifications
                        );
                        return null;
                    }
                    if (depthWalk.fillableUsdc < allocatedSizeUsdc) {
                        effectiveOrderUsdc = Math.floor(depthWalk.fillableUsdc * 100) / 100;
                        const activeRes = this.inFlightReservations.get(reservationId);
                        if (activeRes) {
                            activeRes.cashUsdc = effectiveOrderUsdc;
                        }
                        console.log(
                            `[ReplicateTrade] Carnet fin sur ACHAT ${target.alias} : taille adaptée ${allocatedSizeUsdc.toFixed(2)} -> ${effectiveOrderUsdc.toFixed(2)} USDC (VWAP=${depthWalk.vwapPrice?.toFixed(4) ?? "—"}, maxPrice=${maxAllowedPrice.toFixed(4)})`
                        );
                    }
                }
            }

            console.log(
                `[ReplicateTrade] Exécution ACHAT ${rules.orderExecutionType} pour ${target.alias} sur ${effectiveTrade.marketQuestion} (${effectiveOrderUsdc.toFixed(2)} USDC)`
            );

            let executedRaw: BuyExecutionResult;
            const orderSendAtPerf = performance.now();
            latencyTelemetry.recordDuration(
                "pipelinePreOrderMs",
                orderSendAtPerf - buyStartedAtPerf
            );
            try {
                executedRaw = await targetExecutor.executeBuy(effectiveTrade, effectiveOrderUsdc, {
                    maxSlippagePercent: rules.maxSlippagePercent,
                    maxNegativeSlippagePercent: rules.maxNegativeSlippagePercent,
                    targetPrice: effectiveTrade.price,
                    orderType: rules.orderExecutionType,
                    makerPostOnly: rules.makerPostOnly,
                    makerPriceOffsetTicks: rules.makerPriceOffsetTicks,
                    makerRestTimeoutSeconds: rules.makerRestTimeoutSeconds,
                    ...(currentPrice !== null ? { currentMarketPrice: currentPrice } : {}),
                    ...(orderBookSnapshot?.tickSize !== undefined
                        ? { tickSize: orderBookSnapshot.tickSize }
                        : {}),
                    ...(orderBookSnapshot ? { orderBookSnapshot } : {}),
                });
                const orderAckAtPerf = performance.now();
                latencyTelemetry.recordDuration("clobOrderRttMs", orderAckAtPerf - orderSendAtPerf);
                latencyTelemetry.recordDuration("copyE2eMs", orderAckAtPerf - buyStartedAtPerf);
            } catch (err: unknown) {
                latencyTelemetry.recordDuration(
                    "clobOrderRttMs",
                    performance.now() - orderSendAtPerf
                );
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

                // Erreur technique réelle -> alimenter le circuit breaker par baleine (#4)
                if (rules.maxConsecutiveTargetFailures > 0 && this.apiClient.recordTargetFailure) {
                    const updatedTarget = await this.apiClient
                        .recordTargetFailure(target.address, {
                            isDryRun: isTargetDryRun,
                            reason: msg,
                            maxConsecutiveFailures: rules.maxConsecutiveTargetFailures,
                            cooldownMinutes: rules.targetFailureCooldownMinutes,
                        })
                        .catch(() => null);
                    const updatedCb =
                        updatedTarget?.circuitBreaker?.[isTargetDryRun ? "dryRun" : "live"];
                    if (updatedCb) {
                        this.localCircuitBreakerByTargetMode.set(
                            this.getTargetModeKey(target.address, isTargetDryRun),
                            updatedCb
                        );
                    }
                }

                await this.handleRejection(
                    effectiveTrade,
                    target,
                    msg.startsWith("CLOB_ERROR") ? msg : `CLOB_ERROR: ${msg}`,
                    isTargetDryRun,
                    buildIntendedSnapshot(currentPrice ?? effectiveTrade.price),
                    rules.notifications
                );
                return null;
            }

            // 5. Ordre Maker GTC en attente : transfert de réservation à MakerOrderTracker et libération immédiate du verrou conditionId
            if (executedRaw.pendingMakerOrder || executedRaw.status === "EXECUTING") {
                const pendingOrder = executedRaw.pendingMakerOrder;
                const { pendingMakerOrder: _omitPending, ...executedTradeOnly } = executedRaw;
                const executedExecuting: ExecutedTrade = {
                    ...executedTradeOnly,
                    isDryRun: isTargetDryRun,
                    whaleShares: executedRaw.whaleShares ?? effectiveTrade.sizeShares,
                    whaleSizeUsdc: executedRaw.whaleSizeUsdc ?? effectiveTrade.sizeUsdc,
                };
                if (pendingOrder) {
                    this.makerOrderTracker.track({
                        order: {
                            ...pendingOrder,
                            isDryRun: isTargetDryRun,
                            trade: effectiveTrade,
                        },
                        target,
                        rules,
                        executor: targetExecutor,
                        apiClient: this.apiClient,
                        notifier: this.notifier,
                        onFilled: (addr, cond) => {
                            const ck = this.getCooldownKey(addr, cond);
                            this.lastBuyTimestampByTargetCondition.set(ck, Date.now());
                            this.localCircuitBreakerByTargetMode.delete(
                                this.getTargetModeKey(addr, isTargetDryRun)
                            );
                            this.bumpFillCommitVersion(isTargetDryRun);
                        },
                    });
                    // Libérer la réservation synchrone dès que MakerOrderTracker porte l'engagement
                    releaseReservation();
                }
                return executedExecuting;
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
            this.bumpFillCommitVersion(isTargetDryRun);
            this.apiClient
                .recordTargetSuccess?.(target.address, { isDryRun: isTargetDryRun })
                .then(() => {
                    this.localCircuitBreakerByTargetMode.delete(
                        this.getTargetModeKey(target.address, isTargetDryRun)
                    );
                })
                .catch(() => null);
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
        } finally {
            releaseReservation();
        }
    }

    private computeEffectiveBalanceFromMetrics(
        rawWalletBalance: number,
        config: RiskConfig,
        allPositions: OpenPosition[],
        metrics: BotMetricsSnapshot | null,
        isTargetDryRun = Boolean(config.dryRun),
        reservedCashUsdc = 0
    ): {
        effectiveBalance: number;
        isAllocatedLimitHit: boolean;
        maxBotBudget: number;
        botRemainingCash: number;
        sanctuarizedProfit: number;
    } {
        const persistedInvested = allPositions.reduce(
            (sum, p) => sum + (p.totalInvestedUsdc || 0),
            0
        );
        const effectiveRawCash = Math.max(0, rawWalletBalance - reservedCashUsdc);
        const effectiveInvested = persistedInvested + reservedCashUsdc;
        const fallbackCapital = isTargetDryRun
            ? (config.simulatedBalanceUsdc ?? 0)
            : Math.max(0, rawWalletBalance) + persistedInvested;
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
            totalInvestedUsdc: effectiveInvested,
            availableCashUsdc: effectiveRawCash,
        });

        return {
            effectiveBalance: breakdown.botUsableCashUsdc,
            isAllocatedLimitHit: breakdown.botUsableCashUsdc < effectiveRawCash,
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
        const rejectionCategory = classifyRejectionCategory(reason);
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
