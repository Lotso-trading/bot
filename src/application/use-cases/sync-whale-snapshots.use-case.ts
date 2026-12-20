import type { TargetTrader } from "@lotso-trading/shared";
import { mapWithConcurrency } from "../../common/async-pool.ts";
import { fetchJson } from "../../common/http-client.ts";
import type { IApiClientPort } from "../../domain/ports/api-client.port.ts";

export type WhaleSnapshotSource = "USER_PNL_SERIES" | "LIVE_SNAPSHOT";

export interface WhaleSnapshotPayloadItem {
    readonly targetAddress: string;
    readonly walletAddress: string;
    readonly timestamp: number;
    readonly realizedPnlUsdc: number;
    readonly unrealizedPnlUsdc?: number | null;
    readonly totalPnlUsdc: number;
    readonly volumeUsdc: number;
    readonly tradeCount: number;
    readonly positionsValueUsdc?: number | null;
    readonly biggestWinUsdc?: number | null;
    readonly source: WhaleSnapshotSource;
}

export interface SyncWhaleSnapshotsResult {
    readonly targetsSynced: number;
    readonly snapshotsSent: number;
}

const DEFAULT_SYNC_INTERVAL_MS = 10 * 60 * 1000;
const UPLOAD_BATCH_SIZE = 250;

function toFiniteNumber(raw: unknown): number | null {
    if (raw === null || raw === undefined || raw === "") return null;
    const num = Number(raw);
    return Number.isFinite(num) ? num : null;
}

function toMs(raw: unknown): number | null {
    const num = toFiniteNumber(raw);
    if (num === null || num <= 0) return null;
    return num < 100_000_000_000 ? num * 1000 : num;
}

function round2(value: number): number {
    return Math.round(value * 100) / 100;
}

function unwrapDataPayload(raw: unknown): Record<string, unknown> | null {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const obj = raw as Record<string, unknown>;
    const inner = obj.data;
    if (inner && typeof inner === "object" && !Array.isArray(inner)) {
        return inner as Record<string, unknown>;
    }
    if (inner === null) return null;
    return obj;
}

function parseUserPnlPoint(
    raw: unknown,
    targetAddress: string,
    walletAddress: string,
    source: WhaleSnapshotSource = "USER_PNL_SERIES"
): WhaleSnapshotPayloadItem | null {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const obj = raw as Record<string, unknown>;
    const timestamp = toMs(obj.timestamp);
    if (timestamp === null) return null;

    const realized = toFiniteNumber(obj.realized_pnl ?? obj.realizedPnl) ?? 0;
    const unrealized = toFiniteNumber(obj.unrealized_pnl ?? obj.unrealizedPnl);
    const economic = toFiniteNumber(obj.economic_pnl ?? obj.economicPnl);
    const positionPnl = toFiniteNumber(obj.position_pnl ?? obj.positionPnl);
    const tradePnl = toFiniteNumber(obj.trade_pnl ?? obj.tradePnl);
    const totalPnl =
        economic ?? positionPnl ?? tradePnl ?? realized + (unrealized !== null ? unrealized : 0);
    const volumeUsdc = Math.max(
        0,
        toFiniteNumber(obj.volume_usdc ?? obj.volumeUsdc ?? obj.volume) ?? 0
    );
    const tradeCount = Math.max(
        0,
        Math.floor(toFiniteNumber(obj.trade_count ?? obj.tradeCount) ?? 0)
    );

    return {
        targetAddress,
        walletAddress,
        timestamp,
        realizedPnlUsdc: round2(realized),
        ...(unrealized !== null
            ? { unrealizedPnlUsdc: round2(unrealized) }
            : { unrealizedPnlUsdc: null }),
        totalPnlUsdc: round2(totalPnl),
        volumeUsdc: round2(volumeUsdc),
        tradeCount,
        source,
    };
}

export class SyncWhaleSnapshotsUseCase {
    private readonly lastSyncedAtByTarget = new Map<string, number>();
    private readonly backfilledTargets = new Set<string>();
    private inFlightPromise: Promise<SyncWhaleSnapshotsResult> | null = null;

    constructor(
        private readonly apiClient: IApiClientPort,
        private dataApiUrl = "https://data-api.polymarket.com",
        private readonly syncIntervalMs = DEFAULT_SYNC_INTERVAL_MS,
        private readonly concurrency = 2,
        private readonly nowFn: () => number = () => Date.now()
    ) {}

    setDataApiUrl(dataApiUrl: string): void {
        const trimmed = dataApiUrl.trim();
        if (trimmed) {
            this.dataApiUrl = trimmed;
        }
    }

    private getV2BaseUrl(): string {
        const clean = this.dataApiUrl.trim().replace(/\/+$/, "");
        return clean.includes("/v2") ? clean : `${clean}/v2`;
    }

    async execute(options?: { force?: boolean }): Promise<SyncWhaleSnapshotsResult> {
        if (this.inFlightPromise) {
            return await this.inFlightPromise;
        }
        this.inFlightPromise = this.runSync(Boolean(options?.force)).finally(() => {
            this.inFlightPromise = null;
        });
        return await this.inFlightPromise;
    }

    private async runSync(force: boolean): Promise<SyncWhaleSnapshotsResult> {
        if (!this.apiClient.recordWhaleSnapshots) {
            return { targetsSynced: 0, snapshotsSent: 0 };
        }

        const now = this.nowFn();
        const targets = (await this.apiClient.getActiveTargets()).filter((t) => t.enabled);
        const dueTargets = targets.filter((t) => {
            if (force) return true;
            const last = this.lastSyncedAtByTarget.get(t.address.toLowerCase()) ?? 0;
            return now - last >= this.syncIntervalMs;
        });

        if (dueTargets.length === 0) {
            return { targetsSynced: 0, snapshotsSent: 0 };
        }

        const results = await mapWithConcurrency(dueTargets, this.concurrency, (target) =>
            this.syncSingleTarget(target, now)
        );

        let targetsSynced = 0;
        let snapshotsSent = 0;
        for (const r of results) {
            if (r > 0) {
                targetsSynced += 1;
                snapshotsSent += r;
            }
        }
        return { targetsSynced, snapshotsSent };
    }

