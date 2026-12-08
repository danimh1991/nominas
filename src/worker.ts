import { Hono } from "hono";
import { getCookie, setCookie, deleteCookie } from "hono/cookie";
import { z } from "zod";
import { zValidator } from "@hono/zod-validator";
import { parsePayrollPdf, readFilename } from "./payroll-import";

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

app.post("/api/companies", zValidator("json", z.object({
  code: z.string().trim().min(2).max(12).regex(/^[A-Za-z0-9]+$/),
  name: z.string().trim().min(2).max(80),
})), async (c) => {
  const body = c.req.valid("json");
  const code = body.code.toUpperCase();
  const result = await c.env.DB.prepare(`INSERT OR IGNORE INTO nominas_companies (code, name, sort_order)
    VALUES (?, ?, COALESCE((SELECT MAX(sort_order) + 1 FROM nominas_companies), 1))`).bind(code, body.name).run();
  if (!result.meta.changes) return c.json({ error: "Ya existe una empresa con ese código" }, 409);
  return c.json({ code, name: body.name }, 201);
});

app.put("/api/companies/:code", zValidator("json", z.object({
  name: z.string().trim().min(2).max(80),
})), async (c) => {
  const code = c.req.param("code").toUpperCase();
  const { name } = c.req.valid("json");
  const result = await c.env.DB.prepare(`UPDATE nominas_companies SET name=? WHERE code=?`).bind(name, code).run();
  if (!result.meta.changes) return c.json({ error: "Empresa no encontrada" }, 404);
  return c.json({ code, name });
});

app.post("/api/import", async (c) => {
  const contentLength = Number(c.req.header("content-length") || 0);
  if (contentLength > 10 * 1024 * 1024) return c.json({ error: "El PDF supera el límite de 10 MB" }, 413);
  const form = await c.req.formData();
  const upload = form.get("file");
  if (!(upload instanceof File)) return c.json({ error: "Adjunta un archivo PDF" }, 400);
  if (upload.size > 10 * 1024 * 1024) return c.json({ error: "El PDF supera el límite de 10 MB" }, 413);
  if (!upload.name.toLowerCase().endsWith(".pdf")) return c.json({ error: "El archivo debe tener extensión .pdf" }, 400);
  const { companyCode } = readFilename(upload.name);
  const company = await c.env.DB.prepare(`SELECT code FROM nominas_companies WHERE code=?`).bind(companyCode).first();
  if (!company) return c.json({ error: `El código ${companyCode} no está dado de alta. Añádelo primero en Ajustes.` }, 422);
  const slip = await parsePayrollPdf(upload);
  await c.env.DB.prepare(`INSERT INTO nominas_payslips (
      source_key, source_filename, year, month, period_label, company_code, document_type,
      gross_cents, net_cents, irpf_cents, employee_ss_cents, employer_ss_cents,
      cash_earnings_cents, in_kind_cents, taxable_base_cents, ss_base_cents,
      total_deductions_cents, confidence, review_status, notes
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(source_key) DO UPDATE SET
      source_filename=excluded.source_filename, year=excluded.year, month=excluded.month,
      period_label=excluded.period_label, company_code=excluded.company_code, document_type=excluded.document_type,
      gross_cents=excluded.gross_cents, net_cents=excluded.net_cents, irpf_cents=excluded.irpf_cents,
      employee_ss_cents=excluded.employee_ss_cents, employer_ss_cents=excluded.employer_ss_cents,
      cash_earnings_cents=excluded.cash_earnings_cents, in_kind_cents=excluded.in_kind_cents,
      taxable_base_cents=excluded.taxable_base_cents, ss_base_cents=excluded.ss_base_cents,
      total_deductions_cents=excluded.total_deductions_cents, confidence=excluded.confidence,
      review_status=excluded.review_status, notes=excluded.notes, imported_at=CURRENT_TIMESTAMP, reviewed_at=NULL`)
    .bind(slip.sourceKey, slip.sourceFilename, slip.year, slip.month, slip.periodLabel, slip.companyCode, slip.documentType,
      slip.grossCents, slip.netCents, slip.irpfCents, slip.employeeSsCents, slip.employerSsCents,
      slip.cashEarningsCents, slip.inKindCents, slip.taxableBaseCents, slip.ssBaseCents,
      slip.totalDeductionsCents, slip.confidence, slip.reviewStatus, slip.notes).run();
  const saved = await c.env.DB.prepare(`SELECT id FROM nominas_payslips WHERE source_key=?`).bind(slip.sourceKey).first<{ id: number }>();
  if (!saved) throw new Error("No se pudo recuperar la nómina importada");
  const statements = [c.env.DB.prepare(`DELETE FROM nominas_line_items WHERE payslip_id=?`).bind(saved.id)];
  statements.push(...slip.items.map((item) => c.env.DB.prepare(`INSERT OR IGNORE INTO nominas_line_items
    (payslip_id, raw_label, normalized_category, item_type, amount_cents, in_kind_category) VALUES (?, ?, ?, ?, ?, ?)`)
    .bind(saved.id, item.label, item.category, item.itemType, item.cents, item.inKind)));
  await c.env.DB.batch(statements);
  return c.json({ id: saved.id, review_status: slip.reviewStatus, confidence: slip.confidence, notes: slip.notes, item_count: slip.items.length });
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
