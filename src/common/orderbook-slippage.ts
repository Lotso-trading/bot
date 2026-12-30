/**
 * Minimum d'ordre USDC accepté par Polymarket CLOB (évite les exécutions partielles "poussière").
 */
export const MIN_POLYMARKET_ORDER_USDC = 1.0;

/**
 * Garde-fou spread par défaut : rejette uniquement si le spread est à la fois
 * large en relatif (> 15%) ET en absolu (> 0.03), afin d'éviter les faux positifs
 * sur un simple tick à basse cote (ex: 0.04 / 0.05 = 20% mais 0.01 absolu).
 */
export const DEFAULT_MAX_SPREAD_PERCENT = 15;
export const DEFAULT_MIN_ABS_SPREAD_FOR_GUARD = 0.03;

const PRICE_EPSILON = 1e-12;
const DEFAULT_TICK_SIZE = 0.0001;

export interface OrderBookLevel {
    readonly price: number;
    readonly size: number;
}

export interface OrderBookSnapshot {
    readonly assetId: string;
    /** Trié par prix décroissant (meilleur bid en premier). */
    readonly bids: readonly OrderBookLevel[];
    /** Trié par prix croissant (meilleur ask en premier). */
    readonly asks: readonly OrderBookLevel[];
    readonly bestBid?: number | null;
    readonly bestAsk?: number | null;
    readonly spreadPoints?: number | null;
    readonly tickSize?: number;
    readonly minOrderSize?: number;
}

export interface OrderBookWalkResult {
    readonly bestPrice: number | null;
    readonly bestOppositePrice: number | null;
    readonly spreadAbs: number | null;
    readonly spreadPercent: number | null;
    readonly fillableUsdc: number;
    readonly fillableShares: number;
    readonly vwapPrice: number | null;
    readonly levelsUsed: number;
    readonly isPartial: boolean;
}

export type SpreadCheckResult =
    | { readonly isValid: true }
    | {
          readonly isValid: false;
          readonly spreadAbs: number;
          readonly spreadPercent: number;
          readonly reason: string;
      };

function normalizeTickSize(tickSize?: number): number {
    if (tickSize !== undefined && Number.isFinite(tickSize) && tickSize > 0 && tickSize < 1) {
        return tickSize;
    }
    return DEFAULT_TICK_SIZE;
}

function roundToDecimals(value: number, decimals = 6): number {
    const factor = 10 ** decimals;
    return Math.round(value * factor) / factor;
}

/**
 * Arrondit vers le BAS au tick près (protège les BUY : ne dépasse jamais le maxPrice toléré).
 */
export function floorPriceToTick(price: number, tickSize?: number): number {
    if (!Number.isFinite(price)) return 0.001;
    const tick = normalizeTickSize(tickSize);
    const floored = Math.floor(price / tick + PRICE_EPSILON) * tick;
    return Math.min(0.999, Math.max(0.001, roundToDecimals(floored, 6)));
}

/**
 * Arrondit vers le HAUT au tick près (protège les SELL : ne descend jamais sous le minPrice toléré).
 */
export function ceilPriceToTick(price: number, tickSize?: number): number {
    if (!Number.isFinite(price)) return 0.999;
    const tick = normalizeTickSize(tickSize);
    const ceiled = Math.ceil(price / tick - PRICE_EPSILON) * tick;
    return Math.min(0.999, Math.max(0.001, roundToDecimals(ceiled, 6)));
}

/**
 * Arrondit au tick le plus proche et borne strictement dans [0.001, 0.999] (ordres Maker GTC).
 */
export function roundPriceToTick(price: number, tickSize?: number): number {
    if (!Number.isFinite(price)) return 0.5;
    const tick = normalizeTickSize(tickSize);
    const rounded = Math.round(price / tick) * tick;
    return Math.min(0.999, Math.max(0.001, roundToDecimals(rounded, 6)));
}

export function getOrderBookSpreadPoints(book: OrderBookSnapshot): number | null {
    if (book.spreadPoints !== undefined) {
        return book.spreadPoints;
    }
    const bestBid = book.bids[0]?.price ?? null;
    const bestAsk = book.asks[0]?.price ?? null;
    if (bestBid === null || bestAsk === null || bestAsk <= bestBid) {
        return bestAsk !== null && bestBid !== null ? 0 : null;
    }
    return roundToDecimals((bestAsk - bestBid) * 100, 4);
}

