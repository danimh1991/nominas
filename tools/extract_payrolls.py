#!/usr/bin/env python3
"""Extract structured payroll data from a directory of PDFs into a private D1 SQL import."""
from __future__ import annotations

import json
import re
import sys
from dataclasses import dataclass, asdict, field
from pathlib import Path
from pypdf import PdfReader

MONEY = re.compile(r"(?<!\d)(-?(?:\d{1,3}(?:[. ]\d{3})+|\d{1,6}),\d{2}-?|-?\d{1,6}[.]\d{2}-?)(?!\d)")
FILENAME = re.compile(r"(?P<year>20\d{2})_(?P<period>\d{2}|Bonus|XX)_(?P<company>OPN|OFG|HAW|AVQ|HPE|HCL)_RECIBO_NOMINA", re.I)

COMPANIES = {"OPN": "Opinno", "OFG": "OFG", "HAW": "Huawei", "AVQ": "Avaloq", "HPE": "HPE", "HCL": "HCLTech"}

@dataclass
class LineItem:
    label: str
    category: str
    item_type: str
    cents: int
    in_kind: str | None = None

@dataclass
class Slip:
    source_key: str
    source_filename: str
    year: int
    month: int | None
    period_label: str
    company_code: str
    document_type: str
    gross_cents: int = 0
    net_cents: int = 0
    irpf_cents: int = 0
    employee_ss_cents: int = 0
    employer_ss_cents: int = 0
    cash_earnings_cents: int = 0
    in_kind_cents: int = 0
    taxable_base_cents: int = 0
    ss_base_cents: int = 0
    total_deductions_cents: int = 0
    confidence: float = 0.45
    review_status: str = "pending"
    notes: str | None = None
    items: list[LineItem] = field(default_factory=list)

def cents(value: str) -> int:
    value = value.strip().replace(" ", "")
    negative = value.startswith("-") or value.endswith("-")
    value = value.strip("-")
    if "," in value:
        value = value.replace(".", "").replace(",", ".")
    return round(float(value) * 100) * (-1 if negative else 1)

def amounts(line: str) -> list[int]:
    return [cents(item) for item in MONEY.findall(line)]

def clean_label(value: str) -> str:
    value = re.sub(r"^[\d\s,.*%-]+", "", value)
    value = re.sub(r"\s+", " ", value).strip(" .|-")
    return value[:180]

def classify(label: str) -> tuple[str, str, str | None]:
    low = label.lower()
    in_kind = None
    if "ayuda comida" in low:
        return "allowance", "earning", None
    if any(k in low for k in ("comida", "restaurante", "tick rest", "ticket rest")): in_kind = "food"
    elif "coche" in low: in_kind = "car"
    elif any(k in low for k in ("seguro", "seg. med", "seg.med", "seg med")): in_kind = "insurance"
    elif any(k in low for k in ("pensi", "jubil", "seg. jub", "seg.jub")): in_kind = "pension"
    if in_kind: return "in_kind", "earning", in_kind
    if (re.search(r"\bhoras?\s+extra(?:s|ordinarias)?\b", low)
            or re.search(r"^h\.?\s*e\.?(?:\s|$)", low)
            or re.search(r"interv\.\s*d[ií]as\s+(?:laborables|festivos)\s+huawei", low)):
        return "overtime", "earning", None
    if any(k in low for k in ("retenci", "tributaci", "ingreso a cuenta")) or low.strip().startswith("irpf"):
        return "irpf", "deduction", None
    if any(k in low for k in ("conting", "cont. comunes", "trab. cont", "desempleo", "formaci", "mei", "solidaridad", "cotiz", "cuota s.s", "h.extra")):
        return "social_security", "informative" if any(k in low for k in ("empresa", "empr.", "aportaci")) else "deduction", None
    if any(k in low for k in ("reembolso", "dieta", "gastos", "transporte")):
        return "allowance", "earning", None
    if any(k in low for k in ("bonus", "pay for results", "incentivo", "productividad")):
        return "bonus", "earning", None
    if any(k in low for k in ("paga", "prorrata", "diciembre", "julio", "beneficios", "vacaciones")):
        return "extra_pay", "earning", None
    if any(k in low for k in ("ajuste", "descuento", "deducciones", "anticipo", "dcto")):
        return "adjustment", "deduction", None
    return "salary", "earning", None

