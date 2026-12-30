import type { DetectedTrade, ExecutedTrade, OpenPosition } from "@lotso-trading/shared";
import {
    AssetType,
    OrderPostStatus,
    type OrderResponse,
    OrderSide,
    OrderType,
    type SecureClient,
} from "@polymarket/client";
import { fetchBalanceAllowance } from "@polymarket/client/actions";
import { fetchJson } from "../../common/http-client.ts";
import { type MarketOptionFields, pickMarketOptionFields } from "../../common/market-options.ts";
import {
    ceilPriceToTick,
    floorPriceToTick,
    type OrderBookSnapshot,
    parseOrderBookSnapshot,
    roundPriceToTick,
} from "../../common/orderbook-slippage.ts";
import type {
    BuyExecutionResult,
    ExecutionOptions,
    IExecutorPort,
    MakerOrderStatusResult,
} from "../../domain/ports/executor.port.ts";
import {
    type BalanceAllowanceFetcher,
    type BalanceAllowanceResult,
    createPolymarketSecureClient,
    type PolymarketClientOverrides,
    type SecureClientLike,
} from "./polymarket-client.factory.ts";
import { PolymarketRedeemerAdapter } from "./polymarket-redeemer.adapter.ts";

export interface PolymarketClobAdapterDependencies extends PolymarketClientOverrides {
    clientFactory?: () => Promise<SecureClientLike>;
    balanceFetcher?: BalanceAllowanceFetcher;
    redeemer?: PolymarketRedeemerAdapter;
}

function parsePositiveNumber(value: string | number | undefined): number {
    if (value === undefined) return 0;
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? n : 0;
}

function roundUsdcCents(value: number): number {
    return Math.round(value * 100) / 100;
}

function toBigIntAllowance(value: bigint | string): bigint {
    try {
        return typeof value === "bigint" ? value : BigInt(value);
    } catch {
        return 0n;
    }
}

export class PolymarketClobAdapter implements IExecutorPort {
    private clientPromise: Promise<SecureClientLike> | null = null;
    private readonly redeemer: PolymarketRedeemerAdapter;
    private cachedCollateralBalance: { value: number; fetchedAt: number } | null = null;
    private collateralBalanceInFlight: Promise<number> | null = null;
    private readonly balanceCacheTtlMs = 5_000;
    private readonly conditionalAssetTypeByToken = new Map<string, AssetType>();
    private static readonly MAX_CONDITIONAL_ASSET_TYPE_CACHE = 2_000;

    constructor(
        private readonly host: string,
        private readonly privateKeyValue: string,
        private readonly signatureType = 1,
        private readonly funderAddress?: string,
        private readonly relayerUrl = "https://relayer-v2.polymarket.com",
        private readonly rpcUrl = "https://polygon-bor-rpc.publicnode.com",
        private readonly deps?: PolymarketClobAdapterDependencies
    ) {
        this.redeemer =
            this.deps?.redeemer ??
            new PolymarketRedeemerAdapter(
                this.privateKeyValue,
                this.funderAddress,
                this.signatureType,
                this.rpcUrl,
                this.relayerUrl,
                false,
                () => this.getClient(),
                this.buildClientOverrides()
            );
    }

    private buildClientOverrides(): PolymarketClientOverrides {
        return {
            clobApiUrl: this.deps?.clobApiUrl ?? this.host,
            relayerUrl: this.deps?.relayerUrl ?? this.relayerUrl,
            dataApiUrl: this.deps?.dataApiUrl,
            relayerApiKey: this.deps?.relayerApiKey,
            relayerApiKeyAddress: this.deps?.relayerApiKeyAddress,
            builderApiKey: this.deps?.builderApiKey,
            builderSecret: this.deps?.builderSecret,
            builderPassphrase: this.deps?.builderPassphrase,
            ctfExchangeAddress: this.deps?.ctfExchangeAddress,
            negRiskExchangeAddress: this.deps?.negRiskExchangeAddress,
        };
    }

