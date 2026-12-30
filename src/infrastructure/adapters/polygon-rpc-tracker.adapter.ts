import type { DetectedTrade, TargetTrader } from "@lotso-trading/shared";
import {
    createPublicClient,
    decodeAbiParameters,
    http,
    type Log,
    type PublicClient,
    parseAbiItem,
    webSocket,
} from "viem";
import { fetchJson } from "../../common/http-client.ts";
import {
    extractRawMarketOptionFields,
    type MarketOptionFields,
    parseOutcomesList,
    pickMarketOptionFields,
} from "../../common/market-options.ts";
import { polygonChain } from "../../common/polygon-chain.ts";
import type { ITrackerPort, OnTradeCallback } from "../../domain/ports/tracker.port.ts";
import { Deduplicator } from "../deduplication/deduplicator.ts";

/**
 * Topic0 de l'événement Polymarket CTFExchange / NegRiskExchange V2 :
 * OrderFilled(bytes32 indexed orderHash, address indexed maker, address indexed taker,
 *             uint8 side, uint256 tokenId, uint256 makerAmountFilled,
 *             uint256 takerAmountFilled, uint256 fee, bytes32 builder, bytes32 metadata)
 */
export const ORDER_FILLED_TOPIC_V2 =
    "0xd543adfd945773f1a62f74f0ee55a5e3b9b1a28262980ba90b1a89f2ea84d8ee" as const;

/**
 * Topic0 de l'événement Polymarket CTFExchange / NegRiskExchange V1 :
 * OrderFilled(bytes32 indexed orderHash, address indexed maker, address indexed taker,
 *             uint256 makerAssetId, uint256 takerAssetId, uint256 makerAmountFilled,
 *             uint256 takerAmountFilled, uint256 fee)
 */
export const ORDER_FILLED_TOPIC_V1 =
    "0xd0a08e8c493f9c94f29311604c9de1b4e8c8d4c06bd0c789af57f2d65bfec0f6" as const;

/**
 * Contrats exchange Polymarket V2 additionnels émettant `OrderFilled` avec le même ABI V2
 * mais absents des champs `ctfExchangeAddress` / `negRiskExchangeAddress` par défaut.
 * Vérifié on-chain : `0xe333...` portait ~90 % des fills récents (89/99 logs sur 40 tx).
 */
export const DEFAULT_ADDITIONAL_EXCHANGE_ADDRESSES = [
    "0xe3333700ca9d93003f00f0f71f8515005f6c00aa",
] as const;

export const ORDER_FILLED_TOPICS = [ORDER_FILLED_TOPIC_V2, ORDER_FILLED_TOPIC_V1] as const;

export const ORDER_FILLED_V2_EVENT = parseAbiItem(
    "event OrderFilled(bytes32 indexed orderHash, address indexed maker, address indexed taker, uint8 side, uint256 tokenId, uint256 makerAmountFilled, uint256 takerAmountFilled, uint256 fee, bytes32 builder, bytes32 metadata)"
);

export const ORDER_FILLED_V1_EVENT = parseAbiItem(
    "event OrderFilled(bytes32 indexed orderHash, address indexed maker, address indexed taker, uint256 makerAssetId, uint256 takerAssetId, uint256 makerAmountFilled, uint256 takerAmountFilled, uint256 fee)"
);

const ORDER_FILLED_V2_DATA_PARAMS = [
    { type: "uint8" },
    { type: "uint256" },
    { type: "uint256" },
    { type: "uint256" },
    { type: "uint256" },
    { type: "bytes32" },
    { type: "bytes32" },
] as const;

const ORDER_FILLED_V1_DATA_PARAMS = [
    { type: "uint256" },
    { type: "uint256" },
    { type: "uint256" },
    { type: "uint256" },
    { type: "uint256" },
] as const;

const DEFAULT_GAMMA_API_URL = "https://gamma-api.polymarket.com";
const DEFAULT_METADATA_TIMEOUT_MS = 2_000;
const DEFAULT_METADATA_CACHE_MAX_ENTRIES = 1_000;
const DEFAULT_NEGATIVE_CACHE_TTL_MS = 30_000;
const DEFAULT_HTTP_POLLING_INTERVAL_MS = 1_000;
const COLLATERAL_DECIMALS_DIVISOR = 1_000_000;

const ADDRESS_REGEX = /^0x[a-fA-F0-9]{40}$/;
const TOPIC32_REGEX = /^0x[a-fA-F0-9]{64}$/;
const TX_HASH_REGEX = /^0x[a-fA-F0-9]{64}$/;
const PARLAY_CONDITION_ID_REGEX = /^0x03[a-fA-F0-9]{30,36}0{24,}$/i;

