import { ask } from '../ai/index.js';
import { profileDigest } from '../profile.js';
import { getState, setState } from '../settings.js';
import { toIso } from '../util/text.js';

/**
 * Discovery through the AI's web search (claude provider), for what the free
 * feeds don't reach: LinkedIn recruiter posts that ask for CVs by email,
 * local job boards, forum requests for a website, new businesses with no site.
 *
 * The AI only reports what it actually saw on a page, with the URL; anything
 * without a date inside the window is left out.
 */

const ITEM_SCHEMA = {
  type: 'object',
  properties: {
    items: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          url: { type: 'string', description: 'Page where the post/listing was seen' },
          title: { type: 'string', description: 'Role title, project title, or business name' },
          company: { type: ['string', 'null'] },
          posted_date: { type: ['string', 'null'], description: 'Date as shown on the page, ISO yyyy-mm-dd if possible' },
          location: { type: ['string', 'null'] },
          remote: { type: ['boolean', 'null'] },
          description: { type: 'string', description: 'The post text as written (or a faithful excerpt up to ~1500 chars)' },
          contact_email: { type: ['string', 'null'], description: 'Only an address written on the page' },
          contact_name: { type: ['string', 'null'] },
          contact_linkedin: { type: ['string', 'null'], description: "The hiring person's linkedin.com/in/ profile, only if seen" },
          apply_url: { type: ['string', 'null'], description: "The company's own careers or application page for this item, if found" },
          why_relevant: { type: 'string' },
        },
        required: ['url', 'title', 'company', 'posted_date', 'location', 'remote', 'description', 'contact_email', 'contact_name', 'contact_linkedin', 'apply_url', 'why_relevant'],
        additionalProperties: false,
      },
    },
  },
  required: ['items'],
  additionalProperties: false,
};

const MODES = {
  jobs: {
    kind: 'job',
    queriesKey: 'jobQueries',
    maxAge: (s) => s.search.maxAgeDaysJobs,
    brief: `Find NEW job postings (posted within the last {DAYS} days) that fit the candidate below: remote roles from employers
that can hire where the candidate lives. LinkedIn posts from recruiters or founders that say "send your CV to <email>" are
especially valuable: report the email exactly as written.`,
  },
  boards: {
    kind: 'job',
    queriesKey: 'boardQueries',
    maxAge: (s) => s.search.maxAgeDaysJobs,
    brief: `Find NEW job postings (posted within the last {DAYS} days) on the big job platforms: LinkedIn Jobs, Welcome to
the Jungle, Wellfound, Indeed, Glassdoor. They must fit the candidate below: fully remote, from employers that can hire
where the candidate lives. Startups are the best fit. LinkedIn and Indeed pages often cannot be opened: then use what the
search result shows (title, company, date, snippet), and look for the same job on the company's own careers page; report
that page as apply_url.`,
  },
  clients: {
    kind: 'freelance',
    queriesKey: 'clientQueries',
    maxAge: (s) => s.search.maxAgeDaysFreelance,
    brief: `Find RECENT requests (posted within the last {DAYS} days) from people or small businesses looking for someone to build
a website, a web app, an online booking/quote system, or a similar web project. Forum threads, marketplace listings, social
posts and classified ads all count. Skip WordPress/Shopify theme work, mobile apps, games, ads/social media management.`,
  },
  newbiz: {
    kind: 'lead',
    queriesKey: 'newBusinessQueries',
    maxAge: () => 30,
    brief: `Find businesses that opened or launched within the last {DAYS} days and visibly have NO website or only a social
page (check quickly). Report the business, where it is, the page that announced it, and any public contact email shown on
their own page or listing. Do not guess emails.`,
  },
};

export async function webSearch(mode, settings) {
  const cfg = MODES[mode];
  const all = settings.search[cfg.queriesKey] || [];
  if (!all.length) return [];
  const n = Math.max(1, settings.search.queriesPerRun);
  const start = getState(`rotation:${mode}`, 0) % all.length;
  const picked = Array.from({ length: Math.min(n, all.length) }, (_, i) => all[(start + i) % all.length]);
  setState(`rotation:${mode}`, start + picked.length);

  const days = cfg.maxAge(settings);
  const today = new Date().toISOString().slice(0, 10);
  const prompt = `Today is ${today}.

${cfg.brief.replaceAll('{DAYS}', String(days))}

The candidate:
${profileDigest()}

Run these searches (adapt the wording if a search returns nothing useful), open the promising results, and collect up to 12 items.
You have a limited number of steps: open at most 6 pages, and do not retry pages that refuse to load (LinkedIn and Indeed usually do).
Return what you have before you run out.
${picked.map((q) => `- ${q}`).join('\n')}

Rules:
- Only report items you actually saw, each with the URL of the page you saw it on.
- posted_date must come from the page or the search result. If you cannot tell the date, or it is older than ${days} days, leave the item out.
- contact_email: only an address written on the page itself. Never construct one from a name or a domain pattern.
- contact_linkedin: the personal linkedin.com/in/ profile of the founder, CTO or recruiter behind the post, only if you saw it. Never guess one.
- Skip marketplaces where replying costs money: Codeur, Freelancer, Upwork, Fiverr, PeoplePerHour, Guru, Malt paid missions.
- Prefer young startups and posts where a named person can be reached. Skip anything that asks the applicant for money, pays commission only, or comes from AI-training task platforms.
- description: the post's own words (or a faithful excerpt), not your summary.
- Skip job aggregator spam, expired listings, and anything requiring a work authorization the candidate does not have.`;

  const out = await ask({
    task: `discover:${mode}`,
    prompt,
    system: 'You are a meticulous research assistant collecting fresh opportunities for one specific person. Accuracy over volume.',
    schema: ITEM_SCHEMA,
    tools: ['WebSearch', 'WebFetch'],
    model: settings.ai.searchModel,
    effort: settings.ai.searchEffort,
    maxTurns: 24,
    maxBudgetUsd: 2,
  });

  return (out.items || [])
    .filter((it) => it.url && it.title)
    .map((it) => ({
      external_id: it.url,
      kind: cfg.kind,
      title: it.title.slice(0, 200),
      company: it.company,
      url: it.url,
      apply_url: it.apply_url || it.url,
      location: it.location,
      remote: it.remote === null ? null : it.remote ? 1 : 0,
      salary: null,
      tags: ['web-search', mode],
      description: [it.description, it.why_relevant ? `\n\n[Found by search: ${it.why_relevant}]` : ''].join(''),
      posted_at: toIso(it.posted_date),
      contact_linkedin: it.contact_linkedin || null,
      seen_contact: it.contact_email ? { email: it.contact_email, name: it.contact_name, source_url: it.url } : null,
    }));
}
