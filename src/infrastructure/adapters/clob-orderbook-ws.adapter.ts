import { WebSocket as WsClient } from "ws";
import {
    type OrderBookLevel,
    type OrderBookSnapshot,
    parseOrderBookSnapshot,
} from "../../common/orderbook-slippage.ts";

export const DEFAULT_CLOB_WS_URL = "wss://ws-subscriptions-clob.polymarket.com/ws/market";
export const DEFAULT_CLOB_WS_MAX_ASSETS = 200;
export const DEFAULT_CLOB_WS_PING_INTERVAL_MS = 10_000;
export const DEFAULT_CLOB_WS_MAX_AGE_MS = 10_000;
export const DEFAULT_CLOB_WS_RECONNECT_BASE_MS = 1_000;
export const DEFAULT_CLOB_WS_RECONNECT_MAX_MS = 30_000;

const PRICE_MATCH_EPSILON = 1e-9;

export interface ClobWsClientLike {
    on(event: string, listener: (...args: unknown[]) => void): unknown;
    send(data: string): void;
    close(): void;
}

export type ClobWsClientFactory = (url: string) => ClobWsClientLike;
export type OrderBookUpdateListener = (assetId: string, snapshot: OrderBookSnapshot) => void;

export interface ClobOrderBookWsOptions {
    readonly wsUrl?: string;
    readonly maxAssets?: number;
    readonly pingIntervalMs?: number;
    readonly defaultMaxAgeMs?: number;
    readonly reconnectBaseDelayMs?: number;
    readonly reconnectMaxDelayMs?: number;
    readonly socketFactory?: ClobWsClientFactory;
    readonly now?: () => number;
    readonly debugLogging?: boolean;
}

interface CachedOrderBookEntry {
    snapshot: OrderBookSnapshot;
    updatedAt: number;
}

interface RawPriceChangeItem {
    readonly asset_id?: unknown;
    readonly assetId?: unknown;
    readonly price?: unknown;
    readonly size?: unknown;
    readonly side?: unknown;
}

function roundToDecimals(value: number, decimals = 4): number {
    const factor = 10 ** decimals;
    return Math.round(value * factor) / factor;
}

function decodeWsMessageText(rawData: unknown): string {
    if (typeof rawData === "string") return rawData;
    if (rawData instanceof Uint8Array) {
        return new TextDecoder().decode(rawData);
    }
    return String(rawData ?? "");
}

function normalizeAssetId(value: unknown): string | null {
    if (typeof value !== "string") return null;
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
}

function parseBookSide(rawSide: unknown): "BID" | "ASK" | null {
    if (typeof rawSide !== "string") return null;
    const upper = rawSide.trim().toUpperCase();
    if (upper === "BUY" || upper === "B" || upper === "BID") return "BID";
    if (upper === "SELL" || upper === "S" || upper === "ASK") return "ASK";
    return null;
}

function applyLevelDelta(
    levels: readonly OrderBookLevel[],
    price: number,
    size: number,
    isBid: boolean
): OrderBookLevel[] {
    const next = levels.slice();
    const existingIndex = next.findIndex(
        (lvl) => Math.abs(lvl.price - price) < PRICE_MATCH_EPSILON
    );

    if (size === 0) {
        if (existingIndex >= 0) {
            next.splice(existingIndex, 1);
        }
        return next;
    }

    if (existingIndex >= 0) {
        next[existingIndex] = { price, size };
    } else {
        next.push({ price, size });
    }

    next.sort((a, b) => (isBid ? b.price - a.price : a.price - b.price));
    return next;
}

/**
 * Cache temps réel de carnets Polymarket connecté au flux public CLOB Market WebSocket.
 * En cas d'absence ou de fraîcheur dépassée (`maxAgeMs`), `getSnapshot` renvoie `null`
 * afin que l'exécuteur se replie automatiquement sur l'endpoint REST `/book`.
 */
export class ClobOrderBookWsAdapter {
    private readonly wsUrl: string;
    private readonly maxAssets: number;
    private readonly pingIntervalMs: number;
    private readonly defaultMaxAgeMs: number;
    private readonly reconnectBaseDelayMs: number;
    private readonly reconnectMaxDelayMs: number;
    private readonly createSocket: ClobWsClientFactory;
    private readonly now: () => number;
    private readonly debugLogging: boolean;

