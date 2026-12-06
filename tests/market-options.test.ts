import { assertEquals } from "jsr:@std/assert";
import type { DetectedTrade, TargetTrader } from "@lotso-trading/shared";
import {
    extractRawMarketOptionFields,
    formatDiscordChoice,
    type MarketOptionFields,
    normalizeRawActivityItem,
} from "../src/common/market-options.ts";
import { PolymarketApiTrackerAdapter } from "../src/infrastructure/adapters/polymarket-api-tracker.adapter.ts";

Deno.test("normalizeRawActivityItem - tolère market en chaîne hex sans perdre les champs", () => {
    const raw = {
        id: "act-hex-1",
        type: "TRADE",
        side: "BUY",
        price: 0.42,
        size: 100,
        condition_id: "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        market: "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        token_id: "987654321",
        outcome: "Yes",
        groupItemTitle: "Draw",
        eventTitle: "PSG vs. Marseille",
        timestamp: 1795691000,
    };

    const normalized = normalizeRawActivityItem(raw) as Record<string, unknown>;
    assertEquals(normalized.market, undefined);
    assertEquals(normalized.groupItemTitle, "Draw");
    assertEquals(normalized.eventTitle, "PSG vs. Marseille");
});

Deno.test("extractRawMarketOptionFields - résout groupItemTitle, eventTitle et l'issue par index", () => {
    const groupedFootball = extractRawMarketOptionFields(
        {
            outcome: "Yes",
            group_item_title: "Arsenal",
            event_title: "Arsenal vs. Chelsea",
        },
        0
    );
    assertEquals(groupedFootball.groupItemTitle, "Arsenal");
    assertEquals(groupedFootball.eventTitle, "Arsenal vs. Chelsea");
    assertEquals(groupedFootball.outcomeLabel, "Yes");

    // Fallback via outcomes array lorsque raw.outcome est absent et index = 1
    const multiOutcomeMissingLabel = extractRawMarketOptionFields(
        {
            outcomes: JSON.stringify(["France", "Brazil"]),
        },
        1
    );
    assertEquals(multiOutcomeMissingLabel.outcomeLabel, "Brazil");
    assertEquals(multiOutcomeMissingLabel.outcomeOptions, ["France", "Brazil"]);

    // Fallback binaire lorsqu'aucun outcome ni outcomes[] n'est fourni et index = 1 -> "No"
    const binaryIndex1 = extractRawMarketOptionFields({}, 1);
    assertEquals(binaryIndex1.outcomeLabel, "No");
});

Deno.test("formatDiscordChoice - inclut l'option groupée lorsque présente", () => {
    assertEquals(
        formatDiscordChoice({ groupItemTitle: "Draw", outcomeLabel: "Yes" }),
        "Draw (Yes)"
    );
    assertEquals(
        formatDiscordChoice({ groupItemTitle: "Arsenal", outcomeLabel: "No" }),
        "Arsenal (No)"
    );
    assertEquals(formatDiscordChoice({ outcomeLabel: "Sumit Nagal" }), "Sumit Nagal");
    assertEquals(
        formatDiscordChoice({ groupItemTitle: "Arsenal", outcomeLabel: "Arsenal" }),
        "Arsenal"
    );
});

Deno.test("PolymarketApiTrackerAdapter - extrait groupItemTitle/eventTitle même avec market string", async () => {
    const originalFetch = globalThis.fetch;
    const nowSec = Math.floor(Date.now() / 1000);
    const detectedTrades: Array<DetectedTrade & Partial<MarketOptionFields>> = [];

    globalThis.fetch = (() => {
        return Promise.resolve(
            new Response(
                JSON.stringify({
                    data: [
                        {
                            id: "v2-foot-1",
                            type: "TRADE",
                            side: "BUY",
                            price: 0.28,
                            size: 50,
                            usdc_size: 14,
                            condition_id:
                                "0x1111222233334444555566667777888899990000aaaabbbbccccddddeeeeffff",
                            token_id: "12345678901234567890",
                            market: "0x1111222233334444555566667777888899990000aaaabbbbccccddddeeeeffff",
                            title: "Will PSG vs. Marseille end in a draw?",
                            slug: "ligue1-psg-om-draw",
                            event_slug: "ligue1-psg-om",
                            event_title: "PSG vs. Marseille",
                            group_item_title: "Draw",
                            outcome: "Yes",
                            outcome_index: 0,
                            timestamp: nowSec,
                        },
                    ],
                }),
                { status: 200 }
            )
        );
    }) as typeof fetch;

    try {
        const adapter = new PolymarketApiTrackerAdapter(
            "https://data-api.polymarket.com",
            60_000,
            86_400_000,
            1
        );
        const target: TargetTrader = {
            id: "t-1",
            address: "0x2005d16a84ceefa912d4e380cd32e7ff827875ea",
            alias: "WhaleTest",
            enabled: true,
            weightMultiplier: 1,
            stats: {
                totalCopiedTrades: 0,
                totalCopiedVolumeUsdc: 0,
                realizedPnlUsdc: 0,
                winRatePercent: 0,
                wonTrades: 0,
                lostTrades: 0,
            },
            createdAt: 1700000000000,
            updatedAt: 1700000000000,
        };

        await adapter.start([target], (trade) => {
            detectedTrades.push(trade as DetectedTrade & Partial<MarketOptionFields>);
            return Promise.resolve();
        });
        await adapter.stop();

        assertEquals(detectedTrades.length, 1);
        assertEquals(detectedTrades[0]?.outcomeLabel, "Yes");
        assertEquals(detectedTrades[0]?.groupItemTitle, "Draw");
        assertEquals(detectedTrades[0]?.eventTitle, "PSG vs. Marseille");
    } finally {
        globalThis.fetch = originalFetch;
    }
});
