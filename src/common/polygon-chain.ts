import { defineChain } from "viem";

/**
 * Définition minimale de la chaîne Polygon PoS (ID 137).
 * Évite d'importer `viem/chains` qui charge l'index complet des 500+ blockchains EVM (~15–35 MB RSS).
 */
export const polygonChain = defineChain({
    id: 137,
    name: "Polygon",
    blockTime: 2000,
    nativeCurrency: { name: "POL", symbol: "POL", decimals: 18 },
    rpcUrls: {
        default: {
            http: ["https://polygon.drpc.org"],
        },
    },
    blockExplorers: {
        default: {
            name: "PolygonScan",
            url: "https://polygonscan.com",
            apiUrl: "https://api.etherscan.io/v2/api",
        },
    },
    contracts: {
        multicall3: {
            address: "0xca11bde05977b3631167028862be2a173976ca11",
            blockCreated: 25770160,
        },
    },
});