def totals_from_summary(lines: list[str]) -> tuple[int, int] | None:
    for index, line in enumerate(lines):
        normalized = line.upper().replace("Í", "I").replace("Ó", "O")
        if "T. DEVENGADO" in normalized or "TOTAL DEVENG" in normalized:
            found: list[int] = []
            for candidate in lines[index:index + 4]: found.extend(amounts(candidate))
            if len(found) >= 2:
                gross, deductions = found[-2], found[-1]
                # Negative payrolls are valid (for example, recovery of a
                # credit).  The net may therefore be below zero.
                if gross > 0 and deductions >= 0: return gross, deductions
    return None

def infer_accounting_totals(lines: list[str]) -> tuple[int, int] | None:
    values = [value for line in lines for value in amounts(line) if value > 0]
    candidates: list[tuple[int, int, int]] = []
    for i, gross in enumerate(values):
        if gross < 10000: continue
        for j in range(i + 1, min(i + 18, len(values))):
            deduction = values[j]
            if deduction >= gross: continue
            for net in values[j + 1:min(j + 12, len(values))]:
                if abs(gross - deduction - net) <= 3:
                    candidates.append((gross, deduction, net))
    return (max(candidates, key=lambda item: item[0])[:2] if candidates else None)

def parse_pipe_items(lines: list[str]) -> list[LineItem]:
    result: list[LineItem] = []
    in_table = False
    informative = False
    for line in lines:
        up = line.upper()
        if "CONCEPTO" in up and "DEVENGOS" in up: in_table = True; continue
        if not in_table: continue
        if "INFORMATIVAS" in up: informative = True; continue
        if "BASE.TEORI" in up or "BASE TEORI" in up: break
        if "|" not in line: continue
        parts = [part.strip() for part in line.split("|")]
        if len(parts) < 4: continue
        label = clean_label(parts[1] if len(parts) > 1 else "")
        if not label or set(label) <= {"-"}: continue
        # HPE exports six visible columns plus the leading/trailing pipe:
        # concept, unit price, quantity, earnings and deductions. Benefits in
        # kind are reported in the quantity column of the informative block.
        quantity = amounts(parts[3]) if len(parts) > 3 else []
        earnings = amounts(parts[4]) if len(parts) > 4 else []
        deductions = amounts(parts[5]) if len(parts) > 5 else []
        value = earnings[-1] if earnings else (deductions[-1] if deductions else (quantity[-1] if informative and quantity else 0))
        if not value: continue
        category, kind, in_kind = classify(label)
        if deductions and not earnings: kind = "deduction"
        if informative: kind = "informative"
        result.append(LineItem(label, category, kind, abs(value), in_kind))
    return result

def parse_loose_items(lines: list[str]) -> list[LineItem]:
    result: list[LineItem] = []
    keywords = ("salario", "mejora", "actividad", "plus", "pluses", "complement", "paga", "prorrata", "bonus", "incent", "productividad", "reembolso", "dieta", "comida", "ticket", "coche", "seguro", "seg. med", "seg.med", "pensi", "jubil", "transporte", "irpf", "retenci", "tributaci", "cotizaci", "conting", "desempleo", "formaci", "ajuste", "descuento", "dcto")
    for line in lines:
        vals = amounts(line)
        if not vals or not any(key in line.lower() for key in keywords): continue
        label = clean_label(MONEY.sub(" ", line))
        if len(label) < 3: continue
        category, kind, in_kind = classify(label)
        result.append(LineItem(label, category, kind, abs(vals[-1]), in_kind))
    return result

