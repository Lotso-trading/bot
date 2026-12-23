import type { DetectedTrade, TargetTrader } from "@lotso-trading/shared";
import { latencyTelemetry } from "../../common/latency-telemetry.ts";
import type { ITrackerPort, OnTradeCallback } from "../../domain/ports/tracker.port.ts";
import { Deduplicator } from "../deduplication/deduplicator.ts";
import type { PolygonRpcTrackerAdapter } from "./polygon-rpc-tracker.adapter.ts";
import type { PolymarketApiTrackerAdapter } from "./polymarket-api-tracker.adapter.ts";

export class HybridTrackerAdapter implements ITrackerPort {
    private readonly deduplicator = new Deduplicator();

    constructor(
        private readonly apiTracker: PolymarketApiTrackerAdapter,
        private readonly polygonTracker?: PolygonRpcTrackerAdapter | null
    ) {}

    async start(targets: TargetTrader[], onTrade: OnTradeCallback): Promise<void> {
        const safeCallback: OnTradeCallback = async (trade: DetectedTrade) => {
            // Clé unique par cible et par fill (préserve plusieurs baleines ou legs distincts dans une même tx)
            const dedupKey = trade.transactionHash
                ? `${trade.targetAddress.toLowerCase()}:${trade.transactionHash.toLowerCase()}:${(trade.assetAddress || trade.conditionId).toLowerCase()}:${trade.side}:${trade.sizeShares}:${trade.price}`
                : trade.id;
            if (this.deduplicator.isDuplicate(dedupKey)) {
                return;
            }
            this.deduplicator.markProcessed(dedupKey);
            latencyTelemetry.recordFirstSource(
                trade.source === "POLYGON_RPC" ? "POLYGON_RPC" : "POLYMARKET_API"
            );

            await onTrade(trade);
        };

        const starters: Promise<void>[] = [this.apiTracker.start(targets, safeCallback)];
        if (this.polygonTracker) {
            starters.push(this.polygonTracker.start(targets, safeCallback));
        }
        await Promise.all(starters);
    }

    updateTargets(targets: TargetTrader[]): void {
        this.apiTracker.updateTargets(targets);
        this.polygonTracker?.updateTargets(targets);
    }

    async stop(): Promise<void> {
        const stoppers: Promise<void>[] = [this.apiTracker.stop()];
        if (this.polygonTracker) {
            stoppers.push(this.polygonTracker.stop());
        }
        await Promise.all(stoppers);
    }
}
