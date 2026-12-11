import { db, now } from '../db.js';
import { log } from '../log.js';
import { SOURCES } from '../sources/feeds.js';
import { webSearch } from '../sources/websearch.js';
import { canSearchWeb } from '../ai/index.js';
import { loadProfile } from '../profile.js';
import { detectLang, fingerprint, norm, extractEmails, linkedinProfile } from '../util/text.js';
import { pool } from '../util/pool.js';

const WEB_MODES = { websearch_jobs: 'jobs', websearch_boards: 'boards', websearch_clients: 'clients', websearch_newbiz: 'newbiz' };

export const SOURCE_LABELS = {
  ...Object.fromEntries(Object.entries(SOURCES).map(([k, v]) => [k, v.label])),
  websearch_jobs: 'AI web search: jobs (LinkedIn posts, job boards)',
  websearch_boards: 'AI web search: LinkedIn Jobs, Welcome to the Jungle, Wellfound, Indeed',
  websearch_clients: 'AI web search: people asking for a website',
  websearch_newbiz: 'AI web search: new businesses without a site (cold)',
  manual: 'Added by hand',
};

const includesAny = (hay, words) => words.some((w) => hay.includes(w.toLowerCase()));

const escapeRe = (w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const wordsRe = (words) => (words.length ? new RegExp(`\\b(${words.map(escapeRe).join('|')})\\b`, 'i') : null);

/** Location rules: names of your hire regions keep a job, search.excludeLocations drop it. */
function locationRules(settings) {
  const p = loadProfile();
  return {
    nonUs: Boolean(p.countryCode) && p.countryCode.toUpperCase() !== 'US',
    open: wordsRe(['worldwide', 'anywhere', 'global', 'international', 'any location', p.country, ...(p.hireRegions || [])].filter(Boolean)),
    restricted: wordsRe(settings.search.excludeLocations || []),
  };
}

/** Posts that ask the applicant for money, or pay only on commission. */
/** Marketplaces where answering a client costs money (paid plans, bids or connects). */
const PAID_REPLY = /\b(codeur\.com|freelancer\.[a-z.]+|upwork\.com|fiverr\.com|peopleperhour\.com|guru\.com)\//i;

const PAY_TO_APPLY =
  /(application fee|registration fee|training fee|starter kit|pay (a|the|an) (fee|deposit)|deposit (is )?required|frais d'inscription|commission[- ]only|commission seulement|100% commission|pyramid|\bmlm\b)/i;

/**
 * Cheap rules, no AI: drop what fails a hard requirement so the scorer only
 * sees plausible items. Returns null to keep, or the reason it was dropped.
 */
/** Never worth an application, whatever the kind: excluded companies and pay-to-apply posts. */
export function blocked(item, s) {
  const company = item.company || '';
  const named = (name) => new RegExp(`(^|[^a-z0-9])${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[^a-z0-9])`, 'i').test(company);
  if ((s.search.excludeCompanies || []).some(named)) return 'excluded company';
  if (PAY_TO_APPLY.test(`${item.title || ''}\n${item.description || ''}`)) return 'asks for money or pays commission only';
  if (PAID_REPLY.test(`${item.url || ''} ${item.apply_url || ''}`)) return 'replying costs money on this platform';
  return null;
}

/** Re-apply the rules to posts already stored, so a new rule also clears the inbox. */
export function sweepBlocked(settings) {
  const rows = db
    .prepare("SELECT id, kind, title, company, description, url, apply_url, location, remote, tags FROM opportunities WHERE status IN ('new', 'scored')")
    .all();
  const where = locationRules(settings);
  const drop = db.prepare("UPDATE opportunities SET status = 'filtered', filter_reason = ?, description = '', contacts = NULL, updated_at = ? WHERE id = ?");
  let n = 0;
  // Sources turned off in Settings take their posts with them.
  const off = Object.entries(settings.sources).filter(([, on]) => !on).map(([k]) => k);
  if (off.length) {
    n += db.prepare(`UPDATE opportunities SET status = 'filtered', filter_reason = 'source turned off', updated_at = ?
      WHERE status IN ('new', 'scored') AND source IN (${off.map(() => '?').join(',')})`).run(now(), ...off).changes;
  }
  for (const r of rows) {
    // Every rule except age: a post already in the inbox stays until you act on it.
    const reason = prefilter({ ...r, tags: JSON.parse(r.tags || '[]'), posted_at: null }, settings, where);
    if (reason) n += drop.run(reason, now(), r.id).changes;
  }
  if (n) log.info(`Removed ${n} stored post${n === 1 ? '' : 's'}: from sources turned off, excluded companies, or asking for money`);
  return n;
}

export function prefilter(item, s, where = locationRules(s)) {
  const title = ` ${item.title.toLowerCase()} `;
  const body = `${title} ${(item.tags || []).join(' ').toLowerCase()} ${(item.description || '').slice(0, 3000).toLowerCase()}`;
  const ageDays = item.posted_at ? (Date.now() - Date.parse(item.posted_at)) / 86400e3 : null;

  const never = blocked(item, s);
  if (never) return never;

  if (item.kind === 'job') {
    if (ageDays !== null && ageDays > s.search.maxAgeDaysJobs) return `older than ${s.search.maxAgeDaysJobs} days`;
    if (!includesAny(title, s.search.titleInclude)) return 'not a developer role';
    if (includesAny(title, s.search.titleExclude)) return 'excluded keyword in title';
    if (s.search.dropSenior && includesAny(title, s.search.seniorWords)) return 'senior/lead title';
    if (s.search.requireRemote && item.remote === 0) return 'not remote';
    // "Remote (US)" is out when US is excluded; "US or anywhere" goes to the scorer.
    // The place can also be in the title: "React Engineer - Remote, Latin America".
    const inTitle = item.title.match(/remote\s*[,:(\-–—|]\s*([^)|]+)/i)?.[1] || '';
    const loc = `${item.location || ''} ${inTitle}`.trim();
    if (where.restricted?.test(loc) && !where.open?.test(loc)) return `location restricted: ${loc}`;
    if (where.nonUs && /(must be (located|based|authori[sz]ed) in the (us|united states)|us citizens? only|w-?2 only|security clearance)/i.test(body))
      return 'US-only eligibility';
  } else if (item.kind === 'freelance') {
    if (ageDays !== null && ageDays > s.search.maxAgeDaysFreelance) return `older than ${s.search.maxAgeDaysFreelance} days`;
    // Title + categories only: descriptions mention "web" for everything.
    const head = `${title} ${(item.tags || []).join(' ').toLowerCase()} ${(item.description || '').slice(0, 200).toLowerCase()}`;
    if (!includesAny(head, s.search.freelanceInclude)) return 'not a web project';
    if (includesAny(title, s.search.freelanceExclude)) return 'excluded keyword in title';
  }
  return null;
}

const insert = db.prepare(`
  INSERT OR IGNORE INTO opportunities
    (uid, fingerprint, source, kind, title, company, url, apply_url, location, remote, salary, tags,
     description, lang, posted_at, found_at, status, filter_reason, contact_email, contact_name, contact_source,
     contact_verified, contacts, contact_linkedin, updated_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
`);
const fpSeen = db.prepare("SELECT id FROM opportunities WHERE fingerprint = ? AND found_at > datetime('now', '-45 days') LIMIT 1");

/** Insert normalised items; returns counts. */
export function store(source, items, settings) {
  const counts = { fetched: items.length, inserted: 0, kept: 0, dropped: 0, duplicate: 0 };
  const ts = now();
  const where = locationRules(settings);
  for (const it of items) {
    if (!it.title || !it.external_id) continue;
    const uid = `${source}:${String(it.external_id).slice(0, 300)}`;
    const fp = fingerprint(it.company || it.url, it.title);
    if (fpSeen.get(fp)) {
      counts.duplicate++;
      continue;
    }
    const reason = prefilter(it, settings, where);
    // A dropped post is kept only as a title, so it is not fetched and judged again.
    const desc = reason ? '' : (it.description || '').slice(0, 30000);
    // An address written in the posting itself is the best contact there is.
    const inPost = reason ? [] : it.seen_contact ? [it.seen_contact.email] : extractEmails(desc);
    const contacts = inPost.map((email) => ({
      email,
      name: it.seen_contact?.name || null,
      source_url: it.url,
      found: 'in the posting',
      verified: !it.seen_contact, // regex hits are verified by construction; search hits get re-checked later
    }));
    const r = insert.run(
      uid, fp, source, it.kind, it.title.trim(), it.company || null, it.url || null, it.apply_url || null,
      it.location || null, it.remote ?? null, it.salary || null, JSON.stringify(it.tags || []), desc,
      it.lang && it.lang.length === 2 ? it.lang : detectLang(`${it.title}\n${desc}`), it.posted_at || null, ts,
      reason ? 'filtered' : 'new', reason, contacts[0]?.email || null, contacts[0]?.name || null,
      contacts[0]?.source_url || null, contacts[0] ? Number(contacts[0].verified) : null,
      contacts.length ? JSON.stringify(contacts) : null, reason ? null : linkedinProfile(it.contact_linkedin), ts
    );
    if (r.changes) {
      counts.inserted++;
      reason ? counts.dropped++ : counts.kept++;
    } else counts.duplicate++;
  }
  return counts;
}

/** Run every enabled source. Feed failures are logged and don't stop the run. */
export async function collect(settings, onProgress = () => {}) {
  const stats = {};
  // Web-search sources need a provider that can search (claude).
  const enabled = Object.entries(settings.sources)
    .filter(([k, on]) => on && (!WEB_MODES[k] || canSearchWeb) && SOURCES[k]?.available?.() !== false)
    .map(([k]) => k);
  let finished = 0;
  onProgress(`reading ${enabled.length} sources`, 0);
  // All sources at once: feeds take seconds, web searches take a minute or two.
  await pool(enabled, enabled.length, async (key) => {
    const started = Date.now();
    try {
      const items = WEB_MODES[key] ? await webSearch(WEB_MODES[key], settings) : await SOURCES[key].fetch(settings);
      stats[key] = { ...store(key, items, settings), ms: Date.now() - started };
      log.info(`${key}: ${stats[key].fetched} fetched, ${stats[key].kept} new kept, ${stats[key].dropped} filtered, ${stats[key].duplicate} seen`);
    } catch (err) {
      stats[key] = { error: err.message, ms: Date.now() - started };
      if (!['AiNotSignedIn', 'AiPaused'].includes(err.name)) log.warn(`${key} failed: ${err.message}`);
    }
    finished++;
    const left = enabled.filter((k) => !stats[k]).map((k) => (WEB_MODES[k] ? 'web search' : k));
    onProgress(left.length ? `waiting for ${[...new Set(left)].join(', ')}` : 'done', finished / enabled.length);
  });
  return stats;
}

export { norm };
