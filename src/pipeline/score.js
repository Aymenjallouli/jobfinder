import { db, now, updateOpp } from '../db.js';
import { ask } from '../ai/index.js';
import { log } from '../log.js';
import { cvLanguages, cvText, loadProfile, profileDigest, readProfileDoc } from '../profile.js';
import { pool } from '../util/pool.js';

const SCHEMA = {
  type: 'object',
  properties: {
    results: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          id: { type: 'integer' },
          score: { type: 'number', description: '0-10, one decimal' },
          verdict: { type: 'string', enum: ['apply', 'maybe', 'skip'] },
          dims: {
            type: 'object',
            properties: {
              fit: { type: 'number', description: 'Stack/skills overlap (jobs 0-3) or service fit (freelance/lead 0-3)' },
              level: { type: 'number', description: 'Seniority fit 0-2 (jobs) or client seriousness 0-2 (freelance/lead)' },
              eligibility: { type: 'number', description: 'Jobs: can hire the candidate where they live 0-3. Freelance/lead: remote-workable and reachable 0-3' },
              pay: { type: 'number', description: '0-1' },
              fresh: { type: 'number', description: '0-1' },
              bonus: { type: 'number', description: '0-1.5' },
            },
            required: ['fit', 'level', 'eligibility', 'pay', 'fresh', 'bonus'],
            additionalProperties: false,
          },
          summary: { type: 'string', description: 'One line: what it is and why it fits or not' },
          reasons: { type: 'array', items: { type: 'string' }, description: '2-3 short concrete reasons' },
          red_flags: { type: 'array', items: { type: 'string' } },
          eligibility_note: { type: 'string', description: 'The exact signal behind the eligibility score' },
          missing: { type: 'array', items: { type: 'string' }, description: 'Required things the candidate does not have' },
          keywords: { type: 'array', items: { type: 'string' }, description: "Exact strings from the posting that the candidate genuinely has (their spelling)" },
          role_title: { type: 'string', description: 'The exact role or project title as the posting writes it' },
          language: { type: 'string', description: 'Language of the posting: en, fr, de, ...' },
          track: { type: 'string', enum: ['fullstack', 'frontend', 'backend', 'ai-product', 'devops', 'web-client'] },
          contact_person: { type: ['string', 'null'], description: 'Name of the hiring person if the post names one' },
          apply_hint: { type: 'string', description: 'How to apply: email address in post, form, platform message, etc.' },
        },
        required: ['id', 'score', 'verdict', 'dims', 'summary', 'reasons', 'red_flags', 'eligibility_note', 'missing', 'keywords', 'role_title', 'language', 'track', 'contact_person', 'apply_hint'],
        additionalProperties: false,
      },
    },
  },
  required: ['results'],
  additionalProperties: false,
};

/**
 * Only real matches reach the inbox: not a "skip", above the review bar, and
 * an employer that can hire the candidate at all.
 */
const relevant = (r, score, settings) =>
  r.verdict !== 'skip' && score >= (settings.pipeline.reviewMinScore ?? 6) && (r.dims?.eligibility ?? 1) > 0;

const rubric = (where) => `Score each opportunity out of 10. Score honestly: inflated scores defeat the ranking.

JOBS (kind=job):
- fit 0-3: 3 = the core stack is the candidate's strongest skills (see CV); 2 = mostly matches, one unfamiliar tool; 1 = adjacent; 0 = a core requirement the candidate does not have (see "Never claim" and the targeting rules).
- level 0-2: 2 = asks 0-3 years or junior/mid; 1 = asks 3-5 years; 0 = 5+ years or senior/staff/lead.
- eligibility 0-3: 3 = explicitly open to ${where}, or names an employer of record (Deel, Remote.com, Oyster); 2 = remote-first company with a visibly distributed team; 1 = says remote, location unstated; 0 = restricted to a country or region that excludes the candidate, or hybrid/onsite elsewhere. Eligibility 0 means verdict skip.
- pay 0-1: 1 = a range is posted; 0.5 = "competitive"; 0 = nothing.
- fresh 0-1: 1 = last 48h; 0.5 = 3-7 days.
- bonus up to 1.5 total: +0.5 for a young startup (founded in the last few years, seed to series B, small team); +0.5 when a named person can be reached directly (founder, CTO, hiring manager, a personal email); the rest for pluses named in the targeting rules (language, timezone, domain, tools).

FREELANCE (kind=freelance) and LEADS (kind=lead):
- fit 0-3: how well the work matches the services in the targeting rules.
- level 0-2: seriousness of the client: clear brief, plausible budget, a real business.
- eligibility 0-3: can be done remotely by the candidate, who can actually reach the client (platform message, public email, form).
- pay 0-1: budget stated and reasonable.
- fresh 0-1: posted in the last 48h = 1; up to 4 days = 0.5. For leads: opened recently = 1.
- bonus up to 1.5: pluses named in the targeting rules, or a match with one of the candidate's past projects.

NEVER WORTH IT (score 0, verdict skip, say why in red_flags):
- the candidate is asked to pay anything: an application, registration, training or equipment fee, a deposit, a paid test or course;
- commission-only or unpaid work, MLM, crypto "opportunities", reselling;
- task-farm platforms that hire many contractors for AI training, data labelling or rating;
- no identifiable company: no name, no website, only a messaging app or a personal free-mail address asking for personal data;
- bidding or connects that cost money to reply.

score = sum of dims, capped at 10. verdict: apply >= 7, maybe 5-6.9, skip < 5 (or any hard requirement failed).
"keywords" must only contain things he really has per the CV, spelled the way the posting spells them.`;

