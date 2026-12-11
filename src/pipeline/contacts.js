import dns from 'node:dns/promises';
import { db, getOpp, now, updateOpp } from '../db.js';
import { ask, canSearchWeb } from '../ai/index.js';
import { log } from '../log.js';
import { getPageText } from '../util/http.js';
import { domainOf, extractEmails, htmlToText, linkedinProfile } from '../util/text.js';
import { pool } from '../util/pool.js';

/**
 * Finds a real, published contact for an opportunity. Order:
 *   1. addresses written in the posting itself (already stored at collect time)
 *   2. the posting page and the company's own site (/contact, /careers, legal page)
 *   3. an AI web search, but every address it reports is re-fetched from the
 *      page it cites and kept as verified only if it is really written there
 * Nothing is ever constructed from name patterns (first.last@...).
 */

const BOARDS = [
  'remotive.com', 'remoteok.com', 'himalayas.app', 'jobicy.com', 'weworkremotely.com', 'arbeitnow.com',
  'news.ycombinator.com', 'codeur.com', 'freelancer.com', 'linkedin.com', 'indeed.com', 'glassdoor.com',
  'wellfound.com', 'welcometothejungle.com', 'greenhouse.io', 'lever.co', 'workable.com', 'ashbyhq.com',
  'smartrecruiters.com', 'recruitee.com', 'teamtailor.com', 'personio.de', 'personio.com', 'bamboohr.com',
  'breezy.hr', 'myworkdayjobs.com', 'jobvite.com', 'icims.com', 'jazzhr.com', 'workday.com', 'join.com',
  'google.com', 'facebook.com', 'x.com', 'twitter.com', 'malt.fr', 'upwork.com', 'fiverr.com', 'jobgether.com',
];
const PLATFORM_SOURCES = ['codeur', 'freelancer'];
const HR_PREFIX = /^(jobs?|careers?|career|hiring|recruit(ing|ment)?|recrutement|rh|hr|talent|people|join|apply|candidatures?|emploi|work|team)[.@+-]/i;
const GENERIC_PREFIX = /^(hello|hi|contact|info|bonjour|office|admin|mail|team)@/i;
const WEAK_PREFIX = /^(support|help|sales|press|media|marketing|billing|accounts?|partners?|dev|developers?|newsletter)@/i;

const isBoard = (domain) => BOARDS.some((b) => domain === b || domain.endsWith(`.${b}`));

/**
 * true = the domain has a mail server (or at least resolves: mail falls back
 * to the A record), false = the domain does not exist, null = could not check
 * (some networks refuse direct DNS queries; then the OS resolver is tried).
 */
const mxCache = new Map();
const GONE = ['ENOTFOUND', 'ENODATA', 'ENONAME'];
async function checkMx(domain) {
  try {
    if ((await dns.resolveMx(domain)).length) return true;
  } catch (err) {
    if (GONE.includes(err.code)) return false;
  }
  try {
    await dns.lookup(domain);
    return true;
  } catch (err) {
    return GONE.includes(err.code) ? false : null;
  }
}
function hasMx(domain) {
  if (!mxCache.has(domain)) mxCache.set(domain, checkMx(domain));
  return mxCache.get(domain);
}

function rank(c, companyDomain, contactName) {
  const [local, domain] = c.email.split('@');
  let s = 0;
  if (c.found === 'in the posting') s += 4;
  if (HR_PREFIX.test(c.email)) s += 4;
  if (companyDomain && (domain === companyDomain || domain.endsWith(`.${companyDomain}`))) s += 3;
  if (contactName && local.includes(contactName.split(' ')[0].toLowerCase())) s += 3;
  if (/^[a-z]+[._-][a-z]+$/.test(local)) s += 1; // a person's address
  if (GENERIC_PREFIX.test(c.email)) s += 1;
  if (WEAK_PREFIX.test(c.email)) s -= 3;
  if (c.verified) s += 2;
  if (c.mx === false) s -= 10;
  return s;
}

