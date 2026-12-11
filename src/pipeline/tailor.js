import fs from 'node:fs';
import { db, getOpp, now, updateOpp } from '../db.js';
import { ask } from '../ai/index.js';
import { log } from '../log.js';
import { cvLanguages, cvPdf, cvText, profileDigest, readProfileDoc, reposDigest } from '../profile.js';
import { pool } from '../util/pool.js';

/**
 * Writes the email, cover letter or proposal for one opportunity. The CV is
 * never changed: drafts attach the user's own PDF exactly as it is, in the
 * posting's language when a CV exists for it.
 */

const schemaFor = (langs) => ({
  type: 'object',
  properties: {
    cv_lang: { type: 'string', enum: langs, description: 'Which CV to attach: the posting language if listed, else the first' },
    language: { type: 'string', description: 'Language the message is written in: the posting language, e.g. en, fr, de' },
    message: {
      type: 'object',
      properties: {
        type: { type: 'string', enum: ['email', 'letter', 'proposal'] },
        subject: { type: 'string' },
        body: { type: 'string', description: 'Plain text. No signature block: it is appended automatically.' },
      },
      required: ['type', 'subject', 'body'],
      additionalProperties: false,
    },
    checks: { type: 'array', items: { type: 'string' }, description: 'Things to check before sending' },
  },
  required: ['cv_lang', 'language', 'message', 'checks'],
  additionalProperties: false,
});

const termRe = (t) => new RegExp(`(^|[^A-Za-z0-9+#.])${t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![A-Za-z0-9+#])`);
const claims = (text, terms) => terms.filter((t) => termRe(t).test(text || ''));

function messageKind(o) {
  if (o.kind === 'freelance' && (o.apply_method === 'platform' || !o.contact_email)) return 'proposal';
  if (o.kind === 'job' && !o.contact_email) return 'letter';
  return 'email';
}

function buildPrompt(o, kind, feedback) {
  const a = o.analysis || {};
  return `Write the ${kind} for this opportunity.

<opportunity kind="${o.kind}" source="${o.source}">
title: ${o.title}
company: ${o.company || 'unknown'}
location: ${o.location || 'unstated'}
salary/budget: ${o.salary || 'unstated'}
url: ${o.url}
contact: ${o.contact_name || 'no name'} ${o.contact_email || '(no email: platform or form)'}
description:
${(o.description || '').slice(0, 12000)}
</opportunity>

<scoring>
score ${o.score}/10, verdict ${o.verdict}
summary: ${a.summary || ''}
matching keywords (their spelling): ${(a.keywords || []).join(', ')}
missing: ${(a.missing || []).join(', ') || 'nothing noted'}
track: ${a.track || ''}
</scoring>

Instructions:
- language: the posting's language. Write the message in it.
- cv_lang: the CV to attach: the posting's language if a CV exists for it, else the first one listed.
- message (${kind}):
  ${
    kind === 'email'
      ? 'A job application email: the body IS the cover letter, 80-130 words. Follow the writing guide. Mention the CV is attached.'
      : kind === 'letter'
        ? 'A cover letter to paste into the application form (no email address is known). Follow the writing guide.'
        : o.kind === 'lead'
          ? 'A cold outreach email to the business, per the writing guide (lead outreach). Subject short and specific.'
          : 'A proposal to post on the platform, per the writing guide (freelance proposal). Subject = a one-line title.'
  }
  ${o.contact_name ? `Address it to ${o.contact_name}.` : ''}
  Do not add a signature: it is appended automatically.
- checks: at most 4 short points (one sentence each) to verify before sending: eligibility doubt, form questions,
  a required skill that is missing, budget. Skip the obvious.
${feedback ? `\nYOUR PREVIOUS ATTEMPT WAS REJECTED: ${feedback}\nFix exactly that.` : ''}`;
}

