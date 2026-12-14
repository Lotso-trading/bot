import type {
    BatchWhaleTradeResolutionItem,
    ClosePositionInput,
    OpenPosition,
} from "@lotso-trading/shared";
import { mapWithConcurrency } from "../../common/async-pool.ts";
import type { IApiClientPort } from "../../domain/ports/api-client.port.ts";

export interface SettlePositionsResult {
    readonly settledCount: number;
    readonly wonConditionIds: string[];
    readonly redeemableConditionIds: string[];
}

interface MarketResolutionTarget {
    conditionId: string;
    assetAddress?: string;
    outcomeLabel?: string;
    marketSlug?: string;
    endDate?: string;
}

interface MarketResolutionCheck {
    isClosed: boolean;
    resolutionType: "WIN_LOSS" | "CANCELLED" | null;
    winningOutcome: string | null;
    payoutPricePerShare?: number;
    currentMarketPrice?: number;
    endDate?: string;
}

interface ClobMarketPayload {
    closed?: boolean;
    accepting_orders?: boolean;
    end_date_iso?: string;
    game_start_time?: string;
    tokens?: Array<{ outcome?: string; winner?: boolean; price?: number | string }>;
}

interface GammaMarketPayload {
    conditionId?: string;
    closed?: boolean;
    umaResolutionStatus?: string;
    endDate?: string;
    endDateIso?: string;
    tokens?: Array<{ outcome?: string; winner?: boolean }>;
    outcomePrices?: string[] | string;
    outcomes?: string[] | string;
}

interface RawMarketSnapshot {
    readonly clobData: ClobMarketPayload | null;
    readonly gammaMarket: GammaMarketPayload | null;
}

export class SettlePositionsUseCase {
    private inFlightPromise: Promise<SettlePositionsResult> | null = null;

    constructor(
        private readonly apiClient: IApiClientPort,
        private clobApiUrl = "https://clob.polymarket.com",
        private readonly gammaApiUrl = "https://gamma-api.polymarket.com",
        private readonly concurrency = 5,
        private readonly shouldIncludeSimulation?: () => boolean
    ) {}

    setClobApiUrl(clobApiUrl: string): void {
        const trimmed = clobApiUrl.trim();
        if (trimmed) {
            this.clobApiUrl = trimmed;
        }
    }

    async execute(): Promise<SettlePositionsResult> {
        if (this.inFlightPromise) {
            return await this.inFlightPromise;
        }

        this.inFlightPromise = this.runCheck().finally(() => {
            this.inFlightPromise = null;
        });

        return await this.inFlightPromise;
    }

    private async fetchOpenPositionsAcrossModes(): Promise<OpenPosition[]> {
        const [activePositions, simPositions] = await Promise.all([
            this.apiClient.getAllOpenPositions(),
            this.apiClient.getAllOpenPositions(true),
        ]);
        const deduped = new Map<string, OpenPosition>();
        for (const pos of [...activePositions, ...simPositions]) {
            const key = pos.id || `${pos.conditionId}:${pos.assetAddress}:${String(pos.isDryRun)}`;
            if (!deduped.has(key)) {
                deduped.set(key, pos);
            }
        }
        return Array.from(deduped.values());
    }