export interface RawRpcLog {
    readonly address?: string;
    readonly topics: readonly string[];
    readonly data?: string;
    readonly transactionHash?: string | null;
    readonly logIndex?: number | string | null;
    readonly blockNumber?: bigint | string | null;
}

export interface DecodedOrderFilled {
    readonly version: "V1" | "V2";
    readonly orderHash: string;
    readonly maker: string;
    readonly taker: string;
    readonly tokenId: string;
    readonly makerSide: "BUY" | "SELL";
    readonly takerSide: "BUY" | "SELL";
    readonly sizeShares: number;
    readonly sizeUsdc: number;
    readonly price: number;
    readonly feeUsdc: number;
    readonly transactionHash?: string;
    readonly logIndex?: number;
    readonly blockNumber?: bigint;
    readonly contractAddress?: string;
}

export interface TokenMarketMetadata extends MarketOptionFields {
    readonly conditionId: string;
    readonly marketSlug: string;
    readonly eventSlug?: string;
    readonly marketQuestion: string;
    readonly outcomeIndex: number;
    readonly outcomeLabel: string;
    readonly endDate?: string;
}

export type TokenMetadataResolver = (tokenId: string) => Promise<TokenMarketMetadata | null>;

export interface WatchEventParamsLike {
    readonly address?: `0x${string}` | `0x${string}`[];
    readonly event: typeof ORDER_FILLED_V2_EVENT | typeof ORDER_FILLED_V1_EVENT;
    readonly args: { readonly maker: `0x${string}`[] } | { readonly taker: `0x${string}`[] };
    readonly pollingInterval?: number;
    readonly onLogs: (logs: Array<Log | RawRpcLog>) => void;
    readonly onError?: (error: Error) => void;
}

export interface PublicClientLike {
    watchEvent(params: WatchEventParamsLike): () => void;
    dispose?: () => void;
}

export interface PolygonRpcTrackerOptions {
    readonly negRiskExchangeAddress?: string;
    readonly additionalExchangeAddresses?: readonly string[];
    readonly gammaApiUrl?: string;
    readonly clobApiUrl?: string;
    readonly extraWsRpcUrls?: readonly string[];
    readonly metadataResolver?: TokenMetadataResolver;
    readonly metadataTimeoutMs?: number;
    readonly metadataCacheMaxEntries?: number;
    readonly negativeCacheTtlMs?: number;
    readonly pollingIntervalMs?: number;
    readonly now?: () => number;
    readonly clientFactory?: (wsUrl?: string) => PublicClientLike;
}

interface MetadataCacheEntry {
    readonly value: TokenMarketMetadata | null;
    readonly expiresAt: number | null;
}

function normalizeAddress(value: string | undefined): string | null {
    if (!value) return null;
    const trimmed = value.trim();
    return ADDRESS_REGEX.test(trimmed) ? trimmed.toLowerCase() : null;
}

function extractAddressFromTopic(topic: string | undefined): string | null {
    if (!topic) return null;
    const trimmed = topic.trim();
    if (!TOPIC32_REGEX.test(trimmed)) return null;
    return `0x${trimmed.slice(-40).toLowerCase()}`;
}

export function padAddressToTopic(address: string): `0x${string}` | null {
    const normalized = normalizeAddress(address);
    if (!normalized) return null;
    return `0x${"0".repeat(24)}${normalized.slice(2)}`;
}

function parseLogIndex(raw: number | string | null | undefined): number | undefined {
    if (typeof raw === "number" && Number.isInteger(raw) && raw >= 0) {
        return raw;
    }
    if (typeof raw === "string") {
        const trimmed = raw.trim();
        if (!trimmed) return undefined;
        const parsed = trimmed.startsWith("0x") ? Number.parseInt(trimmed, 16) : Number(trimmed);
        if (Number.isInteger(parsed) && parsed >= 0) {
            return parsed;
        }
    }
    return undefined;
}

function parseBlockNumber(raw: bigint | string | null | undefined): bigint | undefined {
    if (typeof raw === "bigint") return raw;
    if (typeof raw === "string") {
        const trimmed = raw.trim();
        if (!trimmed) return undefined;
        try {
            return BigInt(trimmed);
        } catch {
            return undefined;
        }
    }
    return undefined;
}

function compactHash(input: string): string {
    let h1 = 0x811c9dc5;
    let h2 = 0x9e3779b9;
    for (let i = 0; i < input.length; i++) {
        const code = input.charCodeAt(i);
        h1 = Math.imul(h1 ^ code, 0x01000193) >>> 0;
        h2 = Math.imul(h2 ^ (code + i), 0x85ebca6b) >>> 0;
    }
    return `${h1.toString(16).padStart(8, "0")}${h2.toString(16).padStart(8, "0")}`;
}

