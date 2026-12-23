export interface FetchJsonOptions {
    readonly method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
    readonly params?: Readonly<Record<string, string | number | boolean | undefined>>;
    readonly headers?: Readonly<Record<string, string>>;
    readonly body?: unknown;
    readonly timeoutMs?: number;
}

export interface HttpMetricsInfo {
    readonly host: string;
    readonly durationMs: number;
    readonly status: number;
    readonly ok: boolean;
}

export type HttpMetricsObserver = (info: HttpMetricsInfo) => void;

const NATIVE_FETCH = globalThis.fetch;
const WARMUP_TIMEOUT_MS = 3_000;
let sharedHttpClient: Deno.HttpClient | null = null;
let httpMetricsObserver: HttpMetricsObserver | null = null;

/**
 * Configure un observateur optionnel de latence/statut HTTP pour `fetchJson`.
 * Lorsque `null` (par défaut), aucun surcoût de chronométrage ni d'extraction d'hôte n'est engagé.
 */
export function setHttpMetricsObserver(observer: HttpMetricsObserver | null): void {
    httpMetricsObserver = observer;
}

function unrefTimerIfSupported(timer: ReturnType<typeof setTimeout>): void {
    if (
        typeof timer === "number" &&
        typeof Deno !== "undefined" &&
        typeof Deno.unrefTimer === "function"
    ) {
        Deno.unrefTimer(timer);
    }
}

function extractHostFast(rawUrl: string): string {
    const schemeIdx = rawUrl.indexOf("://");
    if (schemeIdx === -1) {
        try {
            return new URL(rawUrl).host;
        } catch {
            return rawUrl;
        }
    }
    let start = schemeIdx + 3;
    const len = rawUrl.length;
    let end = start;
    while (end < len) {
        const code = rawUrl.charCodeAt(end);
        if (code === 47 || code === 63 || code === 35) {
            break;
        }
        if (code === 64) {
            start = end + 1;
        }
        end++;
    }
    return end > start ? rawUrl.slice(start, end) : "";
}

/**
 * Retourne un client HTTP keep-alive partagé (créé paresseusement uniquement sous Deno).
 */
export function getSharedHttpClient(): Deno.HttpClient | undefined {
    if (sharedHttpClient) {
        return sharedHttpClient;
    }
    if (typeof Deno === "undefined" || typeof Deno.createHttpClient !== "function") {
        return undefined;
    }
    sharedHttpClient = Deno.createHttpClient({
        poolMaxIdlePerHost: 20,
        poolIdleTimeout: 60_000,
    });
    return sharedHttpClient;
}

/**
 * Ferme proprement le client HTTP keep-alive partagé (ex. lors de l'arrêt du bot).
 */
export function closeSharedHttpClient(): void {
    if (!sharedHttpClient) {
        return;
    }
    const client = sharedHttpClient;
    sharedHttpClient = null;
    try {
        client.close();
    } catch (_err: unknown) {
        // Déjà fermé ou indisponible
    }
}

/**
 * Maintient les sockets TLS/HTTP keep-alive chauds via des requêtes `GET` légères périodiques
 * avant l'expiration `poolIdleTimeout: 60_000`. Retourne une fonction `stop()` idempotente.
 */
