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
export type LimitOrderRequestParam = Parameters<SecureClient["placeLimitOrder"]>[0];

export interface SecureClientLike {
    readonly account: {
        readonly signer: string;
        readonly wallet: string;
        readonly walletType: number;
    };
    fetchPrice(request: { assetId: string; side: OrderSide }): Promise<string>;
    fetchOrderBook?(request: { assetId: string }): Promise<unknown>;
    fetchTickSize?(request: { assetId: string }): Promise<string | number>;
    placeMarketOrder(request: MarketOrderRequestParam): Promise<OrderResponse>;
    placeLimitOrder?(request: LimitOrderRequestParam): Promise<OrderResponse>;
    fetchOrder?(request: { orderId: string }): Promise<{
        id: string;
        status: string;
        price: string | number;
        originalSize?: string | number;
        sizeMatched?: string | number;
    } | null>;
    cancelOrder?(request: { orderId: string }): Promise<unknown>;
    fetchTradingApprovalsState?(): Promise<{ isFullyApproved: boolean; missing: unknown }>;
    setupTradingApprovals?(): Promise<void>;
    redeemPositions?(request: { conditionId: string }): Promise<{
        transactionHash: string | null;
        transactionId: string | null;
        wait(): Promise<{ transactionHash: string; transactionId: string | null }>;
    }>;
}

export interface PolymarketClientOverrides {
    relayerApiKey?: string;
    relayerApiKeyAddress?: string;
    builderApiKey?: string;
    builderSecret?: string;
    builderPassphrase?: string;
    clobApiUrl?: string;
    relayerUrl?: string;
    dataApiUrl?: string;
    ctfExchangeAddress?: string;
    negRiskExchangeAddress?: string;
}

export interface CreatePolymarketClientParams extends PolymarketClientOverrides {
    privateKeyValue: string;
    funderAddress?: string;
    signatureType?: number;
    rpcUrl?: string;
}

export function resolveRelayerAuth(
    params: CreatePolymarketClientParams,
    signerAddress: string
): ApiKeyAuthorization | undefined {
    const relKey = params.relayerApiKey?.trim();
    if (relKey) {
        const relAddress = params.relayerApiKeyAddress?.trim() || signerAddress;
        return relayerApiKey({ key: relKey, address: relAddress });
    }

    const bKey = params.builderApiKey?.trim();
    const bSecret = params.builderSecret?.trim();
    const bPassphrase = params.builderPassphrase?.trim();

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
        throw new Error("Clé privée Polymarket invalide ou non configurée (polymarketPrivateKey)");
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
                `[PolymarketSDK] ATTENTION: polymarketFunderAddress (${validFunder}) est identique à l'EOA Signer avec signatureType=${signatureType}. Utilisation du Deposit Wallet déterministe à la place.`
            );
        } else {
            walletOption = { wallet: validFunder };
        }
    }

    const clobRest = params.clobApiUrl?.trim();
    const relayerRest = params.relayerUrl?.trim();
    const dataRest = params.dataApiUrl?.trim();
    const standardExchange = params.ctfExchangeAddress?.trim();
    const negRiskExchange = params.negRiskExchangeAddress?.trim();
    type ForkContracts = NonNullable<Parameters<typeof forkEnvironmentConfig>[0]["contracts"]>;
    type BrandedEvmAddress = NonNullable<ForkContracts["standardExchange"]>;
    const validExchangeAddr = (addr?: string): BrandedEvmAddress | undefined =>
        addr && /^0x[a-fA-F0-9]{40}$/.test(addr) ? (addr as BrandedEvmAddress) : undefined;

    const ctfAddr = validExchangeAddr(standardExchange);
    const negRiskAddr = validExchangeAddr(negRiskExchange);

    const environment = forkEnvironmentConfig(
        {
            name: "polygon-production",
            rpc: effectiveRpcUrl,
            ...(clobRest ? { clob: { rest: clobRest } } : {}),
            ...(relayerRest ? { relayer: { rest: relayerRest } } : {}),
            ...(dataRest ? { data: { rest: dataRest } } : {}),
            ...(ctfAddr || negRiskAddr
                ? {
                      contracts: {
                          ...(ctfAddr ? { standardExchange: ctfAddr } : {}),
                          ...(negRiskAddr ? { negRiskExchange: negRiskAddr } : {}),
                      },
                  }
                : {}),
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