    private getClient(): Promise<SecureClientLike> {
        if (!this.clientPromise) {
            const loader: Promise<SecureClientLike> = this.deps?.clientFactory
                ? this.deps.clientFactory()
                : createPolymarketSecureClient({
                      privateKeyValue: this.privateKeyValue,
                      funderAddress: this.funderAddress,
                      signatureType: this.signatureType,
                      rpcUrl: this.rpcUrl,
                      ...this.buildClientOverrides(),
                  });

            const pending = loader.catch((err: unknown) => {
                this.clientPromise = null;
                throw err;
            });
            this.clientPromise = pending;
            return pending;
        }
        return this.clientPromise;
    }

    private async fetchBalance(
        client: SecureClientLike,
        request: { assetType: AssetType; assetId?: string }
    ): Promise<BalanceAllowanceResult> {
        if (this.deps?.balanceFetcher) {
            return await this.deps.balanceFetcher(client, request);
        }
        return await fetchBalanceAllowance(client as SecureClient, request);
    }

    resolveTokenId(tradeOrPosition: { assetAddress?: string; conditionId: string }): string {
        // Si assetAddress est défini et correspond à un token ID ERC1155 / position ID V2
        if (
            tradeOrPosition.assetAddress &&
            tradeOrPosition.assetAddress.length > 20 &&
            !/^0x[a-fA-F0-9]{40}$/i.test(tradeOrPosition.assetAddress)
        ) {
            return tradeOrPosition.assetAddress;
        }
        return tradeOrPosition.conditionId;
    }

    invalidateBalanceCache(): void {
        this.cachedCollateralBalance = null;
    }

    async ensureApprovals(): Promise<void> {
        this.invalidateBalanceCache();
        await this.redeemer.ensureTradingApprovals();
    }

    async getAvailableBalanceUsdc(forceRefresh = false): Promise<number> {
        const now = Date.now();
        if (
            !forceRefresh &&
            this.cachedCollateralBalance &&
            now - this.cachedCollateralBalance.fetchedAt < this.balanceCacheTtlMs
        ) {
            return this.cachedCollateralBalance.value;
        }

        if (this.collateralBalanceInFlight) {
            return await this.collateralBalanceInFlight;
        }

        const pending = (async (): Promise<number> => {
            try {
                const client = await this.getClient();
                const bal = await this.fetchBalance(client, {
                    assetType: AssetType.COLLATERAL,
                });
                const rawBalance = Number(bal.balance);
                const balanceUsdc = Number.isFinite(rawBalance) ? rawBalance / 1e6 : 0;

                const hasAllowance = Object.values(bal.allowances ?? {}).some(
                    (val) => toBigIntAllowance(val) > 0n
                );

                if (!hasAllowance && balanceUsdc > 0) {
                    console.warn(
                        `[ClobAdapter] ATTENTION : Solde Cash disponible ${balanceUsdc.toFixed(2)} pUSD mais ALLOWANCE CLOB V2 = 0 ! Exécutez setupTradingApprovals() (--approve) avant d'envoyer des ordres réels.`
                    );
                }

                const rounded = roundUsdcCents(balanceUsdc);
                this.cachedCollateralBalance = { value: rounded, fetchedAt: Date.now() };
                return rounded;
            } catch (err: unknown) {
                console.warn("[ClobAdapter] Impossible de lire le solde CLOB:", err);
                return this.cachedCollateralBalance?.value ?? 0;
            } finally {
                this.collateralBalanceInFlight = null;
            }
        })();

        this.collateralBalanceInFlight = pending;
        return await pending;
    }

    async getCurrentBestPrice(conditionId: string, side: "BUY" | "SELL"): Promise<number | null> {
        try {
            const client = await this.getClient();
            const tokenId = this.resolveTokenId({ conditionId });
            const priceStr = await client.fetchPrice({
                assetId: tokenId,
                side: side === "BUY" ? OrderSide.BUY : OrderSide.SELL,
            });
            const price = Number(priceStr);
            if (Number.isFinite(price) && price > 0) {
                return price;
            }
        } catch (_err: unknown) {
            // Ignoré lorsque le carnet est vide ou indisponible
        }
        return null;
    }