function buildRpcDetectedTradeId(params: {
    readonly txHash?: string;
    readonly logIndex?: number;
    readonly orderHash: string;
    readonly targetAddress: string;
    readonly outcomeIndex: number;
    readonly side: "BUY" | "SELL";
    readonly size: number;
    readonly price: number;
    readonly timestampMs: number;
}): string {
    const normalizedTarget = params.targetAddress.trim().toLowerCase();
    const normalizedTx = params.txHash?.trim().toLowerCase();
    const fillSuffix =
        params.logIndex !== undefined
            ? `log${params.logIndex}_${normalizedTarget}`
            : `${normalizedTarget}_${params.outcomeIndex}_${params.side}_${params.size}_${params.price}`;
    const candidate = normalizedTx
        ? `det_rpc_${normalizedTx}_${fillSuffix}`
        : `det_rpc_${params.orderHash}_${params.timestampMs}_${fillSuffix}`;

    if (candidate.length <= 200) {
        return candidate;
    }

    const prefix = normalizedTx
        ? `det_rpc_${normalizedTx.slice(0, 66)}`
        : `det_rpc_${params.timestampMs}`;
    return `${prefix}_${normalizedTarget.slice(0, 42)}_${compactHash(candidate)}`.slice(0, 200);
}

/**
 * Décode de façon pure un log Ethereum `OrderFilled` Polymarket (V2 ou V1).
 * Disposition des topics (identique V1 et V2) :
 * - topic[0] : signature OrderFilled
 * - topic[1] : orderHash (bytes32)
 * - topic[2] : maker (address)
 * - topic[3] : taker (address)
 */
export function decodeOrderFilledLog(log: Log | RawRpcLog): DecodedOrderFilled | null {
    if (!log || !Array.isArray(log.topics) || log.topics.length < 4) return null;

    const rawData = "data" in log ? log.data : undefined;
    if (typeof rawData !== "string" || !rawData.startsWith("0x")) return null;

    const topic0 = log.topics[0]?.trim().toLowerCase();
    const orderHash = log.topics[1]?.trim().toLowerCase();
    if (!topic0 || !orderHash || !TOPIC32_REGEX.test(orderHash)) return null;

    const maker = extractAddressFromTopic(log.topics[2]);
    const taker = extractAddressFromTopic(log.topics[3]);
    if (!maker || !taker) return null;

    let version: "V1" | "V2";
    let tokenIdRaw: bigint;
    let makerSide: "BUY" | "SELL";
    let makerAmountRaw: bigint;
    let takerAmountRaw: bigint;
    let feeRaw: bigint;

    try {
        if (topic0 === ORDER_FILLED_TOPIC_V2) {
            const [sideRaw, tokenId, makerAmt, takerAmt, fee] = decodeAbiParameters(
                ORDER_FILLED_V2_DATA_PARAMS,
                rawData as `0x${string}`
            );
            if (sideRaw !== 0 && sideRaw !== 1) return null;
            if (tokenId === 0n) return null;
            version = "V2";
            makerSide = sideRaw === 0 ? "BUY" : "SELL";
            tokenIdRaw = tokenId;
            makerAmountRaw = makerAmt;
            takerAmountRaw = takerAmt;
            feeRaw = fee;
        } else if (topic0 === ORDER_FILLED_TOPIC_V1) {
            const [makerAssetId, takerAssetId, makerAmt, takerAmt, fee] = decodeAbiParameters(
                ORDER_FILLED_V1_DATA_PARAMS,
                rawData as `0x${string}`
            );
            if (makerAssetId === 0n && takerAssetId !== 0n) {
                makerSide = "BUY";
                tokenIdRaw = takerAssetId;
            } else if (takerAssetId === 0n && makerAssetId !== 0n) {
                makerSide = "SELL";
                tokenIdRaw = makerAssetId;
            } else {
                return null;
            }
            version = "V1";
            makerAmountRaw = makerAmt;
            takerAmountRaw = takerAmt;
            feeRaw = fee;
        } else {
            return null;
        }
    } catch {
        return null;
    }

    const sizeUsdc =
        (makerSide === "BUY" ? Number(makerAmountRaw) : Number(takerAmountRaw)) /
        COLLATERAL_DECIMALS_DIVISOR;
    const sizeShares =
        (makerSide === "BUY" ? Number(takerAmountRaw) : Number(makerAmountRaw)) /
        COLLATERAL_DECIMALS_DIVISOR;

    if (
        !Number.isFinite(sizeUsdc) ||
        sizeUsdc <= 0 ||
        !Number.isFinite(sizeShares) ||
        sizeShares <= 0
    ) {
        return null;
    }

    const price = sizeUsdc / sizeShares;
    if (!Number.isFinite(price) || price <= 0 || price >= 1) {
        return null;
    }

    const rawFeeUsdc = Number(feeRaw) / COLLATERAL_DECIMALS_DIVISOR;
    const feeUsdc = Number.isFinite(rawFeeUsdc) && rawFeeUsdc >= 0 ? rawFeeUsdc : 0;

    const rawTxHash = typeof log.transactionHash === "string" ? log.transactionHash.trim() : "";
    const transactionHash = TX_HASH_REGEX.test(rawTxHash) ? rawTxHash.toLowerCase() : undefined;
    const logIndex = parseLogIndex(log.logIndex);
    const blockNumber = parseBlockNumber(log.blockNumber);
    const contractAddress = normalizeAddress(log.address) ?? undefined;

    return {
        version,
        orderHash,
        maker,
        taker,
        tokenId: tokenIdRaw.toString(),
        makerSide,
        takerSide: makerSide === "BUY" ? "SELL" : "BUY",
        sizeShares,
        sizeUsdc,
        price,
        feeUsdc,
        ...(transactionHash ? { transactionHash } : {}),
        ...(logIndex !== undefined ? { logIndex } : {}),
        ...(blockNumber !== undefined ? { blockNumber } : {}),
        ...(contractAddress ? { contractAddress } : {}),
    };
}

