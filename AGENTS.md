# AGENTS.md

## Project

Tokio's online API: a Cloudflare Worker at `api.tokio.ialfaro.com`, with dev at `api-dev.ialfaro.me`. Tokio, the desktop app at `../tokio`, calls it. Its first routes are the Roblox relay: they carry Tokio's game actions to Tokio's Roblox games (`../tokio-roblox`) through Roblox's Open Cloud, and bring their heartbeats back. Repository `tokio-app/api`, MIT.

`API.md` is the contract with Tokio, and `../tokio-roblox/PROTOCOL.md` is the one with the games. Change them only together with the other repos.

## Rules

- Never log or store a message, a heartbeat, a name or a token. Logs keep the route, the status, the time taken and Roblox's status.
- A token reaches only the Roblox user it's paired to.
- Secrets (the Roblox key) are Worker secrets, never in the repo.
- Every runtime line is ours: no runtime dependencies.
- Commits follow Conventional Commits (`feat:`, `fix:`), with no co-author or "Generated with" lines.
