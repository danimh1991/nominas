import { FormEvent, useEffect, useMemo, useState } from "react";

type View = "general" | "temporal" | "company" | "review";
type Company = { code: string; name: string };
type Slip = {
  id: number; source_key: string; source_filename: string; year: number; month: number | null;
  period_label: string; company_code: string; document_type: "regular" | "bonus" | "settlement" | "extra";
  pay_date?: string | null; gross_cents: number; net_cents: number; irpf_cents: number;
  employee_ss_cents: number; employer_ss_cents: number; cash_earnings_cents: number; in_kind_cents: number;
  taxable_base_cents: number; ss_base_cents: number; total_deductions_cents: number;
  confidence: number; review_status: "pending" | "validated" | "needs_review"; notes?: string | null;
};
type Item = { id: number; payslip_id: number; raw_label: string; normalized_category: string; item_type: "earning" | "deduction" | "informative"; amount_cents: number; in_kind_category?: string | null };
type Data = { slips: Slip[]; items: Item[]; companies: Company[] };

const API = location.pathname.startsWith("/nominas") ? "/nominas/api" : "/api";
const euro = new Intl.NumberFormat("es-ES", { style: "currency", currency: "EUR" });
const pct = new Intl.NumberFormat("es-ES", { style: "percent", maximumFractionDigits: 1 });
const months = ["Ene", "Feb", "Mar", "Abr", "May", "Jun", "Jul", "Ago", "Sep", "Oct", "Nov", "Dic"];
const money = (cents: number | null | undefined) => euro.format((Number(cents) || 0) / 100);
const companyName = (companies: Company[], code: string) => companies.find((item) => item.code === code)?.name ?? code;

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`${API}${path}`, { credentials: "include", ...init, headers: { "content-type": "application/json", ...init?.headers } });
  const payload = await response.json() as T & { error?: string };
  if (!response.ok) throw new Error(payload.error || "No se pudo completar la petición");
  return payload;
}

function PinGate({ onUnlock }: { onUnlock: () => void }) {
  const [pin, setPin] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  async function submit(event: FormEvent) {
    event.preventDefault(); setBusy(true); setError("");
    try { await request("/auth/login", { method: "POST", body: JSON.stringify({ pin }) }); onUnlock(); }
    catch (reason) { setError(reason instanceof Error ? reason.message : "PIN incorrecto"); setPin(""); }
    finally { setBusy(false); }
  }
  return <main className="gate">
    <section className="gate-card">
      <div className="mark">N</div><p className="eyebrow">ÁREA PRIVADA</p>
      <h1>Tu historia salarial,<br />bien ordenada.</h1>
      <p className="muted">Introduce el PIN para consultar el panel de nóminas.</p>
      <form onSubmit={submit}>
        <label htmlFor="pin">PIN de acceso</label>
        <input id="pin" autoFocus inputMode="numeric" pattern="[0-9]{4}" maxLength={4} value={pin} onChange={(e) => setPin(e.target.value.replace(/\D/g, ""))} placeholder="••••" />
        {error && <p className="error">{error}</p>}
        <button disabled={pin.length !== 4 || busy}>{busy ? "Comprobando…" : "Entrar"}</button>
      </form>
    </section>
  </main>;
}

function Metric({ label, value, tone = "plain", detail }: { label: string; value: number; tone?: string; detail?: Item[] }) {
  return <article className={`metric ${tone}`}>
    <span>{label}</span><strong>{money(value)}</strong>
    {detail?.length ? <details><summary>Ver desglose · {detail.length}</summary><div className="detail-list">{detail.map((item) => <div key={item.id}><span>{item.raw_label}</span><b>{money(item.amount_cents)}</b></div>)}</div></details> : <small>Sin conceptos desglosados</small>}
  </article>;
}

function Donut({ entries, center }: { entries: { label: string; value: number; color: string }[]; center: string }) {
  const total = entries.reduce((sum, item) => sum + Math.max(0, item.value), 0) || 1;
  let cursor = 0;
  const stops = entries.map((item) => { const start = cursor; cursor += Math.max(0, item.value) / total * 100; return `${item.color} ${start}% ${cursor}%`; }).join(",");
  return <div className="donut-block"><div className="donut" style={{ background: `conic-gradient(${stops})` }}><div><strong>{center}</strong><span>del bruto</span></div></div><div className="legend">{entries.map((item) => <div key={item.label}><i style={{ background: item.color }} /><span>{item.label}</span><b>{money(item.value)}</b></div>)}</div></div>;
}

