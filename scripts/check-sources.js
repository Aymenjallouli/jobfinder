// Fetch every free feed once and show how many items pass the pre-filter.
// No AI calls. Usage: npm run check:sources
import { SOURCES } from '../src/sources/feeds.js';
import { getSettings } from '../src/settings.js';
import { prefilter } from '../src/pipeline/collect.js';

const settings = getSettings();
const only = process.argv[2];
for (const [key, src] of Object.entries(SOURCES)) {
  if (only && key !== only) continue;
  const t = Date.now();
  try {
    const items = await src.fetch(settings);
    const kept = items.filter((it) => !prefilter(it, settings));
    const reasons = {};
    for (const it of items) {
      const r = prefilter(it, settings);
      if (r) reasons[r.replace(/:.*/, '')] = (reasons[r.replace(/:.*/, '')] || 0) + 1;
    }
    console.log(`${key.padEnd(11)} ${String(items.length).padStart(4)} fetched  ${String(kept.length).padStart(3)} kept  ${Date.now() - t}ms  ${JSON.stringify(reasons)}`);
    for (const it of kept.slice(0, 3)) console.log(`   · ${it.title} — ${it.company || ''} [${it.location || ''}] ${it.posted_at?.slice(0, 10) || '?'}`);
  } catch (err) {
    console.log(`${key.padEnd(11)} FAILED ${err.message}`);
  }
}
