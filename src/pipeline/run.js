import { db, now } from '../db.js';
import { log } from '../log.js';
import { aiStatus } from '../ai/index.js';
import { getSettings, getState, setState } from '../settings.js';
import { collect, sweepBlocked } from './collect.js';
import { scorePending } from './score.js';
import { findContactsPending } from './contacts.js';
import { tailorPending } from './tailor.js';
import { draftPending, checkReplies } from './drafts.js';

export const STEPS = ['collect', 'score', 'contacts', 'tailor', 'drafts', 'replies'];

const state = { running: false, trigger: null, step: null, detail: null, progress: 0, startedAt: null, lastRun: null };
export const runState = () => ({ ...state, nextRunAt: getState('nextRunAt') });

/** Serialises single-item actions with full runs so they never overlap. */
let lock = Promise.resolve();
export function exclusive(fn) {
  const p = lock.then(fn);
  lock = p.catch(() => {});
  return p;
}

export function runPipeline(trigger = 'manual', steps = STEPS) {
  if (state.running) return Promise.resolve({ alreadyRunning: true });
  state.running = true; // claim synchronously so a second click is refused
  return exclusive(() => runNow(trigger, steps));
}

async function runNow(trigger, steps) {
  const settings = getSettings();
  Object.assign(state, { running: true, trigger, step: null, detail: null, progress: 0, startedAt: now() });
  const runId = db.prepare('INSERT INTO runs (trigger, started_at) VALUES (?, ?)').run(trigger, state.startedAt).lastInsertRowid;
  const stats = {};
  let ok = 1;
  log.info(`Run #${runId} started (${trigger}): ${steps.join(' → ')}`);
  const { signInError } = aiStatus();
  if (signInError) log.warn(`Only the free feeds will run. ${signInError}`);
  sweepBlocked(settings);
  const progress = (step) => (detail, p) => Object.assign(state, { step, detail, progress: p });

  const plan = {
    collect: () => collect(settings, progress('collect')),
    score: () => scorePending(settings, { onProgress: progress('score') }),
    contacts: () => findContactsPending(settings, progress('contacts')),
    tailor: () => tailorPending(settings, progress('tailor')),
    drafts: () => draftPending(settings, progress('drafts')),
    replies: () => (settings.pipeline.replyCheck ? checkReplies() : { skipped: true }),
  };

  for (const step of STEPS.filter((s) => steps.includes(s))) {
    Object.assign(state, { step, detail: null, progress: 0 });
    try {
      stats[step] = await plan[step]();
    } catch (err) {
      ok = 0;
      stats[step] = { error: err.message };
      log.error(`Step ${step} failed: ${err.message}`);
    }
  }

  db.prepare('UPDATE runs SET finished_at = ?, ok = ?, stats = ? WHERE id = ?').run(now(), ok, JSON.stringify(stats), runId);
  Object.assign(state, { running: false, step: null, detail: null, progress: 1, lastRun: { id: runId, ok, finishedAt: now() } });
  log.info(`Run #${runId} finished${ok ? '' : ' with errors'}`);
  return { runId, stats };
}

/** Simple interval scheduler; the next run time survives restarts. */
export function startScheduler() {
  const tick = () => {
    const s = getSettings();
    if (!s.schedule.enabled) return;
    const next = getState('nextRunAt');
    if (!next || Date.parse(next) <= Date.now()) {
      setState('nextRunAt', new Date(Date.now() + s.schedule.intervalHours * 3600e3).toISOString());
      runPipeline('schedule').catch((err) => log.error(`Scheduled run failed: ${err.message}`));
    }
  };
  setTimeout(tick, 15000);
  setInterval(tick, 60000);
}
