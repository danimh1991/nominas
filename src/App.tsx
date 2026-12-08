import { FormEvent, useEffect, useMemo, useState } from "react";

type View = "general" | "temporal" | "company" | "gross" | "import" | "settings" | "review";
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
type GroupKey = "base_salary" | "seniority" | "extra_pay" | "bonus" | "overtime" | "allowances" | "in_kind" | "other";
type GroupRule = { raw_label: string; group_key: GroupKey };
type Data = { slips: Slip[]; items: Item[]; companies: Company[]; groups: GroupRule[] };

const API = location.pathname.startsWith("/nominas") ? "/nominas/api" : "/api";
const euro = new Intl.NumberFormat("es-ES", { style: "currency", currency: "EUR" });
const pct = new Intl.NumberFormat("es-ES", { style: "percent", maximumFractionDigits: 1 });
const months = ["Ene", "Feb", "Mar", "Abr", "May", "Jun", "Jul", "Ago", "Sep", "Oct", "Nov", "Dic"];
const money = (cents: number | null | undefined) => euro.format((Number(cents) || 0) / 100);
const companyName = (companies: Company[], code: string) => companies.find((item) => item.code === code)?.name ?? code;
// Some Huawei PDFs append an extraction artefact such as "2.400,001,0000"
// to the real concept name. It is not part of the label and must not split totals.
const conceptLabel = (label: string) => label.replace(/\s+\d[\d.]*,\d+,\d{4}\s*$/, "").trim();
const grossGroups: Record<GroupKey, { label: string; color: string }> = {
  base_salary: { label: "Salario fijo", color: "#071a27" }, seniority: { label: "Antigüedad", color: "#4d6774" },
  extra_pay: { label: "Pagas extra", color: "#6384ff" }, bonus: { label: "Bonus e incentivos", color: "#ff9b45" },
  overtime: { label: "Horas Extra", color: "#ef5d73" }, allowances: { label: "Complementos y dietas", color: "#2cb7a1" },
  in_kind: { label: "Retribución en especie", color: "#a85de0" }, other: { label: "Otros", color: "#9aaab0" },
};
function inferredGroup(item: Item): GroupKey {
  const label = item.raw_label.toLowerCase();
  if (item.normalized_category === "in_kind") return "in_kind";
  if (item.normalized_category === "overtime" || /horas?\s+extra(?:s|ordinarias)?|^h\.?\s*e\.?(?:\s|$)|interv\.\s*d[ií]as\s+(?:laborables|festivos)\s+huawei/.test(label)) return "overtime";
  if (/bonus|incent|productividad|resultado/.test(label) || item.normalized_category === "bonus") return "bonus";
  if (/antig|trienio|quinquenio/.test(label)) return "seniority";
  if (item.normalized_category === "extra_pay" || /paga|diciembre|julio|beneficios/.test(label)) return "extra_pay";
  if (item.normalized_category === "allowance" || /plus|complement|teletrabajo|dieta|transporte|convenio/.test(label)) return "allowances";
  if (item.normalized_category === "salary") return "base_salary";
  return "other";
}
const groupFor = (item: Item, rules: GroupRule[]) => rules.find((rule) => rule.raw_label === item.raw_label)?.group_key || inferredGroup(item);

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const headers = init?.body instanceof FormData ? init.headers : { "content-type": "application/json", ...init?.headers };
  const response = await fetch(`${API}${path}`, { credentials: "include", ...init, headers });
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

type MetricDetail = { key: string; label: string; value: number };

function Metric({ label, value, tone = "plain", detail }: { label: string; value: number; tone?: string; detail?: MetricDetail[] }) {
  return <article className={`metric ${tone}`}>
    <span>{label}</span><strong>{money(value)}</strong>
    {detail?.length ? <details><summary>Ver desglose · {detail.length}</summary><div className="detail-list">{detail.map((item) => <div key={item.key}><span>{item.label}</span><b>{money(item.value)}</b></div>)}</div></details> : <small>Sin conceptos desglosados</small>}
  </article>;
}

type ChartDetail = { label: string; value: number };

function groupItems(items: Item[]): ChartDetail[] {
  const grouped = new Map<string, number>();
  items.forEach((item) => {
    const label = conceptLabel(item.raw_label);
    grouped.set(label, (grouped.get(label) || 0) + item.amount_cents);
  });
  return [...grouped].map(([label, value]) => ({ label, value })).sort((a, b) => b.value - a.value);
}

function asMetricDetails(details: ChartDetail[]): MetricDetail[] {
  return details.map((detail) => ({ key: detail.label, label: detail.label, value: detail.value }));
}

