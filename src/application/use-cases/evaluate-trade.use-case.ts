import {
    type DetectedTrade,
    evaluateBuyNegativeSlippage,
    evaluateResolutionHorizon,
    type RiskConfig,
    resolveEffectiveMaxNegativeSlippagePercent,
    resolveEffectiveMaxResolutionDays,
    resolveEffectiveTargetRules,
    type TargetTrader,
} from "@lotso-trading/shared";

export type EvaluationOutcome =
    | { readonly isValid: true; readonly slippagePercent: number }
    | { readonly isValid: false; readonly reason: string };

export class EvaluateTradeUseCase {
    /**
     * Contrôles locaux sans I/O (validité conditionId, exclusion parlays, bornes de cote).
     */
    preValidate(
        trade: DetectedTrade,
        riskConfig: RiskConfig,
        target?: Partial<TargetTrader> | null,
        nowMs = Date.now()
    ): { readonly isValid: true } | { readonly isValid: false; readonly reason: string } {
        // 0. Vérification de validité du conditionId (ne doit pas être une adresse Ethereum de contrat)
        if (
            !trade.conditionId ||
            trade.conditionId === "0x" ||
            /^0x[a-fA-F0-9]{40}$/i.test(trade.conditionId)
        ) {
            return {
                isValid: false,
                reason: `CONDITION_ID_INVALIDE (Le conditionId ne peut pas être une adresse Ethereum: ${trade.conditionId})`,
            };
        }

        // 0b. Rejet des parlays / combos sports multi-legs (conditionId 0x03...0000 non exposé sur CLOB/Gamma)
        if (/^0x03[a-fA-F0-9]{30,36}0{24,}$/i.test(trade.conditionId)) {
            return {
                isValid: false,
                reason: `COMBO_PARLAY_NON_SUPPORTE (Marché combiné non tradable/résoluble via CLOB/Gamma: ${trade.conditionId.slice(0, 14)}...)`,
            };
        }

        // 1. Vérification des bornes de cote (globales ou surchargées par la baleine)
        const rules = resolveEffectiveTargetRules(riskConfig, target);
        if (rules.isPriceRangeInvalid) {
            return {
                isValid: false,
                reason: `BORNES_COTES_INVALIDES (Min ${rules.minPrice.toFixed(3)} >= Max ${rules.maxPrice.toFixed(3)})`,
            };
        }

        if (trade.price < rules.minPrice) {
            return {
                isValid: false,
                reason: `COTE_TROP_FAIBLE (Cote: ${trade.price.toFixed(3)} < Min: ${rules.minPrice.toFixed(3)})`,
            };
        }

        if (trade.price > rules.maxPrice) {
            return {
                isValid: false,
                reason: `COTE_TROP_ELEVEE (Cote: ${trade.price.toFixed(3)} > Max: ${rules.maxPrice.toFixed(3)})`,
            };
        }

        // 1b. Fraîcheur du signal (si configurée > 0)
        if (rules.maxSignalAgeSeconds > 0) {
            const ageMs = Math.max(0, nowMs - trade.detectedAt);
            if (ageMs > rules.maxSignalAgeSeconds * 1000) {
                return {
                    isValid: false,
                    reason: `SIGNAL_TROP_ANCIEN (Âge signal: ${(ageMs / 1000).toFixed(1)}s > Max: ${rules.maxSignalAgeSeconds}s)`,
                };
            }
        }

        // 1c. Filtre d'horizon maximal (si endDate déjà connue sur le trade)
        const maxDays = resolveEffectiveMaxResolutionDays(riskConfig, target);
        const horizonCheck = evaluateResolutionHorizon(trade.endDate, maxDays, nowMs);
        if (!horizonCheck.isValid) {
            return horizonCheck;
        }

        return { isValid: true };
    }

    evaluate(
        trade: DetectedTrade,
        currentMarketPrice: number | null,
        riskConfig: RiskConfig,
        target?: Partial<TargetTrader> | null
    ): EvaluationOutcome {
        const preCheck = this.preValidate(trade, riskConfig, target);
        if (!preCheck.isValid) {
            return preCheck;
        }

        const rules = resolveEffectiveTargetRules(riskConfig, target);

        // 2. Si le prix du carnet n'est pas disponible : mode strict ou tolérant
        if (currentMarketPrice === null) {
            if (rules.rejectWhenOrderbookUnavailable) {
                return {
                    isValid: false,
                    reason: "PRIX_CARNET_INDISPONIBLE (Prix du carnet CLOB introuvable — rejet strict activé)",
                };
            }
            return {
                isValid: true,
                slippagePercent: 0,
            };
        }

        // 3. Calcul du slippage pour un BUY
        if (trade.side === "BUY") {
            const slippage = ((currentMarketPrice - trade.price) / trade.price) * 100;
            if (slippage > rules.maxSlippagePercent) {
                return {
                    isValid: false,
                    reason: `SLIPPAGE_EXCESSIF (Slippage: +${slippage.toFixed(2)}% > Max: +${rules.maxSlippagePercent.toFixed(2)}%)`,
                };
            }
            const maxNegativeSlippagePercent = resolveEffectiveMaxNegativeSlippagePercent(
                riskConfig,
                target
            );
            const negSlippageCheck = evaluateBuyNegativeSlippage(
                currentMarketPrice,
                trade.price,
                maxNegativeSlippagePercent
            );
            if (!negSlippageCheck.isValid) {
                return {
                    isValid: false,
                    reason: negSlippageCheck.reason,
                };
            }
            return {
                isValid: true,
                slippagePercent: Math.max(0, slippage),
            };
        }

        // 4. Calcul du slippage pour un SELL
        const sellSlippage = ((trade.price - currentMarketPrice) / trade.price) * 100;
        if (sellSlippage > rules.maxSlippagePercent) {
            return {
                isValid: false,
                reason: `SLIPPAGE_VENTE_EXCESSIF (Slippage: -${sellSlippage.toFixed(2)}% > Max: ${rules.maxSlippagePercent.toFixed(2)}%)`,
            };
        }

        return {
            isValid: true,
            slippagePercent: Math.max(0, sellSlippage),
        };
    }
}
