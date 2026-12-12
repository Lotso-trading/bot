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