function Donut({ entries, center }: { entries: { label: string; value: number; color: string; details?: ChartDetail[] }[]; center: string }) {
  const [hovered, setHovered] = useState<number | null>(null);
  const total = entries.reduce((sum, item) => sum + Math.max(0, item.value), 0) || 1;
  let cursor = 0;
  const segments = entries.map((item) => {
    const length = Math.max(0, item.value) / total * 100;
    const segment = { ...item, offset: cursor, length };
    cursor += length;
    return segment;
  });
  const active = hovered === null ? null : entries[hovered];
  const activePercent = active ? active.value / total : 0;
  return <div className="donut-interactive" onMouseLeave={() => setHovered(null)}>
    <div className="donut-block"><div className="donut"><svg viewBox="0 0 42 42" role="img" aria-label="Distribución del bruto"><circle className="donut-base" cx="21" cy="21" r="15.9155"/>{segments.map((segment, index) => <circle key={segment.label} className="donut-segment" cx="21" cy="21" r="15.9155" pathLength="100" stroke={segment.color} strokeDasharray={`${segment.length} ${100 - segment.length}`} strokeDashoffset={-segment.offset} onMouseEnter={() => setHovered(index)} onFocus={() => setHovered(index)} onBlur={() => setHovered(null)} tabIndex={0} aria-label={`${segment.label}: ${money(segment.value)}, ${pct.format(segment.value / total)}`}/>)}</svg><div><strong>{active ? pct.format(activePercent) : center}</strong><span>{active?.label || "del bruto"}</span></div></div><div className="legend">{entries.map((item, index) => <div key={item.label} className={hovered === index ? "active" : ""} onMouseEnter={() => setHovered(index)} onFocus={() => setHovered(index)} onBlur={() => setHovered(null)} tabIndex={0}><i style={{ background: item.color }} /><span>{item.label}</span><b>{money(item.value)}</b></div>)}</div></div>
    {active && <div className="donut-popover"><div><i style={{ background: active.color }}/><strong>{active.label}</strong><b>{money(active.value)}</b></div><small>{pct.format(activePercent)} del bruto</small>{active.details?.length ? <ul>{active.details.map((detail, index) => <li key={`${detail.label}-${index}`}><span>{detail.label}</span><b>{money(detail.value)}</b></li>)}</ul> : <p>Importe total del concepto.</p>}</div>}
  </div>;
}

const comparableGross = (slip: Slip) => slip.net_cents + slip.irpf_cents + slip.employee_ss_cents;
const chartSeries = [
  { field: "gross", label: "Bruto", color: "#071a27", value: comparableGross },
  { field: "net", label: "Neto", color: "#19ad8a", value: (slip: Slip) => slip.net_cents },
  { field: "irpf", label: "IRPF", color: "#ed963c", value: (slip: Slip) => slip.irpf_cents },
  { field: "ss", label: "Seguridad Social", color: "#6384ff", value: (slip: Slip) => slip.employee_ss_cents },
  { field: "kind", label: "Especie", color: "#a85de0", value: (slip: Slip) => slip.in_kind_cents },
];

function MultiLineChart({ slips }: { slips: Slip[] }) {
  const [visible, setVisible] = useState(() => new Set(["gross", "net", "irpf", "ss"]));
  const [tooltip, setTooltip] = useState<{ left: number; top: number; date: string; label: string; value: number; color: string } | null>(null);
  const points = slips.filter((s) => s.month).sort((a, b) => a.year - b.year || Number(a.month) - Number(b.month));
  if (points.length < 2) return <div className="empty-chart">No hay suficientes meses para trazar una evolución.</div>;
  const active = chartSeries.filter((series) => visible.has(series.field));
  const max = Math.max(1, ...active.flatMap((series) => points.map(series.value)));
  const x = (index: number) => 38 + index * 530 / (points.length - 1);
  const y = (value: number) => 166 - value * 136 / max;
  const toggle = (field: string) => setVisible((current) => {
    const next = new Set(current); if (next.has(field)) next.delete(field); else next.add(field); return next;
  });
  return <div className="multi-chart">
    <div className="series-controls">{chartSeries.map((series) => <button key={series.field} className={visible.has(series.field) ? "active" : ""} onClick={() => toggle(series.field)} aria-pressed={visible.has(series.field)}><i style={{ background: series.color }}/>{series.label}</button>)}</div>
    {active.length ? <div className="chart-stage"><svg viewBox="0 0 600 205" role="img" aria-label="Comparativa mensual configurable">
      {[0, .5, 1].map((tick) => <g key={tick}><line x1="38" y1={y(max * tick)} x2="568" y2={y(max * tick)} className="grid-line"/><text x="34" y={y(max * tick) + 4} textAnchor="end">{Math.round(max * tick / 100)} €</text></g>)}
      {active.map((series) => {
        const values = points.map(series.value);
        const coords = values.map((value, index) => `${x(index)},${y(value)}`).join(" ");
        return <g key={series.field} className="chart-series"><polyline points={coords} style={{ stroke: series.color }}/>{values.map((value, index) => <g key={points[index].id}><circle className="visible-point" cx={x(index)} cy={y(value)} r="3.5" style={{ fill: series.color }}/><circle className="point-target" cx={x(index)} cy={y(value)} r="10" tabIndex={0} aria-label={`${points[index].period_label} ${points[index].year}, ${series.label}: ${money(value)}`} onMouseEnter={() => setTooltip({ left: x(index) / 6, top: y(value) / 2.05, date: `${points[index].period_label} ${points[index].year}`, label: series.label, value, color: series.color })} onMouseLeave={() => setTooltip(null)} onFocus={() => setTooltip({ left: x(index) / 6, top: y(value) / 2.05, date: `${points[index].period_label} ${points[index].year}`, label: series.label, value, color: series.color })} onBlur={() => setTooltip(null)}/></g>)}</g>;
      })}
    </svg>{tooltip && <div className="chart-tooltip" style={{ left: `${tooltip.left}%`, top: `${tooltip.top}%` }}><span>{tooltip.date}</span><strong><i style={{ background: tooltip.color }}/>{tooltip.label}</strong><b>{money(tooltip.value)}</b></div>}</div> : <div className="empty-chart">Activa al menos una serie para comparar.</div>}
    <div className="chart-caption"><span>{points[0].period_label} {points[0].year}</span><span>{points.at(-1)?.period_label} {points.at(-1)?.year}</span></div>
  </div>;
}