function cleanText(value: unknown): string | undefined {
    if (typeof value !== "string") return undefined;
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
}

function parseGammaMarketMetadata(payload: unknown, tokenId: string): TokenMarketMetadata | null {
    const list = Array.isArray(payload)
        ? payload
        : payload &&
            typeof payload === "object" &&
            Array.isArray((payload as { data?: unknown[] }).data)
          ? ((payload as { data: unknown[] }).data ?? [])
          : [];

    if (list.length === 0) return null;

    let matchedRecord: Record<string, unknown> | null = null;
    let outcomeIndex = 0;

    for (const item of list) {
        if (!item || typeof item !== "object" || Array.isArray(item)) continue;
        const record = item as Record<string, unknown>;
        const clobTokenIds =
            parseOutcomesList(record.clobTokenIds) ?? parseOutcomesList(record.clob_token_ids);
        if (clobTokenIds) {
            const idx = clobTokenIds.indexOf(tokenId);
            if (idx >= 0) {
                matchedRecord = record;
                outcomeIndex = idx;
                break;
            }
        }
        if (!matchedRecord) {
            matchedRecord = record;
        }
    }

    if (!matchedRecord) return null;

    const conditionId =
        cleanText(matchedRecord.conditionId) ?? cleanText(matchedRecord.condition_id) ?? "";
    if (!conditionId || PARLAY_CONDITION_ID_REGEX.test(conditionId)) {
        return null;
    }

    const firstEvent =
        Array.isArray(matchedRecord.events) &&
        matchedRecord.events[0] &&
        typeof matchedRecord.events[0] === "object" &&
        !Array.isArray(matchedRecord.events[0])
            ? (matchedRecord.events[0] as Record<string, unknown>)
            : undefined;

    const optionFields = extractRawMarketOptionFields(
        {
            ...matchedRecord,
            outcome: undefined,
            eventTitle:
                cleanText(matchedRecord.eventTitle) ??
                cleanText(matchedRecord.event_title) ??
                cleanText(firstEvent?.title),
        },
        outcomeIndex
    );

    const marketSlug = cleanText(matchedRecord.slug) ?? "polymarket-market";
    const eventSlug =
        cleanText(matchedRecord.eventSlug) ??
        cleanText(matchedRecord.event_slug) ??
        cleanText(firstEvent?.slug);
    const marketQuestion =
        cleanText(matchedRecord.question) ?? cleanText(matchedRecord.title) ?? "Question inconnue";
    const endDate =
        cleanText(matchedRecord.endDate) ??
        cleanText(matchedRecord.end_date_iso) ??
        cleanText(matchedRecord.game_start_time);

    return {
        conditionId,
        marketSlug,
        ...(eventSlug ? { eventSlug } : {}),
        marketQuestion,
        outcomeIndex,
        outcomeLabel: optionFields.outcomeLabel,
        ...(endDate ? { endDate } : {}),
        ...pickMarketOptionFields(optionFields),
    };
}

export class PolygonRpcTrackerAdapter implements ITrackerPort {
    private targetAddressMap: Map<string, string> = new Map();
    private targetSignature = "";
    private isRunning = false;
    private client: PublicClientLike | null = null;
    private secondaryClients: Array<{ readonly url: string; readonly client: PublicClientLike }> =
        [];
    private unwatchers: Array<() => void> = [];
    private activeOnTrade: OnTradeCallback | null = null;

