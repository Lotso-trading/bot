import type {
    DetectedTrade,
    OpenPosition,
    RiskConfig,
    SellExitStrategy,
} from "@lotso-trading/shared";

export type ExitDecision =
    | {
          readonly shouldExit: true;
          readonly sharesToSell: number;
          readonly isFullExit: boolean;
          readonly position: OpenPosition;
      }
    | {
          readonly shouldExit: false;
          readonly reason: string;
      };

export class HandleExitUseCase {
    decide(
        whaleTrade: DetectedTrade,
        position: OpenPosition | null,
        config?: Pick<RiskConfig, "sellExitStrategy" | "sellExitPercent">
    ): ExitDecision {
        if (!position || position.totalShares <= 0) {
            return {
                shouldExit: false,
                reason: "AUCUNE_POSITION_OUVERTE_A_VENDRE",
            };
        }

        const strategy: SellExitStrategy = config?.sellExitStrategy ?? "FULL_EXIT";

        if (strategy === "FULL_EXIT") {
            return {
                shouldExit: true,
                sharesToSell: position.totalShares,
                isFullExit: true,
                position,
            };
        }

        if (strategy === "FIXED_PERCENT") {
            const percent = Math.min(100, Math.max(1, Number(config?.sellExitPercent ?? 100)));
            if (percent >= 100) {
                return {
                    shouldExit: true,
                    sharesToSell: position.totalShares,
                    isFullExit: true,
                    position,
                };
            }

            const computed = Math.floor(position.totalShares * (percent / 100) * 100) / 100;
            const remaining = position.totalShares - computed;
            const sharesToSell =
                remaining < 1 || computed < 1
                    ? position.totalShares
                    : Math.min(position.totalShares, computed);

            return {
                shouldExit: true,
                sharesToSell,
                isFullExit: sharesToSell >= position.totalShares,
                position,
            };
        }

        // PROPORTIONAL : ratio direct entre parts vendues par la baleine et parts détenues
        if (whaleTrade.sizeShares >= position.totalShares * 0.95) {
            return {
                shouldExit: true,
                sharesToSell: position.totalShares,
                isFullExit: true,
                position,
            };
        }

        const ratio = Math.min(1.0, Math.max(0.01, whaleTrade.sizeShares / position.totalShares));
        const computed = Math.floor(position.totalShares * ratio * 100) / 100;
        const sharesToSell =
            position.totalShares - computed < 1
                ? position.totalShares
                : Math.max(1, Math.min(position.totalShares, computed));

        return {
            shouldExit: true,
            sharesToSell,
            isFullExit: sharesToSell >= position.totalShares,
            position,
        };
    }
}