function PayrollSnapshot({ slip }: { slip: Slip }) {
  const cashGross = comparableGross(slip);
  const irpfRate = cashGross ? slip.irpf_cents / cashGross : 0;
  const ssRate = cashGross ? slip.employee_ss_cents / cashGross : 0;
  const netRate = cashGross ? slip.net_cents / cashGross : 0;
  return <article className="panel payroll-reading"><div className="panel-title"><div><span>Lectura de la nómina</span><h3>Cómo se forma el resultado</h3></div></div><div className="reading-grid">
    <div><span>Bruto comparable</span><strong>{money(cashGross)}</strong><small>Neto + IRPF + Seguridad Social</small></div>
    <div><span>IRPF + Seguridad Social</span><strong>{money(slip.irpf_cents + slip.employee_ss_cents)}</strong><small>Deducciones que explican el neto</small></div>
    <div><span>Tipo IRPF aplicado</span><strong>{pct.format(irpfRate)}</strong><small>{money(slip.irpf_cents)} retenidos</small></div>
    <div><span>Tipo de cotización</span><strong>{pct.format(ssRate)}</strong><small>{money(slip.employee_ss_cents)} a cargo del trabajador</small></div>
    <div><span>Neto sobre bruto</span><strong>{pct.format(netRate)}</strong><small>Importe que llega a cuenta</small></div>
    <div><span>Coste para la empresa</span><strong>{money(slip.gross_cents + slip.employer_ss_cents)}</strong><small>Bruto más Seguridad Social empresarial</small></div>
  </div></article>;
}

function IrpfRateChart({ slips }: { slips: Slip[] }) {
  const [tooltip, setTooltip] = useState<{ left: number; top: number; date: string; rate: number; value: number } | null>(null);
  const points = slips.filter((slip) => slip.month && comparableGross(slip) > 0).sort((a, b) => a.year - b.year || Number(a.month) - Number(b.month));
  if (points.length < 2) return null;
  const gross = points.reduce((sum, slip) => sum + comparableGross(slip), 0);
  const irpf = points.reduce((sum, slip) => sum + slip.irpf_cents, 0);
  const ss = points.reduce((sum, slip) => sum + slip.employee_ss_cents, 0);
  const weightedRate = gross ? irpf / gross : 0;
  const afterSsRate = gross > ss ? irpf / (gross - ss) : 0;
  const rates = points.map((slip) => slip.irpf_cents / comparableGross(slip));
  const max = Math.max(.01, ...rates, afterSsRate) * 1.12;
  const x = (index: number) => 38 + index * 530 / (points.length - 1);
  const y = (value: number) => 166 - value * 132 / max;
  const coords = rates.map((value, index) => `${x(index)},${y(value)}`).join(" ");
  return <section className="panel irpf-evolution"><div className="panel-title"><div><span>Fiscalidad del año</span><h3>Evolución del tipo de IRPF aplicado</h3></div><div className="rate-summary"><div><span>Media aplicada</span><strong>{pct.format(weightedRate)}</strong></div><div><span>Referencia tras SS</span><strong>{pct.format(afterSsRate)}</strong></div></div></div>
    <div className="chart-stage"><svg viewBox="0 0 600 200" role="img" aria-label="Evolución mensual del porcentaje de IRPF"><line x1="38" y1={y(afterSsRate)} x2="568" y2={y(afterSsRate)} className="average-line"/><text x="565" y={y(afterSsRate) - 7} textAnchor="end">media tras SS {pct.format(afterSsRate)}</text><polyline points={coords} className="irpf-trend"/>{rates.map((rate, index) => <g key={points[index].id}><circle className="visible-point" cx={x(index)} cy={y(rate)} r="4"/><circle className="point-target" cx={x(index)} cy={y(rate)} r="11" tabIndex={0} aria-label={`${points[index].period_label} ${points[index].year}: ${pct.format(rate)}, ${money(points[index].irpf_cents)}`} onMouseEnter={() => setTooltip({ left: x(index) / 6, top: y(rate) / 2, date: `${points[index].period_label} ${points[index].year}`, rate, value: points[index].irpf_cents })} onMouseLeave={() => setTooltip(null)} onFocus={() => setTooltip({ left: x(index) / 6, top: y(rate) / 2, date: `${points[index].period_label} ${points[index].year}`, rate, value: points[index].irpf_cents })} onBlur={() => setTooltip(null)}/></g>)}</svg>{tooltip && <div className="chart-tooltip irpf-tooltip" style={{ left: `${tooltip.left}%`, top: `${tooltip.top}%` }}><span>{tooltip.date}</span><strong>IRPF aplicado</strong><b>{pct.format(tooltip.rate)} · {money(tooltip.value)}</b></div>}</div>
    <div className="chart-caption"><span>{months[(points[0].month || 1) - 1]} · {pct.format(rates[0])}</span><span>{months[(points.at(-1)?.month || 1) - 1]} · {pct.format(rates.at(-1) || 0)}</span></div><p className="chart-note">La referencia anual estima el IRPF sobre el bruto después de descontar la Seguridad Social del trabajador; es orientativa y no sustituye un cálculo fiscal personal.</p>
  </section>;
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
      const details = groupItems(group.items);
      return <details key={group.key} className={`benefit-card ${group.key}`}>
        <summary><span>{group.label}</span><strong>{money(value)}</strong><small>{details.length} concepto{details.length === 1 ? "" : "s"}</small></summary>
        <div>{details.map((detail) => <p key={detail.label}><span>{detail.label}</span><b>{money(detail.value)}</b></p>)}</div>
      </details>;
    })}</div>
  </section>;
}