    private async runCheck(): Promise<SettlePositionsResult> {
        if (!this.apiClient.closePosition) {
            return { settledCount: 0, wonConditionIds: [], redeemableConditionIds: [] };
        }

        let includeSimu = Boolean(this.shouldIncludeSimulation?.());
        if (!includeSimu && typeof this.apiClient.getActiveTargets === "function") {
            try {
                const activeTargets = await this.apiClient.getActiveTargets();
                includeSimu = activeTargets.some((t) => Boolean(t.simulationMode));
            } catch {
                // Conserve le mode par défaut
            }
        }

        const openPositions = includeSimu
            ? await this.fetchOpenPositionsAcrossModes()
            : await this.apiClient.getAllOpenPositions();
        let settledCount = 0;
        const wonConditionIds: string[] = [];
        const redeemableConditionIds: string[] = [];
        const marketCache = new Map<string, Promise<RawMarketSnapshot>>();

        const eligiblePositions = openPositions.filter(
            (pos) =>
                Boolean(pos.conditionId) &&
                pos.conditionId !== "0x" &&
                pos.status !== "CLOSED" &&
                pos.totalShares > 0
        );

        const resolvedPositions = await mapWithConcurrency(
            eligiblePositions,
            this.concurrency,
            async (pos) => ({
                pos,
                resolution: await this.checkMarketResolution(pos, marketCache),
            })
        );

        for (const { pos, resolution } of resolvedPositions) {
            if (!resolution.isClosed || !resolution.resolutionType) {
                continue;
            }

            let closeReason: ClosePositionInput["closeReason"];
            let settledPayoutUsdc: number;
            let payoutPricePerShare: number | undefined;
            let isWin = false;

            if (resolution.resolutionType === "CANCELLED") {
                closeReason = "RESOLVED_CANCELLED";
                payoutPricePerShare = resolution.payoutPricePerShare ?? 0.5;
                settledPayoutUsdc = Number((pos.totalShares * payoutPricePerShare).toFixed(2));
            } else {
                if (!resolution.winningOutcome) continue;
                isWin =
                    pos.outcomeLabel.trim().toLowerCase() ===
                    resolution.winningOutcome.trim().toLowerCase();
                closeReason = isWin ? "RESOLVED_WIN" : "RESOLVED_LOSS";
                settledPayoutUsdc = isWin ? Number(pos.totalShares.toFixed(2)) : 0;
            }

            try {
                const closed = await this.apiClient.closePosition(
                    pos.conditionId,
                    {
                        positionId: pos.id,
                        assetAddress: pos.assetAddress,
                        closeReason,
                        ...(resolution.winningOutcome
                            ? { winningOutcome: resolution.winningOutcome }
                            : {}),
                        ...(payoutPricePerShare !== undefined ? { payoutPricePerShare } : {}),
                        endDate: resolution.endDate,
                        settledPayoutUsdc,
                        closedAt: Date.now(),
                    },
                    pos.isDryRun !== false
                );

                if (closed) {
                    settledCount++;
                    if (isWin) {
                        wonConditionIds.push(pos.conditionId);
                    }
                    if (settledPayoutUsdc > 0) {
                        redeemableConditionIds.push(pos.conditionId);
                    }
                    console.log(
                        `[SettlePositions] Position clôturée (${closeReason}) : ${pos.marketQuestion.slice(0, 60)}`
                    );
                }
            } catch (err: unknown) {
                console.warn(
                    `[SettlePositions] Échec persistance clôture pour conditionId=${pos.conditionId}:`,
                    err
                );
            }
        }

        await this.reconcileWhaleTradeMarkets(marketCache);

        return { settledCount, wonConditionIds, redeemableConditionIds };
    }

    private async reconcileWhaleTradeMarkets(
        marketCache: Map<string, Promise<RawMarketSnapshot>>
    ): Promise<void> {
        if (
            !this.apiClient.getUnresolvedWhaleTradeMarkets ||
            !this.apiClient.syncWhaleTradeResolutions
        ) {
            return;
        }

        try {
            const markets = await this.apiClient.getUnresolvedWhaleTradeMarkets(100);
            if (markets.length === 0) return;

            const validMarkets = markets.filter(
                (market) => Boolean(market.conditionId) && market.conditionId !== "0x"
            );

            const checkedMarkets = await mapWithConcurrency(
                validMarkets,
                this.concurrency,
                async (market) => ({
                    market,
                    resolution: await this.checkMarketResolution(
                        {
                            conditionId: market.conditionId,
                            assetAddress: market.assetAddress,
                            outcomeLabel: market.outcomeLabel,
                            marketSlug: market.marketSlug,
                        },
                        marketCache
                    ),
                })
            );

            const updates: BatchWhaleTradeResolutionItem[] = [];
            for (const { market, resolution } of checkedMarkets) {
                if (resolution.isClosed && resolution.resolutionType) {
                    updates.push({
                        conditionId: market.conditionId,
                        assetAddress: market.assetAddress,
                        outcomeLabel: market.outcomeLabel,
                        isClosed: true,
                        resolutionType: resolution.resolutionType,
                        ...(resolution.winningOutcome
                            ? { winningOutcome: resolution.winningOutcome }
                            : {}),
                        ...(resolution.payoutPricePerShare !== undefined
                            ? { payoutPricePerShare: resolution.payoutPricePerShare }
                            : {}),
                        ...(resolution.endDate ? { endDate: resolution.endDate } : {}),
                        resolvedAt: Date.now(),
                    });
                } else if (
                    resolution.currentMarketPrice !== undefined &&
                    resolution.currentMarketPrice > 0 &&
                    resolution.currentMarketPrice < 1
                ) {
                    updates.push({
                        conditionId: market.conditionId,
                        assetAddress: market.assetAddress,
                        outcomeLabel: market.outcomeLabel,
                        isClosed: false,
                        currentMarketPrice: resolution.currentMarketPrice,
                    });
                }
            }

            if (updates.length > 0) {
                await this.apiClient.syncWhaleTradeResolutions({ items: updates });
            }
        } catch (err: unknown) {
            console.warn("[SettlePositions] Échec réconciliation marchés whale_trades:", err);
        }
    }

