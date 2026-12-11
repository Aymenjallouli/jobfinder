import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import { HOST, PORT, PROFILE_DIR, ROOT, mailConfigured } from './config.js';
import { db, getOpp, hydrate, now, updateOpp } from './db.js';
import { log } from './log.js';
import { getSettings, saveSettings, DEFAULT_SETTINGS } from './settings.js';
import { ask, aiStatus, aiUsage, canSearchWeb } from './ai/index.js';
import { cvLanguages, cvPdf, ensureProfile, loadProfile } from './profile.js';
import { SOURCE_LABELS, store } from './pipeline/collect.js';
import { scorePending } from './pipeline/score.js';
import { findContact } from './pipeline/contacts.js';
import { tailor } from './pipeline/tailor.js';
import { createDraft, testMailbox } from './pipeline/drafts.js';
import { runPipeline, runState, startScheduler, exclusive, STEPS } from './pipeline/run.js';
import { detectLang, linkedinProfile, toIso } from './util/text.js';

ensureProfile();

const app = express();
app.use(express.json({ limit: '2mb' }));
app.use('/fonts', express.static(path.join(ROOT, 'node_modules', '@fontsource')));
app.use(express.static(path.join(ROOT, 'web')));

const STATUSES = ['new', 'filtered', 'skipped', 'scored', 'ready', 'drafted', 'applied', 'replied', 'interview', 'offer', 'rejected', 'archived'];
/** The workflow tabs in the dashboard, in order. */
const STAGES = {
  review: ['scored'],
  ready: ['ready'],
  mailbox: ['drafted'],
  applied: ['applied'],
  replies: ['replied', 'interview', 'offer'],
  unscored: ['new'],
  notfit: ['skipped', 'filtered'],
  archive: ['rejected', 'archived'],
};
const LIST_COLS = `id, source, kind, title, company, url, location, remote, salary, lang, posted_at, found_at, status,
  filter_reason, score, verdict, contact_email, contact_verified, contact_linkedin, apply_method, tailored_at, drafted_at, starred,
  json_extract(analysis, '$.summary') AS summary`;

// ---------- opportunities ----------

function buildWhere(q) {
  const where = [];
  const args = [];
  const list = (v) => (Array.isArray(v) ? v : String(v || '').split(',')).map((x) => x.trim()).filter(Boolean);

  const statuses = q.stage && STAGES[q.stage] ? STAGES[q.stage] : list(q.statuses).filter((s) => STATUSES.includes(s));
  if (statuses.length) {
    where.push(`status IN (${statuses.map(() => '?').join(',')})`);
    args.push(...statuses);
    // The review bar applies to what was scored before it was raised, too.
    if (q.stage === 'review') {
      where.push('score >= ?');
      args.push(getSettings().pipeline.reviewMinScore ?? 6);
    }
  } else {
    where.push("status NOT IN ('filtered', 'skipped', 'archived')");
  }
  const kinds = list(q.kinds).filter((k) => ['job', 'freelance', 'lead'].includes(k));
  if (kinds.length) {
    where.push(`kind IN (${kinds.map(() => '?').join(',')})`);
    args.push(...kinds);
  }
  const sources = list(q.sources).filter((s) => SOURCE_LABELS[s]);
  if (sources.length) {
    where.push(`source IN (${sources.map(() => '?').join(',')})`);
    args.push(...sources);
  }
  const langs = list(q.langs).filter((l) => /^[a-z]{2}$/.test(l));
  if (langs.length) {
    where.push(`lang IN (${langs.map(() => '?').join(',')})`);
    args.push(...langs);
  }
  if (q.minScore !== undefined && q.minScore !== '' && !Number.isNaN(Number(q.minScore)) && Number(q.minScore) > 0) {
    where.push('score >= ?');
    args.push(Number(q.minScore));
  }
  if (q.hasEmail === 'true' || q.hasEmail === true) where.push('contact_email IS NOT NULL');
  if (q.remoteOnly === 'true' || q.remoteOnly === true) where.push('remote = 1');
  if (q.starred === 'true' || q.starred === true) where.push('starred = 1');
  if (q.maxAgeDays && Number(q.maxAgeDays) > 0) {
    where.push("COALESCE(posted_at, found_at) >= ?");
    args.push(new Date(Date.now() - Number(q.maxAgeDays) * 86400e3).toISOString());
  }
  if (q.q) {
    where.push('(title LIKE ? OR company LIKE ? OR description LIKE ? OR location LIKE ?)');
    const like = `%${String(q.q).slice(0, 100)}%`;
    args.push(like, like, like, like);
  }
  return { sql: where.length ? `WHERE ${where.join(' AND ')}` : '', args };
}