export function computeBidDepthAtOrAbovePrice(
    book: OrderBookSnapshot,
    minBidPrice: number
): { readonly fillableShares: number; readonly fillableUsdc: number } {
    let fillableShares = 0;
    let fillableUsdc = 0;
    for (const level of book.bids) {
        if (level.price + PRICE_EPSILON < minBidPrice) break;
        fillableShares += level.size;
        fillableUsdc += level.size * level.price;
    }
    return {
        fillableShares: roundToDecimals(fillableShares, 4),
        fillableUsdc: roundToDecimals(fillableUsdc, 4),
    };
}

function parseLevels(raw: unknown): OrderBookLevel[] {
    if (!Array.isArray(raw)) return [];
    const levels: OrderBookLevel[] = [];
    for (const entry of raw) {
        if (!entry || typeof entry !== "object") continue;
        const obj = entry as { price?: string | number; size?: string | number };
        const price = Number(obj.price);
        const size = Number(obj.size);
        if (Number.isFinite(price) && price > 0 && price < 1 && Number.isFinite(size) && size > 0) {
            levels.push({ price, size });
        }
    }
    return levels;
}

/**
 * Parse un snapshot de carnet Polymarket (`/book` REST ou SDK `fetchOrderBook`)
 * en triant systématiquement bids (desc) et asks (asc).
 */
export function parseOrderBookSnapshot(
    raw: unknown,
    fallbackAssetId: string
): OrderBookSnapshot | null {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const obj = raw as Record<string, unknown>;
    if (!Array.isArray(obj.bids) && !Array.isArray(obj.asks)) return null;

    const bids = parseLevels(obj.bids).sort((a, b) => b.price - a.price);
    const asks = parseLevels(obj.asks).sort((a, b) => a.price - b.price);
    const bestBid = bids[0]?.price ?? null;
    const bestAsk = asks[0]?.price ?? null;
    const spreadPoints =
        bestBid !== null && bestAsk !== null
            ? roundToDecimals(Math.max(0, (bestAsk - bestBid) * 100), 4)
            : null;

    const rawTick = Number(obj.tick_size ?? obj.tickSize);
    const tickSize = Number.isFinite(rawTick) && rawTick > 0 && rawTick < 1 ? rawTick : undefined;
    const rawMinSize = Number(obj.min_order_size ?? obj.minOrderSize);
    const minOrderSize = Number.isFinite(rawMinSize) && rawMinSize > 0 ? rawMinSize : undefined;
    const assetId =
        typeof obj.asset_id === "string" && obj.asset_id.trim().length > 0
            ? obj.asset_id.trim()
            : typeof obj.assetId === "string" && obj.assetId.trim().length > 0
              ? obj.assetId.trim()
              : fallbackAssetId;

    return {
        assetId,
        bids,
        asks,
        bestBid,
        bestAsk,
        spreadPoints,
        ...(tickSize !== undefined ? { tickSize } : {}),
        ...(minOrderSize !== undefined ? { minOrderSize } : {}),
    };
}

function computeSpread(
    bestAsk: number | null,
    bestBid: number | null
): { spreadAbs: number | null; spreadPercent: number | null } {
    if (bestAsk === null || bestBid === null || bestAsk <= 0 || bestBid >= bestAsk) {
        return { spreadAbs: null, spreadPercent: null };
    }
    const spreadAbs = roundToDecimals(bestAsk - bestBid, 6);
    const spreadPercent = roundToDecimals((spreadAbs / bestAsk) * 100, 4);
    return { spreadAbs, spreadPercent };
}

/**
 * Parcourt les asks jusqu'à `maxPrice` pour estimer le VWAP et le montant réellement
 * exécutable (USDC) sur un ordre BUY en FAK.
 */
