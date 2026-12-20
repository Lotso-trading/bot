import {
    type DetectedTrade,
    PolymarketRawActivityTradeSchema,
    type TargetTrader,
} from "@lotso-trading/shared";
import { mapWithConcurrency } from "../../common/async-pool.ts";
import { fetchJson } from "../../common/http-client.ts";
import {
    extractRawMarketOptionFields,
    normalizeRawActivityItem,
    pickMarketOptionFields,
} from "../../common/market-options.ts";
import type { ITrackerPort, OnTradeCallback } from "../../domain/ports/tracker.port.ts";

const DEFAULT_ACTIVITY_PAGE_LIMIT = 100;
const DEFAULT_FIRST_PAGE_LIMIT = 20;
const DEFAULT_MAX_ACTIVITY_PAGES = 3;
const DEFAULT_CONCURRENCY = 10;
const FIRST_PAGE_TIMEOUT_MS = 1_500;
const NEXT_PAGE_TIMEOUT_MS = 4_000;
const WATERMARK_OVERLAP_MS = 2_000;
const MAX_SEEN_TRADE_IDS = 5_000;

interface PolymarketActivityPagination {
    readonly limit?: number;
    readonly offset?: number;
    readonly has_more?: boolean;
    readonly next_cursor?: string;
}

interface PolymarketActivityResponse {
    readonly data?: unknown[];
    readonly pagination?: PolymarketActivityPagination;
}

export interface PolymarketTrackerOptions {
    readonly firstPageLimit?: number;
    readonly pageLimit?: number;
    readonly maxPages?: number;
}

interface TargetEntry {
    readonly key: string;
    readonly address: string;
    target: TargetTrader;
    readonly firstPageUrl: string;
    readonly nextPageUrlPrefix: string;
}

interface TargetPollResult {
    readonly key: string;
    readonly maxTimestamp: number;
    readonly trades: DetectedTrade[];
}

function extractActivityTimestampMs(item: unknown): number | null {
    if (!item || typeof item !== "object") return null;
    const rawTs = (item as { timestamp?: unknown }).timestamp;
    if (typeof rawTs !== "number" || !Number.isFinite(rawTs) || rawTs <= 0) return null;
    return rawTs < 10_000_000_000 ? rawTs * 1000 : rawTs;
}

function buildDetectedTradeId(params: {
    readonly rawId?: string;
    readonly txHash?: string;
    readonly targetAddress: string;
    readonly outcomeIndex: number;
    readonly side: "BUY" | "SELL";
    readonly size: number;
    readonly price: number;
    readonly timestampMs: number;
}): string {
    const explicitId = params.rawId?.trim();
    if (explicitId) {
        return `det_${explicitId}`;
    }

    const normalizedTarget = params.targetAddress.trim().toLowerCase();
    const normalizedTx = params.txHash?.trim().toLowerCase();
    const fillKey = `${normalizedTarget}_${params.outcomeIndex}_${params.side}_${params.size}_${params.price}`;
    const candidate = normalizedTx
        ? `det_${normalizedTx}_${fillKey}`
        : `det_${params.timestampMs}_${fillKey}`;

    if (candidate.length <= 200) {
        return candidate;
    }

    // Repli compact déterministe <= 200 caractères pour respecter la validation API
    let h1 = 0x811c9dc5;
    let h2 = 0x9e3779b9;
    for (let i = 0; i < candidate.length; i++) {
        const code = candidate.charCodeAt(i);
        h1 = Math.imul(h1 ^ code, 0x01000193) >>> 0;
        h2 = Math.imul(h2 ^ (code + i), 0x85ebca6b) >>> 0;
    }
    const compactHash = `${h1.toString(16).padStart(8, "0")}${h2.toString(16).padStart(8, "0")}`;
    const prefix = normalizedTx ? `det_${normalizedTx.slice(0, 66)}` : `det_${params.timestampMs}`;
    return `${prefix}_${normalizedTarget.slice(0, 42)}_${compactHash}`.slice(0, 200);
}

