import {
    type ApiKeyAuthorization,
    type AssetType,
    createSecureClient,
    forkEnvironmentConfig,
    type OrderResponse,
    type OrderSide,
    production,
    relayerApiKey,
    type SecureClient,
} from "@polymarket/client";
import { builderApiKey } from "@polymarket/client/node";
import { privateKey } from "@polymarket/client/viem";
import { http } from "viem";
import { polygonChain } from "../../common/polygon-chain.ts";

export interface BalanceAllowanceResult {
    balance: string | bigint | number;
    allowances?: Record<string, bigint | string>;
}

export type BalanceAllowanceFetcher = (
    client: SecureClientLike,
    request: { assetType: AssetType; assetId?: string }
) => Promise<BalanceAllowanceResult>;

export type MarketOrderRequestParam = Parameters<SecureClient["placeMarketOrder"]>[0];

export interface SecureClientLike {
    readonly account: {
        readonly signer: string;
        readonly wallet: string;
        readonly walletType: number;
    };
    fetchPrice(request: { assetId: string; side: OrderSide }): Promise<string>;
    placeMarketOrder(request: MarketOrderRequestParam): Promise<OrderResponse>;
    fetchTradingApprovalsState?(): Promise<{ isFullyApproved: boolean; missing: unknown }>;
    setupTradingApprovals?(): Promise<void>;
    redeemPositions?(request: { conditionId: string }): Promise<{
        transactionHash: string | null;
        transactionId: string | null;
        wait(): Promise<{ transactionHash: string; transactionId: string | null }>;
    }>;
}

export interface CreatePolymarketClientParams {
    privateKeyValue: string;
    funderAddress?: string;
    signatureType?: number;
    rpcUrl?: string;
    relayerApiKey?: string;
    relayerApiKeyAddress?: string;
    builderApiKey?: string;
    builderSecret?: string;
    builderPassphrase?: string;
}

export function resolveRelayerAuth(
    params: CreatePolymarketClientParams,
    signerAddress: string
): ApiKeyAuthorization | undefined {
    const relKey =
        params.relayerApiKey?.trim() || Deno.env.get("POLYMARKET_RELAYER_API_KEY")?.trim();
    if (relKey) {
        const relAddress =
            params.relayerApiKeyAddress?.trim() ||
            Deno.env.get("POLYMARKET_RELAYER_API_KEY_ADDRESS")?.trim() ||
            signerAddress;
        return relayerApiKey({ key: relKey, address: relAddress });
    }

    const bKey =
        params.builderApiKey?.trim() ||
        Deno.env.get("POLYMARKET_BUILDER_API_KEY")?.trim() ||
        Deno.env.get("POLY_BUILDER_API_KEY")?.trim();
    const bSecret =
        params.builderSecret?.trim() ||
        Deno.env.get("POLYMARKET_BUILDER_SECRET")?.trim() ||
        Deno.env.get("POLY_BUILDER_SECRET")?.trim();
    const bPassphrase =
        params.builderPassphrase?.trim() ||
        Deno.env.get("POLYMARKET_BUILDER_PASSPHRASE")?.trim() ||
        Deno.env.get("POLY_BUILDER_PASSPHRASE")?.trim();

    if (bKey && bSecret && bPassphrase) {
        return builderApiKey({ key: bKey, secret: bSecret, passphrase: bPassphrase });
    }

    return undefined;
}

export async function createPolymarketSecureClient(
    params: CreatePolymarketClientParams
): Promise<SecureClient> {
    const rawKey = params.privateKeyValue?.trim() ?? "";
    if (!rawKey || rawKey.startsWith("your_")) {
        throw new Error(
            "Clé privée Polymarket invalide ou non configurée dans .env (POLYMARKET_PRIVATE_KEY)"
        );
    }

    const DEFAULT_RELIABLE_POLYGON_RPC = "https://polygon-bor-rpc.publicnode.com";
    const configuredRpc = params.rpcUrl?.trim();
    const effectiveRpcUrl =
        !configuredRpc || configuredRpc === "https://polygon-rpc.com"
            ? DEFAULT_RELIABLE_POLYGON_RPC
            : configuredRpc;

    const formattedKey = (rawKey.startsWith("0x") ? rawKey : `0x${rawKey}`) as `0x${string}`;
    const signer = privateKey(formattedKey, {
        chain: polygonChain,
        transport: http(effectiveRpcUrl),
    });

    const signerAddress = await signer.getAddress();
    const rawFunder = params.funderAddress?.trim();
    const validFunder =
        rawFunder && !rawFunder.startsWith("your_") && /^0x[a-fA-F0-9]{40}$/.test(rawFunder)
            ? rawFunder
            : undefined;

    const signatureType = params.signatureType ?? 1;
    let walletOption: { wallet?: string } = {};

    if (validFunder) {
        const matchesSigner = validFunder.toLowerCase() === signerAddress.toLowerCase();
        if (matchesSigner && signatureType !== 0) {
            console.warn(
                `[PolymarketSDK] ATTENTION: POLYMARKET_FUNDER_ADDRESS (${validFunder}) est identique à l'EOA Signer avec signatureType=${signatureType}. Utilisation du Deposit Wallet déterministe à la place.`
            );
        } else {
            walletOption = { wallet: validFunder };
        }
    }

    const environment = forkEnvironmentConfig(
        {
            name: "polygon-production",
            rpc: effectiveRpcUrl,
        },
        production
    );

    const apiKey = resolveRelayerAuth(params, signerAddress);

    return await createSecureClient({
        environment,
        signer,
        ...(apiKey ? { apiKey } : {}),
        ...walletOption,
    });
}