def parse_huawei(lines: list[str]) -> list[LineItem]:
    result: list[LineItem] = []
    for line in lines:
        vals = amounts(line)
        if not vals: continue
        if not any(k in line.lower() for k in ("salario", "paga", "incent", "interv", "transporte", "ajuste", "retenci", "cotiz", "seguro", "restaurante")): continue
        label = clean_label(MONEY.sub(" ", line))
        category, kind, in_kind = classify(label)
        value = vals[-1] if category == "adjustment" else abs(vals[-1])
        result.append(LineItem(label, category, kind, value, in_kind))
    return result

def huawei_totals(lines: list[str]) -> tuple[int, int] | None:
    """Read Huawei's dense totals row and the following net row.

    The generic inference can confuse a contribution base with gross pay.
    Huawei always ends the totals row with total deductions and prints the
    net as the first amount on the next line.
    """
    for index, line in enumerate(lines[:-1]):
        row = amounts(line)
        following = amounts(lines[index + 1])
        # Zero values without decimals are intentionally ignored by MONEY,
        # so a seven-column row can yield six parsed amounts.
        if len(row) < 6 or not following:
            continue
        deductions, net = row[-1], following[0]
        gross = deductions + net
        if gross > 0 and deductions >= 0 and any(abs(value - gross) <= 3 for value in row[:-1]):
            return gross, deductions
    return None

def parse_ofg_items(lines: list[str]) -> list[LineItem]:
    """Recover deductions whose labels and values are split by OFG's PDF."""
    result = parse_loose_items(lines)
    for line in lines:
        vals = amounts(line)
        if len(vals) < 3:
            continue
        rate_match = re.search(r"(\d{1,2}[,.]\d{1,2})\s*%", line)
        if rate_match:
            result.append(LineItem("Retención I.R.P.F.", "irpf", "deduction", abs(vals[-1])))
            break
    # Employee SS rows sit between the IRPF row and the printed total of
    # employee contributions.  Their rates are 4.70%, 1.60% and 0.10%.
    ss_labels = {"4,70": "Contingencias comunes", "1,60": "Desempleo", "0,10": "Formación profesional"}
    for line in lines:
        normalized = line.replace(".", "").replace(" ", "")
        vals = amounts(line)
        for rate, label in ss_labels.items():
            if rate in normalized and len(vals) >= 3:
                result.append(LineItem(label, "social_security", "deduction", abs(vals[-1])))
                break
    return result

def parse_hcl_items(page_texts: list[str]) -> list[LineItem]:
    result: list[LineItem] = []
    for page_text in page_texts:
        page_lines = [re.sub(r"\s+", " ", line).strip() for line in page_text.splitlines() if line.strip()]
        employee_lines: list[str] = []
        for line in page_lines:
            if "DETERMINACI" in line.upper():
                break
            employee_lines.append(line)
        result.extend(parse_loose_items(employee_lines))
    return result

def parse_avq_items(page_texts: list[str]) -> list[LineItem]:
    result: list[LineItem] = []
    for page_text in page_texts:
        for line in (re.sub(r"\s+", " ", value).strip() for value in page_text.splitlines() if value.strip()):
            vals = amounts(line)
            low = line.lower()
            # Avaloq repeats contribution bases and employer costs on every
            # page. Employee earnings are marked with * and employee
            # deductions always include their percentage in parentheses.
            if not vals or not ("*" in line or (("cotiz" in low or "tributaci" in low) and "(" in line)):
                continue
            label = clean_label(MONEY.sub(" ", line))
            if len(label) < 3: continue
            category, kind, in_kind = classify(label)
            result.append(LineItem(label, category, kind, abs(vals[-1]), in_kind))
    return result

