import fs from 'node:fs';
import path from 'node:path';
import { extractText, getDocumentProxy } from 'unpdf';
import { PROFILE_DIR, PROFILE_EXAMPLE_DIR } from './config.js';
import { getState, setState } from './settings.js';
import { get } from './util/http.js';
import { log } from './log.js';

/**
 * The user's profile folder (PROFILE_DIR, `./profile` by default, never
 * committed):
 *
 *   profile.json    who you are: name, location, where you can be hired, CV files
 *   cv-en.pdf ...   your CV, attached to drafts exactly as it is
 *   cv.md           optional: facts the PDF does not show
 *   targeting.md    what a good match is
 *   writing.md      how the emails are written
 *   settings.json   optional: your defaults for the Settings page
 *
 * On first start the example folder is copied in, so the app runs straight away.
 */

const DEFAULT_PROFILE = {
  name: '',
  headline: '',
  email: '',
  location: '',
  country: '',
  countryCode: '',
  timezone: '',
  hireRegions: ['Worldwide', 'Anywhere'],
  github: '',
  links: [],
  cv: { en: 'cv-en.pdf' },
  signature: '',
};

export function ensureProfile() {
  if (fs.existsSync(path.join(PROFILE_DIR, 'profile.json'))) return;
  fs.mkdirSync(PROFILE_DIR, { recursive: true });
  for (const file of fs.readdirSync(PROFILE_EXAMPLE_DIR)) {
    const target = path.join(PROFILE_DIR, file);
    if (!fs.existsSync(target)) fs.copyFileSync(path.join(PROFILE_EXAMPLE_DIR, file), target);
  }
  log.info(`Created ${PROFILE_DIR} from the example. Edit profile.json and add your CV.`);
}

/** Read a file once per change: cached by modification time. */
const cache = new Map();
function cached(file, read) {
  if (!fs.existsSync(file)) return null;
  const mtime = fs.statSync(file).mtimeMs;
  const hit = cache.get(file);
  if (hit?.mtime === mtime) return hit.value;
  const value = read(file);
  cache.set(file, { mtime, value });
  return value;
}

export function loadProfile() {
  const data = cached(path.join(PROFILE_DIR, 'profile.json'), (f) => JSON.parse(fs.readFileSync(f, 'utf8')));
  return { ...DEFAULT_PROFILE, ...(data || {}) };
}

/** Optional defaults for the Settings page, from profile/settings.json. */
export function profileSettings() {
  return cached(path.join(PROFILE_DIR, 'settings.json'), (f) => JSON.parse(fs.readFileSync(f, 'utf8'))) || {};
}

/** Languages a CV exists for, e.g. ['en', 'fr']. The first one is the default. */
export const cvLanguages = () => Object.keys(loadProfile().cv || {});

/** Absolute path of the CV PDF for a language, falling back to the first CV. */
export function cvPdf(lang) {
  const cv = loadProfile().cv || {};
  const file = cv[lang] || Object.values(cv)[0];
  return file ? path.resolve(PROFILE_DIR, file) : null;
}

/** CV text for the AI: extracted from the PDF, plus cv.md when present. */
export async function cvText(lang) {
  const file = cvPdf(lang);
  const extra = readProfileDoc('cv.md', { fallback: false });
  let text = '';
  if (file && fs.existsSync(file)) {
    const mtime = fs.statSync(file).mtimeMs;
    const hit = cache.get(`text:${file}`);
    if (hit?.mtime === mtime) text = hit.value;
    else {
      const pdf = await getDocumentProxy(new Uint8Array(fs.readFileSync(file)));
      text = (await extractText(pdf, { mergePages: true })).text;
      cache.set(`text:${file}`, { mtime, value: text });
    }
  }
  if (!text && !extra) throw new Error(`No CV found: add ${file || 'a CV PDF'} (see profile.json "cv")`);
  return [text, extra && `\nMore facts from cv.md:\n${extra}`].filter(Boolean).join('\n');
}

/** A profile document, or the example's when the user has not written one. */
export function readProfileDoc(name, { fallback = true } = {}) {
  for (const dir of fallback ? [PROFILE_DIR, PROFILE_EXAMPLE_DIR] : [PROFILE_DIR]) {
    const file = path.join(dir, name);
    if (fs.existsSync(file)) return fs.readFileSync(file, 'utf8');
  }
  return '';
}

/** A short "who this is" block for prompts. */
export function profileDigest() {
  const p = loadProfile();
  return [
    p.name && `Name: ${p.name}`,
    p.headline && `Headline: ${p.headline}`,
    p.location && `Based in: ${p.location}${p.timezone ? ` (${p.timezone})` : ''}`,
    p.country && `Can be hired by employers that hire from: ${[p.country, ...(p.hireRegions || [])].join(', ')}`,
    p.links?.length && `Links: ${p.links.join(', ')}`,
  ]
    .filter(Boolean)
    .join('\n');
}

/** Public GitHub repos, refreshed once a day, for the writer to cite. */
export async function reposDigest() {
  const user = loadProfile().github;
  if (!user) return '';
  let repos = getState('github');
  if (!repos || repos.user !== user || Date.now() - repos.at > 24 * 3600e3) {
    try {
      const list = await get(`https://api.github.com/users/${encodeURIComponent(user)}/repos?sort=pushed&per_page=40`, { json: true });
      repos = {
        user,
        at: Date.now(),
        list: list
          .filter((r) => !r.fork)
          .map((r) => ({ name: r.name, description: r.description, language: r.language, url: r.html_url, pushed: r.pushed_at?.slice(0, 10) })),
      };
      setState('github', repos);
    } catch (err) {
      log.warn(`GitHub repos not refreshed: ${err.message}`);
      if (!repos) return '';
    }
  }
  return repos.list
    .slice(0, 20)
    .map((r) => `- ${r.name} (${r.language || 'n/a'}, ${r.pushed}): ${r.description || 'no description'} ${r.url}`)
    .join('\n');
}