function parseFreshTradeItem(
    item: unknown,
    target: TargetTrader,
    _address: string,
    effectiveFloor: number
): DetectedTrade | null {
    const normalizedItem = normalizeRawActivityItem(item);
    const parsed = PolymarketRawActivityTradeSchema.safeParse(normalizedItem);
    if (!parsed.success) return null;

    const raw = parsed.data;
    // Filtre défensif strict : ignorer REDEEM, MERGE, SPLIT, CONVERSION, REWARD
    const rawType = raw.type?.trim().toUpperCase();
    if (rawType && rawType !== "TRADE") return null;

    // Un vrai trade possède toujours un côté (BUY/SELL), un prix ]0,1[ et une taille > 0
    if (raw.side !== "BUY" && raw.side !== "SELL") return null;
    if (
        raw.price === undefined ||
        !Number.isFinite(raw.price) ||
        raw.price <= 0 ||
        raw.price >= 1
    ) {
        return null;
    }
    if (raw.size === undefined || !Number.isFinite(raw.size) || raw.size <= 0) {
        return null;
    }

    const outcomeIndex = raw.outcome_index ?? raw.outcomeIndex ?? 0;
    if (outcomeIndex === 999) return null;
    if (raw.outcome !== undefined && raw.outcome.trim() === "") return null;

    // Normalisation timestamp secondes -> millisecondes si besoin
    const timestampMs = raw.timestamp < 10_000_000_000 ? raw.timestamp * 1000 : raw.timestamp;
    if (timestampMs < effectiveFloor) return null;

    const conditionId = (
        raw.condition_id ||
        raw.conditionId ||
        raw.market?.condition_id ||
        raw.market?.conditionId ||
        ""
    ).trim();
    if (!conditionId) return null;

    // Rejeter les parlays / combos sports multi-legs (non exposés CLOB/Gamma)
    if (/^0x03[a-fA-F0-9]{30,36}0{24,}$/i.test(conditionId)) return null;

    // Sur /v2/activity, MERGE/CONVERSION renvoient token_id: ""
    const tokenId = raw.token_id?.trim() || raw.asset?.trim() || "";
    if (raw.token_id !== undefined && tokenId === "") return null;

    const marketSlug = raw.slug || raw.market?.slug || "polymarket-market";
    const eventSlug =
        raw.event_slug ||
        raw.eventSlug ||
        raw.market?.event_slug ||
        raw.market?.eventSlug ||
        undefined;
    const marketQuestion = raw.title || raw.market?.question || "Question inconnue";
    const txHash = raw.transaction_hash || raw.transactionHash;
    const endDate =
        raw.endDate ||
        raw.end_date_iso ||
        raw.game_start_time ||
        raw.market?.endDate ||
        raw.market?.end_date_iso ||
        raw.market?.game_start_time;

    const optionFields = extractRawMarketOptionFields(raw as Record<string, unknown>, outcomeIndex);

    return {
        id: buildDetectedTradeId({
            rawId: raw.id,
            txHash,
            targetAddress: target.address,
            outcomeIndex,
            side: raw.side,
            size: raw.size,
            price: raw.price,
            timestampMs,
        }),
        targetAddress: target.address,
        marketSlug,
        eventSlug,
        marketQuestion,
        conditionId,
        endDate,
        assetAddress: tokenId || conditionId,
        outcomeIndex,
        outcomeLabel: optionFields.outcomeLabel,
        ...pickMarketOptionFields(optionFields),
        side: raw.side,
        price: raw.price,
        sizeShares: raw.size,
        sizeUsdc: raw.usdc_size || raw.usdcSize || raw.size * raw.price,
        transactionHash: txHash,
        detectedAt: timestampMs,
        source: "POLYMARKET_API",
    };
}

export class PolymarketApiTrackerAdapter implements ITrackerPort {
    private targets: TargetTrader[] = [];
    private targetEntries = new Map<string, TargetEntry>();
    private targetTimers = new Map<string, ReturnType<typeof setTimeout>>();
    private targetGenerations = new Map<string, number>();
    private nextGeneration = 1;
    private inFlightTargets = new Set<string>();
    private seenTradeIds = new Set<string>();
    private isRunning = false;
    private initialSweepDone = false;
    private onTrade: OnTradeCallback | null = null;
    private lastCheckedByTarget = new Map<string, number>();
    private pollCycleCount = 0;
    private activeRequests = 0;
    private readonly requestWaiters: Array<() => void> = [];
    private readonly firstPageLimit: number;
    private readonly pageLimit: number;
    private readonly maxPages: number;

    constructor(
        private readonly dataApiUrl: string,
        private readonly intervalMs = 500,
        private readonly lookbackMs = 0,
        private readonly concurrency = DEFAULT_CONCURRENCY,
        options?: PolymarketTrackerOptions
    ) {
        this.pageLimit = Math.max(
            1,
            Math.min(DEFAULT_ACTIVITY_PAGE_LIMIT, options?.pageLimit ?? DEFAULT_ACTIVITY_PAGE_LIMIT)
        );
        this.firstPageLimit = Math.max(
            1,
            Math.min(this.pageLimit, options?.firstPageLimit ?? DEFAULT_FIRST_PAGE_LIMIT)
        );
        this.maxPages = Math.max(1, options?.maxPages ?? DEFAULT_MAX_ACTIVITY_PAGES);
    }

