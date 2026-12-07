export interface BotBootstrapConfig {
    readonly apiInternalUrl: string;
    readonly apiWsUrl: string;
    readonly botInternalApiKey: string;
}

function validateUrlWithProtocols(
    rawValue: string,
    allowedProtocols: readonly string[],
    envName: string
): string {
    let parsed: URL;
    try {
        parsed = new URL(rawValue);
    } catch {
        throw new Error(`[BotConfig] URL invalide pour ${envName} : '${rawValue}'`);
    }

    if (!allowedProtocols.includes(parsed.protocol)) {
        throw new Error(
            `[BotConfig] Protocole invalide pour ${envName} (${parsed.protocol}) ; attendu : ${allowedProtocols.join(" ou ")}`
        );
    }

    return rawValue.replace(/\/+$/, "");
}

function deriveWsUrlFromHttp(apiInternalUrl: string): string {
    const derived = apiInternalUrl.replace(/^http/i, "ws").replace(/:3000(?=\/|$)/, ":3001");
    return validateUrlWithProtocols(derived, ["ws:", "wss:"], "API_WS_URL");
}

/**
 * Charge la configuration bootstrap minimale du bot.
 * Ne lit exclusivement que `API_INTERNAL_URL`, `API_WS_URL` et `BOT_INTERNAL_API_KEY`.
 */
export function loadBotBootstrapConfig(): BotBootstrapConfig {
    const rawApiInternalUrl = Deno.env.get("API_INTERNAL_URL")?.trim() ?? "";
    if (!rawApiInternalUrl) {
        throw new Error(
            "[BotConfig] Variable d'environnement obligatoire manquante ou vide : API_INTERNAL_URL"
        );
    }
    const apiInternalUrl = validateUrlWithProtocols(
        rawApiInternalUrl,
        ["http:", "https:"],
        "API_INTERNAL_URL"
    );

    const rawApiWsUrl = Deno.env.get("API_WS_URL")?.trim() ?? "";
    const apiWsUrl = rawApiWsUrl
        ? validateUrlWithProtocols(rawApiWsUrl, ["ws:", "wss:"], "API_WS_URL")
        : deriveWsUrlFromHttp(apiInternalUrl);

    const botInternalApiKey = Deno.env.get("BOT_INTERNAL_API_KEY")?.trim() ?? "";
    if (!botInternalApiKey) {
        throw new Error(
            "[BotConfig] Variable d'environnement obligatoire manquante ou vide : BOT_INTERNAL_API_KEY"
        );
    }

    return {
        apiInternalUrl,
        apiWsUrl,
        botInternalApiKey,
    };
}

/**
 * @deprecated Sera supprimé dans la Task 3 lors du passage complet de BotRunner sur la configuration BDD.
 */
export interface BotRuntimeConfig {
    readonly polymarketPrivateKey: string;
    readonly polymarketFunderAddress?: string;
    readonly polymarketSignatureType: number;
    readonly polymarketRelayerUrl: string;
    readonly polymarketRelayerApiKey?: string;
    readonly polymarketRelayerApiKeyAddress?: string;
    readonly polymarketBuilderApiKey?: string;
    readonly polymarketBuilderSecret?: string;
    readonly polymarketBuilderPassphrase?: string;
    readonly polymarketClobApiUrl: string;
    readonly polymarketDataApiUrl: string;
    readonly polygonRpcUrl: string;
    readonly polygonWsRpcUrl: string;
    readonly ctfExchangeAddress: string;
    readonly negRiskExchangeAddress: string;
    readonly apiInternalUrl: string;
    readonly apiWsUrl: string;
    readonly botInternalApiKey: string;
    readonly discordBuyWebhookUrl?: string;
    readonly discordSellWebhookUrl?: string;
    readonly discordClosedPositionsWebhookUrl?: string;
    readonly discordAutoRedeemWebhookUrl?: string;
    readonly discordWebhookUrl?: string;
    readonly dryRun: boolean;
    readonly autoSetupApprovals: boolean;
    readonly defaultSimulatedBalanceUsdc: number;
    readonly pollingIntervalMs: number;
    readonly enablePolygonRpcTracker: boolean;
}

/**
 * @deprecated Utiliser `loadBotBootstrapConfig()` puis `GET /api/bot-runtime/config` (suppression prévue à la Task 3).
 */