    private readonly exchangeAddresses: `0x${string}`[];
    private readonly exchangeAddressSet: Set<string>;
    private readonly gammaApiUrl: string;
    private readonly extraWsRpcUrls: string[];
    private readonly metadataResolver: TokenMetadataResolver;
    private readonly metadataTimeoutMs: number;
    private readonly metadataCacheMaxEntries: number;
    private readonly negativeCacheTtlMs: number;
    private readonly pollingIntervalMs: number;
    private readonly now: () => number;
    private readonly clientFactory?: (wsUrl?: string) => PublicClientLike;

    private readonly metadataCache = new Map<string, MetadataCacheEntry>();
    private readonly inFlightMetadata = new Map<string, Promise<TokenMarketMetadata | null>>();
    private readonly seenLogKeys = new Deduplicator(10_000);

    constructor(
        private readonly rpcUrl: string,
        exchangeAddress: string,
        private readonly wsRpcUrl?: string,
        private readonly debugLogging = false,
        options?: PolygonRpcTrackerOptions
    ) {
        const normalizedExchanges = new Set<string>();
        const primary = normalizeAddress(exchangeAddress);
        if (primary) normalizedExchanges.add(primary);
        const negRisk = normalizeAddress(options?.negRiskExchangeAddress);
        if (negRisk) normalizedExchanges.add(negRisk);
        const additional =
            options?.additionalExchangeAddresses ?? DEFAULT_ADDITIONAL_EXCHANGE_ADDRESSES;
        for (const extra of additional) {
            const normalizedExtra = normalizeAddress(extra);
            if (normalizedExtra) normalizedExchanges.add(normalizedExtra);
        }

        this.exchangeAddressSet = normalizedExchanges;
        this.exchangeAddresses = Array.from(normalizedExchanges) as `0x${string}`[];
        this.gammaApiUrl = (options?.gammaApiUrl?.trim() || DEFAULT_GAMMA_API_URL).replace(
            /\/+$/,
            ""
        );
        this.extraWsRpcUrls = this.resolveExtraWsRpcUrls(options?.extraWsRpcUrls);
        this.metadataTimeoutMs = Math.max(
            100,
            options?.metadataTimeoutMs ?? DEFAULT_METADATA_TIMEOUT_MS
        );
        this.metadataCacheMaxEntries = Math.max(
            1,
            options?.metadataCacheMaxEntries ?? DEFAULT_METADATA_CACHE_MAX_ENTRIES
        );
        this.negativeCacheTtlMs = Math.max(
            0,
            options?.negativeCacheTtlMs ?? DEFAULT_NEGATIVE_CACHE_TTL_MS
        );
        this.pollingIntervalMs = Math.max(
            100,
            options?.pollingIntervalMs ?? DEFAULT_HTTP_POLLING_INTERVAL_MS
        );
        this.now = options?.now ?? (() => Date.now());
        this.clientFactory = options?.clientFactory;
        this.metadataResolver =
            options?.metadataResolver ?? ((tokenId) => this.fetchGammaMetadata(tokenId));
    }

    async start(targets: TargetTrader[], onTrade: OnTradeCallback): Promise<void> {
        this.clearWatchers();
        this.disposeSecondaryClients();
        this.activeOnTrade = onTrade;
        this.isRunning = true;
        this.applyTargets(targets);

        const useWebSocket = Boolean(
            this.wsRpcUrl &&
                (this.wsRpcUrl.startsWith("ws://") || this.wsRpcUrl.startsWith("wss://"))
        );

        try {
            this.client = this.clientFactory
                ? this.clientFactory(this.wsRpcUrl)
                : this.createDefaultClient(useWebSocket);

            console.log(
                useWebSocket
                    ? `[PolygonRpcTracker] Connecté au flux WebSocket Polygon (${this.wsRpcUrl})`
                    : `[PolygonRpcTracker] Connecté au RPC Polygon (${this.rpcUrl})`
            );
        } catch (err: unknown) {
            console.warn(
                "[PolygonRpcTracker] Impossible d'initialiser le provider RPC Polygon:",
                err
            );
        }

        // Connexion des nœuds WS secondaires en course multi-RPC (tout échec reste isolé)
        for (const extraUrl of this.extraWsRpcUrls) {
            try {
                const secondaryClient = this.clientFactory
                    ? this.clientFactory(extraUrl)
                    : this.createDefaultClient(true, extraUrl);
                this.secondaryClients.push({ url: extraUrl, client: secondaryClient });
                console.log(
                    `[PolygonRpcTracker] Connecté au flux WebSocket Polygon secondaire (${extraUrl})`
                );
            } catch (err: unknown) {
                console.warn(
                    `[PolygonRpcTracker] Impossible de connecter le flux WebSocket secondaire (${extraUrl}):`,
                    err
                );
            }
        }

        this.rebindWatchers();
    }

