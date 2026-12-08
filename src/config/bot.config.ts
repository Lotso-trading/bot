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
