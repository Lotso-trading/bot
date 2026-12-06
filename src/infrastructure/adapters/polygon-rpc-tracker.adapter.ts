import type { TargetTrader } from "@lotso-trading/shared";
import { createPublicClient, http, type Log, type PublicClient, webSocket } from "viem";
import { polygonChain } from "../../common/polygon-chain.ts";
import type { ITrackerPort, OnTradeCallback } from "../../domain/ports/tracker.port.ts";

interface RawRpcLog {
    readonly address?: string;
    readonly topics: readonly string[];
    readonly transactionHash?: string | null;
}

export class PolygonRpcTrackerAdapter implements ITrackerPort {
    private targetAddresses: Set<string> = new Set();
    private isRunning = false;
    private client: PublicClient | null = null;
    private unwatch: (() => void) | null = null;
    private readonly debugLogging: boolean;

    // Topic standard de l'événement OrderFilled sur les contrats CTF Polymarket V2
    private readonly orderFilledTopic =
        "0xd543adfd945773f1a62f74f0ee55a5e3b9b1a28262980ba90b1a89f2ea84d8ee";

    constructor(
        private readonly rpcUrl: string,
        private readonly exchangeAddress: string,
        private readonly wsRpcUrl?: string
    ) {
        this.debugLogging = Deno.env.get("DEBUG_POLYGON_RPC") === "true";
    }

    async start(targets: TargetTrader[], onTrade: OnTradeCallback): Promise<void> {
        this.updateTargets(targets);
        this.isRunning = true;

        const useWebSocket = Boolean(
            this.wsRpcUrl &&
                (this.wsRpcUrl.startsWith("ws://") || this.wsRpcUrl.startsWith("wss://"))
        );

        try {
            const transport =
                useWebSocket && this.wsRpcUrl ? webSocket(this.wsRpcUrl) : http(this.rpcUrl);
            this.client = createPublicClient({
                chain: polygonChain,
                transport,
            });

            console.log(
                useWebSocket
                    ? `[PolygonRpcTracker] Connecté au flux WebSocket Polygon (${this.wsRpcUrl})`
                    : `[PolygonRpcTracker] Connecté au RPC Polygon (${this.rpcUrl})`
            );

            let lastBlock = await this.client.getBlockNumber();

            this.unwatch = this.client.watchBlockNumber({
                emitMissed: false,
                pollingInterval: 2_000,
                onBlockNumber: async (currentBlock: bigint) => {
                    if (!this.isRunning || !this.client || currentBlock <= lastBlock) return;
                    if (this.targetAddresses.size === 0) {
                        lastBlock = currentBlock;
                        return;
                    }

                    const fromBlock = lastBlock + 1n;
                    try {
                        const logs = (await this.client.request({
                            method: "eth_getLogs",
                            params: [
                                {
                                    address: this.exchangeAddress as `0x${string}`,
                                    fromBlock: `0x${fromBlock.toString(16)}`,
                                    toBlock: `0x${currentBlock.toString(16)}`,
                                    topics: [this.orderFilledTopic as `0x${string}`],
                                },
                            ],
                        })) as Array<Log | RawRpcLog>;

                        lastBlock = currentBlock;

                        for (const log of logs) {
                            this.handleLog(log, onTrade);
                        }
                    } catch (_err: unknown) {
                        // Erreur RPC temporaire ignorée
                    }
                },
            });
        } catch (err: unknown) {
            console.warn(
                "[PolygonRpcTracker] Impossible d'initialiser le provider RPC Polygon:",
                err
            );
        }
    }

    updateTargets(targets: TargetTrader[]): void {
        this.targetAddresses.clear();
        for (const t of targets) {
            if (t.enabled) {
                this.targetAddresses.add(t.address.toLowerCase());
                if (t.proxyAddress) {
                    this.targetAddresses.add(t.proxyAddress.toLowerCase());
                }
            }
        }
    }

    async stop(): Promise<void> {
        this.isRunning = false;
        if (this.unwatch) {
            try {
                this.unwatch();
            } catch (_err: unknown) {
                // Ignoré
            }
            this.unwatch = null;
        }
        this.client = null;
        console.log("[PolygonRpcTracker] Arrêt de l'écouteur Polygon RPC");
    }

    private handleLog(log: Log | RawRpcLog, _onTrade: OnTradeCallback): void {
        try {
            // Les indexés sont dans topics: topic[1] = maker, topic[2] = taker
            const topic1 = log.topics[1];
            const topic2 = log.topics[2];
            const maker =
                topic1 && topic1.length >= 42 ? `0x${topic1.slice(-40).toLowerCase()}` : "";
            const taker =
                topic2 && topic2.length >= 42 ? `0x${topic2.slice(-40).toLowerCase()}` : "";

            const matchedTarget = this.targetAddresses.has(maker)
                ? maker
                : this.targetAddresses.has(taker)
                  ? taker
                  : null;

            if (!matchedTarget) return;

            // Note de sécurité : L'événement OrderFilled on-chain nécessite un décodage complet de l'ABI
            // (extraction de makerAssetId / takerAssetId) et une résolution du conditionId via le token ID.
            if (this.debugLogging) {
                console.log(
                    `[PolygonRpcTracker] Événement on-chain détecté pour ${matchedTarget} (tx: ${(log.transactionHash ?? "").slice(0, 10)}...) - Décodage ABI en attente`
                );
            }
        } catch (_err: unknown) {
            // Ignoré
        }
    }
}