const CONTACT_SCHEMA = {
  type: 'object',
  properties: {
    company_site: { type: ['string', 'null'] },
    apply_method: { type: 'string', enum: ['email', 'form', 'platform', 'unknown'] },
    form_url: { type: ['string', 'null'], description: 'Application form or ATS page if applying is form-only' },
    emails: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          email: { type: 'string' },
          name: { type: ['string', 'null'] },
          role: { type: ['string', 'null'], description: 'e.g. Talent Acquisition, CTO, founder, HR inbox' },
          source_url: { type: 'string', description: 'The exact page where this address is written' },
        },
        required: ['email', 'name', 'role', 'source_url'],
        additionalProperties: false,
      },
    },
    hiring_person_name: { type: ['string', 'null'], description: 'The founder, CTO, hiring manager or recruiter for this role' },
    hiring_person_role: { type: ['string', 'null'] },
    hiring_person_linkedin: { type: ['string', 'null'], description: 'Their personal linkedin.com/in/ profile URL, only if you saw it' },
    notes: { type: 'string' },
  },
  required: ['company_site', 'apply_method', 'form_url', 'emails', 'hiring_person_name', 'hiring_person_role', 'hiring_person_linkedin', 'notes'],
  additionalProperties: false,
};

async function scanSite(baseUrl) {
  const paths = ['', '/contact', '/careers', '/jobs', '/about', '/mentions-legales', '/impressum', '/legal'];
  const pages = await Promise.all(
    paths.map(async (p) => {
      const url = new URL(p || '/', baseUrl).href;
      const { text } = await getPageText(url, htmlToText, { timeout: 8000 });
      return extractEmails(text).map((email) => ({ email, name: null, source_url: url, found: 'company site', verified: true }));
    })
  );
  return pages.flat();
}

