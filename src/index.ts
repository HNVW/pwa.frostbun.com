export interface Env {
  DB: D1Database;
  FILES: R2Bucket;
  DEV_EMAIL?: string;
  VAPID_PUBLIC_KEY?: string;
  VAPID_PRIVATE_KEY?: string;
  VAPID_SUBJECT?: string;
}

import { buildPushPayload } from "@block65/webcrypto-web-push";

type Handler = (c: Ctx) => Promise<Response>;
type Ctx = { req: Request; env: Env; url: URL; email: string; p: string[]; ctx: ExecutionContext };

const json = (data: unknown, status = 200) => Response.json(data, { status });
const error = (message: string, status = 400) => json({ error: message }, status);

const normEmail = (v: unknown) => (typeof v === "string" ? v.trim().toLowerCase() : "");

// Limits live here, not in the client: the Worker is the only thing that enforces them.
const MAX_DISPLAY_NAME = 60;
const MAX_IMAGE = 8 * 1024 * 1024;
const MAX_FILE = 25 * 1024 * 1024;

const routes: { method: string; re: RegExp; fn: Handler }[] = [];
function on(method: string, path: string, fn: Handler) {
  routes.push({ method, re: new RegExp(`^${path.replace(/:\w+/g, "([^/]+)")}$`), fn });
}

// --- identity ----------------------------------------------------------------
// Cloudflare Access is the login: it injects the authenticated email on every request, and the app has
// no password store of its own. `DEV_EMAIL` substitutes that header for `wrangler dev` only.

function jwtClaims(req: Request): Record<string, unknown> {
  const jwt = req.headers.get("cf-access-jwt-assertion");
  if (!jwt) return {};
  try {
    const payload = jwt.split(".")[1].replace(/-/g, "+").replace(/_/g, "/");
    return JSON.parse(atob(payload + "=".repeat((4 - (payload.length % 4)) % 4)));
  } catch {
    return {};
  }
}

// The Access app token carries no display name; the full identity does. Fetched once, then stored.
async function identityName(req: Request): Promise<string> {
  const iss = jwtClaims(req).iss;
  const cookie = req.headers.get("cookie");
  const token = cookie && /(?:^|;\s*)CF_Authorization=([^;]+)/.exec(cookie)?.[1];
  if (typeof iss !== "string" || !iss.startsWith("https://") || !token) return "";
  try {
    const res = await fetch(`${iss}/cdn-cgi/access/get-identity`, { headers: { cookie: `CF_Authorization=${token}` } });
    if (!res.ok) return "";
    const name = (await res.json() as { name?: unknown }).name;
    return typeof name === "string" ? name.trim().slice(0, MAX_DISPLAY_NAME) : "";
  } catch {
    return "";
  }
}

// --- objects -----------------------------------------------------------------
// Every key is produced here and nowhere else. `avatars/<email>` is one picture per person, overwritten in
// place; `u/<email>/<uuid>` is a user's own upload, readable only by them.

const avatarKey = (email: string) => `avatars/${email}`;
// The slash stays a separator, so each segment is encoded on its own: an email's `@` and `.` make it through
// the URL intact, and the browser cannot turn one key into another.
const imgUrl = (key: string) => `/img/${key.split("/").map(encodeURIComponent).join("/")}`;
const avatarUrl = (key: string | null) => (key ? imgUrl(key) : null);

const asId = (v: unknown) => (typeof v === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v) ? v : "");

async function jsonBody(req: Request): Promise<Record<string, unknown>> {
  const b = await req.json().catch(() => null);
  return b && typeof b === "object" ? (b as Record<string, unknown>) : {};
}

function imageFile(form: FormData | null, limit: number): File | string {
  const file = form?.get("file");
  if (!(file instanceof File)) return "file field required";
  if (!file.type.startsWith("image/")) return "only images are allowed";
  if (file.size > limit) return "image must be under 8 MB";
  return file;
}

