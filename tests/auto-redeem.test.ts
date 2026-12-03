import { assertEquals } from "jsr:@std/assert";
import type { OpenPosition } from "@lotso-trading/shared";
import { AutoRedeemUseCase } from "../src/application/use-cases/auto-redeem.use-case.ts";
import type { IApiClientPort } from "../src/domain/ports/api-client.port.ts";
import type { IExecutorPort } from "../src/domain/ports/executor.port.ts";
import type { INotifierPort } from "../src/domain/ports/notifier.port.ts";
import { PolymarketRedeemerAdapter } from "../src/infrastructure/adapters/polymarket-redeemer.adapter.ts";

function createMockPosition(conditionId: string): OpenPosition {
    return {
        id: `pos_${conditionId}`,
        conditionId,
        assetAddress: "0x1111111111111111111111111111111111111111",
        marketSlug: "test-market-slug",
        marketQuestion: "Will Polymarket win?",
        outcomeLabel: "YES",
        status: "CLOSED",
        closeReason: "RESOLVED_WIN",
        settledPayoutUsdc: 10.0,
        realizedPnlUsdc: 4.0,
        totalShares: 10.0,
        avgEntryPrice: 0.6,
        totalInvestedUsdc: 6.0,
        currentMarketPrice: 1.0,
        currentMarketValueUsdc: 10.0,
        unrealizedPnlUsdc: 0,
        unrealizedPnlPercent: 0,
        targetAddress: "0x2222222222222222222222222222222222222222",
        openedAt: Date.now() - 3600000,
        updatedAt: Date.now(),
    };
}

Deno.test("AutoRedeemUseCase - exécute le rachat, enregistre la tx sur l'API et envoie l'alerte", async () => {
    let recordedConditionId = "";
    let recordedTxHash = "";
    let alertSent = false;

    const mockApiClient: IApiClientPort = {
        getActiveTargets: () => Promise.resolve([]),
        getBotConfig: () => Promise.reject(new Error("not implemented")),
        getOpenPosition: (condId: string) => Promise.resolve(createMockPosition(condId)),
        getAllOpenPositions: () => Promise.resolve([]),
        recordTrade: () => Promise.reject(new Error("not implemented")),
        recordPositionRedeemed: (condId: string, tx: string) => {
            recordedConditionId = condId;
            recordedTxHash = tx;
            return Promise.resolve(null);
        },
        sendHeartbeat: () => Promise.resolve(),
        sendShutdown: () => Promise.resolve(),
    };

    const mockExecutor: IExecutorPort = {
        executeBuy: () => Promise.reject(new Error("not implemented")),
        executeSell: () => Promise.reject(new Error("not implemented")),
        getAvailableBalanceUsdc: () => Promise.resolve(100),
        getCurrentBestPrice: () => Promise.resolve(1),
        redeemWinningPosition: (condId: string) => Promise.resolve(`tx_redeem_success_${condId}`),
    };

    const mockNotifier: INotifierPort = {
        sendBuyAlert: () => Promise.resolve(),
        sendSellAlert: () => Promise.resolve(),
        sendRejectionAlert: () => Promise.resolve(),
        sendErrorAlert: () => Promise.resolve(),
        sendRedeemAlert: (_pos, tx) => {
            if (tx.startsWith("tx_redeem_success_")) {
                alertSent = true;
            }
            return Promise.resolve();
        },
    };

    const useCase = new AutoRedeemUseCase(mockApiClient, mockExecutor, mockNotifier, false);
    const resultTx = await useCase.execute("0xcond_123");

    assertEquals(resultTx, "tx_redeem_success_0xcond_123");
    assertEquals(recordedConditionId, "0xcond_123");
    assertEquals(recordedTxHash, "tx_redeem_success_0xcond_123");
    assertEquals(alertSent, true);
});

Deno.test("AutoRedeemUseCase - bloque les exécutions concurrentes sur la même condition (déduplication)", async () => {
    let redeemCalls = 0;

    const mockApiClient: IApiClientPort = {
        getActiveTargets: () => Promise.resolve([]),
        getBotConfig: () => Promise.reject(new Error("not implemented")),
        getOpenPosition: () => Promise.resolve(null),
        getAllOpenPositions: () => Promise.resolve([]),
        recordTrade: () => Promise.reject(new Error("not implemented")),
        recordPositionRedeemed: () => Promise.resolve(null),
        sendHeartbeat: () => Promise.resolve(),
        sendShutdown: () => Promise.resolve(),
    };

    const mockExecutor: IExecutorPort = {
        executeBuy: () => Promise.reject(new Error("not implemented")),
        executeSell: () => Promise.reject(new Error("not implemented")),
        getAvailableBalanceUsdc: () => Promise.resolve(100),
        getCurrentBestPrice: () => Promise.resolve(1),
        redeemWinningPosition: async (condId: string) => {
            redeemCalls++;
            await new Promise((r) => setTimeout(r, 20));
            return `tx_${condId}`;
        },
    };

    const useCase = new AutoRedeemUseCase(mockApiClient, mockExecutor);

    // Deux appels en parallèle sur le même conditionId
    const [res1, res2] = await Promise.all([
        useCase.execute("0xduplicate_check"),
        useCase.execute("0xduplicate_check"),
    ]);

    // Un seul appel doit aboutir, l'autre doit être ignoré
    assertEquals(redeemCalls, 1);
    assertEquals(res1 === "tx_0xduplicate_check" || res2 === "tx_0xduplicate_check", true);
    assertEquals(res1 === null || res2 === null, true);
});

