CREATE TABLE IF NOT EXISTS nominas_companies (
  code TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0
);

INSERT OR IGNORE INTO nominas_companies (code, name, sort_order) VALUES
  ('OPN', 'Opinno', 1), ('OFG', 'OFG', 2), ('HAW', 'Huawei', 3),
  ('AVQ', 'Avaloq', 4), ('HPE', 'HPE', 5), ('HCL', 'HCLTech', 6);

CREATE TABLE IF NOT EXISTS nominas_payslips (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source_key TEXT NOT NULL UNIQUE,
  source_filename TEXT NOT NULL,
  year INTEGER NOT NULL,
  month INTEGER,
  period_label TEXT NOT NULL,
  company_code TEXT NOT NULL REFERENCES nominas_companies(code),
  document_type TEXT NOT NULL DEFAULT 'regular' CHECK(document_type IN ('regular','bonus','settlement','extra')),
  pay_date TEXT,
  gross_cents INTEGER NOT NULL DEFAULT 0,
  net_cents INTEGER NOT NULL DEFAULT 0,
  irpf_cents INTEGER NOT NULL DEFAULT 0,
  employee_ss_cents INTEGER NOT NULL DEFAULT 0,
  employer_ss_cents INTEGER NOT NULL DEFAULT 0,
  cash_earnings_cents INTEGER NOT NULL DEFAULT 0,
  in_kind_cents INTEGER NOT NULL DEFAULT 0,
  taxable_base_cents INTEGER NOT NULL DEFAULT 0,
  ss_base_cents INTEGER NOT NULL DEFAULT 0,
  total_deductions_cents INTEGER NOT NULL DEFAULT 0,
  confidence REAL NOT NULL DEFAULT 0,
  review_status TEXT NOT NULL DEFAULT 'pending' CHECK(review_status IN ('pending','validated','needs_review')),
  notes TEXT,
  imported_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  reviewed_at TEXT
);

CREATE INDEX IF NOT EXISTS nominas_payslips_period_idx ON nominas_payslips(year, month);
CREATE INDEX IF NOT EXISTS nominas_payslips_company_idx ON nominas_payslips(company_code, year);

CREATE TABLE IF NOT EXISTS nominas_line_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  payslip_id INTEGER NOT NULL REFERENCES nominas_payslips(id) ON DELETE CASCADE,
  raw_label TEXT NOT NULL,
  normalized_category TEXT NOT NULL,
  item_type TEXT NOT NULL CHECK(item_type IN ('earning','deduction','informative')),
  amount_cents INTEGER NOT NULL,
  in_kind_category TEXT CHECK(in_kind_category IN ('food','car','insurance','pension','other') OR in_kind_category IS NULL),
  UNIQUE(payslip_id, raw_label, item_type, amount_cents)
);

CREATE INDEX IF NOT EXISTS nominas_items_payslip_idx ON nominas_line_items(payslip_id);
CREATE INDEX IF NOT EXISTS nominas_items_category_idx ON nominas_line_items(normalized_category);

CREATE TABLE IF NOT EXISTS nominas_import_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  started_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  completed_at TEXT,
  source_count INTEGER NOT NULL DEFAULT 0,
  imported_count INTEGER NOT NULL DEFAULT 0,
  review_count INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'running',
  summary TEXT
);