    private socket: ClobWsClientLike | null = null;
    private isRunning = false;
    private isSocketOpen = false;
    private hasSentInitialSubscribe = false;
    private pingTimer: ReturnType<typeof setInterval> | null = null;
    private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    private reconnectAttempts = 0;

    private readonly subscribedAssets = new Set<string>();
    private readonly cache = new Map<string, CachedOrderBookEntry>();
    private readonly bookUpdateListeners = new Set<OrderBookUpdateListener>();

    constructor(options: ClobOrderBookWsOptions = {}) {
        this.wsUrl = options.wsUrl?.trim() || DEFAULT_CLOB_WS_URL;
        this.maxAssets = Math.max(1, options.maxAssets ?? DEFAULT_CLOB_WS_MAX_ASSETS);
        this.pingIntervalMs = Math.max(
            1_000,
            options.pingIntervalMs ?? DEFAULT_CLOB_WS_PING_INTERVAL_MS
        );
        this.defaultMaxAgeMs = Math.max(0, options.defaultMaxAgeMs ?? DEFAULT_CLOB_WS_MAX_AGE_MS);
        this.reconnectBaseDelayMs = Math.max(
            100,
            options.reconnectBaseDelayMs ?? DEFAULT_CLOB_WS_RECONNECT_BASE_MS
        );
        this.reconnectMaxDelayMs = Math.max(
            this.reconnectBaseDelayMs,
            options.reconnectMaxDelayMs ?? DEFAULT_CLOB_WS_RECONNECT_MAX_MS
        );
        this.createSocket =
            options.socketFactory ?? ((url) => new WsClient(url) as unknown as ClobWsClientLike);
        this.now = options.now ?? (() => Date.now());
        this.debugLogging = options.debugLogging ?? false;
    }

    start(): void {
        if (this.isRunning) return;
        this.isRunning = true;
        this.openSocket();
    }

    stop(): void {
        if (
            !this.isRunning &&
            !this.socket &&
            this.reconnectTimer === null &&
            this.pingTimer === null
        ) {
            return;
        }
        this.isRunning = false;
        this.isSocketOpen = false;
        this.hasSentInitialSubscribe = false;
        this.clearPingTimer();
        if (this.reconnectTimer !== null) {
            clearTimeout(this.reconnectTimer);
            this.reconnectTimer = null;
        }
        if (this.socket) {
            try {
                this.socket.close();
            } catch {
                // Ignoré lors de la fermeture
            }
            this.socket = null;
        }
    }

    subscribeAssets(assetIds: readonly string[]): void {
        const added: string[] = [];
        for (const rawId of assetIds) {
            const id = normalizeAssetId(rawId);
            if (!id || this.subscribedAssets.has(id)) continue;
            if (this.subscribedAssets.size >= this.maxAssets) {
                if (this.debugLogging) {
                    console.warn(
                        `[ClobOrderBookWs] Plafond de ${this.maxAssets} abonnements atteint, ${id} ignoré`
                    );
                }
                break;
            }
            this.subscribedAssets.add(id);
            added.push(id);
        }

        if (added.length === 0 || !this.isSocketOpen || !this.socket) return;

        if (!this.hasSentInitialSubscribe) {
            this.sendJson({ assets_ids: added, type: "market" });
            this.hasSentInitialSubscribe = true;
        } else {
            this.sendJson({ assets_ids: added, operation: "subscribe" });
        }
    }

    unsubscribeAssets(assetIds: readonly string[]): void {
        const removed: string[] = [];
        for (const rawId of assetIds) {
            const id = normalizeAssetId(rawId);
            if (!id) continue;
            if (this.subscribedAssets.delete(id)) {
                removed.push(id);
                this.cache.delete(id);
            }
        }

        if (removed.length > 0 && this.isSocketOpen && this.socket) {
            this.sendJson({ assets_ids: removed, operation: "unsubscribe" });
        }
    }

    getSubscribedAssets(): string[] {
        return Array.from(this.subscribedAssets);
    }

