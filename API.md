# API v1

What Tokio, the desktop app, and its website call. The Roblox routes carry the messages and items of `../tokio-roblox/PROTOCOL.md`; change both together. Once v1 ships, nothing here changes: a breaking change is `/v2`.

## Hosts

|            | Base URL                           |
| ---------- | ---------------------------------- |
| Production | `https://api.tokio.ialfaro.com/v1` |
| Dev        | `https://api-dev.ialfaro.dev/v1`   |

Tokio has the production URL built in (`NOTE: DO NOT CHANGE` there); `TOKIO_ROBLOX=dev` points it at dev. The Worker answers only its own host and passes every other host on its zone to their origin.

## Auth

- `Authorization: Bearer <token>`, where the token is 32 random bytes in base64url (43 characters), made by each Tokio install.
- The relay stores only the token's SHA-256, in hex, with the Roblox user it's paired to.
- Every route needs it but `GET /roblox/places` and `POST /reports`.

## Errors

Every error is JSON, `{ "error": "<code>" }`:

| Status | `error`              | When                                                                                   |
| ------ | -------------------- | -------------------------------------------------------------------------------------- |
| 400    | `bad_request`        | the body isn't the JSON the route takes                                                |
| 401    | `unauthorized`       | no token, or one that isn't paired                                                     |
| 403    | `check_failed`       | `POST /reports`: Turnstile didn't take the token                                       |
| 403    | `forbidden`          | `POST /reports`: not from the website's pages                                          |
| 404    | `code_not_found`     | `POST /roblox/pair`: no such code, or it expired                                       |
| 404    | `not_in_game`        | `GET /roblox/heartbeat`: the player isn't in any of our games                          |
| 404    | `not_found`          | no such route                                                                          |
| 405    | `method_not_allowed` | the route doesn't take that method (`allow` lists the ones it does)                    |
| 413    | `too_large`          | `POST /roblox/publish`: over 1024 bytes; `POST /reports`: over 256 KB before the files |
| 429    | `rate_limited`       | a limit below, or Roblox's own; `retry-after` (seconds) says when to try again         |
| 500    | `internal`           | the relay itself failed                                                                |
| 502    | `upstream`           | Roblox, GitHub or Turnstile failed or didn't answer                                    |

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
- 20 per 10 s per token.

### `GET /roblox/heartbeat`

- `200` with the heartbeat item (`tokio/<userId>`) as it is, or `404 not_in_game`.
- 20 per 10 s per token.

### `GET /roblox/places`

- `200 { "places": [{ "placeId": 1234567890, …the item }] }`, every item of `tokio-places`, cached for 60 s.
- No token, so Tokio can fill its pickers before pairing.
- 30 a minute per IP.

## Website routes

### `POST /reports`

The website's report page (`/report/`) opens an issue in `tokio-app/tokio` for someone without a GitHub account. Tokio's own report window opens a page of the website's too, with the same form: the app's code is public, so a way in for it alone, without Turnstile, would be one for every bot.

| Field     | For   | What                                                                                                           |
| --------- | ----- | -------------------------------------------------------------------------------------------------------------- |
| `kind`    | both  | `bug` or `feature`                                                                                             |
| `title`   | both  | up to 70 characters                                                                                            |
| `text`    | both  | up to 5000: what happened, or what Tokio should do                                                             |
| `system`  | `bug` | `Windows`, `macOS` or `Linux`                                                                                  |
| `logs`    | `bug` | the `report.txt` of Tokio's log export, up to 40,000, or empty                                                 |
| `files`   | both  | what follows, in order: `{ kind, size }`, up to 3 `jpg` of 3 MB and one `mp4`, `mov`, `webm` or `mkv` of 50 MB |
| `version` | `bug` | Tokio's, up to 40, or empty                                                                                    |
| `token`   | both  | Turnstile's, which works once: a failed report needs a new one                                                 |

- `201 { "number": 12, "url": "https://github.com/tokio-app/tokio/issues/12" }`.
- 5 an hour per IP and 30 an hour from everyone, counted once Turnstile takes the token. What's past an IP's 5 doesn't count toward the 30.
- Only the website may call it: other origins get `403 forbidden`, and CORS allows the website's alone.
- What was typed shows word for word in the issue. Mentions, issue links, pictures, HTML and Markdown don't work in it; plain web addresses do.
- `logs` goes in the issue too, folded: Tokio leaves names out of `report.txt`, and older versions' exports don't have it.
- The body is the JSON on one line, a line break, and the files' bytes one after another. They pass straight through to a release of a private repository, `tokio-app/report-files`, and the issue gets a link only maintainers can open. When they can't be saved, the issue says so.
- The issue form's headings (`.github/ISSUE_TEMPLATE/` in `tokio-app/tokio`) labels and types are copied in `src/reports.ts`. Renaming an issue type in the organization breaks reports until it's changed there too.

## Privacy

- The relay never logs or stores a message, a heartbeat or a name.
- A report goes to GitHub and is never logged or stored here: public, but for its images and video.
- The hourly limits keep a hash of the IP or the token until the first try after that hour.
- Logs keep the route, the status, the time taken and Roblox's and GitHub's statuses.