// --- profile -----------------------------------------------------------------

type UserRow = { name: string; avatar: string | null };

const meOut = (email: string, row: UserRow | null) => ({
  email,
  name: row?.name ?? email,
  avatar: avatarUrl(row?.avatar ?? null),
});

// The Access identity is a default, not a value: `PATCH /api/me` wins, and a row still carrying its email
// as the name is re-defaulted once the real identity resolves.
async function ensureUser(env: Env, req: Request, email: string): Promise<UserRow> {
  const existing = await env.DB.prepare("SELECT name, avatar FROM users WHERE email = ?")
    .bind(email)
    .first<UserRow>();
  if (existing && existing.name !== email) return existing;
  const name = (await identityName(req)) || email;
  await env.DB.prepare(
    "INSERT INTO users (email, name) VALUES (?, ?) ON CONFLICT (email) DO UPDATE SET name = excluded.name WHERE users.name = users.email",
  )
    .bind(email, name)
    .run();
  return { name, avatar: existing?.avatar ?? null };
}

on("GET", "/api/me", async ({ req, env, email }) => json(meOut(email, await ensureUser(env, req, email))));

on("PATCH", "/api/me", async ({ req, env, email }) => {
  const body = await jsonBody(req);
  const name = typeof body.name === "string" ? body.name.trim() : "";
  if (!name || name.length > MAX_DISPLAY_NAME) return error("name required (1-60 chars)");
  await env.DB.prepare(
    "INSERT INTO users (email, name) VALUES (?, ?) ON CONFLICT (email) DO UPDATE SET name = excluded.name",
  )
    .bind(email, name)
    .run();
  const row = await env.DB.prepare("SELECT name, avatar FROM users WHERE email = ?").bind(email).first<UserRow>();
  return json(meOut(email, row));
});

on("POST", "/api/me/avatar", async ({ req, env, email }) => {
  const file = imageFile(await req.formData().catch(() => null), MAX_IMAGE);
  if (typeof file === "string") return error(file);
  const key = avatarKey(email);
  await env.FILES.put(key, file, { httpMetadata: { contentType: file.type } });
  await env.DB.prepare(
    "INSERT INTO users (email, name, avatar) VALUES (?, ?, ?) ON CONFLICT (email) DO UPDATE SET avatar = excluded.avatar",
  )
    .bind(email, email, key)
    .run();
  return json({ avatar: avatarUrl(key) }, 201);
});

on("DELETE", "/api/me/avatar", async ({ env, email }) => {
  await env.DB.prepare("UPDATE users SET avatar = NULL WHERE email = ?").bind(email).run();
  await env.FILES.delete(avatarKey(email)).catch(() => undefined);
  return json({ avatar: null });
});

// --- files -------------------------------------------------------------------
// A small private file store: enough to prove the D1 + R2 bindings end to end and to build on.

on("GET", "/api/files", async ({ env, email }) => {
  const { objects } = await env.FILES.list({
    prefix: `u/${email}/`,
    include: ["httpMetadata", "customMetadata"],
  });
  return json({
    files: objects
      .map((o) => ({
        key: o.key,
        name: o.customMetadata?.name || o.key.slice(o.key.lastIndexOf("/") + 1),
        size: o.size,
        type: o.httpMetadata?.contentType ?? "application/octet-stream",
        uploaded: o.uploaded.toISOString(),
      }))
      .sort((a, b) => b.uploaded.localeCompare(a.uploaded)),
  });
});

on("POST", "/api/files", async ({ req, env, email }) => {
  const form = await req.formData().catch(() => null);
  const file = form?.get("file");
  if (!(file instanceof File)) return error("file field required");
  if (file.size > MAX_FILE) return error("file must be under 25 MB");
  const id = asId(crypto.randomUUID());
  if (!id) return error("invalid id");
  const key = `u/${email}/${id}`;
  await env.FILES.put(key, file, {
    httpMetadata: { contentType: file.type || "application/octet-stream" },
    customMetadata: { name: (file.name || "file").slice(0, 120) },
  });
  return json({ key, name: file.name, size: file.size, type: file.type, uploaded: new Date().toISOString() }, 201);
});

