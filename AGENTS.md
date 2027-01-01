# AGENTS.md

## Project

Tokio's online API: a Cloudflare Worker at `api.tokio.ialfaro.com`, with dev at `api-dev.ialfaro.dev`. Tokio, the desktop app at `../tokio`, calls it. The website (`../tokio-web`) sends its report page's reports to `POST /v1/reports`, which opens them as GitHub issues. The other routes are the Roblox relay: they carry Tokio's game actions to Tokio's Roblox games (`../tokio-roblox`) through Roblox's Open Cloud, and bring their heartbeats back. Repository `tokio-app/api`, MIT.

`API.md` is the contract with Tokio, and the website, and `../tokio-roblox/PROTOCOL.md` is the one with the games. Change them only together with the other repos.

## Rules

- Never log or store a message, a heartbeat, a name, a report or a token. `API.md`'s Privacy section says what logs keep.
- A token reaches only the Roblox user it's paired to.
- Anyone can write a report and our GitHub App posts it: what they typed goes through `literal` (`src/reports.ts`), so it can't mention people or hide a link.
- The GitHub App only ever gets Issues: write. An App's permissions hold for every repository it's on, so with Contents its key could push a release of Tokio. Images and videos are saved with `FILES_TOKEN`, which reaches their repository alone.
- Secrets (the Roblox key, the GitHub App's key, the files' token, Turnstile's secret) are Worker secrets, never in the repo.
- Every runtime line is ours: no runtime dependencies.
- Commits follow Conventional Commits (`feat:`, `fix:`), with no co-author or "Generated with" lines.

## Commands

In `README.md`. Deploy to dev only when the user asks. Production is deployed only with the `deploy-api` skill (`../tokio/.claude/skills/deploy-api/SKILL.md`), which only the user runs (the user's call).

## Layout

- `src/index.ts`: host check, routes, auth, rate limits, the log line.
- `src/roblox.ts`: Open Cloud calls and how their failures map to `429`/`502`.
- `src/reports.ts`: a report's checks, its issue, and the calls to Turnstile and GitHub.
- `src/body.ts`: a report's body, read as it comes, so a video only passes through.
- `migrations/`: D1 schema (`pairings`, `pair_tries`). Add a file; never edit an applied one.
- `wrangler.jsonc`: `env.production` and `env.dev`, each with its own vars and bindings. The accounts, DNS and one-time setup are in `SETUP.private.md`, git-ignored and only on the maintainer's machine: keep infrastructure details out of the public docs (the user's call).
- `test/`: `fake-roblox.ts` stubs the global `fetch` (Open Cloud and pass-through); tests call `worker.fetch` with stub rate limiters.

## Gotchas

- Production's route catches every host of its zone: anything not for `env.HOST` must go out untouched with `fetch(request)`.
- Workers rate-limit bindings take only 10 s or 60 s periods and are per location, so the hourly limits, for pairing and for reports, are counted in D1 (`pair_tries`).
- The places cache lives in isolate memory, so tests move `Date.now` an hour per test.
- `resolutions` in `package.json` force `ws` 8.23.4 or later onto `miniflare`, which pins a version with security alerts (the user's call). Drop it once `miniflare` asks for a fixed one.
