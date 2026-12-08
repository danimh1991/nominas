import { extractText } from "unpdf";

export type ImportedItem = {
  label: string;
  category: string;
  itemType: "earning" | "deduction" | "informative";
  cents: number;
  inKind: "food" | "car" | "insurance" | "pension" | "other" | null;
};

export type ImportedSlip = {
  sourceKey: string;
  sourceFilename: string;
  year: number;
  month: number | null;
  periodLabel: string;
  companyCode: string;
  documentType: "regular" | "bonus" | "settlement" | "extra";
  grossCents: number;
  netCents: number;
  irpfCents: number;
  employeeSsCents: number;
  employerSsCents: number;
  cashEarningsCents: number;
  inKindCents: number;
  taxableBaseCents: number;
  ssBaseCents: number;
  totalDeductionsCents: number;
  confidence: number;
  reviewStatus: "pending" | "needs_review";
  notes: string | null;
  items: ImportedItem[];
};

const moneyPattern = /(?<!\d)(-?(?:\d{1,3}(?:[. ]\d{3})+|\d{1,6}),\d{2}-?|-?\d{1,6}[.]\d{2}-?)(?!\d)/g;
const filenamePattern = /(?<year>20\d{2})_(?<period>\d{2}|Bonus|XX|Extra)_(?<company>[A-Z0-9]{2,12})_RECIBO_NOMINA/i;
const monthLabels = ["", "Enero", "Febrero", "Marzo", "Abril", "Mayo", "Junio", "Julio", "Agosto", "Septiembre", "Octubre", "Noviembre", "Diciembre"];

function toCents(value: string) {
  const trimmed = value.trim().replaceAll(" ", "");
  const negative = trimmed.startsWith("-") || trimmed.endsWith("-");
  const unsigned = trimmed.replace(/^-|-$/g, "");
  const normalized = unsigned.includes(",") ? unsigned.replaceAll(".", "").replace(",", ".") : unsigned;
  return Math.round(Number(normalized) * 100) * (negative ? -1 : 1);
}

function amounts(line: string) {
  return [...line.matchAll(moneyPattern)].map((match) => toCents(match[0]));
}

function cleanLabel(value: string) {
  return value.replace(/^[\d\s,.*%-]+/, "").replace(/\s+/g, " ").replace(/^[ .|-]+|[ .|-]+$/g, "").slice(0, 180);
}

function classify(label: string): Pick<ImportedItem, "category" | "itemType" | "inKind"> {
  const low = label.toLocaleLowerCase("es");
  if (low.includes("ayuda comida")) return { category: "allowance", itemType: "earning", inKind: null };
  let inKind: ImportedItem["inKind"] = null;
  if (["comida", "restaurante", "tick rest", "ticket rest"].some((key) => low.includes(key))) inKind = "food";
  else if (low.includes("coche")) inKind = "car";
  else if (["seguro", "seg. med", "seg.med", "seg med"].some((key) => low.includes(key))) inKind = "insurance";
  else if (["pensi", "jubil", "seg. jub", "seg.jub"].some((key) => low.includes(key))) inKind = "pension";
  if (inKind) return { category: "in_kind", itemType: "earning", inKind };
  if (/\bhoras?\s+extra(?:s|ordinarias)?\b/.test(low) || /^h\.?\s*e\.?(?:\s|$)/.test(low) || /interv\.\s*d[ií]as\s+(?:laborables|festivos)\s+huawei/.test(low)) return { category: "overtime", itemType: "earning", inKind: null };
  if (["retenci", "tributaci", "ingreso a cuenta"].some((key) => low.includes(key)) || low.trim().startsWith("irpf")) return { category: "irpf", itemType: "deduction", inKind: null };
  if (["conting", "cont. comunes", "trab. cont", "desempleo", "formaci", "mei", "solidaridad", "cotiz", "cuota s.s", "h.extra"].some((key) => low.includes(key))) {
    const informative = ["empresa", "empr.", "aportaci"].some((key) => low.includes(key));
    return { category: "social_security", itemType: informative ? "informative" : "deduction", inKind: null };
  }
  if (["reembolso", "dieta", "gastos", "transporte"].some((key) => low.includes(key))) return { category: "allowance", itemType: "earning", inKind: null };
  if (["bonus", "pay for results", "incentivo", "productividad"].some((key) => low.includes(key))) return { category: "bonus", itemType: "earning", inKind: null };
  if (["paga", "prorrata", "diciembre", "julio", "beneficios", "vacaciones"].some((key) => low.includes(key))) return { category: "extra_pay", itemType: "earning", inKind: null };
  if (["ajuste", "descuento", "deducciones", "anticipo", "dcto"].some((key) => low.includes(key))) return { category: "adjustment", itemType: "deduction", inKind: null };
  return { category: "salary", itemType: "earning", inKind: null };
}

