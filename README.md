# Tokio API

Tokio's online API, a Cloudflare Worker. Its routes so far are the Roblox relay: Roblox game servers can't reach the streamer's PC, so Tokio sends its game actions here and the Worker publishes them to Roblox's Open Cloud MessagingService, then reads back the MemoryStore items the games write (heartbeats, the games' lists, pairing codes).

- `API.md`: the routes Tokio calls.
- `../tokio-roblox/PROTOCOL.md`: the messages and items the relay carries.

## Commands

```sh
yarn test          # vitest in the Workers runtime, with a local D1 and a fake Open Cloud
yarn typecheck     # tsc
yarn format        # prettier --write . (format:check to only check)
yarn deploy:dev    # wrangler deploy --env dev
yarn deploy        # wrangler deploy --env production
```

Always deploy with `--env`: the top-level config has no bindings.

## One-time setup

### Placeholders in `wrangler.jsonc`

| Placeholder                | What goes there                                        |
| -------------------------- | ------------------------------------------------------ |
| `<CLOUDFLARE_ACCOUNT_ID>`  | the account id (Cloudflare dashboard, Workers & Pages) |
| `<PRODUCTION_D1_ID>`       | the id `wrangler d1 create tokio-api` prints           |
| `<DEV_D1_ID>`              | the id `wrangler d1 create tokio-api-dev` prints       |
| `<PRODUCTION_UNIVERSE_ID>` | the universe id of Tokio's Roblox games                |
| `<DEV_UNIVERSE_ID>`        | the universe id of the dev copy                        |

The rate-limit `namespace_id`s (`1001`, `1002`, `2001`, `2002`) are numbers we pick; they only need to be unique in the account.

### Cloudflare and DNS

1. Make a Cloudflare account and run `npx wrangler login`.
2. Add `ialfaro.me` to Cloudflare. Before switching its nameservers at Namecheap, check every imported DNS record against Namecheap's, email included (MX, SPF/DKIM/DMARC TXT records): a missing one breaks mail. Then switch the nameservers.
3. On `ialfaro.me`, enable **SSL/TLS → Custom Hostnames** (Cloudflare for SaaS).
4. Add the DNS record `api.ialfaro.me AAAA 100::`, proxied, and set it as the **fallback origin**.
5. Add the custom hostname `api.tokio.ialfaro.com`, with certificate validation over **HTTP**.
6. At Namecheap, in `ialfaro.com`'s DNS: `api.tokio CNAME api.ialfaro.me`. Wait until the custom hostname and its certificate show **Active**.
7. Add `api-dev.ialfaro.me AAAA 100::`, proxied, for dev.

Production's route is `*/*` on `ialfaro.me`, so it sees every proxied host of the zone: the Worker answers only `HOST` and passes every other request to its origin untouched. Dev's route `api-dev.ialfaro.me/*` is more specific, so it wins over `*/*`.

### D1

```sh
npx wrangler d1 create tokio-api        # copy its id into env.production
npx wrangler d1 create tokio-api-dev    # copy its id into env.dev
npx wrangler d1 migrations apply tokio-api --env production --remote
npx wrangler d1 migrations apply tokio-api-dev --env dev --remote
```

Run the `migrations apply` lines again whenever `migrations/` gets a new file.

### Roblox

1. In the Creator Dashboard, make a key per environment (owned by the community that owns the games): Open Cloud → API Keys.
2. Give each key, on its universe only:
   - `universe-messaging-service:publish`
   - `memory-store.sorted-map:read`
   - `memory-store.sorted-map:write` (to delete used pairing codes)
3. Allow any IP address: Workers don't have fixed ones.
4. Save them as secrets, never in the repo:

```sh
npx wrangler secret put ROBLOX_API_KEY --env production
npx wrangler secret put ROBLOX_API_KEY --env dev
```

### Deploy

```sh
yarn deploy:dev
yarn deploy
```

Then `curl https://api-dev.ialfaro.me/v1/roblox/places` should answer `{ "places": [...] }`.

## License

MIT
