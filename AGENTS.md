# AGENTS.md

## Project

Tokio's online API: a Cloudflare Worker at `api.tokio.ialfaro.com`, with dev at `api-dev.ialfaro.dev`. Tokio, the desktop app at `../tokio`, calls it. Its first routes are the Roblox relay: they carry Tokio's game actions to Tokio's Roblox games (`../tokio-roblox`) through Roblox's Open Cloud, and bring their heartbeats back. Repository `tokio-app/api`, MIT.

`API.md` is the contract with Tokio, and `../tokio-roblox/PROTOCOL.md` is the one with the games. Change them only together with the other repos.

## Rules

- Never log or store a message, a heartbeat, a name or a token. Logs keep the route, the status, the time taken and Roblox's status.
- A token reaches only the Roblox user it's paired to.
- Secrets (the Roblox key) are Worker secrets, never in the repo.
- Every runtime line is ours: no runtime dependencies.
- Commits follow Conventional Commits (`feat:`, `fix:`), with no co-author or "Generated with" lines.

## Commands

```sh
yarn test          # vitest in workerd (@cloudflare/vitest-plugin), local D1, fake Open Cloud
yarn typecheck     # tsc --noEmit
yarn format        # prettier --write . (format:check in CI)
yarn deploy:dev    # only when the user asks; never deploy production yourself
```

## Layout

- `src/index.ts`: host check, routes, auth, rate limits, the log line.
- `src/roblox.ts`: Open Cloud calls and how their failures map to `429`/`502`.
- `migrations/`: D1 schema (`pairings`, `pair_tries`). Add a file; never edit an applied one.
- `wrangler.jsonc`: `env.production` and `env.dev`, each with its own vars and bindings. The accounts, DNS and one-time setup are in `SETUP.private.md`, git-ignored and only on the maintainer's machine: keep infrastructure details out of the public docs (the user's call).
- `test/`: `fake-roblox.ts` stubs the global `fetch` (Open Cloud and pass-through); tests call `worker.fetch` with stub rate limiters.

## Gotchas

- Production's route catches every host of its zone: anything not for `env.HOST` must go out untouched with `fetch(request)`.
- Workers rate-limit bindings take only 10 s or 60 s periods and are per location, so the hourly pairing limit is counted in D1.
- The places cache lives in isolate memory, so tests move `Date.now` an hour per test.