const ORDER = {
  score: 'score IS NULL, score DESC, posted_at DESC',
  posted: 'COALESCE(posted_at, found_at) DESC',
  found: 'found_at DESC',
};

app.get('/api/opportunities', (req, res) => {
  const { sql, args } = buildWhere(req.query);
  const order = ORDER[req.query.sort] || ORDER.score;
  const limit = Math.min(Number(req.query.limit) || 200, 1000);
  const rows = db.prepare(`SELECT ${LIST_COLS} FROM opportunities ${sql} ORDER BY starred DESC, ${order} LIMIT ?`).all(...args, limit);
  const total = db.prepare(`SELECT COUNT(*) n FROM opportunities ${sql}`).get(...args).n;
  res.json({ total, rows });
});

app.get('/api/opportunities/:id', (req, res) => {
  const o = getOpp(Number(req.params.id));
  if (!o) return res.status(404).json({ error: 'Not found' });
  const cvLang = o.tailor?.cv_lang || (cvLanguages().includes(o.lang) ? o.lang : cvLanguages()[0]);
  const cvFile = cvPdf(cvLang);
  res.json({
    ...o,
    cv_lang: cvLang,
    cv_name: cvFile ? path.basename(cvFile) : null,
    cv_exists: Boolean(cvFile && fs.existsSync(cvFile)),
    source_label: (o.source === 'jsearch' && [].concat(o.tags || [])[0]) || SOURCE_LABELS[o.source] || o.source });
});

const EDITABLE = ['status', 'notes', 'starred', 'email_subject', 'email_body', 'contact_email', 'contact_name', 'contact_linkedin', 'kind'];
app.patch('/api/opportunities/:id', (req, res) => {
  const id = Number(req.params.id);
  const o = getOpp(id);
  if (!o) return res.status(404).json({ error: 'Not found' });
  const patch = Object.fromEntries(Object.entries(req.body || {}).filter(([k]) => EDITABLE.includes(k)));
  if (patch.status && !STATUSES.includes(patch.status)) return res.status(400).json({ error: 'Bad status' });
  if (patch.status === 'applied' && !o.applied_at) patch.applied_at = now();
  if (patch.status === 'replied' && !o.replied_at) patch.replied_at = now();
  if ('contact_email' in patch) {
    patch.contact_email = patch.contact_email ? String(patch.contact_email).trim().toLowerCase() : null;
    patch.contact_verified = patch.contact_email ? 1 : null; // typed in by hand: trusted
    patch.contact_source = patch.contact_email ? 'entered by hand' : null;
  }
  if ('contact_linkedin' in patch) {
    patch.contact_linkedin = patch.contact_linkedin ? linkedinProfile(patch.contact_linkedin) : null;
    if (req.body.contact_linkedin && !patch.contact_linkedin) return res.status(400).json({ error: 'Use a profile link, like https://www.linkedin.com/in/name' });
  }
  if ('starred' in patch) patch.starred = patch.starred ? 1 : 0;
  updateOpp(id, patch);
  res.json(getOpp(id));
});

const action = (fn) => async (req, res) => {
  const id = Number(req.params.id);
  if (!getOpp(id)) return res.status(404).json({ error: 'Not found' });
  try {
    // Not queued behind a running search: a click answers right away.
    const result = await fn(id, getSettings());
    res.json(result);
  } catch (err) {
    log.error(`${req.path}: ${err.message}`, id);
    res.status(500).json({ error: err.message });
  }
};

