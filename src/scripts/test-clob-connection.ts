import { AssetType, OrderSide, WalletType } from "@polymarket/client";
import { fetchBalanceAllowance } from "@polymarket/client/actions";
import { privateKey } from "@polymarket/client/viem";
import {
    createPolymarketSecureClient,
    resolveRelayerAuth,
} from "../infrastructure/adapters/polymarket-client.factory.ts";

function formatWalletType(walletType: number): string {
    switch (walletType) {
        case WalletType.EOA:
            return "EOA (0)";
        case WalletType.POLY_PROXY:
            return "POLY_PROXY (1)";
        case WalletType.GNOSIS_SAFE:
            return "GNOSIS_SAFE (2)";
        case WalletType.DEPOSIT_WALLET:
            return "DEPOSIT_WALLET (3)";
        default:
            return `UNKNOWN (${walletType})`;
    }
}

async function runDiagnostic(): Promise<void> {
    const rawKey = Deno.env.get("POLYMARKET_PRIVATE_KEY")?.trim() ?? "";
    const configuredFunder = Deno.env.get("POLYMARKET_FUNDER_ADDRESS")?.trim() ?? "";
    const signatureType = Number(Deno.env.get("POLYMARKET_SIGNATURE_TYPE") ?? "1");
    const rpcUrl =
        Deno.env.get("POLYGON_RPC_URL")?.trim() || "https://polygon-bor-rpc.publicnode.com";
    const shouldApprove = Deno.args.includes("--approve");

    console.log("=================================================");
    console.log(" Diagnostic Polymarket CLOB V2/V3 & Wallet (@polymarket/client)");
    console.log("=================================================\n");

    if (!rawKey || rawKey.startsWith("your_")) {
        console.error("ERREUR : POLYMARKET_PRIVATE_KEY absente ou invalide dans .env");
        Deno.exit(1);
    }

    const formattedKey = (rawKey.startsWith("0x") ? rawKey : `0x${rawKey}`) as `0x${string}`;
    const signerAddress = await privateKey(formattedKey).getAddress();

    console.log(`[1] Signer EOA dérivé     : ${signerAddress}`);
    console.log(`[1] POLYMARKET_FUNDER     : ${configuredFunder || "(non défini)"}`);
    console.log(`[1] POLYMARKET_SIG_TYPE   : ${signatureType}`);

    const client = await createPolymarketSecureClient({
        privateKeyValue: rawKey,
        funderAddress: configuredFunder || undefined,
        signatureType,
        rpcUrl,
    });

    console.log(`[2] Compte actif SDK      : wallet=${client.account.wallet}`);
    console.log(`[2] Type de Wallet        : ${formatWalletType(client.account.walletType)}`);

    if (
        configuredFunder &&
        configuredFunder.toLowerCase() === signerAddress.toLowerCase() &&
        signatureType !== 0
    ) {
        console.warn(
            `\n[ALERTE CONFIG] POLYMARKET_FUNDER_ADDRESS pointe actuellement sur l'EOA Signer (${signerAddress}) au lieu de votre Deposit Wallet Polymarket (${client.account.wallet}).`
        );
        console.warn(`Corrigez .env : POLYMARKET_FUNDER_ADDRESS=${client.account.wallet}\n`);
    } else if (
        configuredFunder &&
        configuredFunder.toLowerCase() !== client.account.wallet.toLowerCase()
    ) {
        console.warn(
            `[ALERTE CONFIG] Wallet résolu (${client.account.wallet}) différent de POLYMARKET_FUNDER_ADDRESS (${configuredFunder}).`
        );
    }

    console.log("\n[3] Lecture du solde & allowances CLOB (AssetType.COLLATERAL / pUSD)...");
    const bal = await fetchBalanceAllowance(client, {
        assetType: AssetType.COLLATERAL,
    });
    const balanceUsdc = Number(bal.balance) / 1e6;
    console.log(`    Solde Cash disponible : ${balanceUsdc.toFixed(2)} pUSD (raw=${bal.balance})`);

    const allowanceEntries = Object.entries(bal.allowances ?? {});
    for (const [spender, rawAllowance] of allowanceEntries) {
        console.log(`    Allowance ${spender} : ${rawAllowance.toString()}`);
    }

    const formatJsonSafe = (value: unknown): string =>
        JSON.stringify(value, (_key, val) => (typeof val === "bigint" ? val.toString() : val));

    console.log("\n[4] Vérification des approbations de trading & Auto-Redeem...");
    let approvals = await client.fetchTradingApprovalsState();
    console.log(`    isFullyApproved : ${approvals.isFullyApproved}`);
    if (!approvals.isFullyApproved) {
        console.log(`    Manquants       : ${formatJsonSafe(approvals.missing)}`);
        if (shouldApprove) {
            const hasRelayerCreds = Boolean(
                resolveRelayerAuth({ privateKeyValue: rawKey }, signerAddress)
            );
            if (!hasRelayerCreds) {
                console.warn(
                    "\n[INFO AUTO-REDEEM] --approve ignoré : aucune clé Relayer/Builder configurée dans .env (POLYMARKET_BUILDER_API_KEY + SECRET + PASSPHRASE, ou POLYMARKET_RELAYER_API_KEY)."
                );
                console.warn(
                    "    Note : votre trading CLOB (pUSD) fonctionne déjà sans cette clé (allowances Exchange = MAX). Seul le Relayer gasless (Auto-Redeem auto on-chain) requiert une clé Builder/Relayer gratuite sur polymarket.com/settings?tab=builder."
                );
            } else {
                console.log(
                    "\n[4b] Option --approve détectée : exécution de setupTradingApprovals()..."
                );
                await client.setupTradingApprovals();
                approvals = await client.fetchTradingApprovalsState();
                console.log(`    Nouveau statut isFullyApproved : ${approvals.isFullyApproved}`);
                if (!approvals.isFullyApproved) {
                    console.log(`    Restants : ${formatJsonSafe(approvals.missing)}`);
                }
            }
        } else {
            console.log(
                "    Conseil : relancez avec `--approve` pour activer les approbations gasless (autoRedeemOperator, etc.)."
            );
        }
    }

    console.log("\n[5] Test lecture marché & prix carnet V2 (lecture seule)...");
    const firstPage = await client.listMarkets({ closed: false, pageSize: 20 }).firstPage();
    const resolveMarketAssetId = (m: (typeof firstPage.items)[number]): string | null =>
        m.outcomes?.yes?.positionId ?? m.outcomes?.yes?.tokenId ?? m.positionIds?.[0] ?? null;

    const candidateMarkets = firstPage.items.filter(
        (m) =>
            m.state?.enableOrderBook !== false &&
            m.state?.acceptingOrders !== false &&
            resolveMarketAssetId(m) !== null
    );
    let quoted = false;
    for (const candidate of candidateMarkets.slice(0, 5)) {
        const assetId = resolveMarketAssetId(candidate);
        if (!assetId) continue;
        try {
            const bestBuy = await client.fetchPrice({
                assetId,
                side: OrderSide.BUY,
            });
            console.log(
                `    Marché test : ${candidate.question ?? candidate.slug ?? assetId.slice(0, 16)}`
            );
            console.log(`    Asset test  : ${assetId}`);
            console.log(`    Meilleur prix BUY : ${bestBuy}`);
            quoted = true;
            break;
        } catch (_err: unknown) {
            // Essaie le prochain marché si le carnet de celui-ci est vide
        }
    }
    if (!quoted) {
        console.log("    Aucun carnet actif trouvé dans cet échantillon pour fetchPrice.");
    }

    console.log("\nDiagnostic terminé sans erreur.");
}

if (import.meta.main) {
    runDiagnostic().catch((err: unknown) => {
        console.error("Erreur fatale lors du diagnostic CLOB:", err);
        Deno.exit(1);
    });
}