    updateTargets(targets: TargetTrader[]): void {
        const changed = this.applyTargets(targets);
        if (changed && this.isRunning && (this.client || this.secondaryClients.length > 0)) {
            this.rebindWatchers();
        }
    }

    async stop(): Promise<void> {
        this.isRunning = false;
        this.activeOnTrade = null;
        this.clearWatchers();
        this.disposeSecondaryClients();
        try {
            this.client?.dispose?.();
        } catch {
            // Ignoré lors de la fermeture du client principal
        }
        this.inFlightMetadata.clear();
        this.client = null;
        console.log("[PolygonRpcTracker] Arrêt de l'écouteur Polygon RPC");
    }

    /**
     * Traite un log `OrderFilled` (exposé pour tests unitaires et callbacks `watchEvent`).
     * Si `expectedRole` est fourni, ne traite que le rôle correspondant à la souscription filtrée.
     */
    async handleLog(
        log: Log | RawRpcLog,
        onTrade: OnTradeCallback,
        expectedRole?: "MAKER" | "TAKER"
    ): Promise<number> {
        if (!this.isRunning) return 0;

        const decoded = decodeOrderFilledLog(log);
        if (!decoded) return 0;

        const matches: Array<{ role: "MAKER" | "TAKER"; wallet: string; canonicalTarget: string }> =
            [];
        const seenTargets = new Set<string>();

        const tryAddMatch = (role: "MAKER" | "TAKER", wallet: string): void => {
            if (expectedRole && role !== expectedRole) return;
            if (this.exchangeAddressSet.has(wallet)) return;
            const canonicalTarget = this.targetAddressMap.get(wallet);
            if (!canonicalTarget) return;
            const canonicalKey = canonicalTarget.toLowerCase();
            if (seenTargets.has(canonicalKey)) return;
            seenTargets.add(canonicalKey);
            matches.push({ role, wallet, canonicalTarget });
        };

        tryAddMatch("MAKER", decoded.maker);
        tryAddMatch("TAKER", decoded.taker);

        if (matches.length === 0) return 0;

        const metadata = await this.resolveTokenMetadata(decoded.tokenId);
        if (!metadata || !this.isRunning) {
            if (!metadata && this.debugLogging) {
                console.log(
                    `[PolygonRpcTracker] Métadonnées introuvables pour tokenId ${decoded.tokenId} (tx: ${(decoded.transactionHash ?? "").slice(0, 10)}...) — repli API REST`
                );
            }
            return 0;
        }

        let emitted = 0;
        for (const match of matches) {
            if (!this.isRunning) break;
            const side = match.role === "MAKER" ? decoded.makerSide : decoded.takerSide;
            const dedupKey = `${decoded.transactionHash ?? decoded.orderHash}:${decoded.logIndex ?? decoded.orderHash}:${match.canonicalTarget.toLowerCase()}:${side}`;
            if (this.seenLogKeys.isDuplicate(dedupKey)) {
                continue;
            }
            this.seenLogKeys.markProcessed(dedupKey);

            const detectedAt = this.now();
            const trade: DetectedTrade = {
                id: buildRpcDetectedTradeId({
                    txHash: decoded.transactionHash,
                    logIndex: decoded.logIndex,
                    orderHash: decoded.orderHash,
                    targetAddress: match.canonicalTarget,
                    outcomeIndex: metadata.outcomeIndex,
                    side,
                    size: decoded.sizeShares,
                    price: decoded.price,
                    timestampMs: detectedAt,
                }),
                targetAddress: match.canonicalTarget,
                marketSlug: metadata.marketSlug,
                ...(metadata.eventSlug ? { eventSlug: metadata.eventSlug } : {}),
                marketQuestion: metadata.marketQuestion,
                conditionId: metadata.conditionId,
                ...(metadata.endDate ? { endDate: metadata.endDate } : {}),
                assetAddress: decoded.tokenId,
                outcomeIndex: metadata.outcomeIndex,
                outcomeLabel: metadata.outcomeLabel,
                ...pickMarketOptionFields(metadata),
                side,
                price: decoded.price,
                sizeShares: decoded.sizeShares,
                sizeUsdc: decoded.sizeUsdc,
                ...(decoded.transactionHash ? { transactionHash: decoded.transactionHash } : {}),
                detectedAt,
                source: "POLYGON_RPC",
            };

            if (this.debugLogging) {
                console.log(
                    `[PolygonRpcTracker] Fill ${decoded.version} détecté (${match.role} ${side}) ${match.canonicalTarget} ${decoded.sizeShares.toFixed(2)} @ ${decoded.price.toFixed(4)} (tx: ${(decoded.transactionHash ?? "").slice(0, 10)}...)`
                );
            }

            await onTrade(trade);
            emitted += 1;
        }

        return emitted;
    }

