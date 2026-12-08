import type { CreateBotLogInput, SystemLogLevel, SystemLogSource } from "@lotso-trading/shared";

const DEFAULT_MAX_BATCH_SIZE = 50;
const DEFAULT_MAX_BUFFER_SIZE = 500;
const DEFAULT_FLUSH_INTERVAL_MS = 2_000;
const MAX_TEXT_LENGTH = 4_000;
const MAX_CATEGORY_LENGTH = 100;
const MAX_REQUEST_ID_LENGTH = 128;
const MAX_SANITIZE_DEPTH = 6;
const TRUNCATED_SUFFIX = "...[TRUNCATED]";

const REDACTED_VALUE = "[REDACTED]";
const REDACTED_PRIVATE_KEY = "[REDACTED_PRIVATE_KEY]";
const CIRCULAR_VALUE = "[CIRCULAR]";
const TRUNCATED_DEPTH_VALUE = "[TRUNCATED]";
const BINARY_VALUE = "[BINARY]";

const LEVEL_WEIGHT: Record<SystemLogLevel, number> = {
    DEBUG: 0,
    INFO: 1,
    WARN: 2,
    ERROR: 3,
    CRITICAL: 4,
};

const SENSITIVE_KEY_REGEX =
    /(?:password|passphrase|secret|private[_-]?key|api[_-]?key|webhook|authorization|cookie|totp|credentials?|^(?:(?:access|auth|refresh|session|bearer|id|csrf|xsrf|api|bot|jwt|oauth)[_-]?)?tokens?$|[_-]tokens?$|signature(?![_-]?type\b))/i;
