import type {
    DetectedTrade,
    ExecutedTrade,
    OpenPosition,
    TargetTrader,
} from "@lotso-trading/shared";

export interface DiscordWebhookConfig {
    buyWebhookUrl?: string;
    sellWebhookUrl?: string;
    closedPositionsWebhookUrl?: string;
    autoRedeemWebhookUrl?: string;
    webhookUrl?: string;
}

export interface INotifierPort {
    sendBuyAlert(
        trade: ExecutedTrade,
        target: TargetTrader,
        webhookUrlOverride?: string
    ): Promise<void>;
    sendSellAlert(
        trade: ExecutedTrade,
        target: TargetTrader,
        position?: OpenPosition,
        webhookUrlOverride?: string
    ): Promise<void>;
    sendRejectionAlert(
        trade: DetectedTrade,
        target: TargetTrader,
        reason: string,
        webhookUrlOverride?: string
    ): Promise<void>;
    sendRedeemAlert?(position: OpenPosition, txHash: string, isDryRun?: boolean): Promise<void>;
    sendErrorAlert(title: string, error: string): Promise<void>;
    updateConfig?(options?: DiscordWebhookConfig | string): void;
}