Deno.test("AutoRedeemUseCase - redeemAllPending réclame toutes les positions non réclamées", async () => {
    const redeemedSet = new Set<string>();

    const mockApiClient: IApiClientPort = {
        getActiveTargets: () => Promise.resolve([]),
        getBotConfig: () => Promise.reject(new Error("not implemented")),
        getOpenPosition: (condId: string) => Promise.resolve(createMockPosition(condId)),
        getAllOpenPositions: () => Promise.resolve([]),
        getUnredeemedWinningPositions: () =>
            Promise.resolve([createMockPosition("0xpos_alpha"), createMockPosition("0xpos_beta")]),
        recordPositionRedeemed: (condId: string) => {
            redeemedSet.add(condId);
            return Promise.resolve(null);
        },
        recordTrade: () => Promise.reject(new Error("not implemented")),
        sendHeartbeat: () => Promise.resolve(),
        sendShutdown: () => Promise.resolve(),
    };

    const mockExecutor: IExecutorPort = {
        executeBuy: () => Promise.reject(new Error("not implemented")),
        executeSell: () => Promise.reject(new Error("not implemented")),
        getAvailableBalanceUsdc: () => Promise.resolve(100),
        getCurrentBestPrice: () => Promise.resolve(1),
        redeemWinningPosition: (condId: string) => Promise.resolve(`tx_hash_${condId}`),
    };

    const useCase = new AutoRedeemUseCase(mockApiClient, mockExecutor);
    const count = await useCase.redeemAllPending();

    assertEquals(count, 2);
    assertEquals(redeemedSet.has("0xpos_alpha"), true);
    assertEquals(redeemedSet.has("0xpos_beta"), true);
});

Deno.test("AutoRedeemUseCase - empêche un double rachat séquentiel sur le même conditionId (cooldown)", async () => {
    let redeemCalls = 0;

    const mockApiClient: IApiClientPort = {
        getActiveTargets: () => Promise.resolve([]),
        getBotConfig: () => Promise.reject(new Error("not implemented")),
        getOpenPosition: () => Promise.resolve(null),
        getAllOpenPositions: () => Promise.resolve([]),
        recordPositionRedeemed: () => Promise.resolve(null),
        recordTrade: () => Promise.reject(new Error("not implemented")),
        sendHeartbeat: () => Promise.resolve(),
        sendShutdown: () => Promise.resolve(),
    };

    const mockExecutor: IExecutorPort = {
        executeBuy: () => Promise.reject(new Error("not implemented")),
        executeSell: () => Promise.reject(new Error("not implemented")),
        getAvailableBalanceUsdc: () => Promise.resolve(100),
        getCurrentBestPrice: () => Promise.resolve(1),
        redeemWinningPosition: (condId: string) => {
            redeemCalls++;
            return Promise.resolve(`tx_once_${condId}`);
        },
    };

    const useCase = new AutoRedeemUseCase(mockApiClient, mockExecutor);
    const first = await useCase.execute("0xrepeat_guard");
    const second = await useCase.execute("0xrepeat_guard");

    assertEquals(first, "tx_once_0xrepeat_guard");
    assertEquals(second, null);
    assertEquals(redeemCalls, 1);
});