const itemKeywords = ["salario", "mejora", "actividad", "plus", "pluses", "complement", "paga", "prorrata", "bonus", "incent", "productividad", "reembolso", "dieta", "comida", "ticket", "coche", "seguro", "seg. med", "seg.med", "pensi", "jubil", "transporte", "irpf", "retenci", "tributaci", "cotizaci", "conting", "desempleo", "formaci", "ajuste", "descuento", "dcto", "interv"];

function looseItems(lines: string[]) {
  const result: ImportedItem[] = [];
  for (const line of lines) {
    const values = amounts(line);
    if (!values.length || !itemKeywords.some((key) => line.toLocaleLowerCase("es").includes(key))) continue;
    const label = cleanLabel(line.replace(moneyPattern, " "));
    if (label.length < 3) continue;
    result.push({ label, cents: Math.abs(values.at(-1)!), ...classify(label) });
  }
  return result;
}

function ofgItems(lines: string[]) {
  const result = looseItems(lines);
  for (const line of lines) {
    const values = amounts(line);
    if (values.length >= 3 && /(\d{1,2}[,.]\d{1,2})\s*%/.test(line)) {
      result.push({ label: "Retención I.R.P.F.", category: "irpf", itemType: "deduction", cents: Math.abs(values.at(-1)!), inKind: null });
      break;
    }
  }
  const rates: Record<string, string> = { "4,70": "Contingencias comunes", "1,60": "Desempleo", "0,10": "Formación profesional" };
  for (const line of lines) {
    const normalized = line.replace(/[. ]/g, "");
    const values = amounts(line);
    for (const [rate, label] of Object.entries(rates)) {
      if (normalized.includes(rate) && values.length >= 3) result.push({ label, category: "social_security", itemType: "deduction", cents: Math.abs(values.at(-1)!), inKind: null });
    }
  }
  return result;
}

function hclItems(pageTexts: string[]) {
  return pageTexts.flatMap((page) => {
    const lines = page.split(/\r?\n/).map((line) => line.replace(/\s+/g, " ").trim()).filter(Boolean);
    const end = lines.findIndex((line) => line.toLocaleUpperCase("es").includes("DETERMINACI"));
    return looseItems(end >= 0 ? lines.slice(0, end) : lines);
  });
}

function avaloqItems(pageTexts: string[]) {
  const result: ImportedItem[] = [];
  for (const page of pageTexts) for (const line of page.split(/\r?\n/).map((value) => value.replace(/\s+/g, " ").trim()).filter(Boolean)) {
    const values = amounts(line);
    const low = line.toLocaleLowerCase("es");
    if (!values.length || !(line.includes("*") || ((low.includes("cotiz") || low.includes("tributaci")) && line.includes("(")))) continue;
    const label = cleanLabel(line.replace(moneyPattern, " "));
    if (label.length >= 3) result.push({ label, cents: Math.abs(values.at(-1)!), ...classify(label) });
  }
  return result;
}

function pipeItems(lines: string[]) {
  const result: ImportedItem[] = [];
  let inTable = false;
  let informative = false;
  for (const line of lines) {
    const upper = line.toLocaleUpperCase("es");
    if (upper.includes("CONCEPTO") && upper.includes("DEVENGOS")) { inTable = true; continue; }
    if (!inTable) continue;
    if (upper.includes("INFORMATIVAS")) { informative = true; continue; }
    if (upper.includes("BASE.TEORI") || upper.includes("BASE TEORI")) break;
    if (!line.includes("|")) continue;
    const parts = line.split("|").map((part) => part.trim());
    if (parts.length < 4) continue;
    const label = cleanLabel(parts[1] || "");
    const quantity = amounts(parts[3] || "");
    const earnings = amounts(parts[4] || "");
    const deductions = amounts(parts[5] || "");
    const value = earnings.at(-1) ?? deductions.at(-1) ?? (informative ? quantity.at(-1) : 0) ?? 0;
    if (!label || !value) continue;
    const item = { label, cents: Math.abs(value), ...classify(label) };
    if (deductions.length && !earnings.length) item.itemType = "deduction";
    if (informative) item.itemType = "informative";
    result.push(item);
  }
  return result;
}

