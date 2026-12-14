import type { RiskConfig, TargetTrader } from "@lotso-trading/shared";

const MS_PER_DAY = 86_400_000;
const POSITIVE_CACHE_TTL_MS = 6 * 3600_000;
const NEGATIVE_CACHE_TTL_MS = 2 * 60_000;
const MAX_CACHE_ENTRIES = 5000;

export type RiskConfigWithHorizon = RiskConfig & { maxResolutionDays?: number };
export type TargetWithHorizon = Partial<TargetTrader> & { maxResolutionDays?: number | null };

/**
 * Résout la limite maximale de jours avant résolution pour une cible (ou 0 si illimité).
 */
export function resolveEffectiveMaxResolutionDays(
    riskConfig: RiskConfigWithHorizon,
    target?: TargetWithHorizon | null
): number {
    const raw =
        target?.maxResolutionDays !== undefined && target.maxResolutionDays !== null
            ? target.maxResolutionDays
            : (riskConfig.maxResolutionDays ?? 0);
    const num = Number(raw);
    return Number.isFinite(num) && num > 0 ? num : 0;
}

/**
 * Évalue si la date de résolution d'un marché respecte la fenêtre maximale configurée.
 */
export function evaluateResolutionHorizon(
    endDate: string | undefined,
    maxResolutionDays: number,
    nowMs = Date.now()
): { readonly isValid: true } | { readonly isValid: false; readonly reason: string } {
    if (maxResolutionDays <= 0 || !endDate) {
        return { isValid: true };
    }
    const endMs = Date.parse(endDate);
    if (!Number.isFinite(endMs)) {
        return { isValid: true };
    }
    const daysRemaining = (endMs - nowMs) / MS_PER_DAY;
    if (daysRemaining > maxResolutionDays) {
        return {
            isValid: false,
            reason: `HORIZON_TROP_LOINTAIN (Fin dans ${daysRemaining.toFixed(1)}j > Max: ${maxResolutionDays}j [${endDate.slice(0, 10)}])`,
        };
    }
    return { isValid: true };
}

interface CacheEntry {
    readonly endDate: string | undefined;
    readonly expiresAt: number;
}

/**
 * Résout et met en cache l'`endDate` d'un marché via CLOB API puis Gamma API
 * lorsque le flux Polymarket `/v2/activity` ne fournit pas la date de fin.
 */
export class MarketHorizonResolver {
    private clobApiUrl: string;
    private readonly gammaApiUrl: string;
    private readonly cache = new Map<string, CacheEntry>();
    private readonly inFlight = new Map<string, Promise<string | undefined>>();

    constructor(
        clobApiUrl = "https://clob.polymarket.com",
        gammaApiUrl = "https://gamma-api.polymarket.com"
    ) {
        this.clobApiUrl = clobApiUrl.replace(/\/+$/, "");
        this.gammaApiUrl = gammaApiUrl.replace(/\/+$/, "");
    }

    setClobApiUrl(url: string): void {
        const normalized = url.replace(/\/+$/, "");
        if (normalized !== this.clobApiUrl) {
            this.clobApiUrl = normalized;
            this.cache.clear();
        }
    }

    async resolveEndDate(conditionId: string): Promise<string | undefined> {
        const key = conditionId.trim().toLowerCase();
        if (!key || key === "0x") return undefined;

        const now = Date.now();
        const cached = this.cache.get(key);
        if (cached && now < cached.expiresAt) {
            return cached.endDate;
        }

        const pending = this.inFlight.get(key);
        if (pending) {
            return await pending;
        }

        const task = this.fetchEndDateFromPolymarket(conditionId, key).finally(() => {
            this.inFlight.delete(key);
        });
        this.inFlight.set(key, task);
        return await task;
    }

    private setCached(key: string, endDate: string | undefined): void {
        if (this.cache.size >= MAX_CACHE_ENTRIES) {
            const oldestKey = this.cache.keys().next().value;
            if (oldestKey) this.cache.delete(oldestKey);
        }
        this.cache.set(key, {
            endDate,
            expiresAt: Date.now() + (endDate ? POSITIVE_CACHE_TTL_MS : NEGATIVE_CACHE_TTL_MS),
        });
    }

    private async fetchEndDateFromPolymarket(
        conditionId: string,
        key: string
    ): Promise<string | undefined> {
        let resolved: string | undefined;

        try {
            const clobRes = await fetch(`${this.clobApiUrl}/markets/${conditionId}`, {
                signal: AbortSignal.timeout(2500),
            });
            if (clobRes.ok) {
                const json = (await clobRes.json()) as {
                    data?: Array<{ end_date_iso?: string | null; game_start_time?: string | null }>;
                    end_date_iso?: string | null;
                    game_start_time?: string | null;
                };
                const item = Array.isArray(json?.data) ? json.data[0] : json;
                const rawDate = item?.end_date_iso || item?.game_start_time;
                if (typeof rawDate === "string" && rawDate.trim().length > 0) {
                    resolved = rawDate.trim();
                }
            }
        } catch {
            // Fallback vers Gamma
        }

        if (!resolved && /^0x[a-f0-9]{64,}$/i.test(conditionId)) {
            try {
                const gammaRes = await fetch(
                    `${this.gammaApiUrl}/markets?condition_ids=${conditionId}`,
                    { signal: AbortSignal.timeout(2500) }
                );
                if (gammaRes.ok) {
                    const list = (await gammaRes.json()) as Array<{
                        conditionId?: string;
                        endDate?: string | null;
                        endDateIso?: string | null;
                    }>;
                    const match = Array.isArray(list)
                        ? (list.find((m) => m?.conditionId?.toLowerCase() === key) ?? list[0])
                        : undefined;
                    const rawDate = match?.endDate || match?.endDateIso;
                    if (typeof rawDate === "string" && rawDate.trim().length > 0) {
                        resolved = rawDate.trim();
                    }
                }
            } catch {
                // Non bloquant
            }
        }

        this.setCached(key, resolved);
        return resolved;
    }
}
