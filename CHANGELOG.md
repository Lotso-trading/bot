## [1.5.0](https://github.com/Lotso-trading/bot/compare/v1.4.0...v1.5.0) (2026-12-30)

### ✨ Features

* **tracker:** add support for additional exchange addresses in Polygon RPC ([#9](https://github.com/Lotso-trading/bot/issues/9)) ([bfa2bc7](https://github.com/Lotso-trading/bot/commit/bfa2bc72065c83bc1b99e07320c60ee48d66e7ef))

## [1.4.0](https://github.com/Lotso-trading/bot/compare/v1.3.1...v1.4.0) (2026-12-30)

### ✨ Features

* **bot:** release develop into main (Polygon RPC ABI, exit monitor, CLOB WS & WHALE_SELL slippage) ([#8](https://github.com/Lotso-trading/bot/issues/8)) ([f26c36d](https://github.com/Lotso-trading/bot/commit/f26c36d6de12771053c42fcf597794b2d965597b))

## [1.3.1](https://github.com/Lotso-trading/bot/compare/v1.3.0...v1.3.1) (2026-12-28)

### 🐛 Bug Fixes

* **security:** upgrade Debian OS packages and guard hetzner-infra dispatch ([40d2285](https://github.com/Lotso-trading/bot/commit/40d2285fddaaf862355459016996776a1a813cc8))

## [1.3.0](https://github.com/Lotso-trading/bot/compare/v1.2.0...v1.3.0) (2026-12-20)

### ✨ Features

* **horizon:** implement market resolution horizon checks and caching ([f739293](https://github.com/Lotso-trading/bot/commit/f739293024bbd406c34e58038a1b27d5dbc21886))
* **orderbook:** enhance slippage handling with order book integration ([4527d9b](https://github.com/Lotso-trading/bot/commit/4527d9bbfa9a3a082420a8cb90d90c9795b8136b))
* **slippage:** implement negative slippage guard and evaluation logic ([d8cb1c7](https://github.com/Lotso-trading/bot/commit/d8cb1c76df03d25eb59113c9fc5f79d1a3d59706))
* **sync:** implement SyncWhaleSnapshotsUseCase for whale snapshot synchronization ([fa277d7](https://github.com/Lotso-trading/bot/commit/fa277d7673fca7421082089cd7852a3571a02a03))

### ♻️ Code Refactoring

* **docker:** optimize Deno run command memory settings ([2f1f53b](https://github.com/Lotso-trading/bot/commit/2f1f53b9102e9573dbf9824014948f65e3e0a8e4))

### 📦 Dependencies

* **deps:** update @polymarket/client, viem, and ws dependencies ([6bc2bdd](https://github.com/Lotso-trading/bot/commit/6bc2bdd48e10dcf936d5269e27aef81ef3282641))
* **deps:** update biome schema version to 2.6.11 ([f149e21](https://github.com/Lotso-trading/bot/commit/f149e21b7b410b18e5cab75d5a9773e6abd3e9cd))

## [1.2.0](https://github.com/Lotso-trading/bot/compare/v1.1.0...v1.2.0) (2026-12-11)

### ✨ Features

* **bot:** load Polymarket/RPC/Discord config from API DB with hot-reload and global error logging ([200d136](https://github.com/Lotso-trading/bot/commit/200d136becdfab81aacbcca3d1fc976e813ea1c2))
* **bot:** support per-whale slippage, cooldown, exit strategy, simu mode and notification rules ([bafe04a](https://github.com/Lotso-trading/bot/commit/bafe04a6a874500126bfe3f05a019b19231b3545))
* **bot:** switch to minimal bootstrap env, HMAC signing and structured remote BotLogger ([e0ed541](https://github.com/Lotso-trading/bot/commit/e0ed5411efbcf6d80d670530bfd2188be7ac7d86))
* **dryrun:** implement slippage checks with max limits in DryRunExecutorAdapter ([fec3505](https://github.com/Lotso-trading/bot/commit/fec3505fbeb0e069cd524ea0a731836ff05ba712))

### 🐛 Bug Fixes

* **bot:** address final whole-branch review findings ([05dcca1](https://github.com/Lotso-trading/bot/commit/05dcca1eb71498d5a7f6a9137b364d5c1a16a478))

### ♻️ Code Refactoring

* **release:** update prepareCmd to handle version and build fields ([4d8f178](https://github.com/Lotso-trading/bot/commit/4d8f1789015c35b1a0cbe232c78c1ee7065a3974))

### 📦 Dependencies

* **deps:** update @lotso-trading/shared and @polymarket/client dependencies ([53c9608](https://github.com/Lotso-trading/bot/commit/53c96085b08485be7d0a8825d4f2de65f89461ba))
* **deps:** update @lotso-trading/shared to v1.2.0 ([8ccd352](https://github.com/Lotso-trading/bot/commit/8ccd352267844a96a47a63f44f3c2d92f649c2b1))

## [1.1.0](https://github.com/Lotso-trading/bot/compare/v1.0.1...v1.1.0) (2026-12-06)

### ✨ Features

* **api:** add daily realized PnL and dry run option to heartbeat ([a06e5ae](https://github.com/Lotso-trading/bot/commit/a06e5aeed4a807e01566275f8281fb1bd3060ceb))
* **bot:** add botInternalApiKey to ApiBackendClientAdapter and ApiWebSocketClientAdapter ([0411f29](https://github.com/Lotso-trading/bot/commit/0411f295a19ef9208ebdb98f95b5b84caf68923f))
* **bot:** add version helpers to read bot and shared versions with build info ([e007c81](https://github.com/Lotso-trading/bot/commit/e007c813e2d5b658bc15c540e3c00ff31d5edf5a))
* **bot:** implement SettlePositionsUseCase for position settlement ([04b7abf](https://github.com/Lotso-trading/bot/commit/04b7abf331b9af05d8204ee7ad913df8d65de41f))
* **clob:** implement diagnostic tool for Polymarket CLOB V2/V3 connectivity ([862e328](https://github.com/Lotso-trading/bot/commit/862e328b80bd9c446fdcabb48360597389a2df1d))
* **discord:** add auto redeem webhook URL and fallback handling ([34fba1b](https://github.com/Lotso-trading/bot/commit/34fba1b6797500cd240c89fc35cd23636846b5fa))
* **market-options:** add MarketOptionFields interface and utility functions ([e7fcc0f](https://github.com/Lotso-trading/bot/commit/e7fcc0feacce5436596207e5f2661cf9e1702815))
* **positions:** enhance position settlement with redeemable conditions ([d87c570](https://github.com/Lotso-trading/bot/commit/d87c570edcc29e5b261a83b728bc0a5c6a170f2d))
* **replication:** enhance whale trade signal recording and reconciliation ([1c74e2d](https://github.com/Lotso-trading/bot/commit/1c74e2d9eecf560bba9415b7a5e3f5ea0e9812cc))
* **tracker:** enhance PolymarketApiTrackerAdapter to cache trades by target ([b076b19](https://github.com/Lotso-trading/bot/commit/b076b193a35c7cbd5072291fe42bcc1e686abb62))
* **tracker:** implement concurrent target polling with configurable limits ([5bde563](https://github.com/Lotso-trading/bot/commit/5bde563513ebc8f6b11310ad65d13e136e8ea627))

### ♻️ Code Refactoring

* **deploy:** enhance Docker image pull with token handling ([f6fc2aa](https://github.com/Lotso-trading/bot/commit/f6fc2aafd3a9631e543b469c4ee11ac04a8efe1f))
* **executor:** replace axios with fetchJson for API calls ([ca1e528](https://github.com/Lotso-trading/bot/commit/ca1e528b7490853df8743fe65f541deda40718f4))
* **tracker:** use current timestamp in PolymarketApiTrackerAdapter test ([06b92c8](https://github.com/Lotso-trading/bot/commit/06b92c82b15d9a4daccbc0fee90d81e4c734a255))

### 📦 Dependencies

* **deps:** update @lotso-trading/shared import path to npm package ([591d1e7](https://github.com/Lotso-trading/bot/commit/591d1e7413dd5d5fccf28654ecb225034327f7e5))
* **deps:** update biome schema version to 2.6.10 and axios version to 1.22.0 ([ed2f3a9](https://github.com/Lotso-trading/bot/commit/ed2f3a9ef231d4ca3e53d7ebe7ebe44f7c5bdf7d))