function GrossAnalysis({ slips, items, companies, groups }: { slips: Slip[]; items: Item[]; companies: Company[]; groups: GroupRule[] }) {
  const [company, setCompany] = useState("all");
  const [period, setPeriod] = useState("all");
  const years = [...new Set(slips.map((slip) => slip.year))].sort((a, b) => b - a);
  const filtered = slips.filter((slip) => (company === "all" || slip.company_code === company) && (period === "all" || slip.year === Number(period)));
  const ids = new Set(filtered.map((slip) => slip.id));
  const earnings = items.filter((item) => ids.has(item.payslip_id) && item.item_type !== "deduction" && (item.item_type === "earning" || item.normalized_category === "in_kind"));
  const grouped = (Object.keys(grossGroups) as GroupKey[]).map((key) => {
    const members = earnings.filter((item) => groupFor(item, groups) === key);
    return { key, ...grossGroups[key], value: members.reduce((sum, item) => sum + item.amount_cents, 0), details: groupItems(members) };
  }).filter((group) => group.value !== 0);
  const cash = grouped.filter((group) => group.key !== "in_kind").reduce((sum, group) => sum + group.value, 0);
  const inKind = grouped.find((group) => group.key === "in_kind")?.value || 0;
  const reportedCash = filtered.reduce((sum, slip) => sum + comparableGross(slip), 0);
  const total = reportedCash + inKind;
  const difference = cash - reportedCash;
  return <>
    <div className="filters"><label>Empresa<select value={company} onChange={(event) => setCompany(event.target.value)}><option value="all">Todas las empresas</option>{companies.map((entry) => <option key={entry.code} value={entry.code}>{entry.name}</option>)}</select></label><label>Periodo<select value={period} onChange={(event) => setPeriod(event.target.value)}><option value="all">Toda la trayectoria</option>{years.map((value) => <option key={value}>{value}</option>)}</select></label></div>
    <header className="section-head"><div><p className="eyebrow">ORIGEN DE LOS INGRESOS</p><h2>Análisis del bruto</h2><p>{company === "all" ? "Todas las empresas" : companyName(companies, company)} · {period === "all" ? "Toda la trayectoria" : period}</p></div><div className="pill">{filtered.length} documentos</div></header>
    <section className="hero-grid gross-hero"><Metric label="Bruto monetario" value={reportedCash} tone="accent"/><Metric label="Generado en especie" value={inKind}/><Metric label="Compensación total" value={total} tone="warm"/><Metric label="Diferencia al clasificar" value={difference}/></section>
    {Math.abs(difference) > 100 && <p className="reconciliation-note">Los conceptos desglosados difieren {money(Math.abs(difference))} del bruto monetario de las nóminas. El total principal usa siempre el importe conciliado con neto, IRPF y Seguridad Social.</p>}
    <section className="viz-grid"><article className="panel"><div className="panel-title"><div><span>Evolución</span><h3>Bruto y especie por nómina</h3></div></div><MultiLineChart slips={filtered}/></article><article className="panel"><div className="panel-title"><div><span>Composición</span><h3>De dónde viene el bruto</h3></div></div><Donut center={total ? pct.format(inKind / total) : "0 %"} entries={grouped.filter((group) => group.value > 0).map((group) => ({ label: group.label, value: group.value, color: group.color, details: group.details }))}/></article></section>
    <section className="gross-group-grid">{grouped.map((group) => <details key={group.key} className="panel gross-group"><summary><i style={{ background: group.color }}/><span>{group.label}</span><strong>{money(group.value)}</strong><small>{total ? pct.format(group.value / total) : "0 %"}</small></summary><div>{group.details.map((detail) => <p key={detail.label}><span>{detail.label}</span><b>{money(detail.value)}</b></p>)}</div></details>)}</section>
  </>;
}