export function startHttpKeepAliveWarmup(
    urls: readonly string[],
    intervalMs = 45_000
): () => void {
    const targets = Array.from(
        new Set(urls.map((u) => u.trim()).filter((u) => u.length > 0))
    );
    if (targets.length === 0) {
        return () => {};
    }

    const safeIntervalMs = Number.isFinite(intervalMs) && intervalMs > 0 ? intervalMs : 45_000;
    const activeControllers = new Set<AbortController>();
    let stopped = false;

    const runWarmup = (): void => {
        if (stopped) {
            return;
        }
        const useSharedClient = globalThis.fetch === NATIVE_FETCH;
        const client = useSharedClient ? getSharedHttpClient() : undefined;

        for (const url of targets) {
            const controller = new AbortController();
            const reqTimer = setTimeout(() => controller.abort(), WARMUP_TIMEOUT_MS);
            unrefTimerIfSupported(reqTimer);
            activeControllers.add(controller);

            const requestInit: RequestInit & { client?: Deno.HttpClient } = {
                method: "GET",
                signal: controller.signal,
            };
            if (client) {
                requestInit.client = client;
            }

            void fetch(url, requestInit)
                .then(async (res) => {
                    if (res.body && !res.bodyUsed) {
                        await res.body.cancel().catch(() => {});
                    }
                })
                .catch(() => {
                    // Ignorer les erreurs réseau de préchauffage
                })
                .finally(() => {
                    clearTimeout(reqTimer);
                    activeControllers.delete(controller);
                });
        }
    };

    let timer: ReturnType<typeof setInterval> | null = setInterval(runWarmup, safeIntervalMs);
    unrefTimerIfSupported(timer);

    return () => {
        if (stopped) {
            return;
        }
        stopped = true;
        if (timer !== null) {
            clearInterval(timer);
            timer = null;
        }
        for (const controller of activeControllers) {
            controller.abort();
        }
        activeControllers.clear();
    };
}

function buildTargetUrl(
    url: string,
    params?: Readonly<Record<string, string | number | boolean | undefined>>
): string {
    if (!params) {
        return url;
    }

    let targetUrl: URL | null = null;
    for (const key in params) {
        if (!Object.hasOwn(params, key)) {
            continue;
        }
        const value = params[key];
        if (value === undefined) {
            continue;
        }
        if (targetUrl === null) {
            targetUrl = new URL(url);
        }
        targetUrl.searchParams.set(key, String(value));
    }

    return targetUrl ? targetUrl.toString() : url;
}

/**
 * Client HTTP JSON léger basé sur `fetch()` natif (Rust/Deno), évitant `axios` et les polyfills `node:http`.
 */
export async function fetchJson<T>(url: string, options: FetchJsonOptions = {}): Promise<T> {
    const targetUrl = buildTargetUrl(url, options.params);

    let headers: Record<string, string> | undefined;
    if (options.headers) {
        headers = { ...options.headers };
    }
    let serializedBody: string | undefined;
    if (options.body !== undefined) {
        headers ??= {};
        if (!("content-type" in headers) && !("Content-Type" in headers)) {
            headers["content-type"] = "application/json";
        }
        serializedBody = JSON.stringify(options.body);
    }

    const timeoutMs = options.timeoutMs ?? 5000;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    const requestInit: RequestInit & { client?: Deno.HttpClient } = {
        method: options.method ?? "GET",
        headers,
        body: serializedBody,
        signal: controller.signal,
    };
    // Attache le pool keep-alive uniquement avec le fetch natif pour éviter toute fuite dans les tests mockés.
    if (globalThis.fetch === NATIVE_FETCH) {
        const client = getSharedHttpClient();
        if (client) {
            requestInit.client = client;
        }
    }

    const observer = httpMetricsObserver;
    const startMs = observer !== null ? performance.now() : 0;
    let status = 0;
    let ok = false;

    try {
        const res = await fetch(targetUrl, requestInit);
        status = res.status;
        ok = res.ok;

        if (!res.ok) {
            if (res.body && !res.bodyUsed) {
                await res.body.cancel().catch(() => {});
            }
            throw new Error(`HTTP ${res.status} ${res.statusText}`.trim());
        }

        if (res.status === 204 || res.status === 205 || res.headers.get("content-length") === "0") {
            if (res.body && !res.bodyUsed) {
                await res.body.cancel().catch(() => {});
            }
            return undefined as T;
        }

        try {
            return (await res.json()) as T;
        } catch (err: unknown) {
            if (err instanceof SyntaxError) {
                return undefined as T;
            }
            throw err;
        }
    } finally {
        clearTimeout(timer);
        if (observer !== null) {
            try {
                observer({
                    host: extractHostFast(targetUrl),
                    durationMs: Math.max(0, performance.now() - startMs),
                    status,
                    ok,
                });
            } catch (_err: unknown) {
                // Les erreurs d'observateur ne doivent jamais interrompre le flux HTTP
            }
        }
    }
}
