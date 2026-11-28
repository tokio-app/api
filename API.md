# API v1

What Tokio, the desktop app, calls. The Roblox routes carry the messages and items of `../tokio-roblox/PROTOCOL.md`; change both together. Once v1 ships, nothing here changes: a breaking change is `/v2`.

## Hosts

|            | Base URL                           |
| ---------- | ---------------------------------- |
| Production | `https://api.tokio.ialfaro.com/v1` |
| Dev        | `https://api-dev.ialfaro.me/v1`    |

Tokio has the production URL built in (`NOTE: DO NOT CHANGE` there); `TOKIO_ROBLOX=dev` points it at dev. The Worker answers only its own host and passes every other host on its zone to their origin.

## Auth

- `Authorization: Bearer <token>`, where the token is 32 random bytes in base64url (43 characters), made by each Tokio install.
- The relay stores only the token's SHA-256, in hex, with the Roblox user it's paired to.
- A token that isn't paired gets `401`.
- `GET /roblox/places` takes no token.

## Errors

Every error is JSON, `{ "error": "<code>" }`:

| Status | `error`              | When                                                                           |
| ------ | -------------------- | ------------------------------------------------------------------------------ |
| 400    | `bad_request`        | the body isn't the JSON the route takes                                        |
| 401    | `unauthorized`       | no token, or one that isn't paired                                             |
| 404    | `code_not_found`     | `POST /roblox/pair`: no such code, or it expired                               |
| 404    | `not_in_game`        | `GET /roblox/heartbeat`: the player isn't in any of our games                  |
| 404    | `not_found`          | no such route                                                                  |
| 405    | `method_not_allowed` | the route doesn't take that method (`allow` lists the ones it does)            |
| 413    | `too_large`          | `POST /roblox/publish`: over 1024 bytes                                        |
| 429    | `rate_limited`       | a limit below, or Roblox's own; `retry-after` (seconds) says when to try again |
| 500    | `internal`           | the relay itself failed                                                        |
| 502    | `upstream`           | Roblox failed or didn't answer                                                 |

Per-IP limits count an IPv6 address by its /64.

## Roblox routes

### `POST /roblox/pair`

Body `{ "code": "ABC234" }`.

- Reads `tokio-pair/<code>` and deletes it.
- Links the token to the `userId` in it, replacing what the token was linked to before.
- `200 { "userId": 123456789, "name": "Ana" }`.
- 10 tries an hour per token and per IP.

### `DELETE /roblox/pair`

Unlinks the token. `204`, also when it wasn't linked.

### `POST /roblox/publish`

- The body is one protocol message, exactly as the kit gets it: JSON with `v: 1`, at most 1024 bytes.
- The relay checks only that, then publishes it to `tokio.<paired userId>`. A token can only reach its own player.
- `204` once Roblox accepted it.
- 10 per 10 s per token.

### `GET /roblox/heartbeat`

- `200` with the heartbeat item (`tokio/<userId>`) as it is, or `404 not_in_game`.
- 10 per 10 s per token.

### `GET /roblox/places`

- `200 { "places": [{ "placeId": 1234567890, …the item }] }`, every item of `tokio-places`, cached for 60 s.
- No token, so Tokio can fill its pickers before pairing.
- 30 a minute per IP.

## Privacy

- The relay never logs or stores a message, a heartbeat or a name.
- Logs keep the route, the status, the time taken and Roblox's status.
- The Roblox key is a Worker secret.