    private getCachedRawMarket(
        pos: MarketResolutionTarget,
        marketCache: Map<string, Promise<RawMarketSnapshot>>
    ): Promise<RawMarketSnapshot> {
        const cacheKey = pos.conditionId.toLowerCase();
        const cached = marketCache.get(cacheKey);
        if (cached) {
            return cached;
        }
        const pending = this.fetchRawMarketSnapshot(pos);
        marketCache.set(cacheKey, pending);
        return pending;
    }

    private async fetchRawMarketSnapshot(pos: MarketResolutionTarget): Promise<RawMarketSnapshot> {
        const isHexConditionId = pos.conditionId.startsWith("0x") && pos.conditionId.length >= 64;
        const isTokenIdDecimal = !isHexConditionId && /^\d+$/.test(pos.conditionId);

        let clobData: ClobMarketPayload | null = null;
        let clobExplicitlyOpen = false;
        let hasDefinitiveClobWin = false;

        // 1. Interrogation CLOB API
        try {
            const clobUrl = isTokenIdDecimal
                ? `${this.clobApiUrl}/markets?token_id=${pos.conditionId}`
                : `${this.clobApiUrl}/markets/${pos.conditionId}`;

            const res = await fetch(clobUrl, { signal: AbortSignal.timeout(4000) });
            if (res.ok) {
                const json = await res.json();
                clobData = (
                    Array.isArray(json?.data) ? json.data[0] : json?.data || json
                ) as ClobMarketPayload;

                if (clobData?.closed === false) {
                    clobExplicitlyOpen = true;
                } else if (
                    clobData?.closed === true &&
                    Array.isArray(clobData?.tokens) &&
                    clobData.tokens.some((t) => t.winner === true && Boolean(t.outcome))
                ) {
                    hasDefinitiveClobWin = true;
                }
            }
        } catch (_err: unknown) {
            // Fallback vers Gamma
        }

        // 2. Fallback / Confirmation Gamma API (&closed=true) :
        // Inutile si le CLOB a déjà confirmé un gagnant OU répondu closed:false (marché actif)
        let gammaMarket: GammaMarketPayload | null = null;
        if (!hasDefinitiveClobWin && !clobExplicitlyOpen) {
            try {
                const effectiveTokenId = isTokenIdDecimal
                    ? pos.conditionId
                    : pos.assetAddress && /^\d+$/.test(pos.assetAddress)
                      ? pos.assetAddress
                      : null;

                const gammaUrl = isHexConditionId
                    ? `${this.gammaApiUrl}/markets?condition_ids=${pos.conditionId}&closed=true`
                    : effectiveTokenId
                      ? `${this.gammaApiUrl}/markets?clob_token_ids=${effectiveTokenId}&closed=true`
                      : pos.marketSlug &&
                          pos.marketSlug !== "market" &&
                          pos.marketSlug !== "polymarket-market"
                        ? `${this.gammaApiUrl}/markets?slug=${encodeURIComponent(pos.marketSlug)}&closed=true`
                        : null;

                if (gammaUrl) {
                    const res = await fetch(gammaUrl, { signal: AbortSignal.timeout(4000) });
                    if (res.ok) {
                        const list = (await res.json()) as GammaMarketPayload[];
                        gammaMarket = isHexConditionId
                            ? Array.isArray(list)
                                ? (list.find(
                                      (m) =>
                                          m?.conditionId?.toLowerCase() ===
                                          pos.conditionId.toLowerCase()
                                  ) ?? null)
                                : null
                            : Array.isArray(list)
                              ? (list[0] ?? null)
                              : null;
                    }
                }
            } catch (_err: unknown) {
                // Ignorer erreurs réseau temporaires
            }
        }

        return { clobData, gammaMarket };
    }

