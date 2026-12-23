const textEncoder = new TextEncoder();
const HEX_BYTES: readonly string[] = Array.from({ length: 256 }, (_, i) =>
    i.toString(16).padStart(2, "0")
);

function isAsciiLetter(code: number): boolean {
    return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isHostChar(code: number): boolean {
    return (
        (code >= 48 && code <= 57) ||
        (code >= 65 && code <= 90) ||
        (code >= 97 && code <= 122) ||
        code === 45 ||
        code === 46
    );
}

function isValidIpv4Host(url: string, start: number, end: number): boolean {
    let octets = 0;
    let value = 0;
    let digits = 0;
    for (let i = start; i <= end; i++) {
        const code = i < end ? url.charCodeAt(i) : 46;
        if (code >= 48 && code <= 57) {
            if (digits === 1 && value === 0) {
                return false;
            }
            value = value * 10 + (code - 48);
            digits++;
            if (value > 255) {
                return false;
            }
        } else if (code === 46) {
            if (digits === 0) {
                return false;
            }
            octets++;
            value = 0;
            digits = 0;
        } else {
            return false;
        }
    }
    return octets === 4;
}

function hasValidSimpleAuthority(url: string, start: number, end: number): boolean {
    if (start >= end) {
        return false;
    }

    let colonIdx = -1;
    let hostEnd = end;
    for (let i = start; i < end; i++) {
        const code = url.charCodeAt(i);
        if (code === 58) {
            if (colonIdx !== -1) {
                return false;
            }
            colonIdx = i;
            hostEnd = i;
        } else if (colonIdx === -1) {
            if (!isHostChar(code)) {
                return false;
            }
        } else if (code < 48 || code > 57) {
            return false;
        }
    }

    if (hostEnd === start) {
        return false;
    }
    if (colonIdx !== -1) {
        const portStart = colonIdx + 1;
        if (portStart === end || end - portStart > 5) {
            return false;
        }
        let port = 0;
        for (let i = portStart; i < end; i++) {
            port = port * 10 + (url.charCodeAt(i) - 48);
        }
        if (port > 65535) {
            return false;
        }
    }

    let effectiveHostEnd = hostEnd;
    if (url.charCodeAt(effectiveHostEnd - 1) === 46) {
        effectiveHostEnd--;
        if (effectiveHostEnd === start) {
            return false;
        }
    }

    let lastDotIdx = -1;
    for (let i = start; i < effectiveHostEnd; i++) {
        const code = url.charCodeAt(i);
        if (code === 46) {
            if (i === start || url.charCodeAt(i - 1) === 46) {
                return false;
            }
            lastDotIdx = i;
        }
    }

    const lastLabelStart = lastDotIdx + 1;
    for (let i = lastLabelStart; i < effectiveHostEnd; i++) {
        if (isAsciiLetter(url.charCodeAt(i))) {
            return true;
        }
    }

    return isValidIpv4Host(url, start, effectiveHostEnd);
}

function scanSimpleSchemeAuthorityStart(url: string): number {
    const len = url.length;
    if (len < 6) {
        return -1;
    }
    const c0 = url.charCodeAt(0) | 32;
    if (c0 === 104) {
        if (
            (url.charCodeAt(1) | 32) === 116 &&
            (url.charCodeAt(2) | 32) === 116 &&
            (url.charCodeAt(3) | 32) === 112
        ) {
            if (
                len >= 7 &&
                url.charCodeAt(4) === 58 &&
                url.charCodeAt(5) === 47 &&
                url.charCodeAt(6) === 47
            ) {
                return 7;
            }
            if (
                len >= 8 &&
                (url.charCodeAt(4) | 32) === 115 &&
                url.charCodeAt(5) === 58 &&
                url.charCodeAt(6) === 47 &&
                url.charCodeAt(7) === 47
            ) {
                return 8;
            }
        }
    } else if (c0 === 119) {
        if ((url.charCodeAt(1) | 32) === 115) {
            if (url.charCodeAt(2) === 58 && url.charCodeAt(3) === 47 && url.charCodeAt(4) === 47) {
                return 5;
            }
            if (
                (url.charCodeAt(2) | 32) === 115 &&
                url.charCodeAt(3) === 58 &&
                url.charCodeAt(4) === 47 &&
                url.charCodeAt(5) === 47
            ) {
                return 6;
            }
        }
    }
    return -1;
}

function findQueryOrHash(str: string, start: number): number {
    for (let i = start; i < str.length; i++) {
        const code = str.charCodeAt(i);
        if (code === 63 || code === 35) {
            return i;
        }
    }
    return str.length;
}

function fallbackExtractCanonicalPathname(trimmed: string): string {
    try {
        return new URL(trimmed).pathname || "/";
    } catch {
        const end = findQueryOrHash(trimmed, 0);
        if (end === 0) {
            return "/";
        }
        return trimmed.charCodeAt(0) === 47 ? trimmed.slice(0, end) : `/${trimmed.slice(0, end)}`;
    }
}

export function extractCanonicalPathname(rawUrl: string): string {
    const rawLen = rawUrl.length;
    const trimmed =
        rawLen > 0 &&
        rawUrl.charCodeAt(0) > 32 &&
        rawUrl.charCodeAt(0) < 127 &&
        rawUrl.charCodeAt(rawLen - 1) > 32 &&
        rawUrl.charCodeAt(rawLen - 1) < 127
            ? rawUrl
            : rawUrl.trim();
    const len = trimmed.length;
    if (len === 0) return "/";

    const authorityStart = scanSimpleSchemeAuthorityStart(trimmed);
    if (authorityStart !== -1) {
        let pos = authorityStart;
        while (pos < len) {
            const code = trimmed.charCodeAt(pos);
            if (code === 47 || code === 63 || code === 35) {
                break;
            }
            pos++;
        }

        if (!hasValidSimpleAuthority(trimmed, authorityStart, pos)) {
            return fallbackExtractCanonicalPathname(trimmed);
        }

        if (pos === len || trimmed.charCodeAt(pos) !== 47) {
            return "/";
        }

        const pathStart = pos;
        let prevCode = 0;
        while (pos < len) {
            const code = trimmed.charCodeAt(pos);
            if (code === 63 || code === 35) {
                break;
            }
            if (
                code <= 32 ||
                code >= 127 ||
                code === 34 ||
                code === 37 ||
                code === 60 ||
                code === 62 ||
                code === 92 ||
                code === 96 ||
                code === 123 ||
                code === 125 ||
                (code === 46 && prevCode === 47)
            ) {
                return fallbackExtractCanonicalPathname(trimmed);
            }
            prevCode = code;
            pos++;
        }

        return pos === pathStart ? "/" : trimmed.slice(pathStart, pos);
    }

    const firstCode = trimmed.charCodeAt(0);
    if (firstCode === 47) {
        return trimmed.slice(0, findQueryOrHash(trimmed, 1));
    }
    if (firstCode === 63 || firstCode === 35) {
        return "/";
    }
    for (let i = 0; i < len; i++) {
        const code = trimmed.charCodeAt(i);
        if (code === 58) {
            return fallbackExtractCanonicalPathname(trimmed);
        }
        if (code === 47 || code === 63 || code === 35) {
            const end = code === 47 ? findQueryOrHash(trimmed, i + 1) : i;
            return `/${trimmed.slice(0, end)}`;
        }
    }
    return `/${trimmed}`;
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
        const bytes = new Uint8Array(signatureBuffer);
        let signatureHex = "";
        for (let i = 0; i < bytes.length; i++) {
            const byte = bytes[i];
            if (byte !== undefined) {
                signatureHex += HEX_BYTES[byte] ?? "00";
            }
        }

        return {
            "x-bot-api-key": this.normalizedKey,
            "x-bot-timestamp": timestamp,
            "x-bot-signature": signatureHex,
        };
    }
}