const SAFE_HEX64_KEYS = new Set(["conditionId", "txHash", "transactionHash", "blockHash"]);
const ETHEREUM_ADDRESS_REGEX = /^0x[a-fA-F0-9]{40}$/;
const HEX64_PRIVATE_KEY_REGEX = /\b0x[a-fA-F0-9]{64}\b/g;
const DISCORD_WEBHOOK_URL_REGEX = /https:\/\/discord(?:app)?\.com\/api\/webhooks\/[^\s"'`]+/gi;
const BEARER_TOKEN_REGEX = /\b(Bearer)\s+[A-Za-z0-9._~+/=-]{8,}/gi;
const PEM_PRIVATE_KEY_REGEX =
    /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----[\s\S]*?-----END (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/g;
const URL_CREDENTIALS_REGEX = /([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^:@\s/]+:[^@\s/]+@)/g;
const INLINE_SECRET_ASSIGNMENT_REGEX =
    /\b(password|passphrase|secret|private[_-]?key|api[_-]?key|token|webhook)\s*([:=])\s*("[^"]*"|'[^']*'|[^\s,;]+)/gi;

export interface BotLogTransport {
    sendLogsBatch(entries: CreateBotLogInput[]): Promise<void>;
}

export interface BotLogMeta {
    readonly source?: SystemLogSource;
    readonly details?: Record<string, unknown>;
    readonly targetAddress?: string;
    readonly conditionId?: string;
    readonly requestId?: string;
    readonly stack?: string;
}

export interface BotLoggerOptions {
    readonly source?: SystemLogSource;
    readonly maxBatchSize?: number;
    readonly maxBufferSize?: number;
    readonly flushIntervalMs?: number;
    readonly minRemoteLevel?: SystemLogLevel;
    readonly consoleEcho?: boolean;
    readonly redactSecrets?: readonly string[];
}

function truncateText(value: string, maxLength: number): string {
    if (value.length <= maxLength) {
        return value;
    }
    if (maxLength <= TRUNCATED_SUFFIX.length) {
        return value.slice(0, maxLength);
    }
    return `${value.slice(0, maxLength - TRUNCATED_SUFFIX.length)}${TRUNCATED_SUFFIX}`;
}

function unrefTimerSafely(timer: ReturnType<typeof setTimeout>): void {
    try {
        const denoGlobal = globalThis as unknown as {
            Deno?: { unrefTimer?: (id: number) => void };
        };
        if (typeof timer === "number" && typeof denoGlobal.Deno?.unrefTimer === "function") {
            denoGlobal.Deno.unrefTimer(timer);
        }
    } catch {
        // Ignoré si l'environnement ne supporte pas unrefTimer
    }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Logger asynchrone et non bloquant pour `services/bot`.
 * Bufferise les logs structurés, masque les secrets sensibles, tronque les stacks et envoie par lots vers `POST /api/logs/bot`
 * avec garde anti-récursion en cas de panne API.
 */
export class BotLogger {
    private readonly defaultSource: SystemLogSource;
    private readonly maxBatchSize: number;
    private readonly maxBufferSize: number;
    private readonly flushIntervalMs: number;
    private readonly minRemoteLevel: SystemLogLevel;
    private readonly consoleEcho: boolean;

    private redactedSecrets: string[] = [];
    private buffer: CreateBotLogInput[] = [];
    private flushTimer: ReturnType<typeof setTimeout> | null = null;
    private flushInFlight: Promise<void> | null = null;
    private isSyncInsideSend = false;
    private consecutiveFailures = 0;
    private stopped = false;

    constructor(
        private readonly client: BotLogTransport,
        options: BotLoggerOptions = {}
    ) {
        this.defaultSource = options.source ?? "BOT";
        this.maxBatchSize = Math.max(
            1,
            Math.min(100, options.maxBatchSize ?? DEFAULT_MAX_BATCH_SIZE)
        );
        this.maxBufferSize = Math.max(
            this.maxBatchSize,
            options.maxBufferSize ?? DEFAULT_MAX_BUFFER_SIZE
        );
        this.flushIntervalMs = Math.max(10, options.flushIntervalMs ?? DEFAULT_FLUSH_INTERVAL_MS);
        this.minRemoteLevel = options.minRemoteLevel ?? "INFO";
        this.consoleEcho = options.consoleEcho ?? true;

        if (options.redactSecrets) {
            this.setRedactedSecrets(options.redactSecrets);
        }
    }

    setRedactedSecrets(secrets: readonly string[]): void {
        const unique = new Set<string>();
        for (const raw of secrets) {
            const trimmed = raw.trim();
            if (trimmed.length >= 8) {
                unique.add(trimmed);
            }
        }
        this.redactedSecrets = Array.from(unique).sort((a, b) => b.length - a.length);
    }

    getPendingCount(): number {
        return this.buffer.length;
    }

    debug(
        category: string,
        message: string,
        details?: Record<string, unknown>,
        meta?: Omit<BotLogMeta, "details">
    ): void {
        this.record("DEBUG", category, message, undefined, { ...meta, details });
    }

    info(
        category: string,
        message: string,
        details?: Record<string, unknown>,
        meta?: Omit<BotLogMeta, "details">
    ): void {
        this.record("INFO", category, message, undefined, { ...meta, details });
    }

    warn(
        category: string,
        message: string,
        details?: Record<string, unknown>,
        meta?: Omit<BotLogMeta, "details">
    ): void {
        this.record("WARN", category, message, undefined, { ...meta, details });
    }

    error(category: string, message: string, err?: unknown, meta?: BotLogMeta): void {
        this.record("ERROR", category, message, err, meta);
    }

    critical(category: string, message: string, err?: unknown, meta?: BotLogMeta): void {
        this.record("CRITICAL", category, message, err, meta);
    }

    async flush(): Promise<void> {
        if (this.flushInFlight) {
            return await this.flushInFlight;
        }

        this.clearFlushTimer();
        if (this.buffer.length === 0) {
            return;
        }

        const pendingFlush = this.drainBuffer();
        this.flushInFlight = pendingFlush;
        try {
            await pendingFlush;
        } finally {
            this.flushInFlight = null;
        }
    }

    async stop(): Promise<void> {
        this.stopped = true;
        this.clearFlushTimer();
        await this.flush();
    }

    private handleTransportFailure(err: unknown): void {
        this.consecutiveFailures += 1;
        if (!this.consoleEcho) {
            return;
        }
        const safeErr = this.sanitizeString(err instanceof Error ? err.message : String(err), true);
        console.warn(
            `[BotLogger] Échec non bloquant de transmission des logs vers l'API : ${safeErr}`
        );
    }

    private async drainBuffer(): Promise<void> {
        while (this.buffer.length > 0) {
            const batch = this.buffer.splice(0, this.maxBatchSize);
            let sendPromise: Promise<void>;
            this.isSyncInsideSend = true;
            try {
                sendPromise = this.client.sendLogsBatch(batch);
            } catch (syncErr: unknown) {
                this.handleTransportFailure(syncErr);
                break;
            } finally {
                this.isSyncInsideSend = false;
            }

            try {
                await sendPromise;
                this.consecutiveFailures = 0;
            } catch (err: unknown) {
                this.handleTransportFailure(err);
                // Anti-boucle : on interrompt la vidange en cas d'échec réseau/API
                break;
            }
        }

        if (this.buffer.length === 0) {
            this.clearFlushTimer();
        } else if (!this.stopped) {
            this.scheduleFlushTimer();
        }
    }

    private record(
        level: SystemLogLevel,
        category: string,
        message: string,
        err?: unknown,
        meta?: BotLogMeta
    ): void {
        // Garde anti-récursion : ignore toute émission déclenchée synchroniquement dans sendLogsBatch()
        if (this.isSyncInsideSend) {
            return;
        }

        const entry = this.buildEntry(level, category, message, err, meta);
        this.echoToConsole(entry);

        if (this.stopped) {
            return;
        }
        if (LEVEL_WEIGHT[level] < LEVEL_WEIGHT[this.minRemoteLevel]) {
            return;
        }

        if (this.buffer.length >= this.maxBufferSize) {
            this.buffer.shift();
        }
        this.buffer.push(entry);

        if (
            this.buffer.length >= this.maxBatchSize &&
            !this.flushInFlight &&
            this.consecutiveFailures === 0
        ) {
            void this.flush();
            return;
        }

        this.scheduleFlushTimer();
    }

    private buildEntry(
        level: SystemLogLevel,
        rawCategory: string,
        rawMessage: string,
        err?: unknown,
        meta?: BotLogMeta
    ): CreateBotLogInput {
        const sanitizedCategory =
            truncateText(
                this.sanitizeString(rawCategory.trim() || "GENERAL", true),
                MAX_CATEGORY_LENGTH
            ) || "GENERAL";

        const sanitizedMessage =
            truncateText(
                this.sanitizeString(rawMessage.trim() || "[EMPTY_MESSAGE]", true),
                MAX_TEXT_LENGTH
            ) || "[EMPTY_MESSAGE]";

        const mergedDetails: Record<string, unknown> = {};
        if (meta?.details && isPlainRecord(meta.details)) {
            Object.assign(mergedDetails, meta.details);
        }

        let extractedStack = typeof meta?.stack === "string" ? meta.stack.trim() : "";

        if (err instanceof Error) {
            if (mergedDetails.errorName === undefined) {
                mergedDetails.errorName = err.name;
            }
            if (mergedDetails.errorMessage === undefined) {
                mergedDetails.errorMessage = err.message;
            }
            for (const [key, val] of Object.entries(err)) {
                if (!(key in mergedDetails)) {
                    mergedDetails[key] = val;
                }
            }
            if (!extractedStack && typeof err.stack === "string") {
                extractedStack = err.stack.trim();
            }
        } else if (err !== undefined && err !== null) {
            if (isPlainRecord(err)) {
                Object.assign(mergedDetails, err);
            } else {
                mergedDetails.error = err;
            }
        }

        const sanitizedDetails =
            Object.keys(mergedDetails).length > 0
                ? (this.sanitizeValue(mergedDetails, 0, new WeakSet<object>()) as Record<
                      string,
                      unknown
                  >)
                : undefined;

        const sanitizedStack = extractedStack
            ? truncateText(this.sanitizeString(extractedStack, true), MAX_TEXT_LENGTH)
            : undefined;

        const rawTarget = meta?.targetAddress?.trim();
        const targetAddress =
            rawTarget && ETHEREUM_ADDRESS_REGEX.test(rawTarget)
                ? rawTarget.toLowerCase()
                : undefined;

        const conditionId = meta?.conditionId?.trim() || undefined;
        const requestId = meta?.requestId?.trim()
            ? meta.requestId.trim().slice(0, MAX_REQUEST_ID_LENGTH)
            : undefined;

        return {
            source: meta?.source ?? this.defaultSource,
            level,
            category: sanitizedCategory,
            message: sanitizedMessage,
            ...(sanitizedDetails && Object.keys(sanitizedDetails).length > 0
                ? { details: sanitizedDetails }
                : {}),
            ...(sanitizedStack ? { stack: sanitizedStack } : {}),
            ...(targetAddress ? { targetAddress } : {}),
            ...(conditionId ? { conditionId } : {}),
            ...(requestId ? { requestId } : {}),
            createdAt: Date.now(),
        };
    }

    private sanitizeString(value: string, maskHex64: boolean): string {
        let result = value
            .replace(DISCORD_WEBHOOK_URL_REGEX, "https://discord.com/api/webhooks/[REDACTED]")
            .replace(BEARER_TOKEN_REGEX, "$1 [REDACTED]")
            .replace(PEM_PRIVATE_KEY_REGEX, REDACTED_PRIVATE_KEY)
            .replace(URL_CREDENTIALS_REGEX, "$1[REDACTED]@")
            .replace(INLINE_SECRET_ASSIGNMENT_REGEX, `$1$2${REDACTED_VALUE}`);

        if (maskHex64) {
            result = result.replace(HEX64_PRIVATE_KEY_REGEX, REDACTED_PRIVATE_KEY);
        }

        for (const secret of this.redactedSecrets) {
            if (result.includes(secret)) {
                result = result.split(secret).join(REDACTED_VALUE);
            }
        }

        return truncateText(result, MAX_TEXT_LENGTH);
    }

    private sanitizeValue(
        value: unknown,
        depth: number,
        ancestors: WeakSet<object>,
        parentKey?: string
    ): unknown {
        if (
            value === null ||
            value === undefined ||
            typeof value === "boolean" ||
            typeof value === "number"
        ) {
            return value;
        }

        if (typeof value === "string") {
            const maskHex64 = !parentKey || !SAFE_HEX64_KEYS.has(parentKey);
            return this.sanitizeString(value, maskHex64);
        }

        if (typeof value === "bigint") {
            return value.toString();
        }

        if (typeof value === "symbol" || typeof value === "function") {
            return `[${typeof value}]`;
        }

        if (value instanceof Date) {
            return Number.isNaN(value.getTime()) ? null : value.toISOString();
        }

        if (value instanceof RegExp) {
            return this.sanitizeString(value.toString(), true);
        }

        if (value instanceof Uint8Array || value instanceof ArrayBuffer) {
            return BINARY_VALUE;
        }

        if (typeof value === "object") {
            if (depth >= MAX_SANITIZE_DEPTH) {
                return TRUNCATED_DEPTH_VALUE;
            }

            if (ancestors.has(value)) {
                return CIRCULAR_VALUE;
            }

            ancestors.add(value);
            try {
                if (value instanceof Error) {
                    const errObj: Record<string, unknown> = {
                        name: this.sanitizeString(value.name, true),
                        message: this.sanitizeString(value.message, true),
                    };
                    if (value.stack) {
                        errObj.stack = this.sanitizeString(value.stack, true);
                    }
                    return this.assignSanitizedObject(value, errObj, depth, ancestors);
                }

                if (Array.isArray(value)) {
                    return value.map((item) => this.sanitizeValue(item, depth + 1, ancestors));
                }

                return this.assignSanitizedObject(value, {}, depth, ancestors);
            } finally {
                ancestors.delete(value);
            }
        }

        return this.sanitizeString(String(value), true);
    }

    private assignSanitizedObject(
        source: object,
        target: Record<string, unknown>,
        depth: number,
        ancestors: WeakSet<object>
    ): Record<string, unknown> {
        for (const [k, v] of Object.entries(source)) {
            target[k] = SENSITIVE_KEY_REGEX.test(k)
                ? REDACTED_VALUE
                : this.sanitizeValue(v, depth + 1, ancestors, k);
        }
        return target;
    }

    private echoToConsole(entry: CreateBotLogInput): void {
        if (!this.consoleEcho) return;
        const line = `[${entry.source}:${entry.category}] ${entry.message}`;
        if (entry.level === "ERROR" || entry.level === "CRITICAL") {
            console.error(line);
        } else if (entry.level === "WARN") {
            console.warn(line);
        } else {
            console.log(line);
        }
    }

    private scheduleFlushTimer(): void {
        if (this.stopped || this.flushTimer !== null || this.buffer.length === 0) {
            return;
        }

        const delayMs =
            this.consecutiveFailures > 0
                ? Math.min(
                      30_000,
                      this.flushIntervalMs * 2 ** Math.min(4, this.consecutiveFailures - 1)
                  )
                : this.flushIntervalMs;

        this.flushTimer = setTimeout(() => {
            this.flushTimer = null;
            void this.flush();
        }, delayMs);
        unrefTimerSafely(this.flushTimer);
    }

    private clearFlushTimer(): void {
        if (this.flushTimer !== null) {
            clearTimeout(this.flushTimer);
            this.flushTimer = null;
        }
    }
}