app.post('/api/opportunities/:id/score', action(async (id, s) => (await scorePending(s, { ids: [id] }), getOpp(id))));
app.post('/api/opportunities/:id/contacts', action((id, s) => findContact(id, s)));
app.post('/api/opportunities/:id/tailor', action((id, s) => tailor(id, s)));
app.post('/api/opportunities/:id/draft', action((id, s) => createDraft(id, s)));

/** The CV that goes with this opportunity: his own PDF, in the posting's language. */
app.get('/api/opportunities/:id/cv', (req, res) => {
  const o = getOpp(Number(req.params.id));
  if (!o) return res.status(404).send('Not found');
  sendCv(res, o.tailor?.cv_lang || o.lang);
});

function sendCv(res, lang) {
  const file = cvPdf(lang);
  if (!file || !fs.existsSync(file)) return res.status(404).send(`CV PDF not found: ${file || 'set "cv" in profile.json'}`);
  res.type('application/pdf').setHeader('Content-Disposition', `inline; filename="${path.basename(file)}"`);
  res.sendFile(path.resolve(file));
}

/** Add a post by hand: paste a LinkedIn post, an email, or a URL. */
app.post('/api/opportunities/manual', async (req, res) => {
  const { text = '', url = '', kind = '' } = req.body || {};
  if (!text.trim() && !url.trim()) return res.status(400).json({ error: 'Paste the post text or a URL' });
  if (!text.trim() && !canSearchWeb) return res.status(400).json({ error: 'This AI provider cannot open links: paste the post text' });
  try {
    const s = getSettings();
    const item = await ask({
      task: 'manual-extract',
      prompt: `Extract this opportunity into fields. ${url ? `URL: ${url}` : ''}
${text ? `Post text:\n${text.slice(0, 15000)}` : 'Open the URL and read the post.'}
Rules: copy the description in the post's own words. contact_email only if written in the post. kind: job (employer hiring),
freelance (someone wants a project built), lead (a business that might need a site). Today is ${new Date().toISOString().slice(0, 10)}.`,
      schema: {
        type: 'object',
        properties: {
          kind: { type: 'string', enum: ['job', 'freelance', 'lead'] },
          title: { type: 'string' },
          company: { type: ['string', 'null'] },
          location: { type: ['string', 'null'] },
          remote: { type: ['boolean', 'null'] },
          salary: { type: ['string', 'null'] },
          posted_date: { type: ['string', 'null'] },
          description: { type: 'string' },
          contact_email: { type: ['string', 'null'] },
          contact_name: { type: ['string', 'null'] },
        },
        required: ['kind', 'title', 'company', 'location', 'remote', 'salary', 'posted_date', 'description', 'contact_email', 'contact_name'],
        additionalProperties: false,
      },
      tools: text.trim() ? [] : ['WebFetch'],
      model: s.ai.scoreModel,
      effort: 'low',
    });
    const desc = text.trim() || item.description;
    const counts = store('manual', [{
      external_id: url || `${Date.now()}`,
      kind: ['job', 'freelance', 'lead'].includes(kind) ? kind : item.kind,
      title: item.title,
      company: item.company,
      url: url || null,
      apply_url: url || null,
      location: item.location,
      remote: item.remote === null ? null : Number(item.remote),
      salary: item.salary,
      tags: ['manual'],
      description: desc,
      posted_at: toIso(item.posted_date) || now(),
      lang: detectLang(desc),
      seen_contact: item.contact_email && desc.toLowerCase().includes(item.contact_email.toLowerCase())
        ? { email: item.contact_email, name: item.contact_name, source_url: url || 'pasted text' }
        : null,
    }], {
      // Added by hand on purpose: skip the automatic filters.
      ...s,
      search: { ...s.search, maxAgeDaysJobs: 3650, maxAgeDaysFreelance: 3650, dropSenior: false, requireRemote: false, titleInclude: [''], titleExclude: [], freelanceInclude: [''], freelanceExclude: [] },
    });
    if (!counts.inserted) return res.status(409).json({ error: 'Already in the list (same company and title)' });
    const row = db.prepare("SELECT id FROM opportunities WHERE source = 'manual' ORDER BY id DESC LIMIT 1").get();
    // A pasted address is real by definition; mark it verified.
    db.prepare("UPDATE opportunities SET contact_verified = CASE WHEN contact_email IS NOT NULL THEN 1 END WHERE id = ?").run(row.id);
    await scorePending(getSettings(), { ids: [row.id] });
    res.json(getOpp(row.id));
  } catch (err) {
    log.error(`Manual add failed: ${err.message}`);
    res.status(500).json({ error: err.message });
  }
});