def parse_pdf(path: Path) -> Slip | None:
    match = FILENAME.search(path.stem)
    if not match: return None
    year = int(match.group("year")); period = match.group("period"); company = match.group("company").upper()
    document_type = "regular" if period.isdigit() else ("bonus" if period.lower() == "bonus" else "settlement")
    month = int(period) if period.isdigit() else None
    label = ("Bonus" if document_type == "bonus" else "Finiquito" if document_type == "settlement" else ["", "Enero", "Febrero", "Marzo", "Abril", "Mayo", "Junio", "Julio", "Agosto", "Septiembre", "Octubre", "Noviembre", "Diciembre"][month or 0])
    slip = Slip(path.stem, path.name, year, month, label, company, document_type)
    reader = PdfReader(str(path))
    if reader.is_encrypted:
        try:
            reader.decrypt("")
        except Exception:
            slip.notes = "PDF cifrado; requiere revisión manual"
            slip.review_status = "needs_review"
            return slip
    try:
        page_texts = [page.extract_text() or "" for page in reader.pages]
        text = "\n".join(page_texts)
    except Exception:
        slip.notes = "PDF cifrado o no extraíble; requiere revisión manual"
        slip.review_status = "needs_review"
        return slip
    lines = [re.sub(r"\s+", " ", line).strip() for line in text.splitlines() if line.strip()]
    slip.items = parse_pipe_items(lines) if company == "HPE" else parse_huawei(lines) if company == "HAW" else parse_hcl_items(page_texts) if company == "HCL" else parse_avq_items(page_texts) if company == "AVQ" else parse_ofg_items(lines) if company == "OFG" else parse_loose_items(lines)
    totals = huawei_totals(lines) if company == "HAW" else None
    totals = totals or totals_from_summary(lines) or infer_accounting_totals(lines)
    if totals:
        slip.gross_cents, slip.total_deductions_cents = totals
        slip.net_cents = slip.gross_cents - slip.total_deductions_cents
        slip.confidence += .28
    earning_sum = sum(i.cents for i in slip.items if i.item_type == "earning")
    deduction_sum = sum(i.cents for i in slip.items if i.item_type == "deduction")
    if company == "HPE" and totals:
        # Some HPE bonus slips print AJUSTE NETO in the deduction column but
        # subtract it from TOTAL DEVENGADO, not from TOTAL DEDUCCIONES.
        for item in slip.items:
            if item.category == "adjustment" and item.item_type == "deduction" and abs(earning_sum - item.cents - slip.gross_cents) <= 3 and abs(deduction_sum - item.cents - slip.total_deductions_cents) <= 3:
                item.item_type = "earning"
                item.cents = -item.cents
                earning_sum -= abs(item.cents)
                deduction_sum -= abs(item.cents)
    if company == "OFG" and slip.gross_cents > earning_sum:
        # OFG's template places the base-salary label and its value in
        # unrelated text blocks. Reconcile only the missing earning after
        # all explicitly labelled concepts have been recovered.
        slip.items.append(LineItem("Salario base", "salary", "earning", slip.gross_cents - earning_sum))
        earning_sum = slip.gross_cents
    if not slip.gross_cents and earning_sum:
        slip.gross_cents = earning_sum
        slip.total_deductions_cents = deduction_sum
        slip.net_cents = max(0, earning_sum - deduction_sum)
        slip.confidence += .12
    slip.in_kind_cents = sum(i.cents for i in slip.items if i.category == "in_kind" and i.item_type != "deduction")
    slip.irpf_cents = sum(i.cents for i in slip.items if i.category == "irpf" and i.item_type == "deduction")
    raw_employee_ss = sum(i.cents for i in slip.items if i.category == "social_security" and i.item_type == "deduction")
    in_kind_deduction = sum(i.cents for i in slip.items if i.item_type == "deduction" and "especie" in i.label.lower())
    adjustment_deduction = sum(i.cents for i in slip.items if i.item_type == "deduction" and i.category == "adjustment") if company == "HAW" else 0
    available_for_ss = max(0, slip.total_deductions_cents - slip.irpf_cents - in_kind_deduction - adjustment_deduction)
    slip.employee_ss_cents = min(raw_employee_ss, available_for_ss) if slip.total_deductions_cents else raw_employee_ss
    slip.employer_ss_cents = sum(i.cents for i in slip.items if i.category == "social_security" and i.item_type == "informative")
    slip.cash_earnings_cents = max(0, slip.gross_cents - slip.in_kind_cents)
    if slip.items: slip.confidence += .12
    if slip.irpf_cents or slip.employee_ss_cents: slip.confidence += .08
    if document_type == "settlement":
        values = [value for line in lines for value in amounts(line)]
        likely = [value for value in values if 0 < value < 10000000]
        if likely:
            most_common = max(set(likely), key=likely.count)
            slip.gross_cents = slip.net_cents = most_common
            slip.total_deductions_cents = 0
            slip.items = [LineItem("Paga proporcional de vacaciones", "extra_pay", "earning", most_common)]
            slip.confidence = .9
    slip.confidence = min(.98, round(slip.confidence, 2))
    slip.review_status = "pending" if slip.confidence >= .7 else "needs_review"
    if slip.gross_cents <= 0 or slip.net_cents < 0:
        slip.review_status = "needs_review"; slip.notes = "No se pudieron confirmar los totales automáticamente"
    return slip

