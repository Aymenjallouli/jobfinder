import { get } from '../util/http.js';
import { htmlToText, parseRss, toIso, decodeEntities } from '../util/text.js';
import { loadProfile } from '../profile.js';
import { KEYS } from '../config.js';
import { getState, setState } from '../settings.js';

/**
 * Free public feeds. Each `fetch` returns normalised items:
 * { external_id, kind, title, company, url, apply_url, location, remote,
 *   salary, tags, description, posted_at }
 *
 * Every item keeps its source URL, and the dashboard links back to it: that is
 * the condition the Remotive, Remote OK and Jobicy APIs set for use.
 */

const money = (min, max, cur, period) => {
  if (!min && !max) return null;
  const f = (n) => (n >= 1000 ? `${Math.round(n / 1000)}k` : String(n));
  return `${cur || ''} ${min ? f(min) : ''}${max ? `–${f(max)}` : ''}${period ? ` / ${period}` : ''}`.trim();
};

export const SOURCES = {
  jsearch: {
    label: 'Google Jobs via JSearch: LinkedIn, Indeed, Glassdoor, Welcome to the Jungle (free key)',
    available: () => Boolean(KEYS.jsearch),
    // The free plan allows about 200 requests a month: a few searches, once a day.
    async fetch(settings) {
      const last = getState('jsearch:lastRun');
      if (last && Date.now() - Date.parse(last) < 20 * 3600e3) return [];
      const queries = settings.search.jsearchQueries?.length
        ? settings.search.jsearchQueries
        : settings.search.jobKeywords.map((k) => `${k} developer remote`);
      const countries = settings.search.jsearchCountries?.length ? settings.search.jsearchCountries : [null];
      const combos = queries.flatMap((q) => countries.map((c) => [q, c]));
      const n = Math.min(combos.length, Math.max(1, settings.search.jsearchPerDay || 4));
      const start = getState('rotation:jsearch', 0) % combos.length;
      setState('rotation:jsearch', start + n);
      setState('jsearch:lastRun', new Date().toISOString());
      const days = settings.search.maxAgeDaysJobs <= 1 ? 'today' : settings.search.maxAgeDaysJobs <= 3 ? '3days' : 'week';
      const seen = new Map();
      for (let i = 0; i < n; i++) {
        const [query, country] = combos[(start + i) % combos.length];
        const qs = new URLSearchParams({ query, page: '1', num_pages: '1', date_posted: days, work_from_home: 'true', remote_jobs_only: 'true' });
        if (country) qs.set('country', country);
        const data = await get(`https://jsearch.p.rapidapi.com/search?${qs}`, {
          json: true,
          headers: { 'x-rapidapi-key': KEYS.jsearch, 'x-rapidapi-host': 'jsearch.p.rapidapi.com' },
        });
        for (const j of data?.data || []) if (j?.job_id && j.job_title) seen.set(j.job_id, j);
      }
      return [...seen.values()].map((j) => {
        const direct = (j.apply_options || []).find((o) => o.is_direct)?.apply_link;
        return {
          external_id: j.job_id,
          kind: 'job',
          title: j.job_title,
          company: j.employer_name || null,
          url: j.job_apply_link || j.job_google_link,
          apply_url: direct || j.employer_website || j.job_apply_link,
          location: j.job_location || [j.job_city, j.job_state, j.job_country].filter(Boolean).join(', ') || 'Remote',
          remote: j.job_is_remote === false ? 0 : 1,
          salary: money(j.job_min_salary, j.job_max_salary, j.job_salary_currency, (j.job_salary_period || '').toLowerCase()),
          // The board it was published on comes first: the dashboard shows it.
          tags: [j.job_publisher, j.job_employment_type].filter(Boolean),
          description: j.job_description || '',
          posted_at: toIso(j.job_posted_at_datetime_utc || j.job_posted_at_timestamp),
        };
      });
    },
  },

  himalayas: {
    label: 'Himalayas',
    async fetch(settings) {
      const out = [];
      // With a country code, only jobs open to that country.
      const country = loadProfile().countryCode;
      for (const q of settings.search.jobKeywords) {
        const data = await get(
          `https://himalayas.app/jobs/api/search?q=${encodeURIComponent(q)}${country ? `&country=${encodeURIComponent(country)}` : ''}&sort=recent`,
          { json: true }
        );
        for (const j of data.jobs || []) {
          out.push({
            external_id: j.guid || j.applicationLink,
            kind: 'job',
            title: j.title,
            company: j.companyName,
            url: j.guid || j.applicationLink,
            apply_url: j.applicationLink,
            location: (j.locationRestrictions || []).join(', ') || 'Worldwide',
            remote: 1,
            salary: money(j.minSalary, j.maxSalary, j.currency, j.salaryPeriod),
            tags: [...(j.categories || []), ...(j.seniority || []), j.employmentType].filter(Boolean),
            description: htmlToText(j.description || j.excerpt),
            posted_at: toIso(j.pubDate),
          });
        }
      }
      return out;
    },
  },

  remotive: {
    label: 'Remotive',
    async fetch() {
      const data = await get('https://remotive.com/api/remote-jobs?category=software-dev', { json: true });
      return (data.jobs || []).map((j) => ({
        external_id: String(j.id),
        kind: 'job',
        title: j.title,
        company: j.company_name,
        url: j.url,
        apply_url: j.url,
        location: j.candidate_required_location,
        remote: 1,
        salary: j.salary || null,
        tags: j.tags || [],
        description: htmlToText(j.description),
        posted_at: toIso(j.publication_date && !/[zZ+]/.test(j.publication_date.slice(10)) ? `${j.publication_date}Z` : j.publication_date),
      }));
    },
  },

  remoteok: {
    label: 'Remote OK',
    // Searched by tag, one request per keyword, instead of the whole feed.
    async fetch(settings) {
      const seen = new Map();
      for (const k of settings.search.jobKeywords) {
        const tag = k.toLowerCase().trim().replace(/[^a-z0-9]+/g, '-');
        const data = await get(`https://remoteok.com/api?tags=${encodeURIComponent(tag)}`, { json: true });
        for (const j of data) if (j?.id && j.position) seen.set(j.id, j);
      }
      return [...seen.values()]
        .map((j) => ({
          external_id: String(j.id),
          kind: 'job',
          title: decodeEntities(j.position),
          company: decodeEntities(j.company),
          url: j.url,
          apply_url: j.apply_url || j.url,
          location: j.location || 'Worldwide',
          remote: 1,
          salary: money(j.salary_min, j.salary_max, 'USD', 'year'),
          tags: j.tags || [],
          description: htmlToText(j.description),
          posted_at: toIso(j.date || j.epoch),
        }));
    },
  },

  wwr: {
    label: 'We Work Remotely',
    async fetch() {
      const cats = ['remote-full-stack-programming-jobs', 'remote-front-end-programming-jobs', 'remote-back-end-programming-jobs'];
      const out = [];
      for (const c of cats) {
        const xml = await get(`https://weworkremotely.com/categories/${c}.rss`);
        for (const it of parseRss(xml)) {
          const [company, ...rest] = it.title.split(': ');
          out.push({
            external_id: it.guid || it.link,
            kind: 'job',
            title: rest.join(': ') || it.title,
            company: rest.length ? company : null,
            url: it.link,
            apply_url: it.link,
            location: [it.region, it.country].filter(Boolean).join(', ') || null,
            remote: 1,
            salary: null,
            tags: [it.category, it.type, ...it.skills.split(/,\s*|\s+and\s+/)].filter(Boolean),
            description: htmlToText(it.description),
            posted_at: toIso(it.pubDate),
          });
        }
      }
      return out;
    },
  },

  jobicy: {
    label: 'Jobicy',
    async fetch(settings) {
      const out = [];
      for (const k of settings.search.jobKeywords) {
        const tag = encodeURIComponent(k.toLowerCase().trim().replace(/\s+/g, '-'));
        const data = await get(`https://jobicy.com/api/jobs?count=50&tag=${tag}`, { json: true });
        for (const j of data.jobs || []) {
          out.push({
            external_id: String(j.id),
            kind: 'job',
            title: decodeEntities(j.jobTitle),
            company: decodeEntities(j.companyName),
            url: j.url,
            apply_url: j.url,
            location: j.jobGeo,
            remote: 1,
            salary: money(j.annualSalaryMin || j.salaryMin, j.annualSalaryMax || j.salaryMax, j.salaryCurrency, j.salaryPeriod || 'year'),
            tags: [...(j.jobIndustry || []), ...(j.jobType || []), j.jobLevel].filter(Boolean),
            description: htmlToText(j.jobDescription || j.jobExcerpt),
            posted_at: toIso(j.pubDate),
          });
        }
      }
      return out;
    },
  },

  arbeitnow: {
    label: 'Arbeitnow (mostly Germany, no search)',
    async fetch() {
      const data = await get('https://www.arbeitnow.com/api/job-board-api', { json: true });
      return (data.data || []).map((j) => ({
        external_id: j.slug,
        kind: 'job',
        title: j.title,
        company: j.company_name,
        url: j.url,
        apply_url: j.url,
        location: j.location,
        remote: j.remote ? 1 : 0,
        salary: null,
        tags: [...(j.tags || []), ...(j.job_types || [])],
        description: htmlToText(j.description),
        posted_at: toIso(j.created_at),
      }));
    },
  },

  hn: {
    label: 'Hacker News (Who is hiring / Seeking freelancer)',
    async fetch() {
      const stories = await get(
        'https://hn.algolia.com/api/v1/search_by_date?tags=story,author_whoishiring&hitsPerPage=6',
        { json: true }
      );
      const out = [];
      const since = Math.floor(Date.now() / 1000) - 10 * 86400;
      for (const s of stories.hits || []) {
        const isHiring = /who is hiring/i.test(s.title);
        const isFreelance = /freelancer/i.test(s.title);
        if (!isHiring && !isFreelance) continue;
        const comments = await get(
          `https://hn.algolia.com/api/v1/search_by_date?tags=comment,story_${s.objectID}&hitsPerPage=1000&numericFilters=created_at_i>${since}`,
          { json: true }
        );
        for (const c of comments.hits || []) {
          if (String(c.parent_id) !== String(s.objectID)) continue; // top-level only
          const text = htmlToText(c.comment_text || '');
          if (isFreelance && !/^\s*SEEKING FREELANCER/i.test(text)) continue;
          if (isHiring && !/remote/i.test(text)) continue;
          const first = text.split('\n')[0];
          const parts = first.split('|').map((p) => p.trim());
          out.push({
            external_id: String(c.objectID),
            kind: isFreelance ? 'freelance' : 'job',
            title: isFreelance ? first.replace(/^SEEKING FREELANCER\s*[-:|]?\s*/i, '').slice(0, 140) || 'Freelance request' : (parts[1] || first).slice(0, 140),
            company: isFreelance ? c.author : parts[0]?.slice(0, 80),
            url: `https://news.ycombinator.com/item?id=${c.objectID}`,
            apply_url: null,
            location: parts.find((p) => /remote|onsite|hybrid/i.test(p)) || null,
            remote: /remote/i.test(first) ? 1 : null,
            salary: parts.find((p) => /[$€£]\s?\d/.test(p) && p.length < 60) || null,
            tags: ['hn'],
            description: text,
            posted_at: toIso(c.created_at),
          });
        }
      }
      return out;
    },
  },

  codeur: {
    label: 'Codeur.com (French client projects, replying needs a paid plan)',
    async fetch() {
      const xml = await get('https://www.codeur.com/projects.rss');
      return parseRss(xml).map((it) => {
        const text = htmlToText(it.description).replace(/Voir ce projet sur Codeur\s*$/i, '').trim();
        const budget = text.match(/Budget\s*:\s*([^-\n]+?)\s*-\s*Catégories/i)?.[1] || null;
        const cats = text.match(/Catégories\s*:\s*([^\n]+)/i)?.[1] || '';
        return {
          external_id: it.guid || it.link,
          kind: 'freelance',
          title: decodeEntities(it.title), // the feed double-encodes titles
          company: null,
          url: it.link,
          apply_url: it.link,
          location: 'France (remote)',
          remote: 1,
          salary: budget,
          tags: cats.split(/,\s*/).filter(Boolean),
          description: text,
          posted_at: toIso(it.pubDate),
        };
      });
    },
  },

  freelancer: {
    label: 'Freelancer.com (client projects, bidding is paid)',
    async fetch(settings) {
      const out = [];
      for (const q of settings.search.freelancerQueries) {
        const data = await get(
          `https://www.freelancer.com/api/projects/0.1/projects/active/?query=${encodeURIComponent(q)}&limit=30&full_description=true&job_details=true&sort_field=time_updated`,
          { json: true }
        );
        for (const p of data.result?.projects || []) {
          out.push({
            external_id: String(p.id),
            kind: 'freelance',
            title: p.title,
            company: null,
            url: `https://www.freelancer.com/projects/${p.seo_url}`,
            apply_url: `https://www.freelancer.com/projects/${p.seo_url}`,
            location: p.location?.country?.name || 'Remote',
            remote: 1,
            salary: p.budget ? `${p.currency?.code || ''} ${p.budget.minimum ?? ''}–${p.budget.maximum ?? ''} (${p.type})` : null,
            tags: (p.jobs || []).map((j) => j.name),
            description: p.description || p.preview_description || '',
            posted_at: toIso(p.time_submitted),
            lang: p.language,
          });
        }
      }
      return out;
    },
  },
};
