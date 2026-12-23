import { assertEquals, assertMatch, assertRejects } from "jsr:@std/assert";
import type { ExecutedTrade, TargetTrader } from "@lotso-trading/shared";
import { BotHmacSigner, extractCanonicalPathname } from "../src/common/bot-hmac.ts";
import {
    fetchJson,
    type HttpMetricsInfo,
    setHttpMetricsObserver,
    startHttpKeepAliveWarmup,
} from "../src/common/http-client.ts";
import { DiscordWebhookAdapter } from "../src/infrastructure/adapters/discord-webhook.adapter.ts";

function referenceExtractCanonicalPathname(rawUrl: string): string {
    const trimmed = rawUrl.trim();
    if (!trimmed) return "/";
    try {
        return new URL(trimmed).pathname || "/";
    } catch {
        const withoutQuery = trimmed.split("?")[0]?.split("#")[0] ?? "/";
        return withoutQuery.startsWith("/") ? withoutQuery : `/${withoutQuery}`;
    }
}

function makeTarget(alias = "WhaleAlpha"): TargetTrader {
    return {
        id: `tgt-${alias}`,
        address: "0x2005d16a84ceefa912d4e380c2f1f422847cbbdb",
        alias,
        weightMultiplier: 1.0,
        maxUsdcPerTrade: 100,
        enabled: true,
        stats: {
            totalCopiedTrades: 1,
            totalCopiedVolumeUsdc: 50,
            realizedPnlUsdc: 0,
            winRatePercent: 80,
        },
        createdAt: Date.now(),
        updatedAt: Date.now(),
    };
}

function makeTrade(id: string): ExecutedTrade {
    return {
        id,
        detectedTradeId: `det-${id}`,
        targetAddress: "0x2005d16a84ceefa912d4e380c2f1f422847cbbdb",
        conditionId: "0x1234567890abcdef1234567890abcdef12345678",
        marketSlug: `market-${id}`,
        marketQuestion: `Question ${id}?`,
        outcomeLabel: "Yes",
        side: "BUY",
        targetPrice: 0.6,
        executedPrice: 0.601,
        slippagePercent: 0.17,
        shares: 50,
        costUsdc: 30,
        status: "FILLED",
        isDryRun: true,
        executedAt: 1731110000000,
    };
}

async function computeReferenceHmacHex(
    secret: string,
    timestamp: number,
    method: string,
    pathname: string
): Promise<string> {
    const encoder = new TextEncoder();
    const key = await crypto.subtle.importKey(
        "raw",
        encoder.encode(secret),
        { name: "HMAC", hash: "SHA-256" },
        false,
        ["sign"]
    );
    const sig = await crypto.subtle.sign(
        "HMAC",
        key,
        encoder.encode(`${Math.floor(timestamp)}:${method.toUpperCase()}:${pathname}`)
    );
    return Array.from(new Uint8Array(sig))
        .map((b) => b.toString(16).padStart(2, "0"))
        .join("");
}

Deno.test("extractCanonicalPathname - parité exacte avec URL().pathname sur HTTP/WS/relatif/query/hash/edge cases", () => {
    const cases = [
        "",
        "   ",
        "/",
        "/?a=1",
        "?a=1",
        "#section",
        "http://api:3000",
        "http://api:3000/",
        "http://api:3000/api/positions?isDryRun=true",
        "https://api.lotso.internal:8443/api/bot-runtime/config#top?ignored=1",
        "HTTPS://API.EXAMPLE.COM/api/trades?limit=10",
        "ws://api:3001/ws?role=bot",
        "wss://api.lotso.internal/ws#frag",
        "ws://127.0.0.1:3001",
        "http://127.0.0.1:3000/api/metrics?isDryRun=false",
        "http://127.0.0.1./api/health",
        "http://example.com//double//slash",
        "http://example.com/a/../b/./c?x=1",
        "http://example.com/a\\b\\c",
        "http://example.com/%2e%2e/secret",
        "http://example.com/with spaces/{brace}",
        "http://user:pass@example.com:8080/auth/path?q=1",
        "http://[::1]:3000/ipv6/path",
        "http://999.999.999.999/bad-ip",
        "http://api:99999/bad-port",
        "http://api:/empty-port",
        "http://api:000080/long-port",
        "http://",
        "ws://",
        "http:relative-like/path?a=1",
        "ftp://files.example.com/dir/file?x=1",
        "/api/positions?isDryRun=true#frag",
        "/api/positions#frag?isDryRun=true",
        "api/positions?isDryRun=true",
        "api/positions",
        "//example.com/not-a-scheme?x=1",
        "  https://api.lotso.internal/trimmed?foo=bar  ",
        "http://example.com/a/b.json",
        "http://example.com/.well-known/health",
        "http://0127.0.0.1/leading-zero",
        "http://a.2/invalid-host",
    ];

    for (const input of cases) {
        assertEquals(
            extractCanonicalPathname(input),
            referenceExtractCanonicalPathname(input),
            `Mismatch for input: ${JSON.stringify(input)}`
        );
    }
});