def sql_text(value: str | None) -> str:
    return "NULL" if value is None else "'" + value.replace("'", "''") + "'"

def write_sql(slips: list[Slip], output: Path) -> None:
    rows = ["PRAGMA foreign_keys=ON;"]
    for slip in slips:
        columns = ["source_key","source_filename","year","month","period_label","company_code","document_type","gross_cents","net_cents","irpf_cents","employee_ss_cents","employer_ss_cents","cash_earnings_cents","in_kind_cents","taxable_base_cents","ss_base_cents","total_deductions_cents","confidence","review_status","notes"]
        values = [sql_text(slip.source_key),sql_text(slip.source_filename),str(slip.year),"NULL" if slip.month is None else str(slip.month),sql_text(slip.period_label),sql_text(slip.company_code),sql_text(slip.document_type),str(slip.gross_cents),str(slip.net_cents),str(slip.irpf_cents),str(slip.employee_ss_cents),str(slip.employer_ss_cents),str(slip.cash_earnings_cents),str(slip.in_kind_cents),str(slip.taxable_base_cents),str(slip.ss_base_cents),str(slip.total_deductions_cents),str(slip.confidence),sql_text(slip.review_status),sql_text(slip.notes)]
        updates = ",".join(f"{col}=excluded.{col}" for col in columns[1:])
        rows.append(f"INSERT INTO nominas_payslips ({','.join(columns)}) VALUES ({','.join(values)}) ON CONFLICT(source_key) DO UPDATE SET {updates};")
        rows.append(f"DELETE FROM nominas_line_items WHERE payslip_id=(SELECT id FROM nominas_payslips WHERE source_key={sql_text(slip.source_key)});")
        for item in slip.items:
            rows.append("INSERT OR IGNORE INTO nominas_line_items (payslip_id,raw_label,normalized_category,item_type,amount_cents,in_kind_category) VALUES ((SELECT id FROM nominas_payslips WHERE source_key={}),{},{},{},{},{});".format(sql_text(slip.source_key),sql_text(item.label),sql_text(item.category),sql_text(item.item_type),item.cents,sql_text(item.in_kind)))
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text("\n".join(rows), encoding="utf-8")

def main() -> None:
    if len(sys.argv) != 3:
        raise SystemExit("Uso: extract_payrolls.py <directorio_pdf> <salida.sql>")
    root, output = Path(sys.argv[1]), Path(sys.argv[2])
    slips = [slip for path in sorted(root.rglob("*.pdf")) if (slip := parse_pdf(path))]
    write_sql(slips, output)
    report = output.with_suffix(".json")
    report.write_text(json.dumps([asdict(slip) for slip in slips], ensure_ascii=False, indent=2), encoding="utf-8")
    print(json.dumps({"documents": len(slips), "validated_candidates": sum(s.confidence >= .7 for s in slips), "needs_review": sum(s.review_status == "needs_review" for s in slips), "sql": str(output), "report": str(report)}, ensure_ascii=False))

if __name__ == "__main__": main()
