export interface FetchJsonOptions {
    readonly method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
    readonly params?: Readonly<Record<string, string | number | boolean | undefined>>;
    readonly headers?: Readonly<Record<string, string>>;
    readonly body?: unknown;
    readonly timeoutMs?: number;
}

/**
 * Client HTTP JSON léger basé sur `fetch()` natif (Rust/Deno), évitant `axios` et les polyfills `node:http`.
 */
export async function fetchJson<T>(url: string, options: FetchJsonOptions = {}): Promise<T> {
    const targetUrl = new URL(url);
    if (options.params) {
        for (const [key, value] of Object.entries(options.params)) {
            if (value !== undefined) {
                targetUrl.searchParams.set(key, String(value));
            }
        }
    }

    const headers: Record<string, string> = {
        ...(options.headers || {}),
    };
    let serializedBody: string | undefined;
    if (options.body !== undefined) {
        if (!("content-type" in headers) && !("Content-Type" in headers)) {
            headers["content-type"] = "application/json";
        }
        serializedBody = JSON.stringify(options.body);
    }

    const timeoutMs = options.timeoutMs ?? 5000;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
        const res = await fetch(targetUrl.toString(), {
            method: options.method ?? "GET",
            headers,
            body: serializedBody,
            signal: controller.signal,
        });

        if (!res.ok) {
            throw new Error(`HTTP ${res.status} ${res.statusText}`.trim());
        }

        const text = await res.text();
        return (text ? JSON.parse(text) : undefined) as T;
    } finally {
        clearTimeout(timer);
    }
}