Deno.test("BotHmacSigner - génère une signature HMAC-SHA256 hex lowercase de 64 caractères via HEX_BYTES", async () => {
    const secret = "runtime-infra-hmac-test-secret";
    const signer = new BotHmacSigner(secret);
    const ts = 1731110000123.9;
    const url = "https://api.lotso.internal/api/bot-runtime/targets?enabled=true#ignored";

    const headers = await signer.buildHeaders("post", url, ts);
    const expected = await computeReferenceHmacHex(secret, ts, "POST", "/api/bot-runtime/targets");

    assertEquals(headers["x-bot-api-key"], secret);
    assertEquals(headers["x-bot-timestamp"], "1731110000123");
    assertMatch(headers["x-bot-signature"] ?? "", /^[0-9a-f]{64}$/);
    assertEquals(headers["x-bot-signature"], expected);
});

Deno.test("DiscordWebhookAdapter - respecte HTTP 429 Retry-After et borne/draine la file séquentiellement sans erreur", async () => {
    const webhookUrl = "https://discord.com/api/webhooks/test/rate-limit";
    const callTimestamps: number[] = [];
    let attemptCount = 0;

    const retryFetcher = (): Promise<Response> => {
        attemptCount++;
        callTimestamps.push(performance.now());
        if (attemptCount === 1) {
            return Promise.resolve(
                new Response(null, {
                    status: 429,
                    headers: { "Retry-After": "0.12" },
                })
            );
        }
        return Promise.resolve(new Response(null, { status: 204 }));
    };

    const retryAdapter = new DiscordWebhookAdapter(
        { buyWebhookUrl: webhookUrl },
        retryFetcher as unknown as typeof fetch
    );

    const start = performance.now();
    await retryAdapter.sendBuyAlert(makeTrade("retry-1"), makeTarget());
    const elapsedMs = performance.now() - start;

    assertEquals(attemptCount, 2);
    assertEquals(elapsedMs >= 100, true, `Expected retry wait >= 100ms, got ${elapsedMs}ms`);

    // Mock simple retournant undefined -> immédiat et sans erreur
    let undefinedCalls = 0;
    const undefinedAdapter = new DiscordWebhookAdapter(
        { buyWebhookUrl: "https://discord.com/api/webhooks/test/undef" },
        (() => {
            undefinedCalls++;
            return Promise.resolve(undefined as unknown as Response);
        }) as unknown as typeof fetch
    );
    await undefinedAdapter.sendBuyAlert(makeTrade("undef"), makeTarget());
    assertEquals(undefinedCalls, 1);

    // JSON retry_after fallback
    let jsonRetryCalls = 0;
    const jsonRetryAdapter = new DiscordWebhookAdapter(
        { buyWebhookUrl: "https://discord.com/api/webhooks/test/json-retry" },
        (() => {
            jsonRetryCalls++;
            if (jsonRetryCalls === 1) {
                return Promise.resolve(
                    new Response(JSON.stringify({ retry_after: 0.11 }), {
                        status: 429,
                        headers: { "content-type": "application/json" },
                    })
                );
            }
            return Promise.resolve(new Response(null, { status: 204 }));
        }) as unknown as typeof fetch
    );
    await jsonRetryAdapter.sendBuyAlert(makeTrade("json-retry"), makeTarget());
    assertEquals(jsonRetryCalls, 2);

    // File bornée à 50 + exécution strictement séquentielle + drop-oldest sans blocage
    let activeRequests = 0;
    let maxConcurrency = 0;
    const receivedIds: string[] = [];
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
        releaseFirst = resolve;
    });

    const queueFetcher = async (
        _input: string | URL | Request,
        init?: RequestInit
    ): Promise<Response> => {
        activeRequests++;
        maxConcurrency = Math.max(maxConcurrency, activeRequests);
        const body = JSON.parse(String(init?.body)) as {
            embeds?: Array<{ url?: string }>;
        };
        const slug = body.embeds?.[0]?.url?.split("/").pop() ?? "";
        receivedIds.push(slug);
        if (receivedIds.length === 1) {
            await firstGate;
        }
        activeRequests--;
        return new Response(null, { status: 204 });
    };

    const queueAdapter = new DiscordWebhookAdapter(
        { buyWebhookUrl: "https://discord.com/api/webhooks/test/queue" },
        queueFetcher as unknown as typeof fetch
    );

    const origWarn = console.warn;
    let warnCount = 0;
    console.warn = () => {
        warnCount++;
    };

    try {
        const pending: Promise<void>[] = [];
        for (let i = 0; i < 60; i++) {
            pending.push(queueAdapter.sendBuyAlert(makeTrade(`q-${i}`), makeTarget()));
        }
        // Libère la première requête pour drainer toute la file restante
        releaseFirst();
        await Promise.all(pending);

        // 1 requête en vol + 50 en attente = 51 livrées, 9 plus anciennes en attente supprimées
        assertEquals(maxConcurrency, 1);
        assertEquals(receivedIds.length, 51);
        assertEquals(receivedIds[0], "market-q-0");
        assertEquals(receivedIds[1], "market-q-10");
        assertEquals(receivedIds[50], "market-q-59");
        assertEquals(warnCount, 9);
    } finally {
        console.warn = origWarn;
    }

    // Erreur réseau -> avalée proprement sans rejeter
    const origWarnErr = console.warn;
    console.warn = () => {};
    try {
        const failingAdapter = new DiscordWebhookAdapter(
            { buyWebhookUrl: "https://discord.com/api/webhooks/test/fail" },
            (() => Promise.reject(new Error("boom"))) as unknown as typeof fetch
        );
        await failingAdapter.sendBuyAlert(makeTrade("fail-1"), makeTarget());
    } finally {
        console.warn = origWarnErr;
    }
});

