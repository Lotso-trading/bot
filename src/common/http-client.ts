export interface FetchJsonOptions {
    readonly method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
    readonly params?: Readonly<Record<string, string | number | boolean | undefined>>;
    readonly headers?: Readonly<Record<string, string>>;
    readonly body?: unknown;
    readonly timeoutMs?: number;
}

const NATIVE_FETCH = globalThis.fetch;
let sharedHttpClient: Deno.HttpClient | null = null;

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

    try {
        const res = await fetch(targetUrl, requestInit);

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
    }
}
