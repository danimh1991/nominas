CREATE TABLE IF NOT EXISTS nominas_concept_groups (
  raw_label TEXT PRIMARY KEY,
  group_key TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