    async getOrderBookSnapshot(conditionId: string): Promise<OrderBookSnapshot | null> {
        const tokenId = this.resolveTokenId({ conditionId });
        // Appel REST direct en priorité pour réutiliser le pool keep-alive Deno.HttpClient
        try {
            const raw = await fetchJson<unknown>(`${this.host.replace(/\/+$/, "")}/book`, {
                params: { token_id: tokenId },
                timeoutMs: 3000,
            });
            const parsed = parseOrderBookSnapshot(raw, tokenId);
            if (parsed) return parsed;
        } catch (_err: unknown) {
            // Fallback sur client.fetchOrderBook() du SDK
        }
        try {
            const client = await this.getClient();
            if (typeof client.fetchOrderBook === "function") {
                const rawBook = await client.fetchOrderBook({ assetId: tokenId });
                return parseOrderBookSnapshot(rawBook, tokenId);
            }
        } catch (_err: unknown) {
            // Ignoré lorsque le carnet est vide ou indisponible
        }
        return null;
    }

    private rememberConditionalAssetType(tokenId: string, assetType: AssetType): void {
        if (
            !this.conditionalAssetTypeByToken.has(tokenId) &&
            this.conditionalAssetTypeByToken.size >=
                PolymarketClobAdapter.MAX_CONDITIONAL_ASSET_TYPE_CACHE
        ) {
            const oldest = this.conditionalAssetTypeByToken.keys().next().value;
            if (oldest !== undefined) {
                this.conditionalAssetTypeByToken.delete(oldest);
            }
        }
        this.conditionalAssetTypeByToken.set(tokenId, assetType);
    }

    private async fetchConditionalSharesForType(
        client: SecureClientLike,
        tokenId: string,
        assetType: AssetType
    ): Promise<number | null> {
        try {
            const res = await this.fetchBalance(client, {
                assetType,
                assetId: tokenId,
            });
            const raw = Number(res.balance);
            if (Number.isFinite(raw) && raw > 0) {
                return raw / 1e6;
            }
        } catch (_err: unknown) {
            // Type d'actif non supporté ou erreur transitoire
        }
        return null;
    }

    private async resolveAvailableConditionalShares(
        client: SecureClientLike,
        tokenId: string
    ): Promise<number | null> {
        const cachedType = this.conditionalAssetTypeByToken.get(tokenId);
        if (cachedType !== undefined) {
            const cachedShares = await this.fetchConditionalSharesForType(
                client,
                tokenId,
                cachedType
            );
            if (cachedShares !== null) {
                return cachedShares;
            }
            const fallbackType =
                cachedType === AssetType.CONDITIONAL_V2
                    ? AssetType.CONDITIONAL
                    : AssetType.CONDITIONAL_V2;
            const fallbackShares = await this.fetchConditionalSharesForType(
                client,
                tokenId,
                fallbackType
            );
            if (fallbackShares !== null) {
                this.rememberConditionalAssetType(tokenId, fallbackType);
                return fallbackShares;
            }
            return null;
        }

        const [v2Shares, v1Shares] = await Promise.all([
            this.fetchConditionalSharesForType(client, tokenId, AssetType.CONDITIONAL_V2),
            this.fetchConditionalSharesForType(client, tokenId, AssetType.CONDITIONAL),
        ]);
        if (v2Shares !== null) {
            this.rememberConditionalAssetType(tokenId, AssetType.CONDITIONAL_V2);
            return v2Shares;
        }
        if (v1Shares !== null) {
            this.rememberConditionalAssetType(tokenId, AssetType.CONDITIONAL);
            return v1Shares;
        }
        return null;
    }

