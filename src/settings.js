import { db } from './db.js';
import { profileSettings } from './profile.js';

/**
 * Everything a user may want to tune from the dashboard. Three layers, each
 * deep-merged over the one before:
 *   1. DEFAULT_SETTINGS below (generic, for a web developer)
 *   2. profile/settings.json (your own defaults, not committed)
 *   3. what you save on the Settings page (stored in the database)
 */
export const DEFAULT_SETTINGS = {
  schedule: {
    enabled: true,
    // Remotive asks for at most 4 calls a day; 6h keeps every source polite.
    intervalHours: 6,
  },

  sources: {
    himalayas: true,
    remotive: true,
    remoteok: true,
    wwr: true,
    jobicy: true,
    arbeitnow: false, // no search: mostly on-site jobs in Germany
    hn: true,
    codeur: false, // replying to projects needs a paid plan
    freelancer: false, // bidding is paid
    jsearch: true, // needs JSEARCH_API_KEY in .env, skipped without it
    websearch_jobs: true,
    websearch_boards: true,
    websearch_clients: true,
    websearch_newbiz: false,
  },

  search: {
    maxAgeDaysJobs: 7,
    maxAgeDaysFreelance: 4,
    requireRemote: true,
    dropSenior: true,
    queriesPerRun: 2,
    // Searched on Himalayas, Remote OK and Jobicy, so those feeds only return matching jobs.
    jobKeywords: ['react', 'full stack', 'frontend', 'backend', 'node', 'python', 'typescript'],
    // JSearch (Google Jobs): empty = "<keyword> developer remote" for each keyword.
    // Countries are two-letter codes; empty = the API's default.
    jsearchQueries: [],
    jsearchCountries: [],
    jsearchPerDay: 4,
    freelancerQueries: ['website', 'react', 'next.js', 'landing page', 'web application', 'node.js'],
    // Web-search queries (claude provider only). One per line in Settings.
    jobQueries: [
      'React TypeScript developer remote job posted this week',
      'full stack engineer remote "work from anywhere" posted this week',
      'site:linkedin.com/posts hiring "full stack" remote "send your CV" email',
      'Node.js backend developer remote contractor new job',
      'junior software engineer remote global hiring',
      'Next.js developer remote job new posting',
    ],
    // Web-search queries aimed at the big job boards (claude provider only).
    boardQueries: [
      'site:linkedin.com/jobs/view remote React developer',
      'site:welcometothejungle.com remote full stack developer',
      'site:wellfound.com/jobs remote full stack engineer startup',
      'site:indeed.com remote React developer',
    ],
    clientQueries: [
      '"looking for a web developer" website small business posted this week',
      '"need a website" developer freelance request recent forum',
      '"cherche un développeur" "site internet" OR "site web" annonce récente',
    ],
    newBusinessQueries: ['new business opening 2026 studio OR clinic OR restaurant without website'],
    // A job whose location names one of these, and none of your hire regions, is dropped.
    excludeLocations: [],
    // Companies never to show (e.g. task platforms you do not want).
    excludeCompanies: [],
    titleInclude: [
      'developer', 'engineer', 'développeur', 'developpeur', 'ingénieur', 'ingenieur', 'entwickler',
      'frontend', 'front-end', 'front end', 'backend', 'back-end', 'full stack', 'fullstack', 'full-stack',
      'react', 'node', 'next.js', 'typescript', 'javascript', 'python', 'fastapi', 'web', 'software',
      'devops', 'programmer', 'intégrateur', 'integrateur',
    ],
    titleExclude: [
      'php', 'laravel', 'symfony', '.net', 'c#', 'ruby', 'rails', 'golang', ' go ', 'rust', 'scala', 'elixir',
      'ios', 'android', 'swift', 'kotlin', 'flutter', 'react native', 'salesforce', 'sap ', 'abap', 'magento',
      'embedded', 'firmware', 'c++', 'unity', 'unreal', 'data scientist', 'machine learning engineer',
      'qa manual', 'sales', 'account executive', 'marketing', 'recruiter', 'designer', 'support agent',
      'vue', 'nuxt', 'svelte', 'drupal', 'mainframe', 'cobol', 'support engineer', 'service desk', 'help desk',
      'qa engineer', 'test engineer', 'sales engineer', 'solutions engineer', 'partner engineer', 'security',
      'site reliability', 'sre', 'network', 'data engineer', 'boomi', 'servicenow', 'mulesoft', 'pega', 'dynamics',
      'hardware', 'mechanical', 'electrical', 'civil', 'game',
    ],
    seniorWords: ['senior', 'sr.', 'sr ', 'staff', 'principal', 'lead', 'head of', 'director', 'architect', 'manager', 'vp ', 'chief'],
    freelanceInclude: [
      'site', 'web', 'landing', 'react', 'next', 'node', 'vitrine', 'e-commerce', 'ecommerce', 'application web',
      'web app', 'saas', 'dashboard', 'api', 'refonte', 'portfolio', 'frontend', 'full stack', 'développeur', 'developer',
      'typescript', 'javascript', 'python', 'fastapi', 'astro', 'stripe',
    ],
    freelanceExclude: [
      'wordpress', 'shopify', 'wix', 'prestashop', 'woocommerce', 'webflow', 'bubble', 'unity', 'jeu', 'game',
      'ios', 'android', 'flutter', 'application mobile', 'mobile app', 'meta ads', 'facebook ads', 'google ads',
      'community management', 'logo', 'rédaction', 'redaction', 'copywriting', 'traduction', 'translation',
      'video editing', 'montage vidéo', 'data entry', 'php', 'laravel', 'joomla', 'sales', 'lead follow', 'marketing',
      'telemarketing', 'virtual assistant', 'graphic design', 'seo specialist', 'cold calling', 'appointment setter',
    ],
    // Skills you do not have: the writer never claims them.
    doNotClaim: [],
  },

  ai: {
    // Empty = the provider's default (claude-opus-5-5 for claude, AI_MODEL for openai).
    scoreModel: '',
    scoreEffort: 'low',
    searchModel: '',
    searchEffort: 'medium',
    tailorModel: '',
    tailorEffort: 'medium',
    batchSize: 8,
    concurrency: 3,
  },

  pipeline: {
    // Posts scored below this, or that cannot hire you, are hidden.
    reviewMinScore: 6,
    maxScorePerRun: 80,
    contactMinScore: 6,
    // The AI web search for contacts is the expensive part of a run; the free
    // lookup (posting and company pages) always runs.
    webContactSearchPerRun: 10,
    autoTailorMinScore: 7.5,
    maxTailorPerRun: 8,
    autoDraft: true,
    draftRequiresVerifiedEmail: true,
    attachCvForClients: false,
    replyCheck: true,
  },

  email: {
    // Empty = the signature in profile.json.
    signature: '',
    bcc: '',
    // Phrases the emails must not contain (regular expressions, case-insensitive).
    // A draft that has one is rewritten once, then flagged.
    avoidPhrases: [],
  },
};