function LineChart({ slips, field = "net_cents" }: { slips: Slip[]; field?: keyof Slip }) {
  const points = slips.filter((s) => s.month).sort((a, b) => a.year - b.year || Number(a.month) - Number(b.month));
  if (points.length < 2) return <div className="empty-chart">No hay suficientes meses para trazar una evolución.</div>;
  const values = points.map((s) => Number(s[field]) || 0); const min = Math.min(...values); const max = Math.max(...values); const range = max - min || 1;
  const coords = values.map((value, index) => `${24 + index * 552 / (values.length - 1)},${164 - (value - min) * 132 / range}`).join(" ");
  return <div className="line-wrap"><svg viewBox="0 0 600 190" role="img" aria-label="Evolución mensual"><defs><linearGradient id="fill" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stopColor="#2cd3a8" stopOpacity=".32"/><stop offset="1" stopColor="#2cd3a8" stopOpacity="0"/></linearGradient></defs><line x1="24" y1="164" x2="576" y2="164" className="axis"/><polygon points={`24,164 ${coords} 576,164`} fill="url(#fill)"/><polyline points={coords} className="trend"/>{values.map((value, index) => <circle key={index} cx={24 + index * 552 / (values.length - 1)} cy={164 - (value - min) * 132 / range} r="4"/> )}</svg><div className="chart-caption"><span>{points[0].period_label} {points[0].year}</span><strong>{money(values.at(-1))}</strong><span>{points.at(-1)?.period_label} {points.at(-1)?.year}</span></div></div>;
}

const benefitLabels: Record<string, string> = { food: "Comida", car: "Coche", insurance: "Seguros", pension: "Pensiones", other: "Otros" };

function BenefitBreakdown({ items, total }: { items: Item[]; total: number }) {
  const benefits = items.filter((item) => item.normalized_category === "in_kind" && item.item_type !== "deduction");
  const groups = Object.entries(benefitLabels).map(([key, label]) => ({
    key, label, items: benefits.filter((item) => (item.in_kind_category || "other") === key),
  })).filter((group) => group.items.length);
  if (!groups.length && !total) return null;
  return <section className="benefit-panel panel">
    <div className="benefit-head"><div><span>RETRIBUCIÓN EN ESPECIE</span><h3>Qué forma parte de tu compensación</h3></div><strong>{money(total)}</strong></div>
    <div className="benefit-grid">{groups.map((group) => {
      const value = group.items.reduce((sum, item) => sum + item.amount_cents, 0);
      return <details key={group.key} className={`benefit-card ${group.key}`}>
        <summary><span>{group.label}</span><strong>{money(value)}</strong><small>{group.items.length} concepto{group.items.length === 1 ? "" : "s"}</small></summary>
        <div>{group.items.map((item) => <p key={item.id}><span>{item.raw_label}</span><b>{money(item.amount_cents)}</b></p>)}</div>
      </details>;
    })}</div>
  </section>;
}

