import { AI } from '../config.js';
import { db, now } from '../db.js';
import { log } from '../log.js';
import { getSettings } from '../settings.js';
import { semaphore } from '../util/pool.js';
import * as claude from './claude.js';
import * as openai from './openai.js';

/**
 * Every AI call goes through `ask`. The provider is chosen once, from
 * AI_PROVIDER: `claude` (default) or `openai` (any OpenAI-compatible API).
 *
 * Calls share a concurrency limit, are logged in ai_calls, and a usage or rate
 * limit pauses further calls for a while instead of failing every item.
 */

const PROVIDERS = { claude, openai };
export const provider = PROVIDERS[AI.provider] || claude;
if (!PROVIDERS[AI.provider]) log.warn(`Unknown AI_PROVIDER "${AI.provider}", using claude`);

/** True when the provider can search the web (web-search sources, contact search). */
export const canSearchWeb = provider.webSearch;

const record = db.prepare('INSERT INTO ai_calls (at, task, model, ok, ms, cost_usd, error) VALUES (?, ?, ?, ?, ?, ?, ?)');
const limit = semaphore(() => Math.max(1, getSettings().ai.concurrency || 3));
const LIMIT_RE = /(usage limit|rate limit|limit reached|too many requests|overloaded|\b429\b|quota)/i;
const PAUSE_MS = 30 * 60e3;
let pausedUntil = 0;

export class AiPaused extends Error {
  name = 'AiPaused';
}

/** The provider refused the credentials. Nothing works until .env is fixed and the app restarted. */
export class AiNotSignedIn extends Error {
  name = 'AiNotSignedIn';
}

const AUTH_RE = /(not logged in|please run \/login|invalid.{0,10}api.?key|incorrect api key|authentication|unauthori[sz]ed|\b401\b|oauth token)/i;
let signInError = null;

const signInHint = () =>
  provider.name === 'claude'
    ? 'Claude is not signed in. Run `claude setup-token`, put the token in CLAUDE_CODE_OAUTH_TOKEN in .env (or set ANTHROPIC_API_KEY), then restart.'
    : 'The AI provider refused the API key. Check AI_API_KEY and AI_BASE_URL in .env, then restart.';

/**
 * Run one prompt. Returns the parsed object when `schema` is given, else text.
 * tools: [] for plain reasoning, ['WebSearch', 'WebFetch'] for research
 * (claude only).
 */
export function ask(opts) {
  return limit(() => askNow(opts));
}

async function askNow(opts) {
  if (signInError) throw new AiNotSignedIn(signInError);
  if (pausedUntil > Date.now()) {
    throw new AiPaused(`AI paused until ${new Date(pausedUntil).toLocaleTimeString()} (usage limit)`);
  }
  const model = opts.model || provider.defaultModel;
  const started = Date.now();
  try {
    const { output, cost } = await provider.run({ ...opts, model });
    record.run(now(), opts.task, model || null, 1, Date.now() - started, cost, null);
    return output;
  } catch (err) {
    record.run(now(), opts.task, model || null, 0, Date.now() - started, err.cost ?? null, err.message.slice(0, 500));
    if (AUTH_RE.test(err.message) || AUTH_RE.test(err.detail || '')) {
      if (!signInError) log.error(signInHint());
      signInError = signInHint();
      throw new AiNotSignedIn(signInError);
    }
    if (LIMIT_RE.test(err.message) || LIMIT_RE.test(err.detail || '')) {
      pausedUntil = Date.now() + PAUSE_MS;
      log.warn(`AI usage limit hit, pausing AI calls for 30 min (${err.message.slice(0, 160)})`);
      throw new AiPaused(err.message);
    }
    throw new Error(`AI ${opts.task} failed: ${err.message}`);
  }
}

export function aiStatus() {
  return {
    provider: provider.name,
    auth: provider.authLabel(),
    webSearch: canSearchWeb,
    signInError,
    pausedUntil: pausedUntil > Date.now() ? new Date(pausedUntil).toISOString() : null,
  };
}

export function aiUsage() {
  const today = db.prepare("SELECT COUNT(*) n, SUM(ok) ok, SUM(cost_usd) cost FROM ai_calls WHERE at >= date('now')").get();
  const byTask = db
    .prepare(
      "SELECT task, COUNT(*) n, ROUND(AVG(ms)) ms FROM ai_calls WHERE at >= date('now', '-7 days') GROUP BY task ORDER BY n DESC"
    )
    .all();
  return { today, byTask, ...aiStatus() };
}