    private targetKey(target: TargetTrader): string {
        return (target.proxyAddress || target.address).toLowerCase();
    }

    private buildActivityUrl(address: string, limit: number): string {
        const baseUrl = this.dataApiUrl.includes("/v2")
            ? this.dataApiUrl
            : `${this.dataApiUrl.replace(/\/$/, "")}/v2`;
        const url = new URL(`${baseUrl}/activity`);
        url.searchParams.set("user", address);
        url.searchParams.set("limit", String(limit));
        url.searchParams.set("type", "TRADE");
        return url.toString();
    }

    private markTradeSeen(id: string): void {
        if (this.seenTradeIds.has(id)) return;
        this.seenTradeIds.add(id);
        if (this.seenTradeIds.size > MAX_SEEN_TRADE_IDS) {
            const oldest = this.seenTradeIds.values().next().value;
            if (oldest !== undefined) {
                this.seenTradeIds.delete(oldest);
            }
        }
    }

    private async acquireRequestSlot(): Promise<() => void> {
        const limit = Math.max(1, Math.floor(this.concurrency));
        if (this.activeRequests < limit) {
            this.activeRequests++;
        } else {
            await new Promise<void>((resolve) => {
                this.requestWaiters.push(resolve);
            });
        }
        let released = false;
        return () => {
            if (released) return;
            released = true;
            const next = this.requestWaiters.shift();
            if (next) {
                next();
            } else {
                this.activeRequests = Math.max(0, this.activeRequests - 1);
            }
        };
    }

    private async runWithRequestSlot<T>(fn: () => Promise<T>): Promise<T> {
        const release = await this.acquireRequestSlot();
        try {
            return await fn();
        } finally {
            release();
        }
    }

    private stopTargetScheduler(key: string): void {
        const timer = this.targetTimers.get(key);
        if (timer !== undefined) {
            clearTimeout(timer);
            this.targetTimers.delete(key);
        }
        this.targetGenerations.delete(key);
    }

    private syncWatermarks(targets: TargetTrader[]): void {
        const nowFloor = Date.now() - Math.max(0, this.lookbackMs);
        const activeKeys = new Set<string>();
        for (const t of targets) {
            const key = this.targetKey(t);
            activeKeys.add(key);
            if (!this.lastCheckedByTarget.has(key)) {
                this.lastCheckedByTarget.set(key, nowFloor);
            }
            const existing = this.targetEntries.get(key);
            if (existing) {
                existing.target = t;
            } else {
                const address = t.proxyAddress || t.address;
                this.targetEntries.set(key, {
                    key,
                    address,
                    target: t,
                    firstPageUrl: this.buildActivityUrl(address, this.firstPageLimit),
                    nextPageUrlPrefix: this.buildActivityUrl(address, this.pageLimit),
                });
            }
        }
        for (const key of Array.from(this.targetEntries.keys())) {
            if (!activeKeys.has(key)) {
                this.lastCheckedByTarget.delete(key);
                this.targetEntries.delete(key);
                this.stopTargetScheduler(key);
            }
        }
        for (const key of Array.from(this.lastCheckedByTarget.keys())) {
            if (!activeKeys.has(key)) {
                this.lastCheckedByTarget.delete(key);
            }
        }
    }

    async start(targets: TargetTrader[], onTrade: OnTradeCallback): Promise<void> {
        this.targets = targets.filter((t) => t.enabled);
        this.syncWatermarks(this.targets);
        this.onTrade = onTrade;
        this.isRunning = true;
        this.initialSweepDone = false;

        console.log(
            `[ApiTracker] Démarrage du tracking sur ${this.targets.length} cible(s) (polling ${this.intervalMs}ms, concurrence ${this.concurrency})`
        );

        try {
            const targetsSnapshot = Array.from(this.targetEntries.values());
            const results = await mapWithConcurrency(targetsSnapshot, this.concurrency, (entry) =>
                this.fetchFreshTargetActivity(entry)
            );
            await this.dispatchResultsFairly(results, onTrade);
        } catch (err: unknown) {
            console.warn("[ApiTracker] Erreur lors du balayage initial:", err);
        } finally {
            this.initialSweepDone = true;
        }

        if (this.isRunning) {
            this.startMissingSchedulers(true);
        }
    }