    getSnapshot(assetId: string, maxAgeMs = this.defaultMaxAgeMs): OrderBookSnapshot | null {
        const id = normalizeAssetId(assetId);
        if (!id) return null;

        const entry = this.cache.get(id);
        if (!entry) return null;

        if (this.now() - entry.updatedAt > maxAgeMs) {
            return null;
        }
        return entry.snapshot;
    }

    onBookUpdate(listener: OrderBookUpdateListener): () => void {
        this.bookUpdateListeners.add(listener);
        return () => {
            this.bookUpdateListeners.delete(listener);
        };
    }

    private emitBookUpdate(assetId: string, snapshot: OrderBookSnapshot): void {
        if (this.bookUpdateListeners.size === 0) return;
        for (const listener of this.bookUpdateListeners) {
            try {
                listener(assetId, snapshot);
            } catch {
                // Erreur isolée par écouteur pour protéger les autres abonnés
            }
        }
    }

    /**
     * Traite une trame WebSocket brute (JSON simple, tableau de messages ou keepalive `PONG`).
     * Exposé pour permettre des tests unitaires déterministes sans socket réseau.
     */
    handleRawMessage(rawData: unknown): void {
        const text = decodeWsMessageText(rawData).trim();
        if (!text || text.toUpperCase() === "PONG") {
            return;
        }

        let parsed: unknown;
        try {
            parsed = JSON.parse(text);
        } catch {
            return;
        }

        if (Array.isArray(parsed)) {
            for (const item of parsed) {
                this.handleEvent(item);
            }
            return;
        }

        this.handleEvent(parsed);
    }

    private handleEvent(rawEvent: unknown): void {
        if (!rawEvent || typeof rawEvent !== "object" || Array.isArray(rawEvent)) return;
        const event = rawEvent as Record<string, unknown>;
        const eventType =
            typeof event.event_type === "string" ? event.event_type.trim().toLowerCase() : "";

        if (eventType === "book") {
            this.applyBookSnapshot(event);
            return;
        }

        if (eventType === "price_change") {
            this.applyPriceChangeEvent(event);
            return;
        }

        // `last_trade_price` et autres événements non-profondeur ignorés volontairement
    }

    private applyBookSnapshot(event: Record<string, unknown>): void {
        const fallbackAssetId = normalizeAssetId(event.asset_id ?? event.assetId) ?? "";
        const snapshot = parseOrderBookSnapshot(event, fallbackAssetId);
        if (!snapshot?.assetId) return;

        if (!this.cache.has(snapshot.assetId) && this.cache.size >= this.maxAssets) {
            if (!this.subscribedAssets.has(snapshot.assetId)) return;
            const oldestKey = this.cache.keys().next().value;
            if (oldestKey !== undefined) {
                this.cache.delete(oldestKey);
            }
        }

        this.cache.set(snapshot.assetId, {
            snapshot,
            updatedAt: this.now(),
        });
        this.emitBookUpdate(snapshot.assetId, snapshot);
    }

    private applyPriceChangeEvent(event: Record<string, unknown>): void {
        const topLevelAssetId = normalizeAssetId(event.asset_id ?? event.assetId);
        const changesList = Array.isArray(event.price_changes)
            ? event.price_changes
            : Array.isArray(event.changes)
              ? event.changes
              : null;
        if (!changesList) return;

        const nowMs = this.now();
        let updatedAssets: Set<string> | null = null;
        for (const rawChange of changesList) {
            if (!rawChange || typeof rawChange !== "object" || Array.isArray(rawChange)) continue;
            const change = rawChange as RawPriceChangeItem;
            const assetId = normalizeAssetId(change.asset_id ?? change.assetId) ?? topLevelAssetId;
            if (!assetId) continue;

            const entry = this.cache.get(assetId);
            if (!entry) continue;

            const bookSide = parseBookSide(change.side);
            const price = Number(change.price);
            const size = Number(change.size);
            if (
                !bookSide ||
                !Number.isFinite(price) ||
                price <= 0 ||
                price >= 1 ||
                !Number.isFinite(size) ||
                size < 0
            ) {
                continue;
            }

            const bids =
                bookSide === "BID"
                    ? applyLevelDelta(entry.snapshot.bids, price, size, true)
                    : entry.snapshot.bids;
            const asks =
                bookSide === "ASK"
                    ? applyLevelDelta(entry.snapshot.asks, price, size, false)
                    : entry.snapshot.asks;

            const bestBid = bids[0]?.price ?? null;
            const bestAsk = asks[0]?.price ?? null;
            const spreadPoints =
                bestBid !== null && bestAsk !== null
                    ? roundToDecimals(Math.max(0, (bestAsk - bestBid) * 100), 4)
                    : null;

            entry.snapshot = {
                ...entry.snapshot,
                bids,
                asks,
                bestBid,
                bestAsk,
                spreadPoints,
            };
            entry.updatedAt = nowMs;
            if (!updatedAssets) {
                updatedAssets = new Set<string>();
            }
            updatedAssets.add(assetId);
        }

        if (updatedAssets) {
            for (const assetId of updatedAssets) {
                const updatedEntry = this.cache.get(assetId);
                if (updatedEntry) {
                    this.emitBookUpdate(assetId, updatedEntry.snapshot);
                }
            }
        }
    }