const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);

function merge(base, over) {
  if (!isObj(base) || !isObj(over)) return over === undefined ? base : over;
  const out = { ...base };
  for (const [k, v] of Object.entries(over)) out[k] = k in base ? merge(base[k], v) : v;
  return out;
}

const baseSettings = () => merge(DEFAULT_SETTINGS, profileSettings());

/** Keep only what differs from `base`, so saved settings stay a small override. */
function diff(base, next) {
  if (!isObj(base) || !isObj(next)) return JSON.stringify(base) === JSON.stringify(next) ? undefined : next;
  const out = {};
  for (const [k, v] of Object.entries(next)) {
    const d = diff(base[k], v);
    if (d !== undefined) out[k] = d;
  }
  return Object.keys(out).length ? out : undefined;
}

function savedSettings() {
  const row = db.prepare("SELECT value FROM settings WHERE key = 'settings'").get();
  return row ? JSON.parse(row.value) : {};
}

export function getSettings() {
  return merge(baseSettings(), savedSettings());
}

export function saveSettings(patch) {
  const next = merge(getSettings(), patch);
  db.prepare(
    "INSERT INTO settings (key, value) VALUES ('settings', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"
  ).run(JSON.stringify(diff(baseSettings(), next) || {}));
  return next;
}

/** Small key/value store for runtime state (query rotation, caches). */
export function getState(key, fallback = null) {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(`state:${key}`);
  return row ? JSON.parse(row.value) : fallback;
}

export function setState(key, value) {
  db.prepare(
    'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
  ).run(`state:${key}`, JSON.stringify(value));
}