export function loadBotConfig(): BotRuntimeConfig {
    const rawSigType = Number(Deno.env.get("POLYMARKET_SIGNATURE_TYPE"));
    const rawSimBalance = Number(Deno.env.get("SIMULATED_BALANCE_USDC"));
    const rawPollingMs = Number(Deno.env.get("POLLING_INTERVAL_MS"));

    return {
        polymarketPrivateKey: Deno.env.get("POLYMARKET_PRIVATE_KEY") || "",
        polymarketFunderAddress: Deno.env.get("POLYMARKET_FUNDER_ADDRESS") || undefined,
        polymarketSignatureType: Number.isFinite(rawSigType) ? rawSigType : 0,
        polymarketRelayerUrl:
            Deno.env.get("POLYMARKET_RELAYER_URL") || "https://relayer-v2.polymarket.com",
        polymarketRelayerApiKey: Deno.env.get("POLYMARKET_RELAYER_API_KEY")?.trim() || undefined,
        polymarketRelayerApiKeyAddress:
            Deno.env.get("POLYMARKET_RELAYER_API_KEY_ADDRESS")?.trim() || undefined,
        polymarketBuilderApiKey:
            Deno.env.get("POLYMARKET_BUILDER_API_KEY")?.trim() ||
            Deno.env.get("POLY_BUILDER_API_KEY")?.trim() ||
            undefined,
        polymarketBuilderSecret:
            Deno.env.get("POLYMARKET_BUILDER_SECRET")?.trim() ||
            Deno.env.get("POLY_BUILDER_SECRET")?.trim() ||
            undefined,
        polymarketBuilderPassphrase:
            Deno.env.get("POLYMARKET_BUILDER_PASSPHRASE")?.trim() ||
            Deno.env.get("POLY_BUILDER_PASSPHRASE")?.trim() ||
            undefined,
        polymarketClobApiUrl:
            Deno.env.get("POLYMARKET_CLOB_API_URL") || "https://clob.polymarket.com",
        polymarketDataApiUrl:
            Deno.env.get("POLYMARKET_DATA_API_URL") || "https://data-api.polymarket.com",
        polygonRpcUrl: Deno.env.get("POLYGON_RPC_URL") || "https://polygon-bor-rpc.publicnode.com",
        polygonWsRpcUrl: Deno.env.get("POLYGON_WS_RPC_URL") || "",
        ctfExchangeAddress:
            Deno.env.get("CTF_EXCHANGE_ADDRESS") || "0xE111180000d2663C0091e4f400237545B87B996B",
        negRiskExchangeAddress:
            Deno.env.get("NEG_RISK_EXCHANGE_ADDRESS") ||
            "0xe2222d279d744050d28e00520010520000310F59",
        apiInternalUrl: Deno.env.get("API_INTERNAL_URL") || "http://localhost:3000",
        apiWsUrl:
            Deno.env.get("API_WS_URL") ||
            (Deno.env.get("API_INTERNAL_URL")
                ? (Deno.env.get("API_INTERNAL_URL") ?? "")
                      .replace(/^http/, "ws")
                      .replace(/:3000$/, ":3001")
                : "ws://localhost:3001"),
        botInternalApiKey: Deno.env.get("BOT_INTERNAL_API_KEY")?.trim() || "",
        discordBuyWebhookUrl:
            Deno.env.get("DISCORD_BUY_WEBHOOK_URL") ||
            Deno.env.get("DISCORD_WEBHOOK_URL") ||
            undefined,
        discordSellWebhookUrl:
            Deno.env.get("DISCORD_SELL_WEBHOOK_URL") ||
            Deno.env.get("DISCORD_WEBHOOK_URL") ||
            undefined,
        discordClosedPositionsWebhookUrl:
            Deno.env.get("DISCORD_CLOSED_POSITIONS_WEBHOOK_URL") ||
            Deno.env.get("DISCORD_SELL_WEBHOOK_URL") ||
            Deno.env.get("DISCORD_WEBHOOK_URL") ||
            undefined,
        discordAutoRedeemWebhookUrl:
            Deno.env.get("DISCORD_AUTO_REDEEM_WEBHOOK_URL") ||
            Deno.env.get("DISCORD_CLOSED_POSITIONS_WEBHOOK_URL") ||
            Deno.env.get("DISCORD_SELL_WEBHOOK_URL") ||
            Deno.env.get("DISCORD_WEBHOOK_URL") ||
            undefined,
        discordWebhookUrl: Deno.env.get("DISCORD_WEBHOOK_URL") || undefined,
        dryRun: Deno.env.get("DRY_RUN") !== "false",
        autoSetupApprovals: Deno.env.get("AUTO_SETUP_APPROVALS") !== "false",
        defaultSimulatedBalanceUsdc:
            Number.isFinite(rawSimBalance) && rawSimBalance > 0 ? rawSimBalance : 1000.0,
        pollingIntervalMs:
            Number.isFinite(rawPollingMs) && rawPollingMs >= 100 ? rawPollingMs : 500,
        enablePolygonRpcTracker: Deno.env.get("ENABLE_POLYGON_RPC_TRACKER") === "true",
    };
}