on("DELETE", "/api/files", async ({ req, env, email }) => {
  const key = (await jsonBody(req)).key;
  // A key from another user's prefix is a 404, not a 403: it never existed for this caller.
  if (typeof key !== "string" || !key.startsWith(`u/${email}/`)) return error("not found", 404);
  await env.FILES.delete(key);
  return json({ ok: true });
});

async function serveFile(env: Env, viewer: string, pathname: string, url: URL) {
  // Decoded once, over the whole path: what is checked below is exactly what R2 is asked for. The patterns
  // admit no `/` inside a segment, so a decoded `..%2F` cannot turn one key into another. A leading `..` is
  // refused outright rather than normalised, so no key can climb out of the shape matched here.
  const key = decodeURIComponent(pathname.slice("/img/".length));
  if (key.split("/").some((s) => s === ".." || s === ".")) return error("not found", 404);
  const avatar = /^avatars\/([^/]+)$/.exec(key);
  const own = /^u\/([^/]+)\/[0-9a-f-]{36}$/.exec(key);
  if (avatar) {
    // Profile pictures sit next to names, so anyone signed in may see them.
  } else if (own) {
    if (own[1] !== viewer) return error("forbidden", 403);
  } else return error("not found", 404);

  const obj = await env.FILES.get(key);
  if (!obj) return error("not found", 404);

  const headers = new Headers({
    "content-type": obj.httpMetadata?.contentType ?? "application/octet-stream",
    etag: obj.httpEtag,
    // An avatar is overwritten in place, so its URL never changes: revalidate instead of caching it blind.
    "cache-control": avatar ? "private, no-cache" : "private, max-age=86400",
  });
  if (url.searchParams.has("download") && !avatar) {
    const name = (obj.customMetadata?.name || key.slice(key.lastIndexOf("/") + 1)).replace(/["\\\r\n]/g, "_");
    headers.set("content-disposition", `attachment; filename="${name}"`);
  }
  return new Response(obj.body, { headers });
}

// --- push --------------------------------------------------------------------
// Web Push (VAPID). Everything is silent when the secrets are absent: the key endpoint answers with an empty
// string and the client hides the toggle.

on("GET", "/api/push/key", async ({ env }) => json({ publicKey: env.VAPID_PUBLIC_KEY ?? "" }));

on("POST", "/api/push/subscribe", async ({ req, env, email }) => {
  const b = await jsonBody(req);
  const endpoint = typeof b.endpoint === "string" ? b.endpoint : "";
  const keys = (b.keys ?? {}) as Record<string, unknown>;
  const p256dh = typeof keys.p256dh === "string" ? keys.p256dh : "";
  const auth = typeof keys.auth === "string" ? keys.auth : "";
  const local = env.DEV_EMAIL && /^http:\/\/(127\.0\.0\.1|localhost):\d+\//.test(endpoint);
  if ((!endpoint.startsWith("https://") && !local) || !p256dh || !auth) return error("invalid subscription");
  // The endpoint identifies the browser: a rotated endpoint arrives as a new row and the old one is dropped
  // by the 404/410 sweep on the next send. A second browser is a second row, not a replacement.
  await env.DB.prepare(
    `INSERT INTO push_subscriptions (endpoint, email, p256dh, auth, created_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (endpoint) DO UPDATE SET email = excluded.email, p256dh = excluded.p256dh, auth = excluded.auth, created_at = excluded.created_at`,
  )
    .bind(endpoint, email, p256dh, auth, new Date().toISOString())
    .run();
  return json({ ok: true }, 201);
});

on("DELETE", "/api/push/subscribe", async ({ req, env, email }) => {
  const endpoint = (await jsonBody(req)).endpoint;
  if (typeof endpoint !== "string" || !endpoint) return error("endpoint required");
  const { meta } = await env.DB.prepare("DELETE FROM push_subscriptions WHERE endpoint = ? AND email = ?")
    .bind(endpoint, email)
    .run();
  return json({ deleted: meta.changes });
});

// The test push is the only message the Worker composes itself, so its copy lives here and follows the
// language the app is showing: a Vietnamese UI must not receive an English notification.
const TEST_PUSH = {
  "vi-vn": { title: "Mẫu PWA", body: "Thông báo đang hoạt động." },
  "en-us": { title: "PWA template", body: "Notifications are working." },
} as const;

export const testPushCopy = (lang: unknown) => TEST_PUSH[lang as keyof typeof TEST_PUSH] ?? TEST_PUSH["en-us"];

// A one-shot self-check: proves the VAPID secrets and the browser subscription both work.
on("POST", "/api/push/test", async ({ req, env, email }) => {
  if (!env.VAPID_PUBLIC_KEY || !env.VAPID_PRIVATE_KEY || !env.VAPID_SUBJECT) return error("push is not configured", 409);
  const copy = testPushCopy((await jsonBody(req)).lang);
  const sent = await sendPush(env, [email], copy.title, copy.body, "/");
  return json({ sent });
});

async function sendPush(env: Env, to: string[], title: string, body: string, url: string): Promise<number> {
  if (!env.VAPID_PUBLIC_KEY || !env.VAPID_PRIVATE_KEY || !env.VAPID_SUBJECT || !to.length) return 0;
  const { results } = await env.DB.prepare(
    `SELECT endpoint, p256dh, auth FROM push_subscriptions WHERE email IN (${to.map(() => "?").join(",")})`,
  )
    .bind(...to)
    .all<{ endpoint: string; p256dh: string; auth: string }>();
  // `sub` is a contact URI for the push service, not a delivery address: RFC 8292 requires it, and borrowing
  // another deployment's identity is worse than not sending.
  const vapid = { subject: env.VAPID_SUBJECT, publicKey: env.VAPID_PUBLIC_KEY, privateKey: env.VAPID_PRIVATE_KEY };
  let sent = 0;
  await Promise.all(
    results.map(async (r) => {
      const sub = { endpoint: r.endpoint, expirationTime: null, keys: { p256dh: r.p256dh, auth: r.auth } };
      // The library rejects non-https; loopback is allowed only for local testing.
      const endpoint = env.DEV_EMAIL ? sub.endpoint.replace(/^http:\/\//, "https://") : sub.endpoint;
      const payload = await buildPushPayload(
        { data: JSON.stringify({ title, body, url }), options: { ttl: 3600 } },
        { ...sub, endpoint },
        vapid,
      ).catch((e) => {
        console.log("push payload failed", String(e));
        return null;
      });
      if (!payload) return;
      const res = await fetch(r.endpoint, payload).catch((e) => {
        console.log("push failed", r.endpoint.slice(0, 40), String(e));
        return null;
      });
      if (res?.ok) sent++;
      // 404/410 mean the browser dropped the subscription.
      if (res && (res.status === 404 || res.status === 410)) {
        await env.DB.prepare("DELETE FROM push_subscriptions WHERE endpoint = ?").bind(r.endpoint).run();
      }
    }),
  );
  return sent;
}

export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(req.url);
    const email = normEmail(req.headers.get("cf-access-authenticated-user-email")) || (env.DEV_EMAIL ? normEmail(env.DEV_EMAIL) : "");
    if (!email) return error("unauthenticated", 401);
    if (url.pathname.startsWith("/img/")) return serveFile(env, email, url.pathname, url);
    for (const r of routes) {
      if (r.method !== req.method) continue;
      const m = url.pathname.match(r.re);
      if (m) return r.fn({ req, env, url, email, p: m.slice(1), ctx });
    }
    return error("not found", 404);
  },
};