    private classifyFailedOrderResponse(
        code: string | undefined,
        message: string | undefined
    ): Error {
        const normalizedCode = String(code ?? "").toLowerCase();
        const normalizedMsg = String(message ?? "").toLowerCase();
        const detail = `[${code ?? "unknown"}]: ${message ?? ""}`;

        if (
            normalizedCode === "unmatched" ||
            normalizedMsg.includes("no match") ||
            normalizedMsg.includes("fok") ||
            normalizedMsg.includes("fak") ||
            normalizedMsg.includes("not filled") ||
            normalizedMsg.includes("liquidity")
        ) {
            return new Error(`CLOB_REJECTION (FAK_NOT_FILLED ${detail})`);
        }
        if (
            normalizedMsg.includes("not enough balance") ||
            normalizedMsg.includes("insufficient") ||
            normalizedMsg.includes("allowance")
        ) {
            return new Error(`CLOB_REJECTION (INSUFFICIENT_BALANCE ${detail})`);
        }
        return new Error(`CLOB_EXECUTION_ERROR (${detail})`);
    }

    async executeBuy(
        trade: DetectedTrade,
        sizeUsdc: number,
        options?: ExecutionOptions
    ): Promise<BuyExecutionResult> {
        if (!Number.isFinite(sizeUsdc) || sizeUsdc <= 0) {
            throw new Error(`CLOB_REJECTION (Montant d'achat invalide: ${sizeUsdc} USDC)`);
        }

        const client = await this.getClient();
        const tokenId = this.resolveTokenId(trade);
        const spendUsdc = roundUsdcCents(sizeUsdc);
        const tickSize = options?.tickSize ?? options?.orderBookSnapshot?.tickSize ?? 0.01;

        if (options?.orderType === "GTC") {
            if (typeof client.placeLimitOrder !== "function") {
                throw new Error(
                    "CLOB_EXECUTION_ERROR (placeLimitOrder non disponible sur ce client Polymarket)"
                );
            }
            const postOnly = options.makerPostOnly ?? true;
            const offsetTicks = options.makerPriceOffsetTicks ?? 0;
            const basePrice = postOnly
                ? (options.orderBookSnapshot?.bestBid ??
                  options.orderBookSnapshot?.bids[0]?.price ??
                  trade.price)
                : trade.price;
            const limitPrice = roundPriceToTick(basePrice + offsetTicks * tickSize, tickSize);
            const requestedShares =
                limitPrice > 0 ? Math.floor((spendUsdc / limitPrice) * 100) / 100 : 0;
            if (requestedShares <= 0) {
                throw new Error(
                    `CLOB_REJECTION (Nombre de parts nul pour GTC: amount=${spendUsdc}, price=${limitPrice})`
                );
            }

            let response: OrderResponse;
            try {
                response = await client.placeLimitOrder({
                    assetId: tokenId,
                    side: OrderSide.BUY,
                    price: limitPrice,
                    size: requestedShares,
                    postOnly,
                });
            } catch (err: unknown) {
                const msg = err instanceof Error ? err.message : String(err);
                throw msg.startsWith("CLOB_") ? err : new Error(`CLOB_EXECUTION_ERROR (${msg})`);
            }
            this.invalidateBalanceCache();

            if (!response.ok) {
                throw this.classifyFailedOrderResponse(response.code, response.message);
            }

            const actualCost = parsePositiveNumber(response.makingAmount);
            const actualShares = parsePositiveNumber(response.takingAmount);
            const targetPrice = Math.min(1, Math.max(0, trade.price));

            if (response.status === OrderPostStatus.MATCHED && actualCost > 0 && actualShares > 0) {
                const executedPrice = Math.min(
                    1,
                    Math.max(0, Number((actualCost / actualShares).toFixed(6)))
                );
                const slippagePercent =
                    targetPrice > 0 ? ((executedPrice - targetPrice) / targetPrice) * 100 : 0;
                const txHash = response.transactionsHashes?.find((h) => h.length > 0);
                return {
                    id: `clob_buy_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`,
                    detectedTradeId: trade.id,
                    targetAddress: trade.targetAddress,
                    conditionId: trade.conditionId,
                    assetAddress: trade.assetAddress,
                    marketSlug: trade.marketSlug,
                    eventSlug: trade.eventSlug,
                    marketQuestion: trade.marketQuestion,
                    outcomeLabel: trade.outcomeLabel,
                    ...pickMarketOptionFields(trade as Partial<MarketOptionFields>),
                    endDate: trade.endDate,
                    side: "BUY",
                    targetPrice,
                    executedPrice,
                    slippagePercent,
                    shares: actualShares,
                    costUsdc: roundUsdcCents(actualCost),
                    whaleShares: trade.sizeShares,
                    whaleSizeUsdc: trade.sizeUsdc,
                    orderId: String(response.orderId),
                    ...(txHash ? { transactionHash: txHash } : {}),
                    orderExecutionType: "GTC",
                    status: "FILLED",
                    isDryRun: false,
                    executedAt: Date.now(),
                };
            }

            const now = Date.now();
            const orderId = String(response.orderId);
            const reservedUsdc = roundUsdcCents(requestedShares * limitPrice);
            return {
                id: `clob_gtc_${now}_${Math.random().toString(36).substring(2, 7)}`,
                detectedTradeId: trade.id,
                targetAddress: trade.targetAddress,
                conditionId: trade.conditionId,
                assetAddress: trade.assetAddress,
                marketSlug: trade.marketSlug,
                eventSlug: trade.eventSlug,
                marketQuestion: trade.marketQuestion,
                outcomeLabel: trade.outcomeLabel,
                ...pickMarketOptionFields(trade as Partial<MarketOptionFields>),
                endDate: trade.endDate,
                side: "BUY",
                targetPrice,
                executedPrice: limitPrice,
                slippagePercent:
                    targetPrice > 0 ? ((limitPrice - targetPrice) / targetPrice) * 100 : 0,
                shares: requestedShares,
                costUsdc: reservedUsdc,
                whaleShares: trade.sizeShares,
                whaleSizeUsdc: trade.sizeUsdc,
                orderId,
                orderExecutionType: "GTC",
                status: "EXECUTING",
                isDryRun: false,
                executedAt: now,
                pendingMakerOrder: {
                    orderId,
                    tokenId,
                    side: "BUY",
                    limitPrice,
                    requestedShares,
                    reservedUsdc,
                    targetAddress: trade.targetAddress,
                    trade,
                    isDryRun: false,
                    makerPostOnly: postOnly,
                    createdAt: now,
                    timeoutSeconds: Math.max(0, options.makerRestTimeoutSeconds ?? 30),
                },
            };
        }

        const orderType = options?.orderType === "FOK" ? OrderType.FOK : OrderType.FAK;

        const referencePrice =
            options?.targetPrice && options.targetPrice > 0 ? options.targetPrice : trade.price;
        let maxPrice: number | undefined;
        if (
            options?.maxSlippagePercent !== undefined &&
            Number.isFinite(options.maxSlippagePercent) &&
            options.maxSlippagePercent >= 0 &&
            referencePrice > 0
        ) {
            maxPrice = floorPriceToTick(
                referencePrice * (1 + options.maxSlippagePercent / 100),
                options?.tickSize ?? options?.orderBookSnapshot?.tickSize
            );
        }

        console.log(
            `[ClobAdapter] Soumission ordre ACHAT ${orderType} : assetId=${tokenId.slice(0, 16)}... amount=${spendUsdc} pUSD maxPrice=${maxPrice ?? "none"} (wallet=${client.account.wallet})`
        );

        let response: OrderResponse;
        try {
            response = await client.placeMarketOrder({
                assetId: tokenId,
                side: OrderSide.BUY,
                amount: spendUsdc,
                maxSpend: spendUsdc,
                ...(maxPrice !== undefined ? { maxPrice } : {}),
                orderType,
            });
        } catch (err: unknown) {
            const msg = err instanceof Error ? err.message : String(err);
            throw msg.startsWith("CLOB_") ? err : new Error(`CLOB_EXECUTION_ERROR (${msg})`);
        }
        this.invalidateBalanceCache();

        if (!response.ok) {
            throw this.classifyFailedOrderResponse(response.code, response.message);
        }

        const actualCost = parsePositiveNumber(response.makingAmount);
        const actualShares = parsePositiveNumber(response.takingAmount);

        if (response.status !== OrderPostStatus.MATCHED || actualCost <= 0 || actualShares <= 0) {
            throw new Error(
                `CLOB_REJECTION (FAK_NOT_FILLED: Ordre ${orderType} non exécuté, status=${response.status}, liquidité insuffisante sous le slippage max)`
            );
        }

        const executedPrice = Math.min(
            1,
            Math.max(0, Number((actualCost / actualShares).toFixed(6)))
        );
        const targetPrice = Math.min(1, Math.max(0, trade.price));
        const slippagePercent =
            targetPrice > 0 ? ((executedPrice - targetPrice) / targetPrice) * 100 : 0;
        const txHash = response.transactionsHashes?.find((h) => h.length > 0);

        return {
            id: `clob_buy_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`,
            detectedTradeId: trade.id,
            targetAddress: trade.targetAddress,
            conditionId: trade.conditionId,
            assetAddress: trade.assetAddress,
            marketSlug: trade.marketSlug,
            eventSlug: trade.eventSlug,
            marketQuestion: trade.marketQuestion,
            outcomeLabel: trade.outcomeLabel,
            ...pickMarketOptionFields(trade as Partial<MarketOptionFields>),
            endDate: trade.endDate,
            side: "BUY",
            targetPrice,
            executedPrice,
            slippagePercent,
            shares: actualShares,
            costUsdc: roundUsdcCents(actualCost),
            whaleShares: trade.sizeShares,
            whaleSizeUsdc: trade.sizeUsdc,
            orderId: String(response.orderId),
            ...(txHash ? { transactionHash: txHash } : {}),
            orderExecutionType: orderType === OrderType.FOK ? "FOK" : "FAK",
            status: "FILLED",
            isDryRun: false,
            executedAt: Date.now(),
        };
    }