    private async checkMarketResolution(
        pos: MarketResolutionTarget,
        marketCache: Map<string, Promise<RawMarketSnapshot>> = new Map()
    ): Promise<MarketResolutionCheck> {
        const { clobData, gammaMarket } = await this.getCachedRawMarket(pos, marketCache);

        let isClosed = false;
        let resolutionType: "WIN_LOSS" | "CANCELLED" | null = null;
        let winningOutcome: string | null = null;
        let payoutPricePerShare: number | undefined;
        let currentMarketPrice: number | undefined;
        let resolvedEndDate = pos.endDate;
        let clobCancelledCandidate: { payoutPricePerShare: number } | null = null;
        const targetOutcomeLabel = (pos.outcomeLabel || "Yes").trim().toLowerCase();

        // 1. Interprétation de la réponse CLOB
        if (clobData) {
            if (!resolvedEndDate) {
                resolvedEndDate = clobData.end_date_iso || clobData.game_start_time;
            }
            if (
                clobData.closed === true &&
                Array.isArray(clobData.tokens) &&
                clobData.tokens.length > 0
            ) {
                const winToken = clobData.tokens.find((t) => t.winner === true);
                if (winToken?.outcome) {
                    isClosed = true;
                    resolutionType = "WIN_LOSS";
                    winningOutcome = winToken.outcome;
                } else if (
                    clobData.accepting_orders === false &&
                    clobData.tokens.every((t) => t.winner !== true)
                ) {
                    const numericPrices = clobData.tokens
                        .map((t) => Number(t.price))
                        .filter((p) => Number.isFinite(p));
                    const allMidSplit =
                        numericPrices.length === clobData.tokens.length &&
                        numericPrices.every((p) => p >= 0.48 && p <= 0.52);

                    if (allMidSplit) {
                        const matched = clobData.tokens.find(
                            (t) => t.outcome?.trim().toLowerCase() === targetOutcomeLabel
                        );
                        const matchedPrice = matched ? Number(matched.price) : 0.5;
                        clobCancelledCandidate = {
                            payoutPricePerShare:
                                Number.isFinite(matchedPrice) && matchedPrice > 0
                                    ? matchedPrice
                                    : 0.5,
                        };
                    }
                }
            } else if (Array.isArray(clobData.tokens)) {
                const matched = clobData.tokens.find(
                    (t) => t.outcome?.trim().toLowerCase() === targetOutcomeLabel
                );
                const p = matched?.price !== undefined ? Number(matched.price) : NaN;
                if (Number.isFinite(p) && p > 0 && p < 1) {
                    currentMarketPrice = p;
                }
            }
        }

        // 2. Interprétation de la réponse Gamma
        if (!resolutionType && gammaMarket) {
            if (gammaMarket.endDate) {
                resolvedEndDate = gammaMarket.endDate;
            } else if (!resolvedEndDate && gammaMarket.endDateIso) {
                resolvedEndDate = gammaMarket.endDateIso;
            }
            if (gammaMarket.closed === true) {
                const winToken = gammaMarket.tokens?.find((t) => t.winner === true);
                if (winToken?.outcome) {
                    isClosed = true;
                    resolutionType = "WIN_LOSS";
                    winningOutcome = winToken.outcome;
                } else {
                    const prices =
                        typeof gammaMarket.outcomePrices === "string"
                            ? JSON.parse(gammaMarket.outcomePrices)
                            : gammaMarket.outcomePrices;
                    const outcomes =
                        typeof gammaMarket.outcomes === "string"
                            ? JSON.parse(gammaMarket.outcomes)
                            : gammaMarket.outcomes;

                    if (Array.isArray(prices) && Array.isArray(outcomes)) {
                        const numericPrices = prices.map((p: string | number) => Number(p));
                        const winIdx = numericPrices.findIndex(
                            (p: number) => Number.isFinite(p) && p >= 0.99
                        );
                        if (winIdx >= 0 && outcomes[winIdx]) {
                            isClosed = true;
                            resolutionType = "WIN_LOSS";
                            winningOutcome = String(outcomes[winIdx]);
                        } else if (
                            (gammaMarket.umaResolutionStatus === "resolved" ||
                                clobCancelledCandidate !== null) &&
                            numericPrices.length > 0 &&
                            numericPrices.every(
                                (p: number) => Number.isFinite(p) && p >= 0 && p < 0.99
                            )
                        ) {
                            const posIdx = outcomes.findIndex(
                                (o: unknown) =>
                                    String(o).trim().toLowerCase() === targetOutcomeLabel
                            );
                            const matchedPrice = posIdx >= 0 ? numericPrices[posIdx] : undefined;
                            isClosed = true;
                            resolutionType = "CANCELLED";
                            payoutPricePerShare =
                                matchedPrice !== undefined && Number.isFinite(matchedPrice)
                                    ? matchedPrice
                                    : (clobCancelledCandidate?.payoutPricePerShare ?? 0.5);
                        }
                    }
                }
            }
        }

        // 3. Si CLOB a clairement indiqué un marché fermé sans gagnant en 50/50 et Gamma n'a pas répondu
        if (!resolutionType && clobCancelledCandidate) {
            isClosed = true;
            resolutionType = "CANCELLED";
            payoutPricePerShare = clobCancelledCandidate.payoutPricePerShare;
        }

        return {
            isClosed,
            resolutionType,
            winningOutcome,
            payoutPricePerShare,
            currentMarketPrice,
            endDate: resolvedEndDate,
        };
    }
}
