import type { BotLogger } from "./common/bot-logger.ts";
import { BotRunner, type BotRunnerDeps } from "./interfaces/bot-runner.ts";

const FALLBACK_DISCORD_WEBHOOK_REGEX =
    /https:\/\/discord(?:app)?\.com\/api\/webhooks\/[^\s"'`)]+/gi;
const FALLBACK_HEX64_REGEX = /\b0x[a-fA-F0-9]{64}\b/g;
const FALLBACK_BEARER_REGEX = /\b(Bearer)\s+[A-Za-z0-9._~+/=-]{8,}/gi;

function sanitizeFallbackMessage(raw: string): string {
    return raw
        .replace(FALLBACK_DISCORD_WEBHOOK_REGEX, "https://discord.com/api/webhooks/[REDACTED]")
        .replace(FALLBACK_HEX64_REGEX, "[REDACTED_PRIVATE_KEY]")
        .replace(FALLBACK_BEARER_REGEX, "$1 [REDACTED]");
}

export interface GlobalErrorEventTarget {
    addEventListener(type: string, listener: (event: unknown) => void): void;
    removeEventListener(type: string, listener: (event: unknown) => void): void;
}

/**
 * Enregistre les handlers globaux `unhandledrejection` et `error` pour remonter toute exception
 * non interceptée vers `BotLogger` (avec garde anti-récursion et rédaction des secrets).
 */
export function registerGlobalErrorHandlers(
    getLogger: () => BotLogger | null,
    target: GlobalErrorEventTarget = globalThis as unknown as GlobalErrorEventTarget
): () => void {
    let isHandlingGlobalError = false;

    const handleRejection = (event: unknown): void => {
        if (isHandlingGlobalError) return;
        isHandlingGlobalError = true;
        try {
            const rejEvent =
                typeof event === "object" && event !== null
                    ? (event as { reason?: unknown; preventDefault?: () => void })
                    : undefined;
            rejEvent?.preventDefault?.();
            const reason = rejEvent && "reason" in rejEvent ? rejEvent.reason : event;
            const logger = getLogger();
            if (logger) {
                logger.error("UNHANDLED_REJECTION", "Promesse rejetée non gérée", reason, {
                    source: "SYSTEM",
                });
                void logger.flush();
            } else {
                const raw = reason instanceof Error ? reason.message : String(reason);
                console.error("[Bot:UNHANDLED_REJECTION]", sanitizeFallbackMessage(raw));
            }
        } catch (_internalErr: unknown) {
            // Garde silencieuse anti-boucle
        } finally {
            isHandlingGlobalError = false;
        }
    };

    const handleError = (event: unknown): void => {
        if (isHandlingGlobalError) return;
        isHandlingGlobalError = true;
        try {
            const errEvent =
                typeof event === "object" && event !== null
                    ? (event as { error?: unknown; message?: unknown; preventDefault?: () => void })
                    : undefined;
            errEvent?.preventDefault?.();
            const errObj = errEvent?.error;
            const rawMessage =
                (typeof errEvent?.message === "string" && errEvent.message) ||
                (errObj instanceof Error
                    ? errObj.message
                    : String(errObj ?? "Erreur non interceptée"));
            const logger = getLogger();
            if (logger) {
                logger.critical("UNCAUGHT_ERROR", rawMessage, errObj ?? rawMessage, {
                    source: "SYSTEM",
                });
                void logger.flush();
            } else {
                console.error("[Bot:UNCAUGHT_ERROR]", sanitizeFallbackMessage(rawMessage));
            }
        } catch (_internalErr: unknown) {
            // Garde silencieuse anti-boucle
        } finally {
            isHandlingGlobalError = false;
        }
    };

    target.addEventListener("unhandledrejection", handleRejection);
    target.addEventListener("error", handleError);

    return () => {
        target.removeEventListener("unhandledrejection", handleRejection);
        target.removeEventListener("error", handleError);
    };
}

export async function bootstrapBot(
    deps?: BotRunnerDeps,
    errorTarget: GlobalErrorEventTarget = globalThis as unknown as GlobalErrorEventTarget
): Promise<BotRunner> {
    const runner = new BotRunner(deps);
    const unregisterErrorHandlers = registerGlobalErrorHandlers(
        () => runner.getLogger(),
        errorTarget
    );
    runner.onStop(unregisterErrorHandlers);

    try {
        await runner.start();
        return runner;
    } catch (err: unknown) {
        const logger = runner.getLogger();
        if (logger) {
            logger.critical("BOT_BOOTSTRAP_FATAL", "Erreur fatale au démarrage du bot", err, {
                source: "SYSTEM",
            });
            await logger.stop();
        }
        unregisterErrorHandlers();
        throw err;
    }
}

if (import.meta.main) {
    bootstrapBot().catch((err: unknown) => {
        const raw = err instanceof Error ? err.message : String(err);
        console.error("[Bot] Erreur fatale au démarrage:", sanitizeFallbackMessage(raw));
        Deno.exit(1);
    });
}