function Preferences({ items, groups, onChange }: { items: Item[]; groups: GroupRule[]; onChange: (label: string, key: GroupKey) => Promise<void> }) {
  const [search, setSearch] = useState("");
  const concepts = new Map<string, Item[]>();
  items.filter((item) => item.item_type !== "deduction" && (item.item_type === "earning" || item.normalized_category === "in_kind")).forEach((item) => {
    const label = conceptLabel(item.raw_label);
    concepts.set(label, [...(concepts.get(label) || []), item]);
  });
  const unique = [...concepts].map(([label, members]) => ({ label, members }))
    .filter((entry) => entry.label.toLowerCase().includes(search.toLowerCase())).sort((a, b) => a.label.localeCompare(b.label, "es"));
  return <><div className="settings-section-head"><div><h3>Agrupación de conceptos</h3><p>Decide cómo se agrupa cada concepto en el análisis del bruto.</p></div><span className="pill">{unique.length} conceptos</span></div><div className="preference-search"><input value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Buscar concepto…"/></div><section className="panel preference-list">{unique.map(({ label, members }) => {
    const item = members[0];
    const rawLabels = [...new Set(members.map((member) => member.raw_label))];
    return <label key={label}><span><b>{label}</b><small>{rawLabels.length > 1 ? `${rawLabels.length} variantes reagrupadas · ` : ""}Sugerencia automática: {grossGroups[inferredGroup(item)].label}</small></span><select value={groupFor(item, groups)} onChange={(event) => Promise.all(rawLabels.map((rawLabel) => onChange(rawLabel, event.target.value as GroupKey)))}>{(Object.keys(grossGroups) as GroupKey[]).map((key) => <option key={key} value={key}>{grossGroups[key].label}</option>)}</select></label>;
  })}</section></>;
}

function CompanyRow({ company, onRename }: { company: Company; onRename: (code: string, name: string) => Promise<void> }) {
  const [name, setName] = useState(company.name);
  const [saving, setSaving] = useState(false);
  const changed = name.trim() !== company.name;
  return <div className="company-row"><code>{company.code}</code><input aria-label={`Nombre de ${company.code}`} value={name} onChange={(event) => setName(event.target.value)}/><button disabled={!changed || name.trim().length < 2 || saving} onClick={async () => { setSaving(true); try { await onRename(company.code, name.trim()); } finally { setSaving(false); } }}>{saving ? "Guardando…" : "Guardar"}</button></div>;
}

function CompaniesSettings({ companies, onAdd, onRename }: { companies: Company[]; onAdd: (code: string, name: string) => Promise<void>; onRename: (code: string, name: string) => Promise<void> }) {
  const [code, setCode] = useState("");
  const [name, setName] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  async function submit(event: FormEvent) {
    event.preventDefault(); setBusy(true); setError("");
    try { await onAdd(code, name); setCode(""); setName(""); }
    catch (reason) { setError(reason instanceof Error ? reason.message : "No se pudo añadir la empresa"); }
    finally { setBusy(false); }
  }
  return <section className="settings-companies"><div className="settings-section-head"><div><h3>Empresas y códigos</h3><p>El código identifica la empresa en el nombre del PDF y no cambia después de crearla.</p></div><span className="pill">{companies.length} empresas</span></div><div className="panel company-list">{companies.map((company) => <CompanyRow key={company.code} company={company} onRename={onRename}/>)}</div><form className="panel company-form" onSubmit={submit}><div><label htmlFor="company-code">Código</label><input id="company-code" value={code} onChange={(event) => setCode(event.target.value.toUpperCase().replace(/[^A-Z0-9]/g, ""))} minLength={2} maxLength={12} placeholder="NUE" required/></div><div><label htmlFor="company-name">Nombre visible</label><input id="company-name" value={name} onChange={(event) => setName(event.target.value)} minLength={2} maxLength={80} placeholder="Nueva empresa" required/></div><button disabled={busy}>{busy ? "Añadiendo…" : "Añadir empresa"}</button>{error && <p className="error">{error}</p>}</form></section>;
}

function SettingsPage({ data, onGroupChange, onAddCompany, onRenameCompany }: { data: Data; onGroupChange: (label: string, key: GroupKey) => Promise<void>; onAddCompany: (code: string, name: string) => Promise<void>; onRenameCompany: (code: string, name: string) => Promise<void> }) {
  return <><header className="section-head"><div><p className="eyebrow">AJUSTES</p><h2>Configuración</h2><p>Gestiona empresas y conserva tus reglas de categorización para futuras nóminas.</p></div></header><CompaniesSettings companies={data.companies} onAdd={onAddCompany} onRename={onRenameCompany}/><Preferences items={data.items} groups={data.groups} onChange={onGroupChange}/></>;
}

type ImportResult = { id: number; review_status: Slip["review_status"]; confidence: number; notes?: string | null; item_count: number };