function Summary({ slips, items, companies, title, subtitle }: { slips: Slip[]; items: Item[]; companies: Company[]; title: string; subtitle: string }) {
  const totals = slips.reduce((a, s) => ({ gross: a.gross + s.gross_cents, net: a.net + s.net_cents, irpf: a.irpf + s.irpf_cents, ss: a.ss + s.employee_ss_cents, employer: a.employer + s.employer_ss_cents, kind: a.kind + s.in_kind_cents }), { gross: 0, net: 0, irpf: 0, ss: 0, employer: 0, kind: 0 });
  const taxRate = totals.gross ? (totals.irpf + totals.ss) / totals.gross : 0;
  return <>
    <header className="section-head"><div><p className="eyebrow">ANÁLISIS</p><h2>{title}</h2><p>{subtitle}</p></div><div className="pill">{slips.length} documentos</div></header>
    <section className="hero-grid"><Metric label="Bruto total" value={totals.gross} tone="accent" detail={slips.length === 1 ? items.filter((i) => i.item_type === "earning") : undefined}/><Metric label="Neto percibido" value={totals.net}/><Metric label="IRPF" value={totals.irpf} tone="warm" detail={slips.length === 1 ? items.filter((i) => i.normalized_category === "irpf") : undefined}/><Metric label="Seguridad Social" value={totals.ss} detail={slips.length === 1 ? items.filter((i) => i.normalized_category === "social_security") : undefined}/></section>
    <section className="insight-strip"><div><span>Tipo efectivo trabajador</span><strong>{pct.format(taxRate)}</strong></div><div><span>Retribución en especie</span><strong>{money(totals.kind)}</strong></div><div><span>Aportación empresarial SS</span><strong>{money(totals.employer)}</strong></div><div><span>Coste laboral estimado</span><strong>{money(totals.gross + totals.employer)}</strong></div></section>
    <BenefitBreakdown items={items} total={totals.kind}/>
    <section className="viz-grid"><article className="panel"><div className="panel-title"><div><span>Evolución</span><h3>Neto mensual</h3></div></div><LineChart slips={slips}/></article><article className="panel"><div className="panel-title"><div><span>Distribución</span><h3>Destino del bruto</h3></div></div><Donut center={pct.format(taxRate)} entries={[{ label: "Neto", value: totals.net, color: "#2cd3a8" }, { label: "IRPF", value: totals.irpf, color: "#ffb45c" }, { label: "Seguridad Social", value: totals.ss, color: "#6384ff" }, { label: "Especie", value: totals.kind, color: "#c27cff" }]}/></article></section>
    {slips.length > 1 && <section className="panel table-panel"><div className="panel-title"><div><span>Detalle</span><h3>Nóminas incluidas</h3></div></div><div className="table-scroll"><table><thead><tr><th>Periodo</th><th>Empresa</th><th>Tipo</th><th>Bruto</th><th>IRPF + SS</th><th>Neto</th></tr></thead><tbody>{[...slips].reverse().map((s) => <tr key={s.id}><td>{s.period_label} {s.year}</td><td>{companyName(companies, s.company_code)}</td><td><span className={`tag ${s.document_type}`}>{s.document_type}</span></td><td>{money(s.gross_cents)}</td><td>{money(s.irpf_cents + s.employee_ss_cents)}</td><td><b>{money(s.net_cents)}</b></td></tr>)}</tbody></table></div></section>}
  </>;
}

