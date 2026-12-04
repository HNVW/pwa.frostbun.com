# PWA Template

A progressive web app on one Cloudflare Worker: Cloudflare Access as the login, Web Push notifications,
eight colour schemes, English and Vietnamese, a profile (display name and picture), and D1 + R2 bindings
to build on. The shell is a static SPA in `public/`; the Worker in `src/index.ts` serves `/api/*` and
`/img/*` and is the only thing that enforces limits or permissions.

Extracted from [bills.frostbun.com](https://github.com/HNVW/bills.frostbun.com) so a new app starts with
the plumbing already done.

## What is here

| Piece | Where | Notes |
| --- | --- | --- |
| Access login / logout | `src/index.ts` `fetch`, `public/index.html` `bindNav` | No password store. The Worker reads `cf-access-authenticated-user-email`; `DEV_EMAIL` substitutes it under `wrangler dev`. Log out is `/cdn-cgi/access/logout`. |
| Profile | `GET·PATCH /api/me`, `POST·DELETE /api/me/avatar` | Display name (1–60 chars) and one picture per person at `avatars/<email>` in R2. The picture is overwritten in place, so it is served `no-cache`. |
| Notifications | `/api/push/*`, `public/sw.js` | Web Push + VAPID. One row per browser; a subscription the push service answers `404`/`410` for is deleted on the next send. `POST /api/push/test` sends to yourself in the app's current language and reports how many deliveries succeeded. |
| In-app feedback | `public/ui.js` | `toast(text)` for messages and `await confirmAction({...})` for destructive actions. The browser's own `alert`/`confirm`/`prompt` are banned and enforced by `test/ui.test.ts`; the rule lives in `AGENTS.md`. |
| Settings, themes, i18n | `public/i18n.js`, `public/app.css` | English and Vietnamese dictionaries, flat dotted keys with `{param}` interpolation and English fallback; eight schemes (four light, four dark) that are plain `[data-scheme]` token blocks. Both persist in `localStorage` and are applied by an inline script before first paint, so neither flashes. |
| Files | `/api/files`, `/api/files` `DELETE`, `/img/u/<email>/<id>` | A minimal private file store, one prefix per user, proving the R2 binding end to end. 25 MB per file. |
| D1 / R2 | `wrangler.jsonc`, `migrations/` | `DB` is D1, `FILES` is R2. Schema in one idempotent migration. |
| PWA | `public/manifest.webmanifest`, `public/sw.js`, `public/icons/` | See "Why the service worker precaches" below. |

## Setup

`wrangler.jsonc` holds the only account-specific values: the D1 `database_id` and the `routes` pattern.
Nothing else ties the app to one account; the Worker code contains no hostname or account id.

1. Set `routes[0].pattern` to a hostname in the deploying account's zone. To deploy without a custom
   domain, delete `routes` and set `workers_dev: true`; put the Access application on the `*.workers.dev`
   hostname instead.
2. Create the resources **by hand, near your region**, not from CI:

   ```
   bun run db:create                       # wrangler d1 create pwa
   bun run r2:create                       # wrangler r2 bucket create pwa --location apac
   ```

   Neither command runs in GitHub Actions on purpose. `wrangler deploy` does not create them either,
   because `wrangler.jsonc` pins the id and the bucket name. A resource created by the deploy job lands in
   the account's default region, which is usually not where your users are; `--location` (R2) and the
   region the command runs from are only honoured at creation time. D1 has no placement flag at all: it
   is placed from where the create call is made, which is another reason to run it yourself.
   Put the printed `database_id` into `wrangler.jsonc`, then apply the schema:

   ```
   bun run db:migrate        # wrangler d1 migrations apply pwa --remote
   ```

3. Push notifications need, once per Worker:

   ```
   bunx wrangler secret put VAPID_PUBLIC_KEY
   bunx wrangler secret put VAPID_PRIVATE_KEY
   bunx wrangler secret put VAPID_SUBJECT   # contact URI, e.g. https://pwa.frostbun.com
   ```

   `VAPID_SUBJECT` is the `sub` claim of the VAPID JWT (RFC 8292): a contact URI the push service can use
   to reach the operator if this server misbehaves. It is not a notification channel and nothing is
   emailed to it; `mailto:` and `https:` are both valid, an `https:` URL on your own domain being the
   choice that exposes no address. Generate a keypair with `bunx web-push generate-vapid-keys`. Without the
   secrets, push is skipped and everything else works.
4. Cloudflare Access application for the hostname, policy = the people allowed in. Access injects
   `Cf-Access-Authenticated-User-Email`; the Worker uses it as the user id.

## Local

```
bun install
bun run db:migrate:local
cp .dev.vars.example .dev.vars   # DEV_EMAIL=you@example.com
bun run dev
```

`DEV_EMAIL` is the dev-only identity; remove it to test the real Access headers. `bun run check`
typechecks. Add the VAPID variables to `.dev.vars` to exercise push locally.

## Deploy

`.github/workflows/deploy.yml` runs on push to `master`: installs with Bun, applies pending migrations,
then `wrangler deploy`. It needs `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` in the repo secrets.

It creates no resources — see step 2 for why. The same apply is available by hand:

```
bun run db:migrate   # wrangler d1 migrations apply pwa --remote
```

## Routes

Every `/api/*` route requires the Access identity (`401` otherwise) besides the push key.

| Route | Effect |
| --- | --- |
| `GET /api/me` | `{email, name, avatar}`; stores the Access display name on first sight |
| `PATCH /api/me` | `{name}` — display name, 1–60 chars |
| `POST·DELETE /api/me/avatar` | upload (multipart `file`, image, ≤8 MB) / remove the profile picture |
| `GET /api/push/key` | VAPID public key for `pushManager.subscribe`; empty when unset |
| `POST·DELETE /api/push/subscribe` | register / drop this browser's push subscription |
| `POST /api/push/test` | send one notification to the caller; `{sent}` counts deliveries |
| `GET /api/files` | the caller's uploads, newest first |
| `POST /api/files` | upload (multipart `file`, ≤25 MB); key is `u/<email>/<uuid>` |
| `DELETE /api/files` | `{key}` — only a key under the caller's own prefix |
| `GET /img/<key>` | `avatars/<email>` for any signed-in user; `u/<email>/<uuid>` only for its owner; `?download` sets a filename |

Limits: display names 1–60 chars, avatars 8 MB, files 25 MB. Errors are `{error}` with `400` (invalid
input), `401` (no Access identity), `403`, or `404`.

## Notes

- **Why the service worker precaches.** Chrome fetches a manifest link without credentials. Behind Access
  that request is answered with a 302 to the login origin, and Chrome refuses to parse a manifest that
  arrived cross-origin — the installer reports "No manifest detected". The precache fetch runs inside the
  worker, so it carries the session cookie. Bump `CACHE` in `sw.js` when the manifest or icons change.
- **The app shell is not cached.** Every screen needs `/api/*`, so a cached shell could only render an
  empty page. The worker's other job is a failed navigation, which gets a self-contained "no connection"
  page carried as a string.
- **Avatars are overwritten, not versioned.** The URL never changes, so it is served `private, no-cache`
  and the browser revalidates with the R2 ETag. A new picture appears without a cache-busting query.
- **Image keys are decoded once, then matched.** `serveFile` refuses any key segment that is `..` or `.`,
  so a percent-encoded separator cannot climb out of the prefix it was checked against.
- **i18n fallback.** A missing Vietnamese key falls back to English rather than showing a raw key.
- **Fonts are self-hosted** (`public/fonts/`, Public Sans variable, latin + vietnamese subsets) so a slow
  CDN never swaps the face mid-render.
- **Dialogs focus their first field only at 620px and wider:** on a phone the keyboard would open over a
  dialog nobody has read yet. Every dialog's head and footer stay pinned while its body scrolls.
- **The file input is transparent, laid over its label**, so the whole button is the picker and the input
  stays focusable; `sr-only` clipping made the control unreachable by pointer on some engines.
