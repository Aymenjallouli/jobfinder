import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { DATA_DIR } from './config.js';

export const db = new DatabaseSync(path.join(DATA_DIR, 'jobfinder.db'));

db.exec(`
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS opportunities (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  uid             TEXT NOT NULL UNIQUE,          -- source:external id
  fingerprint     TEXT NOT NULL,                 -- company|title, collapses cross-posts
  source          TEXT NOT NULL,
  kind            TEXT NOT NULL DEFAULT 'job',   -- job | freelance | lead
  title           TEXT NOT NULL,
  company         TEXT,
  url             TEXT,
  apply_url       TEXT,
  location        TEXT,
  remote          INTEGER,
  salary          TEXT,
  tags            TEXT,                          -- json array
  description     TEXT,
  lang            TEXT,
  posted_at       TEXT,
  found_at        TEXT NOT NULL,
  status          TEXT NOT NULL DEFAULT 'new',
  filter_reason   TEXT,
  score           REAL,
  verdict         TEXT,
  analysis        TEXT,                          -- json from the scorer
  scored_at       TEXT,
  contact_email   TEXT,
  contact_name    TEXT,
  contact_linkedin TEXT,                         -- a person's linkedin.com/in/ profile
  contact_source  TEXT,
  contact_verified INTEGER,
  contacts        TEXT,                          -- json: every candidate address found
  apply_method    TEXT,
  contact_checked_at TEXT,
  tailor          TEXT,                          -- json from the tailor step
  cv_path         TEXT,
  email_subject   TEXT,
  email_body      TEXT,
  tailored_at     TEXT,
  draft_ref       TEXT,                          -- json {mailbox, uid, messageId}
  drafted_at      TEXT,
  applied_at      TEXT,
  replied_at      TEXT,
  notes           TEXT,
  starred         INTEGER NOT NULL DEFAULT 0,
  updated_at      TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_opp_status ON opportunities(status);
CREATE INDEX IF NOT EXISTS idx_opp_score ON opportunities(score);
CREATE INDEX IF NOT EXISTS idx_opp_fp ON opportunities(fingerprint);
CREATE INDEX IF NOT EXISTS idx_opp_posted ON opportunities(posted_at);

CREATE TABLE IF NOT EXISTS runs (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  trigger     TEXT NOT NULL,
  started_at  TEXT NOT NULL,
  finished_at TEXT,
  ok          INTEGER,
  stats       TEXT
);

CREATE TABLE IF NOT EXISTS logs (
  id      INTEGER PRIMARY KEY AUTOINCREMENT,
  at      TEXT NOT NULL,
  level   TEXT NOT NULL,
  msg     TEXT NOT NULL,
  opp_id  INTEGER
);

CREATE TABLE IF NOT EXISTS ai_calls (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  at        TEXT NOT NULL,
  task      TEXT NOT NULL,
  model     TEXT,
  ok        INTEGER NOT NULL,
  ms        INTEGER,
  cost_usd  REAL,
  error     TEXT
);
`);

// Posts dropped by the rules are kept only to avoid judging them twice: no text.
// Columns added after the first release.
try { db.exec('ALTER TABLE opportunities ADD COLUMN contact_linkedin TEXT'); } catch { /* already there */ }

db.exec("UPDATE opportunities SET description = '', contacts = NULL WHERE status = 'filtered' AND description != ''");

export const now = () => new Date().toISOString();

/** JSON columns are stored as text; parse them on the way out. */
const JSON_COLS = ['tags', 'analysis', 'contacts', 'tailor', 'draft_ref'];

export function hydrate(row) {
  if (!row) return row;
  const out = { ...row };
  for (const c of JSON_COLS) {
    if (typeof out[c] === 'string') {
      try {
        out[c] = JSON.parse(out[c]);
      } catch {
        out[c] = null;
      }
    }
  }
  return out;
}

export function getOpp(id) {
  return hydrate(db.prepare('SELECT * FROM opportunities WHERE id = ?').get(id));
}

/** Update an opportunity; objects/arrays are serialised automatically. */
export function updateOpp(id, fields) {
  const entries = Object.entries(fields).filter(([, v]) => v !== undefined);
  if (!entries.length) return;
  const sets = entries.map(([k]) => `${k} = ?`).join(', ');
  const values = entries.map(([, v]) =>
    v === null ? null : typeof v === 'object' ? JSON.stringify(v) : typeof v === 'boolean' ? Number(v) : v
  );
  db.prepare(`UPDATE opportunities SET ${sets}, updated_at = ? WHERE id = ?`).run(...values, now(), id);
}