export function walkOrderBookForBuy(
    book: OrderBookSnapshot,
    targetUsdc: number,
    maxPrice: number
): OrderBookWalkResult {
    const bestAsk = book.asks[0]?.price ?? null;
    const bestBid = book.bids[0]?.price ?? null;
    const { spreadAbs, spreadPercent } = computeSpread(bestAsk, bestBid);

    if (!Number.isFinite(targetUsdc) || targetUsdc <= 0 || book.asks.length === 0) {
        return {
            bestPrice: bestAsk,
            bestOppositePrice: bestBid,
            spreadAbs,
            spreadPercent,
            fillableUsdc: 0,
            fillableShares: 0,
            vwapPrice: null,
            levelsUsed: 0,
            isPartial: targetUsdc > 0,
        };
    }

    let remainingUsdc = targetUsdc;
    let totalUsdc = 0;
    let totalShares = 0;
    let levelsUsed = 0;

    for (const level of book.asks) {
        if (level.price > maxPrice + PRICE_EPSILON || remainingUsdc <= PRICE_EPSILON) {
            break;
        }
        const levelUsdcCapacity = level.price * level.size;
        const takeUsdc = Math.min(remainingUsdc, levelUsdcCapacity);
        const takeShares = takeUsdc / level.price;
        totalUsdc += takeUsdc;
        totalShares += takeShares;
        remainingUsdc -= takeUsdc;
        levelsUsed += 1;
    }

    const fillableUsdc = roundToDecimals(totalUsdc, 4);
    const fillableShares = roundToDecimals(totalShares, 4);
    const vwapPrice = totalShares > 0 ? roundToDecimals(totalUsdc / totalShares, 6) : null;

    return {
        bestPrice: bestAsk,
        bestOppositePrice: bestBid,
        spreadAbs,
        spreadPercent,
        fillableUsdc,
        fillableShares,
        vwapPrice,
        levelsUsed,
        isPartial: remainingUsdc > 0.01,
    };
}

/**
 * Parcourt les bids jusqu'à `minPrice` pour estimer le VWAP et les parts réellement
 * vendables sur un ordre SELL en FAK.
 */
export function walkOrderBookForSell(
    book: OrderBookSnapshot,
    targetShares: number,
    minPrice: number
): OrderBookWalkResult {
    const bestBid = book.bids[0]?.price ?? null;
    const bestAsk = book.asks[0]?.price ?? null;
    const { spreadAbs, spreadPercent } = computeSpread(bestAsk, bestBid);

    if (!Number.isFinite(targetShares) || targetShares <= 0 || book.bids.length === 0) {
        return {
            bestPrice: bestBid,
            bestOppositePrice: bestAsk,
            spreadAbs,
            spreadPercent,
            fillableUsdc: 0,
            fillableShares: 0,
            vwapPrice: null,
            levelsUsed: 0,
            isPartial: targetShares > 0,
        };
    }

    let remainingShares = targetShares;
    let totalUsdc = 0;
    let totalShares = 0;
    let levelsUsed = 0;

    for (const level of book.bids) {
        if (level.price < minPrice - PRICE_EPSILON || remainingShares <= PRICE_EPSILON) {
            break;
        }
        const takeShares = Math.min(remainingShares, level.size);
        totalShares += takeShares;
        totalUsdc += takeShares * level.price;
        remainingShares -= takeShares;
        levelsUsed += 1;
    }

    const fillableShares = roundToDecimals(totalShares, 4);
    const fillableUsdc = roundToDecimals(totalUsdc, 4);
    const vwapPrice = totalShares > 0 ? roundToDecimals(totalUsdc / totalShares, 6) : null;

    return {
        bestPrice: bestBid,
        bestOppositePrice: bestAsk,
        spreadAbs,
        spreadPercent,
        fillableUsdc,
        fillableShares,
        vwapPrice,
        levelsUsed,
        isPartial: remainingShares > 0.01,
    };
}

/**
 * Bloque les carnets trop écartés (piège de spread) sans pénaliser les ticks normaux à basse cote.
 */
export function evaluateOrderBookSpread(
    bestAsk: number | null,
    bestBid: number | null,
    options?: {
        maxSpreadPercent?: number;
        minAbsSpread?: number;
    }
): SpreadCheckResult {
    const { spreadAbs, spreadPercent } = computeSpread(bestAsk, bestBid);
    if (spreadAbs === null || spreadPercent === null) {
        return { isValid: true };
    }

    const maxSpreadPercent = options?.maxSpreadPercent ?? DEFAULT_MAX_SPREAD_PERCENT;
    const minAbsSpread = options?.minAbsSpread ?? DEFAULT_MIN_ABS_SPREAD_FOR_GUARD;
    if (
        spreadAbs > minAbsSpread + PRICE_EPSILON &&
        spreadPercent > maxSpreadPercent + PRICE_EPSILON
    ) {
        return {
            isValid: false,
            spreadAbs,
            spreadPercent,
            reason: `SPREAD_EXCESSIF (Spread: ${spreadPercent.toFixed(1)}% / $${spreadAbs.toFixed(3)} > Max: ${maxSpreadPercent.toFixed(1)}%, bid=${bestBid?.toFixed(3)}, ask=${bestAsk?.toFixed(3)})`,
        };
    }

    return { isValid: true };
}