function ImportPayroll({ onImported, onOpen }: { onImported: (id: number) => Promise<void>; onOpen: () => void }) {
  const [file, setFile] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [result, setResult] = useState<ImportResult | null>(null);
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!file) return;
    setBusy(true); setError(""); setResult(null);
    const body = new FormData(); body.append("file", file);
    try { const imported = await request<ImportResult>("/import", { method: "POST", body }); await onImported(imported.id); setResult(imported); }
    catch (reason) { setError(reason instanceof Error ? reason.message : "No se pudo importar la nómina"); }
    finally { setBusy(false); }
  }
  return <><header className="section-head"><div><p className="eyebrow">NUEVO DOCUMENTO</p><h2>Importar nómina</h2><p>Adjunta el PDF y se aplicarán las mismas reglas de extracción y categorización del histórico.</p></div></header><section className="panel import-panel"><form onSubmit={submit}><label className="file-picker"><input type="file" accept="application/pdf,.pdf" onChange={(event) => { setFile(event.target.files?.[0] || null); setResult(null); setError(""); }}/><span>{file ? file.name : "Seleccionar PDF"}</span><small>{file ? `${(file.size / 1024 / 1024).toFixed(2)} MB` : "PDF de hasta 10 MB"}</small></label><div className="filename-rule"><strong>Nombre requerido</strong><code>AAAA_MM_COD_RECIBO_NOMINA.pdf</code><p>Ejemplo: <code>2026_12_HCL_RECIBO_NOMINA.pdf</code>. Para bonus usa <code>Bonus</code>; para finiquito, <code>XX</code>.</p></div><button className="primary-action" disabled={!file || busy}>{busy ? "Analizando e importando…" : "Importar nómina"}</button></form>{error && <div className="import-message error-box"><strong>No se ha importado</strong><p>{error}</p></div>}{result && <div className={`import-message ${result.review_status === "needs_review" ? "warning-box" : "success-box"}`}><strong>PDF importado · {Math.round(result.confidence * 100)}% de confianza</strong><p>{result.notes || `${result.item_count} conceptos detectados. La nómina está lista para validación.`}</p><button onClick={onOpen}>Abrir nómina</button></div>}</section></>;
}

function Summary({ slips, items, companies, title, subtitle, mode }: { slips: Slip[]; items: Item[]; companies: Company[]; title: string; subtitle: string; mode: "general" | "temporal" | "company" }) {
  const totals = slips.reduce((a, s) => ({ gross: a.gross + comparableGross(s), payrollGross: a.payrollGross + s.gross_cents, net: a.net + s.net_cents, irpf: a.irpf + s.irpf_cents, ss: a.ss + s.employee_ss_cents, employer: a.employer + s.employer_ss_cents, kind: a.kind + s.in_kind_cents }), { gross: 0, payrollGross: 0, net: 0, irpf: 0, ss: 0, employer: 0, kind: 0 });
  const taxRate = totals.gross ? (totals.irpf + totals.ss) / totals.gross : 0;
  const grossItems = items.filter((item) => item.item_type === "earning" && item.normalized_category !== "in_kind");
  const irpfItems = items.filter((item) => item.normalized_category === "irpf" && item.item_type === "deduction");
  const ssItems = items.filter((item) => item.normalized_category === "social_security" && item.item_type === "deduction");
  const metricDetails = (source: Item[]) => asMetricDetails(groupItems(source));
  const netByPeriod = new Map<string, number>();
  [...slips].sort((a, b) => b.year - a.year || Number(b.month) - Number(a.month)).forEach((slip) => {
    const label = `${slip.period_label} ${slip.year}`;
    netByPeriod.set(label, (netByPeriod.get(label) || 0) + slip.net_cents);
  });
  const netDetails = [...netByPeriod].map(([label, value]) => ({ label, value }));
  const irpfDetails = groupItems(irpfItems);
  const ssDetails = groupItems(ssItems);
  return <>
    <header className="section-head"><div><p className="eyebrow">ANÁLISIS</p><h2>{title}</h2><p>{subtitle}</p></div><div className="pill">{slips.length} documentos</div></header>
    <section className="hero-grid"><Metric label="Bruto total" value={totals.gross} tone="accent" detail={metricDetails(grossItems)}/><Metric label="Neto percibido" value={totals.net} detail={asMetricDetails(netDetails)}/><Metric label="IRPF" value={totals.irpf} tone="warm" detail={metricDetails(irpfItems)}/><Metric label="Seguridad Social" value={totals.ss} detail={metricDetails(ssItems)}/></section>
    <section className="insight-strip"><div><span>Tipo efectivo trabajador</span><strong>{pct.format(taxRate)}</strong></div><div><span>Retribución en especie</span><strong>{money(totals.kind)}</strong></div><div><span>Aportación empresarial SS</span><strong>{money(totals.employer)}</strong></div><div><span>Coste laboral estimado</span><strong>{money(totals.payrollGross + totals.employer)}</strong></div></section>
    <BenefitBreakdown items={items} total={totals.kind}/>
    <section className="viz-grid">{mode === "general" ? <PayrollSnapshot slip={slips[0]}/> : mode === "temporal" ? <IrpfRateChart slips={slips}/> : <article className="panel"><div className="panel-title"><div><span>Evolución</span><h3>Comparativa mensual</h3></div></div><MultiLineChart slips={slips}/></article>}<article className="panel"><div className="panel-title"><div><span>Distribución</span><h3>Bruto − IRPF − SS = Neto</h3></div></div><Donut center={pct.format(taxRate)} entries={[{ label: "Neto", value: totals.net, color: "#2cd3a8", details: netDetails }, { label: "IRPF", value: totals.irpf, color: "#ffb45c", details: irpfDetails }, { label: "Seguridad Social", value: totals.ss, color: "#6384ff", details: ssDetails }]}/></article></section>
    {mode === "temporal" && <article className="panel annual-comparison"><div className="panel-title"><div><span>Evolución</span><h3>Comparativa mensual</h3></div></div><MultiLineChart slips={slips}/></article>}
    {slips.length > 1 && <section className="panel table-panel"><div className="panel-title"><div><span>Detalle</span><h3>Nóminas incluidas</h3></div></div><div className="table-scroll"><table><thead><tr><th>Periodo</th><th>Empresa</th><th>Tipo</th><th>Bruto</th><th>IRPF + SS</th><th>Neto</th></tr></thead><tbody>{[...slips].reverse().map((s) => <tr key={s.id}><td>{s.period_label} {s.year}</td><td>{companyName(companies, s.company_code)}</td><td><span className={`tag ${s.document_type}`}>{s.document_type}</span></td><td>{money(comparableGross(s))}</td><td>{money(s.irpf_cents + s.employee_ss_cents)}</td><td><b>{money(s.net_cents)}</b></td></tr>)}</tbody></table></div></section>}
  </>;
}

