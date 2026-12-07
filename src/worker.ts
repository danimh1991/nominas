import { Hono } from "hono";
import { getCookie, setCookie, deleteCookie } from "hono/cookie";
import { z } from "zod";
import { zValidator } from "@hono/zod-validator";

type Env = {
  DB: D1Database;
  ASSETS: Fetcher;
  APP_ACCESS_PIN?: string;
  AUTH_SECRET?: string;
  CF_VERSION_METADATA?: { id: string; tag: string; timestamp: string };
};

const app = new Hono<{ Bindings: Env }>();
const encoder = new TextEncoder();

async function hmac(value: string, secret: string) {
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const signature = await crypto.subtle.sign("HMAC", key, encoder.encode(value));
  return btoa(String.fromCharCode(...new Uint8Array(signature))).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

async function makeSession(secret: string) {
  const expires = String(Date.now() + 1000 * 60 * 60 * 24 * 30);
  return `${expires}.${await hmac(expires, secret)}`;
}

async function validSession(value: string | undefined, secret: string | undefined) {
  if (!value || !secret) return false;
  const [expires, signature] = value.split(".");
  if (!expires || !signature || Number(expires) < Date.now()) return false;
  return signature === await hmac(expires, secret);
}

app.use("/api/*", async (c, next) => {
  if (c.req.path.startsWith("/api/auth/") || c.req.path === "/api/health") return next();
  if (!c.env.APP_ACCESS_PIN) return c.json({ error: "Falta configurar APP_ACCESS_PIN" }, 503);
  if (!await validSession(getCookie(c, "nominas_session"), c.env.AUTH_SECRET)) return c.json({ error: "No autorizado" }, 401);
  return next();
});

app.get("/api/health", (c) => c.json({
  ok: true,
  service: "nominas",
  version: c.env.CF_VERSION_METADATA ?? null,
}));

app.get("/api/auth/status", async (c) => c.json({
  protected: Boolean(c.env.APP_ACCESS_PIN),
  authenticated: Boolean(c.env.APP_ACCESS_PIN) && await validSession(getCookie(c, "nominas_session"), c.env.AUTH_SECRET),
}));

app.post("/api/auth/login", zValidator("json", z.object({ pin: z.string().regex(/^\d{4}$/) })), async (c) => {
  const { pin } = c.req.valid("json");
  if (!c.env.APP_ACCESS_PIN || !c.env.AUTH_SECRET) return c.json({ error: "Acceso no configurado" }, 503);
  if (pin !== c.env.APP_ACCESS_PIN) return c.json({ error: "PIN incorrecto" }, 401);
  setCookie(c, "nominas_session", await makeSession(c.env.AUTH_SECRET), {
    httpOnly: true, secure: true, sameSite: "Strict", path: "/", maxAge: 60 * 60 * 24 * 30,
  });
  return c.json({ ok: true });
});

app.post("/api/auth/logout", (c) => {
  deleteCookie(c, "nominas_session", { path: "/" });
  return c.json({ ok: true });
});

app.get("/api/data", async (c) => {
  const [slips, items, companies, groups] = await Promise.all([
    c.env.DB.prepare(`SELECT * FROM nominas_payslips ORDER BY year, COALESCE(month, 99), id`).all(),
    c.env.DB.prepare(`SELECT id, payslip_id, raw_label, normalized_category, item_type, amount_cents, in_kind_category
      FROM nominas_line_items ORDER BY payslip_id, id`).all(),
    c.env.DB.prepare(`SELECT code, name FROM nominas_companies ORDER BY sort_order`).all(),
    c.env.DB.prepare(`SELECT raw_label, group_key FROM nominas_concept_groups ORDER BY raw_label`).all(),
  ]);
  return c.json({ slips: slips.results, items: items.results, companies: companies.results, groups: groups.results });
});

app.put("/api/preferences/concepts", zValidator("json", z.object({
  raw_label: z.string().min(1).max(180),
  group_key: z.enum(["base_salary", "seniority", "extra_pay", "bonus", "overtime", "allowances", "in_kind", "other"]),
})), async (c) => {
  const { raw_label, group_key } = c.req.valid("json");
  await c.env.DB.prepare(`INSERT INTO nominas_concept_groups (raw_label, group_key, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP)
    ON CONFLICT(raw_label) DO UPDATE SET group_key=excluded.group_key, updated_at=CURRENT_TIMESTAMP`).bind(raw_label, group_key).run();
  return c.json({ ok: true });
});

app.patch("/api/slips/:id/review", zValidator("json", z.object({ status: z.enum(["validated", "needs_review", "pending"]) })), async (c) => {
  const id = Number(c.req.param("id"));
  const { status } = c.req.valid("json");
  const result = await c.env.DB.prepare(`UPDATE nominas_payslips SET review_status=?, reviewed_at=CURRENT_TIMESTAMP WHERE id=?`).bind(status, id).run();
  if (!result.meta.changes) return c.json({ error: "Nómina no encontrada" }, 404);
  return c.json({ ok: true });
});

app.onError((error, c) => {
  console.error(error);
  return c.json({ error: error.message || "Error interno" }, 500);
});

const worker: ExportedHandler<Env> = {
  async fetch(request, env, executionContext) {
    const url = new URL(request.url);
    const prefix = "/nominas";
    if (url.pathname === prefix) {
      url.pathname = `${prefix}/`;
      return Response.redirect(url.toString(), 308);
    }
    if (url.pathname.startsWith(`${prefix}/`)) {
      url.pathname = url.pathname.slice(prefix.length) || "/";
      const rewritten = new Request(url.toString(), request);
      if (url.pathname === "/api" || url.pathname.startsWith("/api/")) return app.fetch(rewritten, env, executionContext);
      return env.ASSETS.fetch(rewritten);
    }
    if (url.pathname.startsWith("/api/")) return app.fetch(request, env, executionContext);
    return env.ASSETS.fetch(request);
  },
};

export default worker;