Deno.test("AutoRedeemUseCase - envoie l'alerte Discord avec la position retournée par recordPositionRedeemed même si getOpenPosition retourne null", async () => {
    let alertedPositionId = "";
    const closedPos = createMockPosition("0xclosed_win_only");

    const mockApiClient: IApiClientPort = {
        getActiveTargets: () => Promise.resolve([]),
        getBotConfig: () => Promise.reject(new Error("not implemented")),
        getOpenPosition: () => Promise.resolve(null),
        getAllOpenPositions: () => Promise.resolve([]),
        recordTrade: () => Promise.reject(new Error("not implemented")),
        recordPositionRedeemed: () => Promise.resolve(closedPos),
        sendHeartbeat: () => Promise.resolve(),
        sendShutdown: () => Promise.resolve(),
    };

    const mockExecutor: IExecutorPort = {
        executeBuy: () => Promise.reject(new Error("not implemented")),
        executeSell: () => Promise.reject(new Error("not implemented")),
        getAvailableBalanceUsdc: () => Promise.resolve(100),
        getCurrentBestPrice: () => Promise.resolve(1),
        redeemWinningPosition: (condId: string) => Promise.resolve(`sim_tx_${condId}`),
    };

    const mockNotifier: INotifierPort = {
        sendBuyAlert: () => Promise.resolve(),
        sendSellAlert: () => Promise.resolve(),
        sendRejectionAlert: () => Promise.resolve(),
        sendErrorAlert: () => Promise.resolve(),
        sendRedeemAlert: (pos) => {
            alertedPositionId = pos.id;
            return Promise.resolve();
        },
    };

    const useCase = new AutoRedeemUseCase(mockApiClient, mockExecutor, mockNotifier, true);
    const tx = await useCase.execute(closedPos.conditionId);

    assertEquals(tx, `sim_tx_${closedPos.conditionId}`);
    assertEquals(alertedPositionId, closedPos.id);
});

Deno.test("PolymarketRedeemerAdapter - vérifie/active les approbations gasless (avec BigInt) et exécute redeemPositions", async () => {
    let setupCalls = 0;
    let isApproved = false;
    let redeemedCond = "";

    const mockClient = {
        account: {
            signer: "0x0553E3e4cc3a66077F251A23A8742aE9231ae12B",
            wallet: "0x389baa41824c3d49e9dc9318c16461169a1f9cb9",
            walletType: 3,
        },
        fetchPrice: () => Promise.resolve("0.5"),
        placeMarketOrder: () =>
            Promise.reject(new Error("Ne doit pas passer d'ordre dans AutoRedeem")),
        fetchTradingApprovalsState: () =>
            Promise.resolve({
                isFullyApproved: isApproved,
                missing: isApproved
                    ? {}
                    : {
                          erc20: [
                              {
                                  amount: 115792089237316195423570985008687907853269984665640564039457584007913129639935n,
                              },
                          ],
                          erc1155: [
                              { operatorAddress: "0xa1200000d0002264C9a1698e001292D00E1b00af" },
                          ],
                      },
            }),
        setupTradingApprovals: () => {
            setupCalls++;
            isApproved = true;
            return Promise.resolve();
        },
        redeemPositions: (req: { conditionId: string }) => {
            redeemedCond = req.conditionId;
            return Promise.resolve({
                transactionHash: null,
                transactionId: "tx_relayer_1",
                wait: () =>
                    Promise.resolve({
                        transactionHash: `0x${"f".repeat(64)}`,
                        transactionId: "tx_relayer_1",
                    }),
            });
        },
    };

    const redeemer = new PolymarketRedeemerAdapter(
        "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80",
        undefined,
        1,
        undefined,
        undefined,
        false,
        () => Promise.resolve(mockClient)
    );

    const firstApproval = await redeemer.ensureTradingApprovals();
    assertEquals(firstApproval.alreadyApproved, false);
    assertEquals(firstApproval.updated, true);
    assertEquals(setupCalls, 1);

    const secondApproval = await redeemer.ensureTradingApprovals();
    assertEquals(secondApproval.alreadyApproved, true);
    assertEquals(secondApproval.updated, false);
    assertEquals(setupCalls, 1);

    const txHash = await redeemer.redeemWinningPosition("0xcond_redeem_live");
    assertEquals(redeemedCond, "0xcond_redeem_live");
    assertEquals(txHash, `0x${"f".repeat(64)}`);

    // Ne bloque pas le boot Live si aucune clé Relayer/Builder n'est configurée
    const noRelayerKeyClient = {
        ...mockClient,
        fetchTradingApprovalsState: () =>
            Promise.resolve({
                isFullyApproved: false,
                missing: { erc1155: [{ operatorAddress: "0xa120" }] },
            }),
        setupTradingApprovals: () =>
            Promise.reject(
                new Error(
                    "Gasless transactions require a Relayer API Key or Builder API Key in the client configuration."
                )
            ),
    };
    const fallbackRedeemer = new PolymarketRedeemerAdapter(
        "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80",
        undefined,
        1,
        undefined,
        undefined,
        false,
        () => Promise.resolve(noRelayerKeyClient)
    );
    const nonBlockingResult = await fallbackRedeemer.ensureTradingApprovals();
    assertEquals(nonBlockingResult.alreadyApproved, false);
    assertEquals(nonBlockingResult.updated, false);
});