export default function App() {
  const [auth, setAuth] = useState<boolean | null>(null); const [data, setData] = useState<Data | null>(null); const [view, setView] = useState<View>("general"); const [error, setError] = useState("");
  const [slipId, setSlipId] = useState<number | null>(null); const [year, setYear] = useState<number | null>(null); const [company, setCompany] = useState(""); const [companyYear, setCompanyYear] = useState("all"); const [includeSpecial, setIncludeSpecial] = useState(true);
  async function load() { try { const result = await request<Data>("/data"); setData(result); setSlipId((id) => id ?? result.slips.at(-1)?.id ?? null); setYear((value) => value ?? result.slips.at(-1)?.year ?? null); } catch (reason) { setError(reason instanceof Error ? reason.message : "Error de carga"); } }
  useEffect(() => { request<{ authenticated: boolean }>("/auth/status").then((s) => { setAuth(s.authenticated); if (s.authenticated) load(); }).catch(() => setAuth(false)); }, []);
  const years = useMemo(() => [...new Set(data?.slips.map((s) => s.year) ?? [])].sort((a, b) => b - a), [data]);
  if (auth === null) return <div className="loading">Preparando tu panel…</div>;
  if (!auth) return <PinGate onUnlock={() => { setAuth(true); load(); }} />;
  if (!data) return <div className="loading">{error || "Cargando nóminas…"}</div>;
  const regular = (s: Slip) => includeSpecial || s.document_type === "regular";
  const selected = data.slips.find((s) => s.id === slipId) ?? data.slips.at(-1)!;
  const yearSlips = data.slips.filter((s) => s.year === year && regular(s));
  const companyCode = company || data.companies.at(-1)?.code || "";
  const companySlips = data.slips.filter((s) => s.company_code === companyCode && (companyYear === "all" || s.year === Number(companyYear)) && regular(s));
  const selectedItems = data.items.filter((item) => item.payslip_id === selected.id);
  const yearIds = new Set(yearSlips.map((slip) => slip.id));
  const yearItems = data.items.filter((item) => yearIds.has(item.payslip_id));
  const companyIds = new Set(companySlips.map((slip) => slip.id));
  const companyItems = data.items.filter((item) => companyIds.has(item.payslip_id));
  async function setReview(id: number, status: Slip["review_status"]) { await request(`/slips/${id}/review`, { method: "PATCH", body: JSON.stringify({ status }) }); setData((current) => current ? { ...current, slips: current.slips.map((s) => s.id === id ? { ...s, review_status: status } : s) } : current); }
  const pending = data.slips.filter((s) => s.review_status !== "validated");
  return <div className="shell"><aside><div className="brand"><div className="mark">N</div><div><strong>Nóminas</strong><span>Panel salarial</span></div></div><nav>{([["general","Análisis general"],["temporal","Análisis temporal"],["company","Por empresa"],["review",`Validación · ${pending.length}`]] as [View,string][]).map(([id,label]) => <button key={id} className={view === id ? "active" : ""} onClick={() => setView(id)}>{label}</button>)}</nav><div className="aside-foot"><span>2014—{Math.max(...years)}</span><button onClick={async () => { await request("/auth/logout", { method: "POST" }); setAuth(false); }}>Cerrar sesión</button></div></aside><main className="content"><div className="mobile-brand"><div className="mark">N</div><strong>Nóminas</strong></div><div className="mobile-nav">{(["general","temporal","company","review"] as View[]).map((id) => <button key={id} className={view === id ? "active" : ""} onClick={() => setView(id)}>{id === "company" ? "Empresa" : id === "review" ? `Validar (${pending.length})` : id}</button>)}</div>
  {view === "general" && <><div className="filters"><label>Nómina<select value={selected.id} onChange={(e) => setSlipId(Number(e.target.value))}>{[...data.slips].reverse().map((s) => <option key={s.id} value={s.id}>{s.period_label} {s.year} · {companyName(data.companies, s.company_code)}{s.document_type !== "regular" ? ` · ${s.document_type}` : ""}</option>)}</select></label></div><Summary slips={[selected]} items={selectedItems} companies={data.companies} title={`${selected.period_label} ${selected.year}`} subtitle={`${companyName(data.companies, selected.company_code)} · ${selected.source_filename}`}/></>}
  {view === "temporal" && <><div className="filters"><label>Año<select value={year ?? ""} onChange={(e) => setYear(Number(e.target.value))}>{years.map((y) => <option key={y}>{y}</option>)}</select></label><label className="check"><input type="checkbox" checked={includeSpecial} onChange={(e) => setIncludeSpecial(e.target.checked)}/> Incluir bonus y finiquitos</label></div><Summary slips={yearSlips} items={yearItems} companies={data.companies} title={String(year)} subtitle="Visión consolidada del año seleccionado"/></>}
  {view === "company" && <><div className="filters"><label>Empresa<select value={companyCode} onChange={(e) => setCompany(e.target.value)}>{data.companies.map((c) => <option key={c.code} value={c.code}>{c.name}</option>)}</select></label><label>Año<select value={companyYear} onChange={(e) => setCompanyYear(e.target.value)}><option value="all">Todos</option>{years.map((y) => <option key={y}>{y}</option>)}</select></label><label className="check"><input type="checkbox" checked={includeSpecial} onChange={(e) => setIncludeSpecial(e.target.checked)}/> Incluir especiales</label></div><Summary slips={companySlips} items={companyItems} companies={data.companies} title={companyName(data.companies, companyCode)} subtitle={companyYear === "all" ? "Toda la relación laboral" : `Detalle de ${companyYear}`}/></>}
  {view === "review" && <><header className="section-head"><div><p className="eyebrow">CONTROL DE CALIDAD</p><h2>Validación de importaciones</h2><p>Revisa primero los documentos con menor confianza o formatos especiales.</p></div><div className="pill">{pending.length} pendientes</div></header><section className="review-grid">{pending.length ? pending.map((s) => <article className="review-card" key={s.id}><div><span className={`tag ${s.document_type}`}>{s.document_type}</span><small>{Math.round(s.confidence * 100)}% confianza</small></div><h3>{s.period_label} {s.year} · {companyName(data.companies, s.company_code)}</h3><p>{s.source_filename}</p><dl><div><dt>Bruto</dt><dd>{money(s.gross_cents)}</dd></div><div><dt>Neto</dt><dd>{money(s.net_cents)}</dd></div><div><dt>IRPF</dt><dd>{money(s.irpf_cents)}</dd></div></dl><div className="review-actions"><button onClick={() => { setSlipId(s.id); setView("general"); }}>Abrir análisis</button><button className="approve" onClick={() => setReview(s.id, "validated")}>Validar</button></div></article>) : <div className="all-good"><strong>Todo revisado</strong><p>No quedan importaciones pendientes.</p></div>}</section></>}
  </main></div>;
}