/** Phrases from settings.email.avoidPhrases that appear in the texts. */
function avoided(patterns, ...texts) {
  const hay = texts.filter(Boolean).join('\n');
  return patterns.flatMap((p) => {
    try {
      const m = hay.match(new RegExp(p, 'i'));
      return m ? [m[0]] : [];
    } catch {
      return hay.toLowerCase().includes(p.toLowerCase()) ? [p] : [];
    }
  });
}

export async function tailor(id, settings) {
  const o = getOpp(id);
  if (!o) throw new Error(`No opportunity ${id}`);
  const kind = messageKind(o);
  const forbidden = settings.search.doNotClaim;
  const avoid = settings.email.avoidPhrases || [];
  const langs = cvLanguages();
  const cvs = await Promise.all(langs.map(async (l) => `# CV (${l}), attached as it is, never changed\n${await cvText(l)}`));

  const system = `You write job applications and client proposals for one person, and you never overstate.

# Who this is
${profileDigest()}

${cvs.join('\n\n')}

# Public GitHub repositories
${(await reposDigest()) || 'none listed'}

# Targeting
${readProfileDoc('targeting.md')}

# How to write
${readProfileDoc('writing.md')}

Never claim: ${forbidden.join(', ') || 'nothing listed'}.
${avoid.length ? `Never write these phrases (regular expressions): ${avoid.join(' | ')}.` : ''}
Keep the message short. Only facts from the CV and the profile.`;

  let out;
  let feedback = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    out = await ask({
      task: 'tailor',
      prompt: buildPrompt(o, kind, feedback),
      system,
      schema: schemaFor(langs),
      model: settings.ai.tailorModel,
      effort: settings.ai.tailorEffort,
    });
    const hits = avoided(avoid, out.message?.subject, out.message?.body);
    if (!hits.length) break;
    feedback = `The message uses phrases that must not appear: ${hits.join(', ')}. Rewrite without them.`;
    log.warn(`Write #${id}: retrying (${hits.join(', ')})`, id);
  }

  const warnings = [];
  const left = avoided(avoid, out.message?.subject, out.message?.body);
  if (left.length) warnings.push(`Still contains ${left.join(', ')}: edit before sending`);
  const msgClaims = claims(`${out.message.subject}\n${out.message.body}`, forbidden);
  if (msgClaims.length) warnings.push(`Message mentions ${msgClaims.join(', ')}: check it is framed as not-yet-used`);

  const cvFile = cvPdf(out.cv_lang);
  if (!cvFile || !fs.existsSync(cvFile)) warnings.push(`CV PDF not found: ${cvFile}`);

  updateOpp(id, {
    tailor: { ...out, warnings, kind },
    cv_path: cvFile,
    email_subject: out.message.subject,
    email_body: out.message.body,
    tailored_at: now(),
    status: ['scored', 'skipped', 'new', 'filtered'].includes(o.status) ? 'ready' : o.status,
  });
  log.info(`Wrote ${kind} for #${id} (${out.cv_lang})${warnings.length ? ` — ${warnings.join('; ')}` : ''}`, id);
  return getOpp(id);
}

/** Write messages for the best scored items that don't have one yet. */
export async function tailorPending(settings, onProgress = () => {}) {
  const rows = db
    .prepare(
      `SELECT id FROM opportunities WHERE status = 'scored' AND score >= ? AND tailored_at IS NULL
       ORDER BY score DESC, posted_at DESC LIMIT ?`
    )
    .all(settings.pipeline.autoTailorMinScore, settings.pipeline.maxTailorPerRun);
  let done = 0;
  let finished = 0;
  onProgress(`tailoring ${rows.length}`, 0);
  await pool(rows, 3, async (r) => {
    try {
      await tailor(r.id, settings);
      done++;
    } catch (err) {
      if (!['AiNotSignedIn', 'AiPaused'].includes(err.name)) log.error(`Tailor #${r.id} failed: ${err.message}`, r.id);
    }
    onProgress(`tailored ${++finished}/${rows.length}`, finished / rows.length);
  });
  return { tailored: done };
}