    private async syncSingleTarget(target: TargetTrader, nowMs: number): Promise<number> {
        const targetAddress = target.address.trim().toLowerCase();
        const walletAddress = (target.proxyAddress || target.address).trim().toLowerCase();
        const needsBackfill = !this.backfilledTargets.has(targetAddress);
        const baseUrl = this.getV2BaseUrl();

        const byTimestamp = new Map<number, WhaleSnapshotPayloadItem>();
        const addItem = (item: WhaleSnapshotPayloadItem | null) => {
            if (!item) return;
            const prev = byTimestamp.get(item.timestamp);
            if (!prev) {
                byTimestamp.set(item.timestamp, item);
                return;
            }
            byTimestamp.set(item.timestamp, {
                ...prev,
                ...item,
                positionsValueUsdc: item.positionsValueUsdc ?? prev.positionsValueUsdc,
                biggestWinUsdc: item.biggestWinUsdc ?? prev.biggestWinUsdc,
            });
        };

        const pnlQueries: Array<{ interval: string; fidelity: string }> = needsBackfill
            ? [
                  { interval: "max", fidelity: "1d" },
                  { interval: "1m", fidelity: "1h" },
              ]
            : [{ interval: "1d", fidelity: "1h" }];

        const [pnlResponses, valueResp, statsResp] = await Promise.all([
            Promise.allSettled(
                pnlQueries.map((q) =>
                    fetchJson<unknown>(`${baseUrl}/user-pnl`, {
                        params: {
                            user: walletAddress,
                            interval: q.interval,
                            fidelity: q.fidelity,
                        },
                        timeoutMs: 6000,
                    })
                )
            ),
            fetchJson<unknown>(`${baseUrl}/value`, {
                params: { user: walletAddress },
                timeoutMs: 5000,
            }).catch(() => null),
            fetchJson<unknown>(`${baseUrl}/user-stats`, {
                params: { user: walletAddress },
                timeoutMs: 5000,
            }).catch(() => null),
        ]);

        let anyPnlOk = false;
        for (const res of pnlResponses) {
            if (res.status !== "fulfilled") continue;
            const data = unwrapDataPayload(res.value);
            if (!data || !Array.isArray(data.points)) continue;
            anyPnlOk = true;
            for (const rawPt of data.points) {
                addItem(parseUserPnlPoint(rawPt, targetAddress, walletAddress, "USER_PNL_SERIES"));
            }
        }

        const valueData = unwrapDataPayload(valueResp);
        const positionsValueUsdc = toFiniteNumber(valueData?.value);

        const statsData = unwrapDataPayload(statsResp);
        const biggestWinUsdc = toFiniteNumber(statsData?.biggest_win ?? statsData?.biggestWin);
        const statsTradesCount = toFiniteNumber(statsData?.trades);
        const allTimePnlRaw = statsData?.all_time_pnl ?? statsData?.allTimePnl;
        const allTimePnlItem = parseUserPnlPoint(
            allTimePnlRaw,
            targetAddress,
            walletAddress,
            "LIVE_SNAPSHOT"
        );

        const latestSeriesItem =
            Array.from(byTimestamp.values())
                .sort((a, b) => a.timestamp - b.timestamp)
                .at(-1) ?? null;

        const liveAnchor = allTimePnlItem ?? latestSeriesItem;
        if (
            liveAnchor &&
            (positionsValueUsdc !== null || biggestWinUsdc !== null || allTimePnlItem)
        ) {
            const liveTs = Math.max(nowMs, liveAnchor.timestamp);
            addItem({
                ...liveAnchor,
                timestamp: liveTs,
                tradeCount:
                    statsTradesCount !== null && statsTradesCount >= liveAnchor.tradeCount
                        ? Math.floor(statsTradesCount)
                        : liveAnchor.tradeCount,
                positionsValueUsdc:
                    positionsValueUsdc !== null ? round2(Math.max(0, positionsValueUsdc)) : null,
                biggestWinUsdc:
                    biggestWinUsdc !== null ? round2(Math.max(0, biggestWinUsdc)) : null,
                source: "LIVE_SNAPSHOT",
            });
        }

        const items = Array.from(byTimestamp.values()).sort((a, b) => a.timestamp - b.timestamp);
        if (items.length === 0) {
            // Backoff même si la baleine n'a pas encore de stats publiées pour éviter le spam API
            this.lastSyncedAtByTarget.set(targetAddress, nowMs);
            return 0;
        }

        let uploaded = 0;
        for (let offset = 0; offset < items.length; offset += UPLOAD_BATCH_SIZE) {
            const chunk = items.slice(offset, offset + UPLOAD_BATCH_SIZE);
            try {
                await this.apiClient.recordWhaleSnapshots?.({ items: chunk });
                uploaded += chunk.length;
            } catch (err: unknown) {
                console.warn(
                    `[SyncWhaleSnapshots] Échec upload batch pour ${target.alias}:`,
                    err instanceof Error ? err.message : String(err)
                );
            }
        }

        if (uploaded > 0) {
            this.lastSyncedAtByTarget.set(targetAddress, nowMs);
            if (anyPnlOk) {
                this.backfilledTargets.add(targetAddress);
            }
        }

        return uploaded;
    }
}