function totalsFromSummary(lines: string[]): [number, number] | null {
  for (let index = 0; index < lines.length; index += 1) {
    const normalized = lines[index].toLocaleUpperCase("es").normalize("NFD").replace(/\p{Diacritic}/gu, "");
    if (!normalized.includes("T. DEVENGADO") && !normalized.includes("TOTAL DEVENG")) continue;
    const found = lines.slice(index, index + 4).flatMap(amounts);
    if (found.length >= 2) {
      const gross = found.at(-2)!;
      const deductions = found.at(-1)!;
      if (gross > 0 && deductions >= 0) return [gross, deductions];
    }
  }
  return null;
}

function inferredTotals(lines: string[]): [number, number] | null {
  const values = lines.flatMap(amounts).filter((value) => value > 0);
  let best: [number, number, number] | null = null;
  for (let i = 0; i < values.length; i += 1) {
    const gross = values[i];
    if (gross < 10_000) continue;
    for (let j = i + 1; j < Math.min(i + 18, values.length); j += 1) {
      const deduction = values[j];
      if (deduction >= gross) continue;
      for (const net of values.slice(j + 1, j + 12)) {
        if (Math.abs(gross - deduction - net) <= 3 && (!best || gross > best[0])) best = [gross, deduction, net];
      }
    }
  }
  return best ? [best[0], best[1]] : null;
}

function huaweiTotals(lines: string[]): [number, number] | null {
  for (let index = 0; index < lines.length - 1; index += 1) {
    const row = amounts(lines[index]);
    const following = amounts(lines[index + 1]);
    if (row.length < 6 || !following.length) continue;
    const deductions = row.at(-1)!;
    const gross = deductions + following[0];
    if (gross > 0 && deductions >= 0 && row.slice(0, -1).some((value) => Math.abs(value - gross) <= 3)) return [gross, deductions];
  }
  return null;
}

