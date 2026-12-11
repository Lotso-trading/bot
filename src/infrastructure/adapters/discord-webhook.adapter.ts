import {
    buildAutoRedeemEmbed,
    type DetectedTrade,
    type DiscordWebhookPayload,
    type ExecutedTrade,
    type OpenPosition,
    type TargetTrader,
} from "@lotso-trading/shared";
import { formatDiscordChoice, type MarketOptionFields } from "../../common/market-options.ts";
import type { DiscordWebhookConfig, INotifierPort } from "../../domain/ports/notifier.port.ts";

export type { DiscordWebhookConfig };

const DISCORD_WEBHOOK_URL_REGEX = /https:\/\/discord(?:app)?\.com\/api\/webhooks\/[^\s"'`)]+/gi;

function sanitizeWebhookError(err: unknown, targetUrl: string): string {
    const rawMsg = err instanceof Error ? err.message : String(err);
    let sanitized = rawMsg.replace(
        DISCORD_WEBHOOK_URL_REGEX,
        "https://discord.com/api/webhooks/[REDACTED]"
    );
    const trimmedUrl = targetUrl.trim();
    if (trimmedUrl.length > 0 && sanitized.includes(trimmedUrl)) {
        sanitized = sanitized.split(trimmedUrl).join("[REDACTED_WEBHOOK_URL]");
    }
    return sanitized;
}

function cleanWebhookUrl(value?: string): string | undefined {
    const trimmed = value?.trim();
    return trimmed && trimmed.length > 0 ? trimmed : undefined;
}

export class DiscordWebhookAdapter implements INotifierPort {
    private buyWebhookUrl?: string;
    private sellWebhookUrl?: string;
    private autoRedeemWebhookUrl?: string;
    private readonly fetcher: typeof fetch;

    constructor(options?: DiscordWebhookConfig | string, fetcher: typeof fetch = fetch) {
        this.fetcher = fetcher;
        this.updateConfig(options);
    }

    updateConfig(options?: DiscordWebhookConfig | string): void {
        if (typeof options === "string") {
            const singleUrl = cleanWebhookUrl(options);
            this.buyWebhookUrl = singleUrl;
            this.sellWebhookUrl = singleUrl;
            this.autoRedeemWebhookUrl = singleUrl;
            return;
        }

        if (!options) {
            this.buyWebhookUrl = undefined;
            this.sellWebhookUrl = undefined;
            this.autoRedeemWebhookUrl = undefined;
            return;
        }

        const fallback = cleanWebhookUrl(options.webhookUrl);
        const buy = cleanWebhookUrl(options.buyWebhookUrl);
        const sell = cleanWebhookUrl(options.sellWebhookUrl);
        const closed = cleanWebhookUrl(options.closedPositionsWebhookUrl);
        const autoRedeem = cleanWebhookUrl(options.autoRedeemWebhookUrl);

        this.buyWebhookUrl = buy || fallback;
        this.sellWebhookUrl = closed || sell || fallback;
        this.autoRedeemWebhookUrl = autoRedeem || closed || sell || fallback;
    }

    private resolveCustomWebhookUrl(
        target: TargetTrader,
        webhookUrlOverride?: string
    ): string | undefined {
        return (
            cleanWebhookUrl(webhookUrlOverride) ??
            cleanWebhookUrl(target.notifications?.discordWebhookUrl ?? undefined)
        );
    }

    private getMarketUrl(marketSlug?: string): string {
        if (!marketSlug) return "https://polymarket.com";
        return `https://polymarket.com/event/${marketSlug}`;
    }

    async sendBuyAlert(
        trade: ExecutedTrade,
        target: TargetTrader,
        webhookUrlOverride?: string
    ): Promise<void> {
        if (
            target.notifications?.discordEnabled === false ||
            target.notifications?.notifyOnBuy === false
        ) {
            return;
        }
        const targetUrl =
            this.resolveCustomWebhookUrl(target, webhookUrlOverride) || this.buyWebhookUrl;
        if (!targetUrl) return;

        const dryRunBadge = trade.isDryRun ? " [SIMULATION]" : " [RÉEL]";
        const marketUrl = this.getMarketUrl(trade.marketSlug);
        const question = trade.marketQuestion || "Marché Polymarket";
        const outcome = formatDiscordChoice(
            trade as { outcomeLabel?: string } & Partial<MarketOptionFields>
        );

        const payload: DiscordWebhookPayload = {
            username: "Lotso",
            embeds: [
                {
                    title: `🟢 Achat Répliqué${dryRunBadge}`,
                    url: marketUrl,
                    description: `Copie automatique de la baleine **${target.alias}**`,
                    color: 0x00c853, // Vert
                    fields: [
                        {
                            name: "Cible Copiée",
                            value: `**${target.alias}** (\`${target.address.slice(0, 6)}...${target.address.slice(-4)}\`)`,
                            inline: true,
                        },
                        { name: "Side", value: "**BUY**", inline: true },
                        { name: "Choix", value: `**${outcome}**`, inline: true },
                        {
                            name: "Marché",
                            value: `[${question}](${marketUrl})`,
                            inline: false,
                        },
                        {
                            name: "Montant Investi",
                            value: `**${trade.costUsdc.toFixed(2)} USDC**`,
                            inline: true,
                        },
                        {
                            name: "Parts Détenues",
                            value: `${trade.shares.toFixed(1)} parts`,
                            inline: true,
                        },
                        {
                            name: "Prix Exécuté",
                            value: `${trade.executedPrice.toFixed(3)} USDC`,
                            inline: true,
                        },
                        {
                            name: "Slippage",
                            value: `+${trade.slippagePercent.toFixed(2)}%`,
                            inline: true,
                        },
                        {
                            name: "Condition ID",
                            value: `\`${trade.conditionId.slice(0, 16)}...\``,
                            inline: true,
                        },
                    ],
                    timestamp: new Date(trade.executedAt).toISOString(),
                    footer: {
                        text: "Copy-Trading Engine • Acheter",
                    },
                },
            ],
        };

        await this.dispatch(targetUrl, payload);
    }

    async sendSellAlert(
        trade: ExecutedTrade,
        target: TargetTrader,
        position?: OpenPosition,
        webhookUrlOverride?: string
    ): Promise<void> {
        if (
            target.notifications?.discordEnabled === false ||
            target.notifications?.notifyOnSell === false
        ) {
            return;
        }
        const targetUrl =
            this.resolveCustomWebhookUrl(target, webhookUrlOverride) || this.sellWebhookUrl;
        if (!targetUrl) return;

        const dryRunBadge = trade.isDryRun ? " [SIMULATION]" : " [RÉEL]";
        const marketSlug = trade.marketSlug || position?.marketSlug;
        const marketUrl = this.getMarketUrl(marketSlug);
        const question = trade.marketQuestion || position?.marketQuestion || "Marché Polymarket";
        const tradeOpts = trade as { outcomeLabel?: string } & Partial<MarketOptionFields>;
        const posOpts = position as
            | ({ outcomeLabel?: string } & Partial<MarketOptionFields>)
            | undefined;
        const outcome = formatDiscordChoice({
            outcomeLabel: tradeOpts.outcomeLabel || posOpts?.outcomeLabel,
            groupItemTitle: tradeOpts.groupItemTitle || posOpts?.groupItemTitle,
        });
        const investedUsdc = position ? trade.shares * position.avgEntryPrice : 0;
        const pnlUsdc = position ? trade.costUsdc - investedUsdc : 0;
        const pnlSign = pnlUsdc >= 0 ? "+" : "";
        const roiPercent = investedUsdc > 0 ? (pnlUsdc / investedUsdc) * 100 : 0;
        const embedColor = pnlUsdc >= 0 ? 0x00c853 : 0xd50000;

        const payload: DiscordWebhookPayload = {
            username: "Lotso",
            embeds: [
                {
                    title: `🔴 Vente / Sortie ALL${dryRunBadge} [${pnlSign}${pnlUsdc.toFixed(2)} USDC]`,
                    url: marketUrl,
                    description: `Réplication de sortie intégrale de la baleine **${target.alias}**`,
                    color: embedColor,
                    fields: [
                        {
                            name: "Cible Copiée",
                            value: `**${target.alias}** (\`${target.address.slice(0, 6)}...${target.address.slice(-4)}\`)`,
                            inline: true,
                        },
                        { name: "Side", value: "**SELL**", inline: true },
                        { name: "Choix", value: `**${outcome}**`, inline: true },
                        {
                            name: "Marché",
                            value: `[${question}](${marketUrl})`,
                            inline: false,
                        },
                        {
                            name: "Argent Investi (Mise)",
                            value: `**${investedUsdc.toFixed(2)} USDC**`,
                            inline: true,
                        },
                        {
                            name: "Montant Récupéré (Vente Brute)",
                            value: `**${trade.costUsdc.toFixed(2)} USDC**`,
                            inline: true,
                        },
                        {
                            name: "Gain Net (PnL)",
                            value: `**${pnlSign}${pnlUsdc.toFixed(2)} USDC** (${pnlSign}${roiPercent.toFixed(1)}%)`,
                            inline: true,
                        },
                        {
                            name: "Parts Vendues",
                            value: `${trade.shares.toFixed(2)} parts`,
                            inline: true,
                        },
                        {
                            name: "Prix Moyen d'Entrée",
                            value: `${(position?.avgEntryPrice ?? 0).toFixed(3)} USDC`,
                            inline: true,
                        },
                        {
                            name: "Prix de Sortie",
                            value: `${trade.executedPrice.toFixed(3)} USDC`,
                            inline: true,
                        },
                    ],
                    timestamp: new Date(trade.executedAt).toISOString(),
                    footer: {
                        text: "Copy-Trading Engine • Vendre",
                    },
                },
            ],
        };

        await this.dispatch(targetUrl, payload);
    }

    async sendRedeemAlert(position: OpenPosition, txHash: string, isDryRun = false): Promise<void> {
        const targetUrl = this.autoRedeemWebhookUrl || this.sellWebhookUrl || this.buyWebhookUrl;
        if (!targetUrl) return;

        const payload = buildAutoRedeemEmbed(position, txHash, isDryRun);
        await this.dispatch(targetUrl, payload);
    }

    async sendRejectionAlert(
        trade: DetectedTrade,
        target: TargetTrader,
        reason: string,
        webhookUrlOverride?: string
    ): Promise<void> {
        if (
            target.notifications?.discordEnabled === false ||
            target.notifications?.notifyOnReject !== true
        ) {
            return;
        }

        const targetUrl =
            this.resolveCustomWebhookUrl(target, webhookUrlOverride) ||
            this.buyWebhookUrl ||
            this.sellWebhookUrl;
        if (!targetUrl) return;

        const marketUrl = this.getMarketUrl(trade.marketSlug);
        const question = trade.marketQuestion || "Marché Polymarket";
        const outcome = formatDiscordChoice(
            trade as { outcomeLabel?: string } & Partial<MarketOptionFields>
        );
        const safeReason = (reason.trim() || "Rejet").slice(0, 1024);

        const payload: DiscordWebhookPayload = {
            username: "Lotso",
            embeds: [
                {
                    title: `🟠 Trade Rejeté (${trade.side})`,
                    url: marketUrl,
                    description: `Signal rejeté pour la baleine **${target.alias}**`,
                    color: 0xff9800,
                    fields: [
                        {
                            name: "Cible Copiée",
                            value: `**${target.alias}** (\`${target.address.slice(0, 6)}...${target.address.slice(-4)}\`)`,
                            inline: true,
                        },
                        { name: "Side", value: `**${trade.side}**`, inline: true },
                        { name: "Choix", value: `**${outcome}**`, inline: true },
                        {
                            name: "Marché",
                            value: `[${question}](${marketUrl})`,
                            inline: false,
                        },
                        {
                            name: "Cote Baleine",
                            value: `${trade.price.toFixed(3)} USDC`,
                            inline: true,
                        },
                        {
                            name: "Motif du Rejet",
                            value: safeReason,
                            inline: false,
                        },
                    ],
                    timestamp: new Date(trade.detectedAt || Date.now()).toISOString(),
                    footer: {
                        text: "Copy-Trading Engine • Rejet",
                    },
                },
            ],
        };

        await this.dispatch(targetUrl, payload);
    }

    async sendErrorAlert(title: string, error: string): Promise<void> {
        const targetUrl = this.buyWebhookUrl || this.sellWebhookUrl;
        if (!targetUrl) return;

        const payload: DiscordWebhookPayload = {
            username: "Lotso",
            embeds: [
                {
                    title: `⚠️ Incident Moteur : ${title}`,
                    description: `\`\`\`${error.slice(0, 1500)}\`\`\``,
                    color: 0x212121,
                    fields: [],
                    timestamp: new Date().toISOString(),
                },
            ],
        };

        await this.dispatch(targetUrl, payload);
    }

    private async dispatch(url: string, payload: DiscordWebhookPayload): Promise<void> {
        try {
            await this.fetcher(url, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify(payload),
                signal: AbortSignal.timeout(4000),
            });
        } catch (err: unknown) {
            console.warn(
                "[DiscordWebhook] Échec d'envoi du webhook Discord:",
                sanitizeWebhookError(err, url)
            );
        }
    }
}
