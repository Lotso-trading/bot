# syntax=docker/dockerfile:1
FROM denoland/deno:2.9.8

ENV DENO_DIR=/deno-dir

RUN apt-get update && apt-get upgrade -y --no-install-recommends && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY deno.json .npmrc ./
COPY src/ ./src/

# Pré-cache des dépendances Deno via BuildKit secret (aucun token persisté dans les layers),
# puis attribution des droits à l'utilisateur non-root `deno` pour l'exécution.
RUN --mount=type=secret,id=github_token \
    sh -ec ' \
        trap "rm -f \"$HOME/.npmrc\"" EXIT; \
        TOKEN="$(tr -d "\r\n" < /run/secrets/github_token 2>/dev/null || true)"; \
        if [ -z "$TOKEN" ]; then \
            echo "ERROR: Secret BuildKit github_token vide. Définissez GITHUB_TOKEN (scope read:packages) dans .env ou votre shell." >&2; \
            exit 1; \
        fi; \
        printf "@lotso-trading:registry=https://npm.pkg.github.com/\n//npm.pkg.github.com/:_authToken=%s\n" "$TOKEN" > "$HOME/.npmrc"; \
        deno cache --min-dep-age=0 src/main.ts src/infrastructure/adapters/polymarket-clob.adapter.ts src/infrastructure/adapters/polygon-rpc-tracker.adapter.ts src/infrastructure/adapters/clob-orderbook-ws.adapter.ts; \
        mkdir -p /home/deno; \
        chown -R deno:deno /app /deno-dir /home/deno \
    '

USER deno

CMD ["deno", "run", "--cached-only", "--v8-flags=--max-old-space-size=256,--max-semi-space-size=16", "--allow-env", "--allow-read=/app,/deno-dir,/tmp", "--allow-net", "--allow-sys=hostname,cpus,networkInterfaces,uid,gid,osRelease,homedir", "src/main.ts"]
