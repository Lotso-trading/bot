import type { OpenPosition } from "@lotso-trading/shared";
import type { BotLogger } from "../../common/bot-logger.ts";
import type { IApiClientPort } from "../../domain/ports/api-client.port.ts";
import type { IExecutorPort } from "../../domain/ports/executor.port.ts";
import type { INotifierPort } from "../../domain/ports/notifier.port.ts";

export interface AutoRedeemExecuteOptions {
    readonly knownPosition?: OpenPosition;
    readonly isDryRun?: boolean;
}

function isOpenPosition(
    arg: OpenPosition | AutoRedeemExecuteOptions | undefined
): arg is OpenPosition {
    return Boolean(arg && "id" in arg && "conditionId" in arg);
}

export class AutoRedeemUseCase {
    private readonly inFlightRedemptions = new Set<string>();
    private readonly recentlyRedeemed = new Map<string, number>();
    private readonly redeemCooldownMs = 5 * 60 * 1000;

    constructor(
        private readonly apiClient: IApiClientPort,
        private executor: IExecutorPort,
        private readonly notifier?: INotifierPort,
        private isDryRun = false,
        private readonly logger?: Pick<BotLogger, "error" | "warn" | "info">,
        private dryRunExecutor?: IExecutorPort
    ) {}

    updateRuntime(
        executor: IExecutorPort,
        isDryRun: boolean,
        dryRunExecutor?: IExecutorPort
    ): void {
        this.executor = executor;
        this.isDryRun = isDryRun;
        if (dryRunExecutor) {
            this.dryRunExecutor = dryRunExecutor;
        }
    }

    private pruneRecentlyRedeemed(now: number): void {
        for (const [key, ts] of this.recentlyRedeemed.entries()) {
            if (now - ts > this.redeemCooldownMs) {
                this.recentlyRedeemed.delete(key);
            }
        }
    }

    async execute(
        conditionId: string,
        positionOrOptions?: OpenPosition | AutoRedeemExecuteOptions
    ): Promise<string | null> {
        if (!conditionId || conditionId === "0x") return null;

        const knownPosition = isOpenPosition(positionOrOptions)
            ? positionOrOptions
            : positionOrOptions?.knownPosition;
        const requestedDryRun = isOpenPosition(positionOrOptions)
            ? positionOrOptions.isDryRun
            : positionOrOptions?.isDryRun;
        const targetIsDryRun = requestedDryRun ?? knownPosition?.isDryRun ?? this.isDryRun;
        const dedupKey = `${targetIsDryRun ? "sim" : "live"}:${conditionId}`;

        const now = Date.now();
        this.pruneRecentlyRedeemed(now);

        if (this.recentlyRedeemed.has(dedupKey)) {
            return null;
        }

        if (this.inFlightRedemptions.has(dedupKey)) {
            console.log(
                `[AutoRedeem] Rachat déjà en cours pour conditionId=${conditionId.slice(0, 16)}...`
            );
            return null;
        }

        const targetExecutor = targetIsDryRun
            ? (this.dryRunExecutor ?? (this.isDryRun ? this.executor : undefined))
            : this.executor;
        if (!targetExecutor?.redeemWinningPosition) {
            console.warn("[AutoRedeem] L'exécuteur ne supporte pas le rachat de positions.");
            return null;
        }

        this.inFlightRedemptions.add(dedupKey);

        try {
            console.log(
                `\n[AutoRedeem] 🎯 Déclenchement du rachat automatique pour conditionId=${conditionId.slice(0, 16)}...`
            );

            const txHash = await targetExecutor.redeemWinningPosition(conditionId);
            console.log(`[AutoRedeem] ✅ Rachat validé ! TxHash: ${txHash}`);

            this.recentlyRedeemed.set(dedupKey, Date.now());

            // Enregistrement sur l'API (MongoDB)
            const redeemedPosition =
                (await this.apiClient.recordPositionRedeemed?.(
                    conditionId,
                    txHash,
                    targetIsDryRun
                )) ?? null;

            // Notification Discord (privilégie la position clôturée retournée par l'API ou connue)
            try {
                const position =
                    redeemedPosition ??
                    knownPosition ??
                    (await this.apiClient.getOpenPosition(conditionId, targetIsDryRun));
                if (position) {
                    await this.notifier?.sendRedeemAlert?.(position, txHash, targetIsDryRun);
                }
            } catch (_notifyErr: unknown) {
                // Ignorer les erreurs d'alerte secondaire
            }

            return txHash;
        } catch (err: unknown) {
            console.error(
                `[AutoRedeem] ❌ Échec du rachat pour conditionId=${conditionId}:`,
                err instanceof Error ? err.message : err
            );
            this.logger?.error(
                "AUTO_REDEEM_ERROR",
                `Échec du rachat automatique pour conditionId=${conditionId}`,
                err,
                { source: "TRADING", conditionId }
            );
            return null;
        } finally {
            this.inFlightRedemptions.delete(dedupKey);
        }
    }

    async redeemAllPending(): Promise<number> {
        if (!this.apiClient.getUnredeemedWinningPositions) return 0;

        try {
            const activeUnredeemed = await this.apiClient.getUnredeemedWinningPositions();
            const simUnredeemed =
                !this.isDryRun && this.dryRunExecutor
                    ? await this.apiClient.getUnredeemedWinningPositions(true)
                    : [];
            const deduped = new Map<string, OpenPosition>();
            for (const pos of activeUnredeemed) {
                const key = pos.id || `${pos.conditionId}:${String(pos.isDryRun)}`;
                if (!deduped.has(key)) {
                    deduped.set(key, pos);
                }
            }
            for (const pos of simUnredeemed) {
                const normalizedSimPos = pos.isDryRun !== false ? { ...pos, isDryRun: true } : pos;
                const key =
                    normalizedSimPos.id ||
                    `${normalizedSimPos.conditionId}:${String(normalizedSimPos.isDryRun)}`;
                if (!deduped.has(key)) {
                    deduped.set(key, normalizedSimPos);
                }
            }
            const unredeemed = Array.from(deduped.values());
            if (unredeemed.length === 0) {
                return 0;
            }

            const now = Date.now();
            this.pruneRecentlyRedeemed(now);
            const eligible = unredeemed.filter((pos) => {
                const posDryRun = pos.isDryRun ?? this.isDryRun;
                const dedupKey = `${posDryRun ? "sim" : "live"}:${pos.conditionId}`;
                return (
                    !pos.settleTxHash &&
                    !this.inFlightRedemptions.has(dedupKey) &&
                    !this.recentlyRedeemed.has(dedupKey)
                );
            });
            if (eligible.length === 0) {
                return 0;
            }

            console.log(
                `[AutoRedeem] 🔍 ${eligible.length} position(s) éligible(s) non réclamée(s) trouvée(s). Lancement du rachat...`
            );

            let count = 0;
            for (const pos of eligible) {
                const txHash = await this.execute(pos.conditionId, pos);
                if (txHash) {
                    count++;
                }
            }

            return count;
        } catch (err: unknown) {
            console.warn(
                "[AutoRedeem] Erreur lors de la vérification des positions en attente:",
                err
            );
            return 0;
        }
    }
}