export default function App() {
  const [auth, setAuth] = useState<boolean | null>(null); const [data, setData] = useState<Data | null>(null); const [view, setView] = useState<View>("general"); const [error, setError] = useState("");
  const [slipId, setSlipId] = useState<number | null>(null); const [year, setYear] = useState<number | "all" | null>(null); const [company, setCompany] = useState(""); const [companyYear, setCompanyYear] = useState("all"); const [includeSpecial, setIncludeSpecial] = useState(true);
  async function load() { try { const result = await request<Data>("/data"); setData({ ...result, groups: result.groups || [] }); setSlipId((id) => id ?? result.slips.at(-1)?.id ?? null); setYear((value) => value ?? result.slips.at(-1)?.year ?? null); } catch (reason) { setError(reason instanceof Error ? reason.message : "Error de carga"); } }
  useEffect(() => { request<{ authenticated: boolean }>("/auth/status").then((s) => { setAuth(s.authenticated); if (s.authenticated) load(); }).catch(() => setAuth(false)); }, []);
  const years = useMemo(() => [...new Set(data?.slips.map((s) => s.year) ?? [])].sort((a, b) => b - a), [data]);
  if (auth === null) return <div className="loading">Preparando tu panel…</div>;
  if (!auth) return <PinGate onUnlock={() => { setAuth(true); load(); }} />;
  if (!data) return <div className="loading">{error || "Cargando nóminas…"}</div>;
  const regular = (s: Slip) => includeSpecial || s.document_type === "regular";
  const selected = data.slips.find((s) => s.id === slipId) ?? data.slips.at(-1)!;
  const yearSlips = data.slips.filter((s) => (year === "all" || s.year === year) && regular(s));
  const companyCode = company || data.companies.at(-1)?.code || "";
  const companySlips = data.slips.filter((s) => s.company_code === companyCode && (companyYear === "all" || s.year === Number(companyYear)) && regular(s));
  const selectedItems = data.items.filter((item) => item.payslip_id === selected.id);
  const yearIds = new Set(yearSlips.map((slip) => slip.id));
  const yearItems = data.items.filter((item) => yearIds.has(item.payslip_id));
  const companyIds = new Set(companySlips.map((slip) => slip.id));
  const companyItems = data.items.filter((item) => companyIds.has(item.payslip_id));
  async function setReview(id: number, status: Slip["review_status"]) { await request(`/slips/${id}/review`, { method: "PATCH", body: JSON.stringify({ status }) }); setData((current) => current ? { ...current, slips: current.slips.map((s) => s.id === id ? { ...s, review_status: status } : s) } : current); }
  async function setConceptGroup(raw_label: string, group_key: GroupKey) { await request("/preferences/concepts", { method: "PUT", body: JSON.stringify({ raw_label, group_key }) }); setData((current) => current ? { ...current, groups: [...current.groups.filter((rule) => rule.raw_label !== raw_label), { raw_label, group_key }] } : current); }
  async function addCompany(code: string, name: string) { const company = await request<Company>("/companies", { method: "POST", body: JSON.stringify({ code, name }) }); setData((current) => current ? { ...current, companies: [...current.companies, company] } : current); }
  async function renameCompany(code: string, name: string) { const company = await request<Company>(`/companies/${encodeURIComponent(code)}`, { method: "PUT", body: JSON.stringify({ name }) }); setData((current) => current ? { ...current, companies: current.companies.map((entry) => entry.code === code ? company : entry) } : current); }
  const pending = data.slips.filter((s) => s.review_status !== "validated");
  return <div className="shell"><aside><div className="brand"><div className="mark">N</div><div><strong>Nóminas</strong><span>Panel salarial</span></div></div><nav>{([["general","Análisis general"],["temporal","Análisis anual"],["company","Por empresa"],["gross","Análisis del bruto"],["import","Importar nómina"],["settings","Ajustes"],["review",`Validación · ${pending.length}`]] as [View,string][]).map(([id,label]) => <button key={id} className={view === id ? "active" : ""} onClick={() => setView(id)}>{label}</button>)}</nav><div className="aside-foot"><span>2014—{Math.max(...years)}</span><button onClick={async () => { await request("/auth/logout", { method: "POST" }); setAuth(false); }}>Cerrar sesión</button></div></aside><main className="content"><div className="mobile-brand"><div className="mark">N</div><strong>Nóminas</strong></div><div className="mobile-nav">{(["general","temporal","company","gross","import","settings","review"] as View[]).map((id) => <button key={id} className={view === id ? "active" : ""} onClick={() => setView(id)}>{id === "temporal" ? "Anual" : id === "company" ? "Empresa" : id === "gross" ? "Bruto" : id === "import" ? "Importar" : id === "settings" ? "Ajustes" : id === "review" ? `Validar (${pending.length})` : id}</button>)}</div>
  {view === "general" && <><div className="filters"><label>Nómina<select value={selected.id} onChange={(e) => setSlipId(Number(e.target.value))}>{[...data.slips].reverse().map((s) => <option key={s.id} value={s.id}>{s.period_label} {s.year} · {companyName(data.companies, s.company_code)}{s.document_type !== "regular" ? ` · ${s.document_type}` : ""}</option>)}</select></label></div><Summary mode="general" slips={[selected]} items={selectedItems} companies={data.companies} title={`${selected.period_label} ${selected.year}`} subtitle={`${companyName(data.companies, selected.company_code)} · ${selected.source_filename}`}/></>}
  {view === "temporal" && <><div className="filters"><label>Periodo<select value={year ?? ""} onChange={(e) => setYear(e.target.value === "all" ? "all" : Number(e.target.value))}><option value="all">Toda la trayectoria</option>{years.map((y) => <option key={y}>{y}</option>)}</select></label><label className="check"><input type="checkbox" checked={includeSpecial} onChange={(e) => setIncludeSpecial(e.target.checked)}/> Incluir bonus y finiquitos</label></div><Summary mode="temporal" slips={yearSlips} items={yearItems} companies={data.companies} title={year === "all" ? "Toda la trayectoria" : String(year)} subtitle={year === "all" ? "Todo lo cobrado y pagado durante tu vida laboral" : "Visión consolidada del año seleccionado"}/></>}
  {view === "company" && <><div className="filters"><label>Empresa<select value={companyCode} onChange={(e) => setCompany(e.target.value)}>{data.companies.map((c) => <option key={c.code} value={c.code}>{c.name}</option>)}</select></label><label>Año<select value={companyYear} onChange={(e) => setCompanyYear(e.target.value)}><option value="all">Todos</option>{years.map((y) => <option key={y}>{y}</option>)}</select></label><label className="check"><input type="checkbox" checked={includeSpecial} onChange={(e) => setIncludeSpecial(e.target.checked)}/> Incluir especiales</label></div><Summary mode="company" slips={companySlips} items={companyItems} companies={data.companies} title={companyName(data.companies, companyCode)} subtitle={companyYear === "all" ? "Toda la relación laboral" : `Detalle de ${companyYear}`}/></>}
  {view === "gross" && <GrossAnalysis slips={data.slips} items={data.items} companies={data.companies} groups={data.groups}/>}
  {view === "import" && <ImportPayroll onImported={async (id) => { await load(); setSlipId(id); }} onOpen={() => setView("general")}/>}
  {view === "settings" && <SettingsPage data={data} onGroupChange={setConceptGroup} onAddCompany={addCompany} onRenameCompany={renameCompany}/>}
  {view === "review" && <><header className="section-head"><div><p className="eyebrow">CONTROL DE CALIDAD</p><h2>Validación de importaciones</h2><p>Revisa primero los documentos con menor confianza o formatos especiales.</p></div><div className="pill">{pending.length} pendientes</div></header><section className="review-grid">{pending.length ? pending.map((s) => <article className="review-card" key={s.id}><div><span className={`tag ${s.document_type}`}>{s.document_type}</span><small>{Math.round(s.confidence * 100)}% confianza</small></div><h3>{s.period_label} {s.year} · {companyName(data.companies, s.company_code)}</h3><p>{s.source_filename}</p><dl><div><dt>Bruto</dt><dd>{money(s.gross_cents)}</dd></div><div><dt>Neto</dt><dd>{money(s.net_cents)}</dd></div><div><dt>IRPF</dt><dd>{money(s.irpf_cents)}</dd></div></dl><div className="review-actions"><button onClick={() => { setSlipId(s.id); setView("general"); }}>Abrir análisis</button><button className="approve" onClick={() => setReview(s.id, "validated")}>Validar</button></div></article>) : <div className="all-good"><strong>Todo revisado</strong><p>No quedan importaciones pendientes.</p></div>}</section></>}
  </main></div>;
}