function dedupeItems(items: ImportedItem[]) {
  const seen = new Set<string>();
  return items.filter((item) => {
    const key = `${item.label}|${item.category}|${item.itemType}|${item.cents}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function readFilename(filename: string) {
  const match = filenamePattern.exec(filename);
  if (!match?.groups) throw new Error("El nombre debe seguir el formato AAAA_MM_COD_RECIBO_NOMINA.pdf");
  const year = Number(match.groups.year);
  const rawPeriod = match.groups.period;
  const companyCode = match.groups.company.toLocaleUpperCase("es");
  const month = /^\d{2}$/.test(rawPeriod) ? Number(rawPeriod) : null;
  if (month !== null && (month < 1 || month > 12)) throw new Error("El mes del nombre del PDF debe estar entre 01 y 12");
  const lowerPeriod = rawPeriod.toLocaleLowerCase("es");
  const documentType: ImportedSlip["documentType"] = month ? "regular" : lowerPeriod === "bonus" ? "bonus" : lowerPeriod === "extra" ? "extra" : "settlement";
  const periodLabel = month ? monthLabels[month] : documentType === "bonus" ? "Bonus" : documentType === "extra" ? "Extra" : "Finiquito";
  return { year, month, companyCode, documentType, periodLabel };
}

export async function parsePayrollPdf(file: File): Promise<ImportedSlip> {
  const metadata = readFilename(file.name);
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (bytes.length < 5 || new TextDecoder().decode(bytes.slice(0, 5)) !== "%PDF-") throw new Error("El archivo seleccionado no es un PDF válido");
  const extracted = await extractText(bytes);
  const pageTexts = Array.isArray(extracted.text) ? extracted.text : [extracted.text];
  const text = pageTexts.join("\n");
  if (!text.trim()) throw new Error("El PDF no contiene texto extraíble; necesita OCR antes de importarlo");
  const lines = text.split(/\r?\n/).map((line) => line.replace(/\s+/g, " ").trim()).filter(Boolean);
  let items = metadata.companyCode === "HPE" ? pipeItems(lines)
    : metadata.companyCode === "OFG" ? ofgItems(lines)
      : metadata.companyCode === "HCL" ? hclItems(pageTexts)
        : metadata.companyCode === "AVQ" ? avaloqItems(pageTexts)
          : looseItems(lines);
  if (!items.length) items = looseItems(lines);
  items = dedupeItems(items);
  let totals = metadata.companyCode === "HAW" ? huaweiTotals(lines) : null;
  totals ??= totalsFromSummary(lines) ?? inferredTotals(lines);
  let grossCents = totals?.[0] ?? 0;
  let totalDeductionsCents = totals?.[1] ?? 0;
  let confidence = 0.45 + (totals ? 0.28 : 0) + (items.length ? 0.12 : 0);
  let earningSum = items.filter((item) => item.itemType === "earning").reduce((sum, item) => sum + item.cents, 0);
  let deductionSum = items.filter((item) => item.itemType === "deduction").reduce((sum, item) => sum + item.cents, 0);
  if (metadata.companyCode === "HPE" && totals) for (const item of items) {
    if (item.category === "adjustment" && item.itemType === "deduction" && Math.abs(earningSum - item.cents - grossCents) <= 3 && Math.abs(deductionSum - item.cents - totalDeductionsCents) <= 3) {
      item.itemType = "earning";
      item.cents = -item.cents;
      earningSum -= Math.abs(item.cents);
      deductionSum -= Math.abs(item.cents);
    }
  }
  if (metadata.companyCode === "OFG" && grossCents > earningSum) {
    items.push({ label: "Salario base", category: "salary", itemType: "earning", cents: grossCents - earningSum, inKind: null });
    earningSum = grossCents;
  }
  if (!grossCents && earningSum) {
    grossCents = earningSum;
    totalDeductionsCents = deductionSum;
    confidence += 0.12;
  }
  let netCents = grossCents - totalDeductionsCents;
  const inKindCents = items.filter((item) => item.category === "in_kind" && item.itemType !== "deduction").reduce((sum, item) => sum + item.cents, 0);
  const irpfCents = items.filter((item) => item.category === "irpf" && item.itemType === "deduction").reduce((sum, item) => sum + item.cents, 0);
  const rawEmployeeSs = items.filter((item) => item.category === "social_security" && item.itemType === "deduction").reduce((sum, item) => sum + item.cents, 0);
  const inKindDeduction = items.filter((item) => item.itemType === "deduction" && item.label.toLocaleLowerCase("es").includes("especie")).reduce((sum, item) => sum + item.cents, 0);
  const adjustmentDeduction = metadata.companyCode === "HAW" ? items.filter((item) => item.itemType === "deduction" && item.category === "adjustment").reduce((sum, item) => sum + item.cents, 0) : 0;
  const employeeSsCents = totalDeductionsCents ? Math.min(rawEmployeeSs, Math.max(0, totalDeductionsCents - irpfCents - inKindDeduction - adjustmentDeduction)) : rawEmployeeSs;
  const employerSsCents = items.filter((item) => item.category === "social_security" && item.itemType === "informative").reduce((sum, item) => sum + item.cents, 0);
  if (irpfCents || employeeSsCents) confidence += 0.08;
  let notes: string | null = null;
  if (grossCents <= 0 || netCents < 0) notes = "No se pudieron confirmar los totales automáticamente";
  if (!["OPN", "OFG", "HAW", "AVQ", "HPE", "HCL"].includes(metadata.companyCode)) notes = "Primera nómina de esta empresa: revisa la extracción y valida sus conceptos";
  confidence = Math.min(0.98, Math.round(confidence * 100) / 100);
  return {
    sourceKey: file.name.replace(/\.pdf$/i, ""), sourceFilename: file.name, ...metadata,
    grossCents, netCents, irpfCents, employeeSsCents, employerSsCents,
    cashEarningsCents: Math.max(0, grossCents - inKindCents), inKindCents,
    taxableBaseCents: 0, ssBaseCents: 0, totalDeductionsCents, confidence,
    reviewStatus: confidence >= 0.7 && !notes ? "pending" : "needs_review", notes, items,
  };
}
