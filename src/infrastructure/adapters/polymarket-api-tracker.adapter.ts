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

interface TargetPollResult {
    readonly key: string;
    readonly maxTimestamp: number;
    readonly trades: DetectedTrade[];
}

export class PolymarketApiTrackerAdapter implements ITrackerPort {
    private targets: TargetTrader[] = [];
    private isRunning = false;
    private intervalTimer: ReturnType<typeof setTimeout> | null = null;
    private lastCheckedByTarget = new Map<string, number>();

    constructor(
        private readonly dataApiUrl: string,
        private readonly intervalMs = 500,
        private readonly lookbackMs = 0,
        private readonly concurrency = 5
    ) {}

    private targetKey(target: TargetTrader): string {
        return (target.proxyAddress || target.address).toLowerCase();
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
        }
        for (const key of this.lastCheckedByTarget.keys()) {
            if (!activeKeys.has(key)) {
                this.lastCheckedByTarget.delete(key);
            }
        }
    }

    async start(targets: TargetTrader[], onTrade: OnTradeCallback): Promise<void> {
        this.targets = targets.filter((t) => t.enabled);
        this.syncWatermarks(this.targets);
        this.isRunning = true;

        console.log(
            `[ApiTracker] Démarrage du tracking sur ${this.targets.length} cible(s) (polling ${this.intervalMs}ms, concurrence ${this.concurrency})`
        );

        await this.runLoop(onTrade);
    }

    updateTargets(targets: TargetTrader[]): void {
        this.targets = targets.filter((t) => t.enabled);
        this.syncWatermarks(this.targets);
        console.log(`[ApiTracker] Liste des cibles mise à jour: ${this.targets.length} active(s)`);
    }

    async stop(): Promise<void> {
        this.isRunning = false;
        if (this.intervalTimer !== null) {
            clearTimeout(this.intervalTimer);
            this.intervalTimer = null;
        }
        console.log("[ApiTracker] Arrêt du tracker");
    }

    private async runLoop(onTrade: OnTradeCallback): Promise<void> {
        if (!this.isRunning) return;

        try {
            const targetsSnapshot = this.targets;
            const results = await mapWithConcurrency(targetsSnapshot, this.concurrency, (target) =>
                this.fetchFreshTargetActivity(target)
            );

            for (const result of results) {
                if (!this.isRunning) break;
                if (!result || result.trades.length === 0) continue;

                this.lastCheckedByTarget.set(result.key, result.maxTimestamp);
                for (const detected of result.trades) {
                    if (!this.isRunning) break;
                    await onTrade(detected);
                }
            }
        } catch (err: unknown) {
            console.warn("[ApiTracker] Erreur dans la boucle de polling:", err);
        }

        if (this.isRunning) {
            this.intervalTimer = setTimeout(() => this.runLoop(onTrade), this.intervalMs);
        }
    }

    private async fetchFreshTargetActivity(target: TargetTrader): Promise<TargetPollResult | null> {
        try {
            const address = target.proxyAddress || target.address;
            const baseUrl = this.dataApiUrl.includes("/v2")
                ? this.dataApiUrl
                : `${this.dataApiUrl.replace(/\/$/, "")}/v2`;

            const payload = await fetchJson<{ data?: unknown[] } | unknown[]>(
                `${baseUrl}/activity`,
                {
                    params: {
                        user: address,
                        limit: 10,
                        type: "TRADE",
                    },
                    timeoutMs: 4000,
                }
            );

            const rawItems = Array.isArray(payload)
                ? payload
                : Array.isArray((payload as { data?: unknown[] })?.data)
                  ? (payload as { data: unknown[] }).data
                  : [];

            if (!rawItems || rawItems.length === 0) return null;

            const key = this.targetKey(target);
            const lastChecked =
                this.lastCheckedByTarget.get(key) ?? Date.now() - Math.max(0, this.lookbackMs);
            const freshTrades: DetectedTrade[] = [];
            let maxTimestamp = lastChecked;

            for (const item of rawItems) {
                // Pré-filtrage sur le timestamp brut avant Zod.safeParse pour éviter de parser l'historique déjà traité
                const rawTs = (item as { timestamp?: unknown } | null)?.timestamp;
                if (typeof rawTs === "number" && Number.isFinite(rawTs)) {
                    const preTsMs = rawTs < 10_000_000_000 ? rawTs * 1000 : rawTs;
                    if (preTsMs <= lastChecked) continue;
                }

                const normalizedItem = normalizeRawActivityItem(item);
                const parsed = PolymarketRawActivityTradeSchema.safeParse(normalizedItem);
                if (!parsed.success) continue;

                const raw = parsed.data;
                // Filtre défensif strict : ignorer REDEEM, MERGE, SPLIT, CONVERSION, REWARD
                const rawType = raw.type?.trim().toUpperCase();
                if (rawType && rawType !== "TRADE") continue;

                // Un vrai trade possède toujours un côté (BUY/SELL), un prix ]0,1[ et une taille > 0
                if (raw.side !== "BUY" && raw.side !== "SELL") continue;
                if (
                    raw.price === undefined ||
                    !Number.isFinite(raw.price) ||
                    raw.price <= 0 ||
                    raw.price >= 1
                ) {
                    continue;
                }
                if (raw.size === undefined || !Number.isFinite(raw.size) || raw.size <= 0) {
                    continue;
                }

                const outcomeIndex = raw.outcome_index ?? raw.outcomeIndex ?? 0;
                if (outcomeIndex === 999) continue;
                if (raw.outcome !== undefined && raw.outcome.trim() === "") continue;

                // Normalisation timestamp secondes -> millisecondes si besoin
                const timestampMs =
                    raw.timestamp < 10000000000 ? raw.timestamp * 1000 : raw.timestamp;
                if (timestampMs <= lastChecked) continue;

                const conditionId = (
                    raw.condition_id ||
                    raw.conditionId ||
                    raw.market?.condition_id ||
                    raw.market?.conditionId ||
                    ""
                ).trim();
                if (!conditionId) continue;

                // Rejeter les parlays / combos sports multi-legs (non exposés CLOB/Gamma)
                if (/^0x03[a-fA-F0-9]{30,36}0{24,}$/i.test(conditionId)) continue;

                // Sur /v2/activity, MERGE/CONVERSION renvoient token_id: ""
                const tokenId = raw.token_id?.trim() || raw.asset?.trim() || "";
                if (raw.token_id !== undefined && tokenId === "") continue;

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

                const optionFields = extractRawMarketOptionFields(
                    raw as Record<string, unknown>,
                    outcomeIndex
                );

                freshTrades.push({
                    id: `det_${raw.id || txHash || `${address}_${timestampMs}`}`,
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
                });

                if (timestampMs > maxTimestamp) {
                    maxTimestamp = timestampMs;
                }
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