    async getMakerOrderStatus(orderId: string): Promise<MakerOrderStatusResult> {
        const client = await this.getClient();
        if (typeof client.fetchOrder !== "function") {
            return {
                orderId,
                status: "UNKNOWN",
                filledShares: 0,
                limitPrice: 0,
                filledUsdc: 0,
            };
        }
        const order = await client.fetchOrder({ orderId });
        if (!order) {
            return {
                orderId,
                status: "CANCELED",
                filledShares: 0,
                limitPrice: 0,
                filledUsdc: 0,
            };
        }
        const limitPrice = Number(order.price || 0);
        const filledShares = parsePositiveNumber(order.sizeMatched);
        return {
            orderId: String(order.id ?? orderId),
            status: String(order.status ?? "LIVE"),
            filledShares,
            limitPrice,
            filledUsdc: roundUsdcCents(filledShares * limitPrice),
        };
    }

    async cancelMakerOrder(orderId: string): Promise<void> {
        const client = await this.getClient();
        if (typeof client.cancelOrder === "function") {
            await client.cancelOrder({ orderId });
        }
        this.invalidateBalanceCache();
    }

    async executeSell(
        position: OpenPosition,
        sharesToSell: number,
        marketPrice: number,
        targetAddress: string,
        options?: ExecutionOptions
    ): Promise<ExecutedTrade> {
        if (!Number.isFinite(sharesToSell) || sharesToSell <= 0) {
            throw new Error(`CLOB_REJECTION (Quantité de parts invalide: ${sharesToSell})`);
        }

        const client = await this.getClient();
        const tokenId = this.resolveTokenId(position);
        const orderType = options?.orderType === "FOK" ? OrderType.FOK : OrderType.FAK;

        const onChainShares = await this.resolveAvailableConditionalShares(client, tokenId);
        const clampedShares =
            onChainShares !== null && onChainShares > 0
                ? Math.min(sharesToSell, Math.floor(onChainShares * 10000) / 10000)
                : sharesToSell;
        const safeShares = Math.floor(clampedShares * 10000) / 10000;

        if (safeShares <= 0) {
            throw new Error(
                `CLOB_REJECTION (Solde de parts nul ou insuffisant pour vendre ${tokenId.slice(0, 16)}...)`
            );
        }

        const recordedTargetPrice =
            options?.targetPrice && options.targetPrice > 0 ? options.targetPrice : marketPrice;
        const floorReferencePrice =
            options?.minPriceReference && options.minPriceReference > 0
                ? options.minPriceReference
                : recordedTargetPrice;
        let minPrice: number | undefined;
        if (
            options?.maxSlippagePercent !== undefined &&
            Number.isFinite(options.maxSlippagePercent) &&
            options.maxSlippagePercent >= 0 &&
            floorReferencePrice > 0
        ) {
            minPrice = ceilPriceToTick(
                floorReferencePrice * (1 - options.maxSlippagePercent / 100),
                options?.tickSize ?? options?.orderBookSnapshot?.tickSize
            );
        }

        console.log(
            `[ClobAdapter] Soumission ordre VENTE ${orderType} : assetId=${tokenId.slice(0, 16)}... shares=${safeShares} minPrice=${minPrice ?? "none"} (wallet=${client.account.wallet})`
        );

        const response = await client.placeMarketOrder({
            assetId: tokenId,
            side: OrderSide.SELL,
            shares: safeShares,
            ...(minPrice !== undefined ? { minPrice } : {}),
            orderType,
        });
        this.invalidateBalanceCache();

        if (!response.ok) {
            throw new Error(
                `CLOB_REJECTION (Vente refusée par Polymarket [${response.code}]): ${response.message}`
            );
        }

        const actualShares = parsePositiveNumber(response.makingAmount);
        const actualProceeds = parsePositiveNumber(response.takingAmount);

        if (
            response.status !== OrderPostStatus.MATCHED ||
            actualShares <= 0 ||
            actualProceeds <= 0
        ) {
            throw new Error(
                `CLOB_REJECTION (Ordre VENTE ${orderType} non exécuté: status=${response.status}, liquidité insuffisante sous le minPrice)`
            );
        }

        const executedPrice = Math.min(
            1,
            Math.max(0, Number((actualProceeds / actualShares).toFixed(6)))
        );
        const targetPrice = Math.min(1, Math.max(0, recordedTargetPrice));
        const slippagePercent =
            targetPrice > 0 ? ((targetPrice - executedPrice) / targetPrice) * 100 : 0;
        const txHash = response.transactionsHashes?.find((h) => h.length > 0);

        return {
            id: `clob_sell_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`,
            detectedTradeId: `exit_${position.conditionId}_${Date.now()}`,
            targetAddress,
            conditionId: position.conditionId,
            assetAddress: position.assetAddress,
            marketSlug: position.marketSlug,
            eventSlug: position.eventSlug,
            marketQuestion: position.marketQuestion,
            outcomeLabel: position.outcomeLabel,
            ...pickMarketOptionFields(position as Partial<MarketOptionFields>),
            side: "SELL",
            targetPrice,
            executedPrice,
            slippagePercent,
            shares: actualShares,
            costUsdc: roundUsdcCents(actualProceeds),
            orderId: String(response.orderId),
            ...(txHash ? { transactionHash: txHash } : {}),
            ...(options?.exitReason ? { exitReason: options.exitReason } : {}),
            orderExecutionType: orderType === OrderType.FOK ? "FOK" : "FAK",
            status: "FILLED",
            isDryRun: false,
            executedAt: Date.now(),
        };
    }

    async redeemWinningPosition(conditionId: string): Promise<string> {
        const txHash = await this.redeemer.redeemWinningPosition(conditionId);
        this.invalidateBalanceCache();
        return txHash;
    }
}