/** Natural-language filter: "remote React jobs in French with an email" -> filter object. */
app.post('/api/smart-filter', async (req, res) => {
  const text = String(req.body?.text || '').slice(0, 500);
  if (!text) return res.status(400).json({ error: 'Empty' });
  try {
    const f = await ask({
      task: 'smart-filter',
      prompt: `Turn this request into a filter for an opportunity list: "${text}"
Available sources: ${Object.keys(SOURCE_LABELS).join(', ')}. Statuses: ${STATUSES.join(', ')}.
Use q for a free-text keyword (title/company/description match), or leave it empty. Leave arrays empty when not constrained.`,
      schema: {
        type: 'object',
        properties: {
          q: { type: 'string' },
          kinds: { type: 'array', items: { type: 'string', enum: ['job', 'freelance', 'lead'] } },
          statuses: { type: 'array', items: { type: 'string', enum: STATUSES } },
          sources: { type: 'array', items: { type: 'string' } },
          langs: { type: 'array', items: { type: 'string' } },
          minScore: { type: 'number' },
          hasEmail: { type: 'boolean' },
          remoteOnly: { type: 'boolean' },
          maxAgeDays: { type: 'number' },
          sort: { type: 'string', enum: ['score', 'posted', 'found'] },
        },
        required: ['q', 'kinds', 'statuses', 'sources', 'langs', 'minScore', 'hasEmail', 'remoteOnly', 'maxAgeDays', 'sort'],
        additionalProperties: false,
      },
      model: getSettings().ai.scoreModel,
      effort: 'low',
    });
    res.json(f);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ---------- dashboard data ----------

app.get('/api/stats', (req, res) => {
  const one = (sql, ...a) => db.prepare(sql).get(...a);
  const since7 = new Date(Date.now() - 7 * 86400e3).toISOString();
  const since30 = new Date(Date.now() - 30 * 86400e3).toISOString();
  const today = new Date().toISOString().slice(0, 10);
  const kpis = {
    foundToday: one('SELECT COUNT(*) n FROM opportunities WHERE found_at >= ?', today).n,
    keptToday: one("SELECT COUNT(*) n FROM opportunities WHERE found_at >= ? AND status != 'filtered'", today).n,
    strong: one("SELECT COUNT(*) n FROM opportunities WHERE score >= 7 AND status IN ('scored','ready')").n,
    ready: one("SELECT COUNT(*) n FROM opportunities WHERE status = 'ready'").n,
    drafted: one("SELECT COUNT(*) n FROM opportunities WHERE status = 'drafted'").n,
    applied: one("SELECT COUNT(*) n FROM opportunities WHERE applied_at IS NOT NULL").n,
    replied: one("SELECT COUNT(*) n FROM opportunities WHERE replied_at IS NOT NULL").n,
    interviews: one("SELECT COUNT(*) n FROM opportunities WHERE status IN ('interview','offer')").n,
  };
  const funnel = one(
    `SELECT COUNT(*) found,
       SUM(status != 'filtered') kept,
       SUM(score IS NOT NULL) scored,
       SUM(score >= 7) strong,
       SUM(tailored_at IS NOT NULL) tailored,
       SUM(drafted_at IS NOT NULL) drafted,
       SUM(applied_at IS NOT NULL) applied,
       SUM(replied_at IS NOT NULL) replied
     FROM opportunities WHERE found_at >= ?`,
    since30
  );
  const sources = db
    .prepare(
      `SELECT source, COUNT(*) found, SUM(status != 'filtered') kept, ROUND(AVG(score), 1) avg, SUM(score >= 7) strong,
        SUM(contact_email IS NOT NULL) emails
       FROM opportunities WHERE found_at >= ? GROUP BY source ORDER BY strong DESC, kept DESC`
    )
    .all(since7)
    .map((r) => ({ ...r, label: SOURCE_LABELS[r.source] || r.source }));
  const kinds = db.prepare("SELECT kind, COUNT(*) n FROM opportunities WHERE status NOT IN ('filtered','skipped','archived') GROUP BY kind").all();
  const byStatus = Object.fromEntries(db.prepare('SELECT status, COUNT(*) n FROM opportunities GROUP BY status').all().map((r) => [r.status, r.n]));
  const stages = Object.fromEntries(Object.entries(STAGES).map(([k, sts]) => [k, sts.reduce((n, s) => n + (byStatus[s] || 0), 0)]));
  stages.review = one("SELECT COUNT(*) n FROM opportunities WHERE status = 'scored' AND score >= ?", getSettings().pipeline.reviewMinScore ?? 6).n;
  res.json({ kpis, funnel, sources, kinds, stages, ai: aiUsage(), run: runState(), mail: mailConfigured() });
});

app.get('/api/status', (req, res) => res.json({ run: runState(), ai: aiStatus(), mail: mailConfigured() }));

app.post('/api/run', (req, res) => {
  const steps = Array.isArray(req.body?.steps) ? req.body.steps.filter((s) => STEPS.includes(s)) : STEPS;
  if (runState().running) return res.status(409).json({ error: 'A run is already in progress' });
  runPipeline('manual', steps.length ? steps : STEPS).catch((err) => log.error(err.message));
  res.json({ started: true, steps });
});

app.get('/api/runs', (req, res) => {
  const rows = db.prepare('SELECT * FROM runs ORDER BY id DESC LIMIT 40').all();
  res.json(rows.map((r) => ({ ...r, stats: r.stats ? JSON.parse(r.stats) : null })));
});

app.get('/api/logs', (req, res) => {
  const after = Number(req.query.after) || 0;
  const rows = after
    ? db.prepare('SELECT * FROM logs WHERE id > ? ORDER BY id ASC LIMIT 300').all(after)
    : db.prepare('SELECT * FROM (SELECT * FROM logs ORDER BY id DESC LIMIT 200) ORDER BY id ASC').all();
  res.json(rows);
});

// ---------- settings & setup ----------

app.get('/api/settings', (req, res) =>
  res.json({ settings: getSettings(), defaults: DEFAULT_SETTINGS, sourceLabels: SOURCE_LABELS })
);
app.put('/api/settings', (req, res) => res.json({ settings: saveSettings(req.body || {}) }));

app.get('/api/health', (req, res) => {
  let profile;
  try {
    const p = loadProfile();
    const cvs = Object.fromEntries(cvLanguages().map((l) => [l, Boolean(cvPdf(l) && fs.existsSync(cvPdf(l)))]));
    const missing = Object.entries(cvs).filter(([, ok]) => !ok).map(([l]) => l);
    profile = {
      ok: Boolean(p.name) && cvLanguages().length > 0 && !missing.length,
      name: p.name,
      country: p.country,
      dir: PROFILE_DIR,
      cvs,
      error: !p.name
        ? 'Fill in profile.json (name, country, CV files)'
        : missing.length
          ? `CV PDF missing for: ${missing.join(', ')}`
          : null,
    };
  } catch (err) {
    profile = { ok: false, dir: PROFILE_DIR, error: `profile.json: ${err.message}` };
  }
  res.json({ profile, ai: aiStatus(), mail: mailConfigured() });
});

/** The bits of the profile the dashboard shows. */
app.get('/api/profile', (req, res) => {
  const p = loadProfile();
  res.json({ name: p.name, country: p.country, cvLanguages: cvLanguages() });
});

app.post('/api/mail/test', async (req, res) => {
  try {
    res.json(await testMailbox());
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.get('/api/cv/:lang', (req, res) => sendCv(res, req.params.lang));

app.use((err, req, res, next) => {
  log.error(`HTTP ${req.method} ${req.path}: ${err.message}`);
  res.status(500).json({ error: err.message });
});

app.listen(PORT, HOST, () => {
  log.info(`Jobfinder on http://${HOST === '0.0.0.0' ? 'localhost' : HOST}:${PORT} (AI: ${aiStatus().auth})`);
  startScheduler();
});

export { hydrate };
