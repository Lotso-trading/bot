import {
    createPolymarketSecureClient,
    type PolymarketClientOverrides,
    type SecureClientLike,
} from "./polymarket-client.factory.ts";

export interface IRedeemerPort {
    redeemWinningPosition(conditionId: string): Promise<string>;
}

export interface ApprovalCheckResult {
    alreadyApproved: boolean;
    updated: boolean;
}

export class PolymarketRedeemerAdapter implements IRedeemerPort {
    private clientPromise: Promise<SecureClientLike> | null = null;
    private readonly isDryRun: boolean;

    constructor(
        private readonly privateKeyValue: string,
        private readonly funderAddress?: string,
        private readonly signatureType = 1,
        private readonly rpcUrl = "https://polygon-bor-rpc.publicnode.com",
        private readonly relayerUrl = "https://relayer-v2.polymarket.com",
        isDryRun = false,
        private readonly clientProvider?: () => Promise<SecureClientLike>,
        private readonly clientOverrides?: PolymarketClientOverrides
    ) {
        this.isDryRun = isDryRun;
    }

    private getClient(): Promise<SecureClientLike> {
        if (this.clientProvider) {
            return this.clientProvider();
        }
        if (!this.clientPromise) {
            const loader: Promise<SecureClientLike> = createPolymarketSecureClient({
                privateKeyValue: this.privateKeyValue,
                funderAddress: this.funderAddress,
                signatureType: this.signatureType,
                rpcUrl: this.rpcUrl,
                relayerUrl: this.relayerUrl,
                ...this.clientOverrides,
            });
            const pending = loader.catch((err: unknown) => {
                this.clientPromise = null;
                throw err;
            });
            this.clientPromise = pending;
            return pending;
        }
        return this.clientPromise;
    }

    async ensureTradingApprovals(): Promise<ApprovalCheckResult> {
        if (this.isDryRun) {
            return { alreadyApproved: true, updated: false };
        }

        const client = await this.getClient();
        if (!client.fetchTradingApprovalsState || !client.setupTradingApprovals) {
            return { alreadyApproved: true, updated: false };
        }

        const state = await client.fetchTradingApprovalsState();
        if (state.isFullyApproved) {
            return { alreadyApproved: true, updated: false };
        }

        console.log(
            `[AutoRedeem] Approbations manquantes détectées pour ${client.account.wallet}: ${JSON.stringify(state.missing, (_k, v) => (typeof v === "bigint" ? v.toString() : v))}. Exécution de setupTradingApprovals() via Relayer gasless...`
        );
        try {
            await client.setupTradingApprovals();
            console.log(
                `[AutoRedeem] Approbations complètes activées sur ${client.account.wallet} (y compris autoRedeemOperator).`
            );
            return { alreadyApproved: false, updated: true };
        } catch (err: unknown) {
            const msg = err instanceof Error ? err.message : String(err);
            if (msg.includes("Relayer API Key") || msg.includes("Builder API Key")) {
                console.warn(
                    "[AutoRedeem] Clé Relayer/Builder Polymarket absente : le trading CLOB reste 100% actif, mais l'activation automatique Auto-Redeem requiert une clé Builder ou Relayer dans les paramètres système."
                );
                return { alreadyApproved: false, updated: false };
            }
            throw err;
        }
    }

    async redeemWinningPosition(conditionId: string): Promise<string> {
        if (this.isDryRun) {
            console.log(
                `[AutoRedeem] (Simulation DRY_RUN) Réclamation virtuelle exécutée pour conditionId: ${conditionId}`
            );
            return `sim_tx_redeem_${Date.now()}_${conditionId.slice(0, 10)}`;
        }

        const client = await this.getClient();
        if (!client.redeemPositions) {
            throw new Error("[AutoRedeem] Le client Polymarket ne supporte pas redeemPositions()");
        }

        console.log(
            `[AutoRedeem] Réclamation gasless via Relayer Polymarket pour conditionId=${conditionId} (wallet=${client.account.wallet})...`
        );

        const handle = await client.redeemPositions({ conditionId });
        const outcome = await handle.wait();
        const txRef =
            outcome.transactionHash ||
            handle.transactionHash ||
            handle.transactionId ||
            `redeemed_${conditionId.slice(0, 10)}`;

        console.log(`[AutoRedeem] Gains réclamés on-chain avec succès -> tx: ${txRef}`);
        return txRef;
    }
}