export async function findContact(id, settings, { useWebSearch = true } = {}) {
  const o = getOpp(id);
  if (!o) throw new Error(`No opportunity ${id}`);
  const contacts = [...(o.contacts || [])];
  let applyMethod = o.apply_method || null;
  let companySite = null;
  let linkedin = o.contact_linkedin || null;
  let person = null;

  if (PLATFORM_SOURCES.includes(o.source)) {
    applyMethod = 'platform';
  } else {
    // 2. Posting page + company site.
    for (const url of [...new Set([o.url, o.apply_url].filter(Boolean))]) {
      if (domainOf(url) === 'news.ycombinator.com') continue; // the text is already in the description
      const { text } = await getPageText(url, htmlToText);
      for (const email of extractEmails(text)) contacts.push({ email, name: null, source_url: url, found: 'posting page', verified: true });
    }
    const applyDomain = domainOf(o.apply_url || '');
    if (applyDomain && !isBoard(applyDomain)) companySite = `https://${applyDomain}`;
    if (companySite) contacts.push(...(await scanSite(companySite)));

    // 3. AI web research (claude provider): when no good address was found locally,
    //    or to find the person behind the role on LinkedIn.
    const goodLocal = contacts.some((c) => HR_PREFIX.test(c.email) || c.found === 'in the posting');
    if (useWebSearch && canSearchWeb && (!goodLocal || !o.contact_linkedin) && o.company) {
      try {
        const out = await ask({
          task: 'contact',
          prompt: `Find a real person to contact about this role: a publicly published email address, and the LinkedIn
profile of the person who hires for it.

Company: ${o.company}
Role: ${o.title}
Posting: ${o.url}
${o.apply_url && o.apply_url !== o.url ? `Apply link: ${o.apply_url}` : ''}
${o.contact_name ? `Person named in the posting: ${o.contact_name}` : ''}

Look at: the posting itself, the company's careers/jobs/contact pages, its legal notice (mentions légales / Impressum),
and public posts by the recruiter or founder about this role.

Rules:
- Report only addresses you saw written on a page, with that page's URL as source_url.
- Prefer, in order: the recruiter named in the posting, a jobs/careers/hr/rh/recrutement inbox, a founder/CTO address
  published for hiring, then a general contact address.
- NEVER build an address from a name and a domain pattern. If none is published, return an empty list.
- Say whether applying must go through a form/ATS (apply_method "form") or email works.
- hiring_person: at a small company or startup, the founder or CTO; otherwise the recruiter or hiring manager named in
  the posting or in their own post about the role. Give their personal linkedin.com/in/ URL only if you saw it in a
  search result or on a page; never guess a profile slug. Leave the three fields null if unsure.`,
          system: 'You are a careful researcher. A wrong email address is worse than none.',
          schema: CONTACT_SCHEMA,
          tools: ['WebSearch', 'WebFetch'],
          model: settings.ai.searchModel,
          effort: 'low',
          maxTurns: 8,
          maxBudgetUsd: 1,
        });
        companySite = out.company_site || companySite;
        applyMethod = out.apply_method;
        const li = linkedinProfile(out.hiring_person_linkedin);
        if (li) {
          linkedin = li;
          person = out.hiring_person_name ? { name: out.hiring_person_name, role: out.hiring_person_role || null } : null;
        }
        for (const e of out.emails || []) {
          contacts.push({ email: e.email.toLowerCase().trim(), name: e.name, role: e.role, source_url: e.source_url, found: 'web search', verified: false });
        }
        if (out.notes) log.info(`Contact search for #${id}: ${out.notes.slice(0, 200)}`, id);
      } catch (err) {
        if (!['AiNotSignedIn', 'AiPaused'].includes(err.name)) log.warn(`Contact search for #${id} failed: ${err.message}`, id);
      }
    }
  }

  // 4. Verify: re-fetch the cited page for search results, check MX for all.
  const byEmail = new Map();
  for (const c of contacts) {
    if (!/^[^@\s]+@[^@\s]+\.[a-z]{2,}$/i.test(c.email)) continue;
    const prev = byEmail.get(c.email);
    if (!prev || (!prev.verified && c.verified)) byEmail.set(c.email, { ...prev, ...c });
  }
  const pageCache = new Map();
  for (const c of byEmail.values()) {
    if (!c.verified && c.source_url) {
      if (!pageCache.has(c.source_url)) pageCache.set(c.source_url, (await getPageText(c.source_url, htmlToText)).html.toLowerCase());
      const page = pageCache.get(c.source_url);
      c.verified = page.includes(c.email) || extractEmails(htmlToText(page)).includes(c.email);
    }
    c.mx = await hasMx(c.email.split('@')[1]);
  }

  const companyDomain = companySite ? domainOf(companySite) : null;
  const ranked = [...byEmail.values()]
    .map((c) => ({ ...c, rank: rank(c, companyDomain, o.contact_name) }))
    .sort((a, b) => b.rank - a.rank);
  const best = ranked.find((c) => c.mx !== false && c.rank > -5) || null;

  updateOpp(id, {
    contacts: ranked,
    contact_email: best?.email || null,
    contact_name: best?.name || o.contact_name || person?.name || null,
    contact_linkedin: linkedin,
    contact_source: best?.source_url || null,
    contact_verified: best ? Number(Boolean(best.verified)) : null,
    apply_method: applyMethod || (best ? 'email' : 'unknown'),
    contact_checked_at: now(),
  });
  if (linkedin && linkedin !== o.contact_linkedin) log.info(`LinkedIn for #${id}: ${person ? `${person.name}${person.role ? `, ${person.role}` : ''} ` : ''}${linkedin}`, id);
  if (best) log.info(`Contact for #${id}: ${best.email} (${best.found}${best.verified ? ', verified on page' : ', NOT verified'})`, id);
  return getOpp(id);
}

/** Look up contacts for shortlisted items that haven't been checked yet. */
export async function findContactsPending(settings, onProgress = () => {}) {
  const rows = db
    .prepare(
      `SELECT id, score FROM opportunities WHERE status IN ('scored') AND score >= ? AND contact_checked_at IS NULL
       ORDER BY score DESC LIMIT 25`
    )
    .all(settings.pipeline.contactMinScore);
  // The free lookup runs for all of them; the AI web search for the best
  // ones, up to webContactSearchPerRun (they come highest score first).
  let webBudget = settings.pipeline.webContactSearchPerRun;
  let done = 0;
  await pool(rows, 4, async (r) => {
    const useWebSearch = r.score >= (settings.pipeline.reviewMinScore ?? 6) && webBudget-- > 0;
    try {
      await findContact(r.id, settings, { useWebSearch });
    } catch (err) {
      log.warn(`Contact lookup #${r.id} failed: ${err.message}`, r.id);
    }
    onProgress(`contacts ${++done}/${rows.length}`, done / rows.length);
  });
  return { checked: rows.length };
}
