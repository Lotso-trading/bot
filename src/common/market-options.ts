export interface MarketOptionFields {
    groupItemTitle?: string;
    eventTitle?: string;
    outcomeOptions?: string[];
}

function cleanText(value: unknown): string | undefined {
    if (typeof value !== "string") return undefined;
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
}

export function parseOutcomesList(raw: unknown): string[] | undefined {
    let items: unknown[] | null = null;
    if (Array.isArray(raw)) {
        items = raw;
    } else if (typeof raw === "string") {
        const trimmed = raw.trim();
        if (trimmed.startsWith("[")) {
            try {
                const parsed: unknown = JSON.parse(trimmed);
                if (Array.isArray(parsed)) items = parsed;
            } catch {
                return undefined;
            }
        }
    }

    if (!items) return undefined;
    const cleaned = items
        .map((entry) => (typeof entry === "string" ? entry.trim() : String(entry ?? "").trim()))
        .filter((entry) => entry.length > 0);
    return cleaned.length > 0 ? cleaned : undefined;
}

/**
 * Normalise les champs bruts /v2/activity susceptibles de faire échouer Zod
 * (ex: `market` renvoyé sous forme de chaîne conditionId "0x..." au lieu d'un objet).
 */
export function normalizeRawActivityItem(item: unknown): unknown {
    if (!item || typeof item !== "object" || Array.isArray(item)) return item;
    const record = item as Record<string, unknown>;
    if (typeof record.market === "string") {
        const copy: Record<string, unknown> = { ...record };
        delete copy.market;
        return copy;
    }
    return item;
}

export function extractRawMarketOptionFields(
    raw: Record<string, unknown>,
    outcomeIndex: number
): MarketOptionFields & { outcomeLabel: string } {
    const rawMarket =
        raw.market && typeof raw.market === "object" && !Array.isArray(raw.market)
            ? (raw.market as Record<string, unknown>)
            : undefined;

    const groupItemTitle =
        cleanText(raw.groupItemTitle) ??
        cleanText(raw.group_item_title) ??
        cleanText(rawMarket?.groupItemTitle) ??
        cleanText(rawMarket?.group_item_title);

    const eventTitle =
        cleanText(raw.eventTitle) ??
        cleanText(raw.event_title) ??
        cleanText(rawMarket?.eventTitle) ??
        cleanText(rawMarket?.event_title);

    const outcomeOptions =
        parseOutcomesList(raw.outcomes) ?? parseOutcomesList(rawMarket?.outcomes);

    const explicitOutcome = cleanText(raw.outcome);
    const indexedOutcome = outcomeOptions?.[outcomeIndex];
    const outcomeLabel = explicitOutcome ?? indexedOutcome ?? (outcomeIndex === 1 ? "No" : "Yes");

    return {
        ...(groupItemTitle ? { groupItemTitle } : {}),
        ...(eventTitle ? { eventTitle } : {}),
        ...(outcomeOptions ? { outcomeOptions } : {}),
        outcomeLabel,
    };
}

export function pickMarketOptionFields(
    source?: Partial<MarketOptionFields> | null
): Partial<MarketOptionFields> {
    if (!source) return {};
    const groupItemTitle = cleanText(source.groupItemTitle);
    const eventTitle = cleanText(source.eventTitle);
    const outcomeOptions = Array.isArray(source.outcomeOptions)
        ? source.outcomeOptions.map((o) => o.trim()).filter((o) => o.length > 0)
        : undefined;

    return {
        ...(groupItemTitle ? { groupItemTitle } : {}),
        ...(eventTitle ? { eventTitle } : {}),
        ...(outcomeOptions && outcomeOptions.length > 0 ? { outcomeOptions } : {}),
    };
}

export function formatDiscordChoice(
    item: { outcomeLabel?: string; groupItemTitle?: string },
    fallback = "YES"
): string {
    const outcome = cleanText(item.outcomeLabel) ?? fallback;
    const group = cleanText(item.groupItemTitle);
    if (group && group.toLowerCase() !== outcome.toLowerCase()) {
        return `${group} (${outcome})`;
    }
    return outcome;
}