    private resolveExtraWsRpcUrls(urls?: readonly string[]): string[] {
        if (!urls || urls.length === 0) return [];
        const seen = new Set<string>();
        const primaryTrimmed = this.wsRpcUrl?.trim();
        if (primaryTrimmed) {
            seen.add(primaryTrimmed);
        }
        const resolved: string[] = [];
        for (const raw of urls) {
            const trimmed = raw?.trim();
            if (!trimmed) continue;
            if (!trimmed.startsWith("ws://") && !trimmed.startsWith("wss://")) continue;
            if (seen.has(trimmed)) continue;
            seen.add(trimmed);
            resolved.push(trimmed);
        }
        return resolved;
    }

    private disposeSecondaryClients(): void {
        for (const entry of this.secondaryClients) {
            try {
                entry.client.dispose?.();
            } catch {
                // Ignoré lors de la fermeture du client secondaire
            }
        }
        this.secondaryClients = [];
    }

    private createDefaultClient(useWebSocket: boolean, wsUrlOverride?: string): PublicClientLike {
        const targetWsUrl = wsUrlOverride ?? this.wsRpcUrl;
        const transport =
            useWebSocket && targetWsUrl
                ? webSocket(targetWsUrl, { reconnect: true })
                : http(this.rpcUrl);

        const publicClient: PublicClient = createPublicClient({
            chain: polygonChain,
            transport,
        });

        const clientLike: PublicClientLike = {
            watchEvent: (params) =>
                params.event === ORDER_FILLED_V2_EVENT
                    ? publicClient.watchEvent({
                          address: params.address,
                          event: ORDER_FILLED_V2_EVENT,
                          args: params.args,
                          pollingInterval: params.pollingInterval,
                          onLogs: (logs) => params.onLogs(logs),
                          onError: params.onError,
                      })
                    : publicClient.watchEvent({
                          address: params.address,
                          event: ORDER_FILLED_V1_EVENT,
                          args: params.args,
                          pollingInterval: params.pollingInterval,
                          onLogs: (logs) => params.onLogs(logs),
                          onError: params.onError,
                      }),
        };

        if (useWebSocket && targetWsUrl) {
            clientLike.dispose = () => {
                const maybeGetRpcClient = (
                    publicClient.transport as {
                        getRpcClient?: () => Promise<{ close?: () => void }>;
                    }
                ).getRpcClient;
                if (typeof maybeGetRpcClient === "function") {
                    void maybeGetRpcClient()
                        .then((rpcClient) => rpcClient?.close?.())
                        .catch(() => {});
                }
            };
        }

        return clientLike;
    }

    private applyTargets(targets: TargetTrader[]): boolean {
        const nextMap = new Map<string, string>();
        for (const t of targets) {
            if (!t.enabled) continue;
            const addr = normalizeAddress(t.address);
            if (addr && !this.exchangeAddressSet.has(addr)) {
                nextMap.set(addr, t.address);
            }
            const proxy = normalizeAddress(t.proxyAddress);
            if (proxy && !this.exchangeAddressSet.has(proxy)) {
                nextMap.set(proxy, t.address);
            }
        }

        const nextSignature = Array.from(nextMap.keys()).sort().join(",");
        const changed = nextSignature !== this.targetSignature;
        this.targetAddressMap = nextMap;
        this.targetSignature = nextSignature;
        return changed;
    }

    private clearWatchers(): void {
        for (const unwatch of this.unwatchers) {
            try {
                unwatch();
            } catch {
                // Ignoré lors de la fermeture du watcher
            }
        }
        this.unwatchers = [];
    }

