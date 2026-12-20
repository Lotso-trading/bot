import type { RejectionCategory, RiskConfig, TargetTrader } from "@lotso-trading/shared";

/**
 * Borne maximale par défaut de baisse de prix sous l'entrée baleine sur un BUY
 * (ex: 5 => rejette si le best ask CLOB a chuté de plus de 5% sous trade.price).
 */
export const DEFAULT_MAX_NEGATIVE_SLIPPAGE_PERCENT = 5;

const SLIPPAGE_EPSILON = 1e-9;

export type RiskConfigWithSlippageGuard = RiskConfig & {
    maxNegativeSlippagePercent?: number;
};

export type TargetWithSlippageGuard = Partial<TargetTrader> & {
    maxNegativeSlippagePercent?: number | null;
};

export type NegativeSlippageCheckResult =
    | { readonly isValid: true }
    | {
          readonly isValid: false;
          readonly observedSlippagePercent: number;
          readonly reason: string;
      };

/**
 * Résout la tolérance maximale de slippage négatif (%) sur un BUY pour une cible donnée.
 * Une valeur >= 100 désactive ce garde-fou (prix Polymarket bornés à [0, 1]).
 */
export function resolveEffectiveMaxNegativeSlippagePercent(
    riskConfig: RiskConfigWithSlippageGuard,
    target?: TargetWithSlippageGuard | null
): number {
    const raw =
        target?.maxNegativeSlippagePercent !== undefined &&
        target.maxNegativeSlippagePercent !== null
            ? target.maxNegativeSlippagePercent
            : (riskConfig.maxNegativeSlippagePercent ?? DEFAULT_MAX_NEGATIVE_SLIPPAGE_PERCENT);
    const num = Number(raw);
    if (!Number.isFinite(num) || num < 0) {
        return DEFAULT_MAX_NEGATIVE_SLIPPAGE_PERCENT;
    }
    return Math.min(100, num);
}

/**
 * Garde-fou anti-couteau qui tombe (falling knife) sur un BUY :
 * rejette si le meilleur prix actuel est tombé trop fortement sous le prix d'entrée de la baleine.
 */
export function evaluateBuyNegativeSlippage(
    currentMarketPrice: number,
    referencePrice: number,
    maxNegativeSlippagePercent: number
): NegativeSlippageCheckResult {
    if (
        !Number.isFinite(currentMarketPrice) ||
        !Number.isFinite(referencePrice) ||
        referencePrice <= 0 ||
        !Number.isFinite(maxNegativeSlippagePercent) ||
        maxNegativeSlippagePercent < 0 ||
        maxNegativeSlippagePercent >= 100
    ) {
        return { isValid: true };
    }

    const slippagePercent = ((currentMarketPrice - referencePrice) / referencePrice) * 100;
    if (slippagePercent < -maxNegativeSlippagePercent - SLIPPAGE_EPSILON) {
        return {
            isValid: false,
            observedSlippagePercent: slippagePercent,
            reason: `SLIPPAGE_EXCESSIF_NEGATIF (Slippage: ${slippagePercent.toFixed(2)}% < Min: -${maxNegativeSlippagePercent.toFixed(2)}%)`,
        };
    }

    return { isValid: true };
}

/**
 * Catégorise localement les codes de rejet introduits côté bot avant publication npm de shared.
 */
export function resolveBotRejectionCategory(
    reason: string,
    fallbackClassifier: (reason?: string) => RejectionCategory
): RejectionCategory {
    if (reason.startsWith("HORIZON_TROP_LOINTAIN")) {
        return "RISK_LIMITS";
    }
    if (
        reason.startsWith("SLIPPAGE_EXCESSIF_NEGATIF") ||
        reason.startsWith("SPREAD_EXCESSIF") ||
        reason.startsWith("LIQUIDITE_INSUFFISANTE_SOUS_SLIPPAGE")
    ) {
        return "SLIPPAGE";
    }
    return fallbackClassifier(reason);
}