    updateTargets(targets: TargetTrader[]): void {
        this.targets = targets.filter((t) => t.enabled);
        this.syncWatermarks(this.targets);
        if (this.isRunning && this.initialSweepDone) {
            this.startMissingSchedulers(false);
        }
        console.log(`[ApiTracker] Liste des cibles mise à jour: ${this.targets.length} active(s)`);
    }

    async stop(): Promise<void> {
        this.isRunning = false;
        this.initialSweepDone = false;
        this.onTrade = null;
        for (const timer of this.targetTimers.values()) {
            clearTimeout(timer);
        }
        this.targetTimers.clear();
        this.targetGenerations.clear();
        console.log("[ApiTracker] Arrêt du tracker");
    }

    private startMissingSchedulers(afterInitialSweep: boolean): void {
        const keysToSchedule = Array.from(this.targetEntries.keys()).filter(
            (key) => !this.targetGenerations.has(key)
        );
        const count = keysToSchedule.length;
        if (count === 0) return;

        for (let i = 0; i < count; i++) {
            const key = keysToSchedule[i];
            if (!key) continue;
            const staggerMs = Math.floor((i * this.intervalMs) / count);
            const initialDelayMs = afterInitialSweep ? this.intervalMs + staggerMs : staggerMs;
            const generation = this.nextGeneration++;
            this.targetGenerations.set(key, generation);
            this.scheduleTarget(key, initialDelayMs, generation);
        }
    }

    private scheduleTarget(key: string, delayMs: number, generation: number): void {
        if (
            !this.isRunning ||
            !this.targetEntries.has(key) ||
            this.targetGenerations.get(key) !== generation
        ) {
            return;
        }
        const existingTimer = this.targetTimers.get(key);
        if (existingTimer !== undefined) {
            clearTimeout(existingTimer);
        }
        const timer = setTimeout(() => {
            this.targetTimers.delete(key);
            void this.runTargetPoll(key, generation);
        }, delayMs);
        this.targetTimers.set(key, timer);
    }

    private async runTargetPoll(key: string, generation: number): Promise<void> {
        const onTrade = this.onTrade;
        const entry = this.targetEntries.get(key);
        if (
            !this.isRunning ||
            !onTrade ||
            !entry ||
            this.targetGenerations.get(key) !== generation ||
            this.inFlightTargets.has(key)
        ) {
            return;
        }

        this.inFlightTargets.add(key);
        const cycleStart = Date.now();
        try {
            const result = await this.fetchFreshTargetActivity(entry);
            if (
                result &&
                this.isRunning &&
                this.onTrade === onTrade &&
                this.targetGenerations.get(key) === generation
            ) {
                await this.dispatchSingleTargetResult(result, onTrade);
            }
        } catch (err: unknown) {
            console.warn("[ApiTracker] Erreur dans la boucle de polling:", err);
        } finally {
            this.inFlightTargets.delete(key);
            if (
                this.isRunning &&
                this.targetEntries.has(key) &&
                this.targetGenerations.get(key) === generation
            ) {
                const elapsedMs = Date.now() - cycleStart;
                const nextDelayMs = Math.max(0, this.intervalMs - elapsedMs);
                this.scheduleTarget(key, nextDelayMs, generation);
            }
        }
    }

    private async dispatchSingleTargetResult(
        result: TargetPollResult,
        onTrade: OnTradeCallback
    ): Promise<void> {
        for (const detected of result.trades) {
            if (!this.isRunning) return;
            if (this.seenTradeIds.has(detected.id)) continue;
            this.markTradeSeen(detected.id);
            const prevTs = this.lastCheckedByTarget.get(result.key) ?? 0;
            if (detected.detectedAt > prevTs) {
                this.lastCheckedByTarget.set(result.key, detected.detectedAt);
            }
            await onTrade(detected);
        }
    }

    private async dispatchResultsFairly(
        results: Array<TargetPollResult | null>,
        onTrade: OnTradeCallback
    ): Promise<void> {
        const activeResults = results.filter((r): r is TargetPollResult =>
            Boolean(r && r.trades.length > 0)
        );
        if (activeResults.length === 0) return;

        // Round-robin équitable avec rotation d'offset : empêche une seule baleine haute fréquence
        // de saturer la file d'attente ou de consommer le cash avant les autres cibles du même tick.
        const startOffset = this.pollCycleCount % activeResults.length;
        this.pollCycleCount++;

        let tradeIdx = 0;
        let dispatchedInRound = true;
        while (dispatchedInRound && this.isRunning) {
            dispatchedInRound = false;
            for (let step = 0; step < activeResults.length; step++) {
                if (!this.isRunning) return;
                const result = activeResults[(startOffset + step) % activeResults.length];
                const detected = result?.trades[tradeIdx];
                if (!result || !detected) continue;

                dispatchedInRound = true;
                if (this.seenTradeIds.has(detected.id)) continue;
                this.markTradeSeen(detected.id);
                const prevTs = this.lastCheckedByTarget.get(result.key) ?? 0;
                if (detected.detectedAt > prevTs) {
                    this.lastCheckedByTarget.set(result.key, detected.detectedAt);
                }
                await onTrade(detected);
            }
            tradeIdx++;
        }
    }