/** Score up to `limit` unscored items (or the given ids) in batches. */
export async function scorePending(settings, { ids = null, onProgress = () => {} } = {}) {
  const rows = ids
    ? db.prepare(`SELECT * FROM opportunities WHERE id IN (${ids.map(() => '?').join(',')})`).all(...ids)
    : db
        .prepare("SELECT * FROM opportunities WHERE status = 'new' ORDER BY kind = 'job' DESC, posted_at DESC LIMIT ?")
        .all(settings.pipeline.maxScorePerRun);
  if (!rows.length) return { scored: 0 };

  const profile = loadProfile();
  const where = [profile.country, ...(profile.hireRegions || [])].filter(Boolean).join(', ') || 'worldwide';
  const system = `You evaluate job and client opportunities for one candidate. Be strict and factual.

# Candidate
${profileDigest()}

# Candidate CV
${await cvText(cvLanguages()[0])}

# Targeting rules
${readProfileDoc('targeting.md')}

# Scoring rubric
${rubric(where)}

Never claim: ${settings.search.doNotClaim.join(', ') || 'nothing listed'}.`;

  const size = Math.max(1, settings.ai.batchSize);
  let scored = 0;
  const batches = [];
  for (let i = 0; i < rows.length; i += size) batches.push(rows.slice(i, i + size));
  // Batches go out in parallel; the AI layer caps how many run at once.
  await pool(batches, batches.length, async (batch) => {
    const today = new Date().toISOString().slice(0, 10);
    const prompt = `Today is ${today}. Score these ${batch.length} opportunities. Return one result per id.

${batch
  .map(
    (o) => `<opportunity id="${o.id}" kind="${o.kind}" source="${o.source}">
title: ${o.title}
company: ${o.company || 'unknown'}
location: ${o.location || 'unstated'} | remote: ${o.remote === 1 ? 'yes' : o.remote === 0 ? 'no' : 'unstated'}
salary/budget: ${o.salary || 'unstated'}
posted: ${o.posted_at ? o.posted_at.slice(0, 10) : 'unknown'}
url: ${o.url}
description (may be shortened):
${(o.description || '').slice(0, 5000)}
</opportunity>`
  )
  .join('\n\n')}`;

    try {
      const out = await ask({
        task: 'score',
        prompt,
        system,
        schema: SCHEMA,
        model: settings.ai.scoreModel,
        effort: settings.ai.scoreEffort,
      });
      for (const r of out.results || []) {
        const opp = batch.find((o) => o.id === r.id);
        if (!opp) continue;
        const score = Math.max(0, Math.min(10, Math.round(r.score * 10) / 10));
        updateOpp(opp.id, {
          score,
          verdict: r.verdict,
          analysis: r,
          lang: ['en', 'fr', 'de'].includes(r.language) ? r.language : opp.lang,
          status: ['new', 'filtered', 'scored', 'skipped'].includes(opp.status)
            ? relevant(r, score, settings) ? 'scored' : 'skipped'
            : opp.status,
          contact_name: opp.contact_name || r.contact_person || null,
          scored_at: now(),
        });
        scored++;
      }
    } catch (err) {
      // Sign-in and usage-limit errors are reported once by the AI layer.
      if (!['AiNotSignedIn', 'AiPaused'].includes(err.name)) log.error(`Scoring batch failed: ${err.message}`);
    }
    onProgress(`scored ${scored} of ${rows.length}`, scored / rows.length);
  });
  return { scored };
}
