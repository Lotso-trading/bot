const textEncoder = new TextEncoder();

export function extractCanonicalPathname(rawUrl: string): string {
    const trimmed = rawUrl.trim();
    if (!trimmed) return "/";
    try {
        return new URL(trimmed).pathname || "/";
    } catch {
        const withoutQuery = trimmed.split("?")[0]?.split("#")[0] ?? "/";
        return withoutQuery.startsWith("/") ? withoutQuery : `/${withoutQuery}`;
    }
}

/**
 * Signataire HMAC-SHA256 basé sur WebCrypto pour authentifier les appels HTTP et WebSocket du bot vers l'API.
 * Lorsque `apiKey` est vide ou absent (tests unitaires historiques), aucun en-tête n'est émis.
 */
export class BotHmacSigner {
    private readonly normalizedKey: string;
    private keyPromise: Promise<CryptoKey> | null = null;

    constructor(apiKey?: string) {
        this.normalizedKey = apiKey?.trim() ?? "";
    }

    isEnabled(): boolean {
        return this.normalizedKey.length > 0;
    }

    private getCryptoKey(): Promise<CryptoKey> {
        if (!this.keyPromise) {
            this.keyPromise = crypto.subtle
                .importKey(
                    "raw",
                    textEncoder.encode(this.normalizedKey),
                    { name: "HMAC", hash: "SHA-256" },
                    false,
                    ["sign"]
                )
                .catch((err) => {
                    this.keyPromise = null;
                    throw err;
                });
        }
        return this.keyPromise;
    }

    async buildHeaders(
        method: string,
        url: string,
        timestampMs = Date.now()
    ): Promise<Record<string, string>> {
        if (!this.normalizedKey) {
            return {};
        }

        const timestamp = String(Math.floor(timestampMs));
        const normalizedMethod = (method.trim() || "GET").toUpperCase();
        const pathname = extractCanonicalPathname(url);
        const canonical = `${timestamp}:${normalizedMethod}:${pathname}`;

        const cryptoKey = await this.getCryptoKey();
        const signatureBuffer = await crypto.subtle.sign(
            "HMAC",
            cryptoKey,
            textEncoder.encode(canonical)
        );
        const signatureHex = Array.from(new Uint8Array(signatureBuffer))
            .map((byte) => byte.toString(16).padStart(2, "0"))
            .join("");

        return {
            "x-bot-api-key": this.normalizedKey,
            "x-bot-timestamp": timestamp,
            "x-bot-signature": signatureHex,
        };
    }
}