    private async fetchFreshTargetActivity(entry: TargetEntry): Promise<TargetPollResult | null> {
        try {
            const { key, address, target } = entry;
            const lastChecked =
                this.lastCheckedByTarget.get(key) ?? Date.now() - Math.max(0, this.lookbackMs);
            const effectiveFloor = Math.max(0, lastChecked - WATERMARK_OVERLAP_MS);
            const freshTrades: DetectedTrade[] = [];
            const seenInPoll = new Set<string>();
            let maxTimestamp = lastChecked;
            const seenCursors = new Set<string>();
            let cursor: string | undefined;
            let pageCount = 0;

            while (pageCount < this.maxPages && this.isRunning) {
                pageCount++;
                let payload: PolymarketActivityResponse | unknown[];
                const requestUrl = cursor
                    ? `${entry.nextPageUrlPrefix}&cursor=${encodeURIComponent(cursor)}`
                    : entry.firstPageUrl;
                const timeoutMs = pageCount === 1 ? FIRST_PAGE_TIMEOUT_MS : NEXT_PAGE_TIMEOUT_MS;
                try {
                    payload = await this.runWithRequestSlot(() => {
                        if (!this.isRunning) {
                            return Promise.reject(new Error("TRACKER_STOPPED"));
                        }
                        return fetchJson<PolymarketActivityResponse | unknown[]>(requestUrl, {
                            timeoutMs,
                        });
                    });
                } catch (err: unknown) {
                    if (pageCount === 1) throw err;
                    break;
                }

                const rawItems = Array.isArray(payload)
                    ? payload
                    : Array.isArray(payload?.data)
                      ? payload.data
                      : [];
                if (rawItems.length === 0) break;

                let pageOldestTimestampMs = Number.POSITIVE_INFINITY;
                let prevTsMs: number | null = null;
                let isConfirmedDescending = false;
                for (const item of rawItems) {
                    // Pré-filtrage sur le timestamp brut avant Zod.safeParse pour éviter de parser l'historique déjà traité
                    const preTsMs = extractActivityTimestampMs(item);
                    if (preTsMs !== null) {
                        if (preTsMs < pageOldestTimestampMs) {
                            pageOldestTimestampMs = preTsMs;
                        }
                        if (prevTsMs !== null) {
                            if (preTsMs < prevTsMs) {
                                isConfirmedDescending = true;
                            } else if (preTsMs > prevTsMs) {
                                isConfirmedDescending = false;
                            }
                        }
                        prevTsMs = preTsMs;
                        if (preTsMs < effectiveFloor) {
                            if (isConfirmedDescending) {
                                break;
                            }
                            continue;
                        }
                    }

                    const detected = parseFreshTradeItem(item, target, address, effectiveFloor);
                    if (!detected) continue;
                    if (this.seenTradeIds.has(detected.id) || seenInPoll.has(detected.id)) {
                        continue;
                    }
                    seenInPoll.add(detected.id);

                    freshTrades.push(detected);
                    if (detected.detectedAt > maxTimestamp) {
                        maxTimestamp = detected.detectedAt;
                    }
                }

                const pagination = Array.isArray(payload) ? undefined : payload?.pagination;
                const nextCursor =
                    typeof pagination?.next_cursor === "string"
                        ? pagination.next_cursor.trim()
                        : "";
                const hasMore = Boolean(pagination?.has_more) && nextCursor.length > 0;
                const reachedWatermark =
                    Number.isFinite(pageOldestTimestampMs) &&
                    pageOldestTimestampMs < effectiveFloor;

                if (!hasMore || reachedWatermark || seenCursors.has(nextCursor)) {
                    break;
                }
                seenCursors.add(nextCursor);
                cursor = nextCursor;
            }

            if (freshTrades.length === 0) return null;

            // Traitement chronologique (du plus ancien au plus récent)
            freshTrades.sort((a, b) => a.detectedAt - b.detectedAt);
            return { key, maxTimestamp, trades: freshTrades };
        } catch (_err: unknown) {
            // Échec temporaire ignoré (rate limit ou réseau)
            return null;
        }
    }
}