Deno.test("http-client - setHttpMetricsObserver observe OK/non-OK/erreurs et avale ses propres exceptions", async () => {
    const origFetch = globalThis.fetch;
    const events: HttpMetricsInfo[] = [];

    try {
        globalThis.fetch = (async (input: string | URL | Request): Promise<Response> => {
            const url = String(input);
            if (url.endsWith("/ok")) {
                return new Response(JSON.stringify({ ok: true }), { status: 200 });
            }
            if (url.endsWith("/bad")) {
                return new Response("Not Found", { status: 404, statusText: "Not Found" });
            }
            throw new Error("network down");
        }) as typeof globalThis.fetch;

        setHttpMetricsObserver((info) => {
            events.push(info);
        });

        assertEquals(
            await fetchJson<{ ok: boolean }>("https://api.lotso.internal:8443/ok"),
            { ok: true }
        );
        await assertRejects(
            () => fetchJson("https://data.polymarket.com/bad"),
            Error,
            "HTTP 404"
        );
        await assertRejects(
            () => fetchJson("http://user:pass@127.0.0.1:3000/err"),
            Error,
            "network down"
        );

        assertEquals(events.length, 3);
        assertEquals(events[0]?.host, "api.lotso.internal:8443");
        assertEquals(events[0]?.status, 200);
        assertEquals(events[0]?.ok, true);
        assertEquals((events[0]?.durationMs ?? -1) >= 0, true);

        assertEquals(events[1]?.host, "data.polymarket.com");
        assertEquals(events[1]?.status, 404);
        assertEquals(events[1]?.ok, false);

        assertEquals(events[2]?.host, "127.0.0.1:3000");
        assertEquals(events[2]?.status, 0);
        assertEquals(events[2]?.ok, false);

        // Une exception dans l'observateur ne doit jamais casser fetchJson
        setHttpMetricsObserver(() => {
            throw new Error("observer crash");
        });
        assertEquals(
            await fetchJson<{ ok: boolean }>("https://api.lotso.internal:8443/ok"),
            { ok: true }
        );
    } finally {
        setHttpMetricsObserver(null);
        globalThis.fetch = origFetch;
    }
});

Deno.test("http-client - startHttpKeepAliveWarmup envoie des GET périodiques, annule le corps et stop() est idempotent", async () => {
    const origFetch = globalThis.fetch;
    const requestedUrls: string[] = [];
    let cancelCount = 0;

    try {
        globalThis.fetch = (async (input: string | URL | Request): Promise<Response> => {
            requestedUrls.push(String(input));
            const stream = new ReadableStream<Uint8Array>({
                start(controller) {
                    controller.enqueue(new TextEncoder().encode("warmup-body"));
                    controller.close();
                },
                cancel() {
                    cancelCount++;
                },
            });
            return new Response(stream, { status: 200 });
        }) as typeof globalThis.fetch;

        const stopEmpty = startHttpKeepAliveWarmup([], 10);
        stopEmpty();
        stopEmpty();

        const stop = startHttpKeepAliveWarmup(
            ["https://clob.polymarket.com/time", "https://clob.polymarket.com/time"],
            25
        );
        await new Promise((r) => setTimeout(r, 70));
        stop();
        stop(); // idempotent

        const countAfterStop = requestedUrls.length;
        assertEquals(countAfterStop >= 1, true);
        assertEquals(
            requestedUrls.every((u) => u === "https://clob.polymarket.com/time"),
            true
        );

        await new Promise((r) => setTimeout(r, 50));
        assertEquals(requestedUrls.length, countAfterStop);
        assertEquals(cancelCount >= 1, true);
    } finally {
        globalThis.fetch = origFetch;
    }
});