    private openSocket(): void {
        if (!this.isRunning) return;

        try {
            const socket = this.createSocket(this.wsUrl);
            this.socket = socket;

            socket.on("open", () => {
                if (this.socket !== socket || !this.isRunning) return;
                this.reconnectAttempts = 0;
                this.isSocketOpen = true;
                this.hasSentInitialSubscribe = false;
                this.startPingTimer();

                if (this.subscribedAssets.size > 0) {
                    this.sendJson({
                        assets_ids: Array.from(this.subscribedAssets),
                        type: "market",
                    });
                    this.hasSentInitialSubscribe = true;
                }

                if (this.debugLogging) {
                    console.log(
                        `[ClobOrderBookWs] Connecté (${this.wsUrl}), ${this.subscribedAssets.size} actif(s) suivi(s)`
                    );
                }
            });

            socket.on("message", (rawData: unknown) => {
                if (this.socket !== socket) return;
                this.handleRawMessage(rawData);
            });

            socket.on("close", () => {
                if (this.socket !== socket) return;
                this.socket = null;
                this.isSocketOpen = false;
                this.hasSentInitialSubscribe = false;
                this.clearPingTimer();

                if (this.isRunning) {
                    const delayMs = this.computeReconnectDelayMs();
                    if (this.debugLogging) {
                        console.log(
                            `[ClobOrderBookWs] Connexion fermée, reconnexion dans ${(delayMs / 1000).toFixed(1)}s...`
                        );
                    }
                    this.scheduleReconnect(delayMs);
                }
            });

            socket.on("error", () => {
                if (this.socket !== socket) return;
                try {
                    socket.close();
                } catch {
                    // Ignoré ; l'événement `close` déclenchera la reconnexion
                }
            });
        } catch {
            if (this.isRunning) {
                this.scheduleReconnect();
            }
        }
    }

    private sendJson(payload: Record<string, unknown>): void {
        try {
            this.socket?.send(JSON.stringify(payload));
        } catch {
            // Ignoré : une fermeture suivra si la socket est cassée
        }
    }

    private startPingTimer(): void {
        this.clearPingTimer();
        this.pingTimer = setInterval(() => {
            if (!this.isRunning || !this.isSocketOpen || !this.socket) return;
            try {
                this.socket.send("PING");
            } catch {
                // Ignoré
            }
        }, this.pingIntervalMs);
    }

    private clearPingTimer(): void {
        if (this.pingTimer !== null) {
            clearInterval(this.pingTimer);
            this.pingTimer = null;
        }
    }

    private computeReconnectDelayMs(): number {
        const delay = Math.min(
            this.reconnectMaxDelayMs,
            this.reconnectBaseDelayMs * 2 ** Math.min(this.reconnectAttempts, 10)
        );
        this.reconnectAttempts = Math.min(this.reconnectAttempts + 1, 10);
        return delay;
    }

    private scheduleReconnect(delayMs = this.computeReconnectDelayMs()): void {
        if (this.reconnectTimer !== null || !this.isRunning) return;
        this.reconnectTimer = setTimeout(() => {
            this.reconnectTimer = null;
            this.openSocket();
        }, delayMs);
    }
}