    private rebindWatchers(): void {
        this.clearWatchers();
        if (!this.isRunning || !this.activeOnTrade) return;
        const clients: Array<{ readonly label: string; readonly client: PublicClientLike }> = [];
        if (this.client) {
            clients.push({ label: "primary", client: this.client });
        }
        for (const secondary of this.secondaryClients) {
            clients.push({ label: secondary.url, client: secondary.client });
        }
        if (clients.length === 0) return;
        if (this.exchangeAddresses.length === 0 || this.targetAddressMap.size === 0) return;

        const targetAddresses = Array.from(this.targetAddressMap.keys()) as `0x${string}`[];
        if (targetAddresses.length === 0) return;

        const onTrade = this.activeOnTrade;
        const addressFilter =
            this.exchangeAddresses.length === 1
                ? (this.exchangeAddresses[0] as `0x${string}`)
                : this.exchangeAddresses;
        const handleWatchError = (error: Error) => {
            if (this.debugLogging) {
                console.warn("[PolygonRpcTracker] Erreur watchEvent Polygon:", error.message);
            }
        };

        const bindWatcher = (
            client: PublicClientLike,
            clientLabel: string,
            event: typeof ORDER_FILLED_V2_EVENT | typeof ORDER_FILLED_V1_EVENT,
            role: "MAKER" | "TAKER",
            label: "V2" | "V1"
        ): void => {
            const args = role === "MAKER" ? { maker: targetAddresses } : { taker: targetAddresses };
            try {
                const unwatch = client.watchEvent({
                    address: addressFilter,
                    event,
                    args,
                    pollingInterval: this.pollingIntervalMs,
                    onLogs: (logs) => {
                        for (const log of logs) {
                            void this.handleLog(log, onTrade, role).catch((err: unknown) => {
                                if (this.debugLogging) {
                                    console.warn(
                                        `[PolygonRpcTracker] Erreur traitement log ${label} ${role} (${clientLabel}):`,
                                        err
                                    );
                                }
                            });
                        }
                    },
                    onError: handleWatchError,
                });
                this.unwatchers.push(unwatch);
            } catch (err: unknown) {
                console.warn(
                    `[PolygonRpcTracker] Impossible de souscrire au flux OrderFilled ${label} (${role}, ${clientLabel}):`,
                    err
                );
            }
        };

        // Filtrage natif côté nœud RPC via `event` + `args` (un événement singulier par souscription :
        // viem encode correctement [topic0, null, [...makers], null] et [topic0, null, null, [...takers]]).
        for (const { label: clientLabel, client } of clients) {
            bindWatcher(client, clientLabel, ORDER_FILLED_V2_EVENT, "MAKER", "V2");
            bindWatcher(client, clientLabel, ORDER_FILLED_V2_EVENT, "TAKER", "V2");
            bindWatcher(client, clientLabel, ORDER_FILLED_V1_EVENT, "MAKER", "V1");
            bindWatcher(client, clientLabel, ORDER_FILLED_V1_EVENT, "TAKER", "V1");
        }
    }

    private async resolveTokenMetadata(tokenId: string): Promise<TokenMarketMetadata | null> {
        const cached = this.metadataCache.get(tokenId);
        if (cached) {
            if (cached.expiresAt === null || cached.expiresAt > this.now()) {
                // Rafraîchit la récence LRU
                this.metadataCache.delete(tokenId);
                this.metadataCache.set(tokenId, cached);
                return cached.value;
            }
            this.metadataCache.delete(tokenId);
        }

        const existingFlight = this.inFlightMetadata.get(tokenId);
        if (existingFlight) {
            return await existingFlight;
        }

        const promise = this.resolveWithTimeout(tokenId)
            .then((result) => {
                this.setMetadataCache(tokenId, result);
                return result;
            })
            .catch(() => {
                this.setMetadataCache(tokenId, null);
                return null;
            })
            .finally(() => {
                this.inFlightMetadata.delete(tokenId);
            });

        this.inFlightMetadata.set(tokenId, promise);
        return await promise;
    }

    private async resolveWithTimeout(tokenId: string): Promise<TokenMarketMetadata | null> {
        let timer: ReturnType<typeof setTimeout> | null = null;
        try {
            return await Promise.race([
                this.metadataResolver(tokenId),
                new Promise<null>((resolve) => {
                    timer = setTimeout(() => resolve(null), this.metadataTimeoutMs);
                }),
            ]);
        } finally {
            if (timer !== null) {
                clearTimeout(timer);
            }
        }
    }

    private setMetadataCache(tokenId: string, value: TokenMarketMetadata | null): void {
        if (this.metadataCache.has(tokenId)) {
            this.metadataCache.delete(tokenId);
        } else if (this.metadataCache.size >= this.metadataCacheMaxEntries) {
            const oldestKey = this.metadataCache.keys().next().value;
            if (oldestKey !== undefined) {
                this.metadataCache.delete(oldestKey);
            }
        }

        const expiresAt = value === null ? this.now() + this.negativeCacheTtlMs : null;
        this.metadataCache.set(tokenId, { value, expiresAt });
    }

    private async fetchGammaMetadata(tokenId: string): Promise<TokenMarketMetadata | null> {
        const payload = await fetchJson<unknown>(`${this.gammaApiUrl}/markets`, {
            params: { clob_token_ids: tokenId },
            timeoutMs: this.metadataTimeoutMs,
        });
        return parseGammaMarketMetadata(payload, tokenId);
    }
}
