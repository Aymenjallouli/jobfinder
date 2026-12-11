const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];

async function api(path, opts = {}) {
  const res = await fetch(path, {
    ...opts,
    headers: { 'content-type': 'application/json', ...(opts.headers || {}) },
    body: opts.body && typeof opts.body !== 'string' ? JSON.stringify(opts.body) : opts.body,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `${res.status} ${res.statusText}`);
  return data;
}

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const time = (iso) => new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

function ago(iso) {
  if (!iso) return 'date unknown';
  const m = (Date.now() - Date.parse(iso)) / 60000;
  if (m < 60) return `${Math.max(1, Math.round(m))} min ago`;
  if (m < 1440) return `${Math.round(m / 60)} h ago`;
  const d = Math.round(m / 1440);
  return d === 1 ? 'yesterday' : `${d} days ago`;
}

function toast(msg, error = false) {
  const t = $('#toast');
  t.textContent = msg;
  t.className = `toast${error ? ' error' : ''}`;
  t.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => (t.hidden = true), error ? 8000 : 3500);
}

const KIND = { job: 'Job', freelance: 'Freelance', lead: 'Lead' };
/** From /api/profile: the user's name and country, and the AI provider. */
let me = { country: '' };
let ai = { provider: 'claude' };
const aiName = () => (ai.provider === 'claude' ? 'Claude' : 'The AI');

/** Long country lists and HN salary lines would swamp a card. */
function short(s, max = 44) {
  if (!s) return '';
  const parts = s.split(/,\s*/);
  if (parts.length > 4) {
    const mine = me.country && new RegExp(`\\b${me.country}\\b`, 'i').test(s);
    return mine ? `${parts.length} countries, ${me.country} included` : `${parts.length} countries`;
  }
  return s.length > max ? `${s.slice(0, max - 1).trim()}…` : s;
}
const STATUS = {
  new: 'Waiting for a score', filtered: 'Not a fit (rules)', skipped: 'Not a fit (AI)', scored: 'To review',
  ready: 'Ready to send', drafted: 'In your mailbox', applied: 'Applied', replied: 'Replied', interview: 'Interview',
  offer: 'Offer', rejected: 'Rejected', archived: 'Archived',
};

const TABS = [
  { key: 'review', label: 'To review', help: 'The AI scored these and thinks they are worth a look. Open one to see why, then let it write the email.' },
  { key: 'ready', label: 'Ready to send', help: 'The message is written. Check it, then save the draft to your mailbox, or copy the proposal for the platform.' },
  { key: 'mailbox', label: 'In your mailbox', help: 'These drafts are in your mail app with the CV attached. Send them from there, then mark them as sent.' },
  { key: 'applied', label: 'Applied', help: 'Sent. When someone writes back, it moves to Replies on its own.' },
  { key: 'replies', label: 'Replies', help: 'They answered. Track interviews and offers here.' },
  { sep: true },
  { key: 'unscored', label: 'Waiting', minor: true, help: 'Collected but not scored yet. The next search scores them.' },
  { key: 'archive', label: 'Archive', minor: true, help: 'Things you archived or that turned you down.' },
];

const scoreClass = (s) => (s == null ? 'none' : s >= 8 ? 's8' : s >= 7 ? 's7' : s < 5 ? 'low' : '');
const scoreHtml = (s) => `<span class="score ${scoreClass(s)}">${s == null ? 'Not scored' : s.toFixed(1)}</span>`;

/** The one obvious thing to do next with an opportunity. */
function nextAction(o) {
  switch (o.status) {
    case 'new': return { act: 'score', label: 'Score it' };
    case 'scored': case 'skipped': case 'filtered': return { act: 'tailor', label: o.kind === 'job' ? 'Write the email' : 'Write the proposal' };
    case 'ready': return o.contact_email ? { act: 'draft', label: 'Save draft to mailbox' } : { act: 'open-apply', label: o.kind === 'job' ? 'Copy the letter' : 'Copy the proposal' };
    case 'drafted': return { act: 'applied', label: 'Mark as sent' };
    case 'applied': return { act: 'replied', label: 'They replied' };
    case 'replied': return { act: 'interview', label: 'Interview booked' };
    default: return null;
  }
}
const WORKING = { score: 'Scoring…', tailor: 'Writing, about a minute…', draft: 'Saving draft…', contacts: 'Searching, about a minute…' };

function contactLine(o) {
  const li = o.contact_linkedin ? ' + LinkedIn' : '';
  if (o.contact_email) return o.contact_verified ? `<span class="contact-line ok">Email found${li}</span>` : `<span class="contact-line">Email to double-check${li}</span>`;
  if (o.contact_linkedin) return '<span class="contact-line ok">LinkedIn found</span>';
  if (o.apply_method === 'platform') return '<span class="contact-line">Reply on the platform</span>';
  if (o.apply_method === 'form') return '<span class="contact-line">Apply through a form</span>';
  return '';
}

// ---------------- state & routing ----------------

let stage = 'review';
let currentId = null;
let stats = null;

function route() {
  const [tab, sub, openId] = (location.hash || '#inbox').slice(1).split('/');
  if (openId) setTimeout(() => openDrawer(Number(openId), location.hash.split('/')[3]), 0);
  const view = ['inbox', 'activity', 'settings'].includes(tab) ? tab : 'inbox';
  for (const v of ['inbox', 'activity', 'settings']) $(`#view-${v}`).hidden = v !== view;
  $$('.nav a').forEach((a) => (a.dataset.tab === view ? a.setAttribute('aria-current', 'page') : a.removeAttribute('aria-current')));
  if (view === 'inbox') {
    if (sub && TABS.some((t) => t.key === sub)) stage = sub;
    refreshInbox();
  }
  if (view === 'activity') loadActivity();
  if (view === 'settings') loadSettings();
}
window.addEventListener('hashchange', route);

async function refreshInbox() {
  await loadStats();
  renderStages();
  await loadList();
}

// ---------------- overview ----------------

async function loadStats() {
  stats = await api('/api/stats');
  const k = stats.kpis;
  const parts = [];
  parts.push(k.keptToday ? `<strong>${k.keptToday} new</strong> ${k.keptToday === 1 ? 'opportunity' : 'opportunities'} passed your rules today.` : 'Nothing new today yet.');
  if (k.strong) parts.push(`<strong>${k.strong}</strong> strong ${k.strong === 1 ? 'match is' : 'matches are'} waiting for you.`);
  if (k.ready) parts.push(`<strong>${k.ready}</strong> ${k.ready === 1 ? 'is' : 'are'} ready to send.`);
  if (k.applied) parts.push(`${k.applied} applied so far, ${k.replied} ${k.replied === 1 ? 'reply' : 'replies'}.`);
  $('#today').innerHTML = parts.join(' ');

  const sel = $('#fsource');
  if (sel.options.length === 1) {
    const { sourceLabels } = await api('/api/settings');
    for (const [key, label] of Object.entries(sourceLabels)) sel.add(new Option(label, key));
    restoreFilters();
  }
}

function renderStages() {
  const s = stats?.stages || {};
  $('#stages').innerHTML = TABS.map((t) =>
    t.sep
      ? '<span class="sep"></span>'
      : `<a href="#inbox/${t.key}" class="${t.minor ? 'minor' : ''}" aria-current="${t.key === stage}">${t.label}<span class="n ${t.key === 'ready' && s.ready ? 'hot' : ''}">${s[t.key] ?? 0}</span></a>`
  ).join('');
  $('#stageHelp').textContent = TABS.find((t) => t.key === stage)?.help || '';
}

// ---------------- filters ----------------

const FILTER_KEY = 'jf.filters.v2';
const toolbar = $('#toolbar');

function readFilters() {
  const f = {};
  for (const [k, v] of new FormData(toolbar).entries()) if (v !== '') f[k] = f[k] ? `${f[k]},${v}` : v;
  return f;
}
function writeFilters(f = {}) {
  toolbar.reset();
  for (const el of toolbar.elements) {
    if (!el.name || !(el.name in f)) continue;
    if (el.type === 'checkbox' || el.type === 'radio') el.checked = String(f[el.name]).split(',').includes(el.value);
    else el.value = f[el.name];
  }
}
function restoreFilters() {
  writeFilters(JSON.parse(localStorage.getItem(FILTER_KEY) || '{}'));
}

let filterTimer;
toolbar.addEventListener('input', (e) => {
  if (e.target.id === 'q' && e.target.dataset.asked) delete e.target.dataset.asked;
  clearTimeout(filterTimer);
  filterTimer = setTimeout(() => {
    localStorage.setItem(FILTER_KEY, JSON.stringify(readFilters()));
    loadList();
  }, e.target.id === 'q' ? 300 : 0);
});
toolbar.addEventListener('submit', (e) => e.preventDefault());
$('#resetFilters').addEventListener('click', () => {
  writeFilters({});
  localStorage.removeItem(FILTER_KEY);
  loadList();
});

$('#askBtn').addEventListener('click', async () => {
  const text = $('#q').value.trim();
  if (!text) return toast('Type what you are looking for first, e.g. "French website projects with an email"');
  const btn = $('#askBtn');
  btn.disabled = true;
  btn.textContent = 'Thinking…';
  try {
    const f = await api('/api/smart-filter', { method: 'POST', body: { text } });
    writeFilters({
      q: f.q, kinds: f.kinds.length === 1 ? f.kinds[0] : '', minScore: f.minScore >= 8 ? 8 : f.minScore >= 7 ? 7 : f.minScore >= 5 ? 5 : '',
      hasEmail: f.hasEmail ? 'true' : '', remoteOnly: f.remoteOnly ? 'true' : '', langs: f.langs[0] || '', maxAgeDays: f.maxAgeDays ? Math.min(7, f.maxAgeDays) : '',
      sources: f.sources[0] || '', sort: f.sort === 'posted' ? 'posted' : 'score',
    });
    toast(`Filters set from: “${text}”`);
    localStorage.setItem(FILTER_KEY, JSON.stringify(readFilters()));
    loadList();
  } catch (err) {
    toast(`Could not turn that into filters: ${err.message}`, true);
  } finally {
    btn.disabled = false;
    btn.textContent = 'Ask';
  }
});

// ---------------- list ----------------

async function loadList() {
  const params = new URLSearchParams({ ...readFilters(), stage });
  const { rows, total } = await api(`/api/opportunities?${params}`);
  const filtered = Object.keys(readFilters()).some((k) => k !== 'sort');
  $('#count').textContent = total ? `${total} ${total === 1 ? 'opportunity' : 'opportunities'}${filtered ? ' match your filters' : ''}${rows.length < total ? `, showing the first ${rows.length}` : ''}` : '';
  const empty = $('#empty');
  if (!rows.length) {
    $('#cards').innerHTML = '';
    empty.hidden = false;
    empty.innerHTML = filtered
      ? '<strong>Nothing here with these filters.</strong>Try clearing them.<div class="row"><button class="btn" data-empty="clear">Clear filters</button></div>'
      : {
          review: '<strong>Nothing to review right now.</strong>Run a search to collect and score new postings. It takes a few minutes.<div class="row"><button class="btn primary" data-empty="run">Search now</button></div>',
          ready: '<strong>Nothing ready to send.</strong>Open something in “To review” and choose “Write the email”.',
          mailbox: '<strong>No drafts waiting.</strong>Drafts appear here once they are saved to your mailbox.',
        }[stage] || '<strong>Empty for now.</strong>';
    return;
  }
  empty.hidden = true;
  $('#cards').innerHTML = rows.map(cardHtml).join('');
}

function cardHtml(o) {
  const next = nextAction(o);
  const metaParts = [o.company, short(o.location), short(o.salary), ago(o.posted_at || o.found_at)].filter(Boolean).map(esc);
  const why = o.summary || (o.filter_reason ? `Dropped by your rules: ${o.filter_reason}` : '');
  return `<li class="card ${o.id === currentId ? 'active' : ''}" data-id="${o.id}" tabindex="0">
    <div>${scoreHtml(o.score)}</div>
    <div>
      <h3><span class="kind">${KIND[o.kind] || o.kind}</span>${esc(o.title)}</h3>
      <p class="meta">${metaParts.join('<span class="sep">/</span>')}</p>
      ${why ? `<p class="why">${esc(why)}</p>` : ''}
    </div>
    <div class="side">
      ${contactLine(o)}
      ${next ? `<button class="btn small ${['tailor', 'draft'].includes(next.act) ? 'primary' : ''}" data-next="${next.act}">${next.label}</button>` : ''}
    </div>
  </li>`;
}

$('#cards').addEventListener('click', async (e) => {
  const card = e.target.closest('.card');
  if (!card) return;
  const id = Number(card.dataset.id);
  const btn = e.target.closest('[data-next]');
  if (!btn) return openDrawer(id);
  e.stopPropagation();
  await doAction(btn.dataset.next, id, btn);
});
$('#cards').addEventListener('keydown', (e) => {
  const card = e.target.closest('.card');
  if (!card || e.target !== card) return;
  if (e.key === 'Enter') openDrawer(Number(card.dataset.id));
  if (e.key === 'ArrowDown') { e.preventDefault(); card.nextElementSibling?.focus(); }
  if (e.key === 'ArrowUp') { e.preventDefault(); card.previousElementSibling?.focus(); }
});
$('#empty').addEventListener('click', (e) => {
  const b = e.target.closest('[data-empty]');
  if (b?.dataset.empty === 'clear') $('#resetFilters').click();
  if (b?.dataset.empty === 'run') $('#runBtn').click();
});

// ---------------- actions ----------------

async function patch(id, body) {
  return api(`/api/opportunities/${id}`, { method: 'PATCH', body });
}

/** Runs an action from a card or the panel, then refreshes what is on screen. */
async function doAction(act, id, btn) {
  const label = btn?.textContent;
  const busy = (on) => {
    if (!btn) return;
    btn.disabled = on;
    btn.textContent = on ? WORKING[act] || 'Saving…' : label;
  };
  try {
    busy(true);
    switch (act) {
      case 'open-apply': busy(false); return openDrawer(id, 'apply');
      case 'score': await api(`/api/opportunities/${id}/score`, { method: 'POST' }); toast('Scored'); break;
      case 'tailor': await api(`/api/opportunities/${id}/tailor`, { method: 'POST' }); toast('Message written: check it under Apply'); break;
      case 'contacts': await api(`/api/opportunities/${id}/contacts`, { method: 'POST' }); toast('Contact search finished'); break;
      case 'draft':
        if ($('#eBody') && currentId === id) await patch(id, { email_subject: $('#eSubject').value, email_body: $('#eBody').value });
        await api(`/api/opportunities/${id}/draft`, { method: 'POST' });
        toast('Draft saved in your mailbox. Review it and send it from your mail app.');
        break;
      case 'applied': await patch(id, { status: 'applied' }); toast('Marked as sent'); break;
      case 'replied': await patch(id, { status: 'replied' }); toast('Moved to Replies'); break;
      case 'interview': await patch(id, { status: 'interview' }); toast('Marked as interview'); break;
      case 'archive': await patch(id, { status: 'archived' }); toast('Archived'); if (currentId === id) closeDrawer(); break;
    }
  } catch (err) {
    toast(err.message, true);
    busy(false);
    return;
  }
  busy(false);
  await refreshInbox();
  if (currentId === id) {
    const keepTab = $('.d-tabs [aria-selected=true]')?.dataset.tab;
    openDrawer(id, act === 'tailor' ? 'apply' : keepTab);
  }
}

// ---------------- detail panel ----------------

const drawer = $('#drawer');

async function openDrawer(id, tab) {
  currentId = id;
  $$('.card').forEach((c) => c.classList.toggle('active', Number(c.dataset.id) === id));
  drawer.hidden = false;
  $('#scrim').hidden = false;
  try {
    const o = await api(`/api/opportunities/${id}`);
    renderDrawer(o, tab || (['ready', 'drafted', 'applied'].includes(o.status) ? 'apply' : 'why'));
  } catch (err) {
    $('#drawerBody').innerHTML = `<div class="d-body"><p class="warn">${esc(err.message)}</p></div>`;
  }
}
function closeDrawer() {
  drawer.hidden = true;
  $('#scrim').hidden = true;
  currentId = null;
  $$('.card.active').forEach((c) => c.classList.remove('active'));
}
$('#scrim').addEventListener('click', closeDrawer);
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !drawer.hidden && !$('#addDialog').open) closeDrawer();
});

const DIMS = {
  job: [['fit', 'Stack match', 3], ['level', 'Seniority', 2], ['eligibility', 'Can hire you', 3], ['pay', 'Pay stated', 1], ['fresh', 'Freshness', 1], ['bonus', 'Extras', 1.5]],
  other: [['fit', 'Fits your services', 3], ['level', 'Serious client', 2], ['eligibility', 'Reachable, remote', 3], ['pay', 'Budget', 1], ['fresh', 'Freshness', 1], ['bonus', 'Extras', 1.5]],
};

function progressSteps(o) {
  const order = ['scored', 'contact', 'written', 'mailbox', 'sent'];
  const done = {
    scored: o.score != null,
    contact: Boolean(o.contact_email || o.contact_linkedin) || ['platform', 'form'].includes(o.apply_method),
    written: Boolean(o.tailored_at),
    mailbox: Boolean(o.drafted_at),
    sent: Boolean(o.applied_at) || ['applied', 'replied', 'interview', 'offer'].includes(o.status),
  };
  const labels = { scored: 'Scored', contact: 'Contact', written: o.kind === 'job' ? 'Email' : 'Message', mailbox: 'Draft saved', sent: 'Sent' };
  const firstOpen = order.find((k) => !done[k]);
  return `<ol class="steps">${order.map((k) => `<li class="${done[k] ? 'done' : k === firstOpen ? 'now' : ''}">${labels[k]}</li>`).join('')}</ol>`;
}

function whyTab(o) {
  const a = o.analysis || {};
  if (o.score == null) {
    return `<p class="lead">${o.filter_reason ? `Your rules dropped this one: ${esc(o.filter_reason)}.` : 'Not scored yet.'}</p>
      <button class="btn primary" data-act="score">Score it now</button>`;
  }
  const dims = DIMS[o.kind === 'job' ? 'job' : 'other'];
  return `
    <p class="lead">${esc(a.summary || '')}</p>
    ${a.reasons?.length ? `<p class="list-h">Why it fits</p><ul class="points">${a.reasons.map((r) => `<li>${esc(r)}</li>`).join('')}</ul>` : ''}
    ${a.red_flags?.length ? `<p class="list-h">Watch out</p><ul class="points flags">${a.red_flags.map((r) => `<li>${esc(r)}</li>`).join('')}</ul>` : ''}
    <p class="list-h">Score breakdown</p>
    <div class="bars">${dims.map(([k, label, max]) => {
      const v = a.dims?.[k] ?? 0;
      return `<span>${label}</span><div class="meter"><span style="width:${Math.min(100, (v / max) * 100)}%"></span></div><b>${v}/${max}</b>`;
    }).join('')}</div>
    <dl class="facts">
      ${a.eligibility_note ? `<dt>Eligibility</dt><dd>${esc(a.eligibility_note)}</dd>` : ''}
      ${a.missing?.length ? `<dt>You don't have</dt><dd>${esc(a.missing.join(', '))}</dd>` : ''}
      ${a.keywords?.length ? `<dt>Their keywords</dt><dd>${esc(a.keywords.join(', '))}</dd>` : ''}
      ${a.apply_hint ? `<dt>How to apply</dt><dd>${esc(a.apply_hint)}</dd>` : ''}
    </dl>
    <button class="btn small quiet" data-act="score">Score it again</button>`;
}

function applyTab(o) {
  const t = o.tailor || {};
  const written = Boolean(o.tailored_at);
  const proposal = !o.contact_email;
  const alts = (o.contacts || []).filter((c) => c.email !== o.contact_email).slice(0, 5);

  const contact = `
    <div class="step ${o.contact_email || ['platform', 'form'].includes(o.apply_method) ? 'done' : ''}">
      <div class="step-h"><span class="num">1</span><h3>Who to contact</h3></div>
      ${o.contact_email
        ? `<p class="addr">${esc(o.contact_name ? `${o.contact_name} <${o.contact_email}>` : o.contact_email)}</p>
           <p>${o.contact_verified ? '<span class="ok">Written on the page it came from.</span>' : '<span class="bad">Not confirmed on the page it came from: check it before sending.</span>'}
           ${o.contact_source && /^https?:/.test(o.contact_source) ? ` <a href="${esc(o.contact_source)}" target="_blank" rel="noopener">See the source</a>` : ''}</p>`
        : `<p>${o.apply_method === 'platform' ? 'This client is reached through the platform: you will paste the proposal there.' : o.apply_method === 'form' ? 'This employer takes applications through a form: you will paste the letter there.' : o.contact_checked_at ? 'No published email address was found.' : 'Not looked for yet.'}</p>`}
      ${o.contact_linkedin
        ? `<p class="li-line">On LinkedIn: <a href="${esc(o.contact_linkedin)}" target="_blank" rel="noopener">${esc(o.contact_name || o.contact_linkedin.replace(/^https:\/\/www\./, ''))}</a>
           <span class="hint">Open the profile before you write: check it is the right person.</span></p>`
        : ''}
      ${alts.length ? `<ul class="alts">${alts.map((c) => `<li><span>${esc(c.email)} <span class="hint">(${esc(c.found || 'found')}${c.verified ? '' : ', unconfirmed'}${c.mx === false ? ', domain has no mail' : ''})</span></span><button class="link" data-use="${esc(c.email)}">Use this one</button></li>`).join('')}</ul>` : ''}
      <div class="inline-form">
        <input id="manualEmail" type="email" placeholder="Type an address you know" aria-label="Contact email">
        <button class="btn" data-act="setEmail">Use</button>
      </div>
      <div class="inline-form">
        <input id="manualLinkedin" type="url" placeholder="https://www.linkedin.com/in/…" aria-label="LinkedIn profile" value="${esc(o.contact_linkedin || '')}">
        <button class="btn" data-act="setLinkedin">Save</button>
      </div>
      ${o.apply_method !== 'platform' ? `<div class="row"><button class="btn small quiet" data-act="contacts">Search the web for a contact (about a minute)</button></div>` : ''}
    </div>`;

  if (!written) {
    return `${contact}
      <div class="step">
        <div class="step-h"><span class="num">2</span><h3>${o.kind === 'job' ? 'Email' : 'Proposal'}</h3></div>
        <p>${o.kind === 'job'
          ? `${aiName()} writes a short email in the posting’s language. Your CV goes with it exactly as it is.`
          : `${aiName()} writes a short proposal that points to your most relevant past work.`}</p>
        <div class="row"><button class="btn primary" data-act="tailor">${o.kind === 'job' ? 'Write the email' : 'Write the proposal'}</button><span class="hint">Takes about half a minute.</span></div>
      </div>`;
  }

  const attachCv = o.kind === 'job';
  const cvName = esc(o.cv_name || 'CV');
  const cvLine = attachCv
    ? `<p class="attach">${o.cv_exists
        ? `Attached: <a href="/api/opportunities/${o.id}/cv" target="_blank" rel="noopener">${cvName}</a>, your CV as it is.`
        : `<span class="bad">Your CV PDF is missing: check "cv" in profile/profile.json.</span>`}</p>`
    : '';
  const n = 2;

  const message = `
    <div class="step done">
      <div class="step-h"><span class="num">${n}</span><h3>${proposal ? (t.kind === 'letter' ? 'Cover letter for the form' : 'Proposal') : 'Email'}</h3></div>
      ${(t.warnings || []).map((w) => `<p class="warn">${esc(w)}</p>`).join('')}
      <label class="field"><span>${proposal ? 'Title' : 'Subject'}</span><input id="eSubject" type="text" value="${esc(o.email_subject || '')}"></label>
      <label class="field"><span>${proposal ? 'Text' : 'Message (your signature is added to the draft)'}</span><textarea id="eBody" rows="10">${esc(o.email_body || '')}</textarea></label>
      ${cvLine}
      <div class="row">
        <button class="btn" data-act="saveText">Save changes</button>
        <button class="btn" data-act="copy">Copy</button>
        <button class="btn quiet" data-act="tailor">Rewrite from scratch</button>
      </div>
      ${t.checks?.length ? `<details class="checks"><summary>Check before sending (${t.checks.length})</summary><ul class="points flags">${t.checks.map((c) => `<li>${esc(c)}</li>`).join('')}</ul></details>` : ''}
    </div>`;

  const send = `
    <div class="step ${o.drafted_at || o.applied_at ? 'done' : ''}">
      <div class="step-h"><span class="num">${n + 1}</span><h3>Send it</h3></div>
      ${o.contact_email
        ? o.drafted_at
          ? `<p>The draft is in “${esc(o.draft_ref?.mailbox || 'Drafts')}”${o.kind === 'job' ? ' with the CV attached' : ''}. Open your mail app, read it once more and send it. Then mark it as sent here.</p>
             <div class="row"><button class="btn" data-act="draft">Update the draft</button>${o.status === 'drafted' ? '<button class="btn primary" data-act="applied">Mark as sent</button>' : ''}</div>`
          : `<p>Saves it as a draft in your mailbox${o.kind === 'job' ? ', with the CV attached' : ''}. Nothing is sent: you send it yourself.</p>
             <div class="row"><button class="btn primary" data-act="draft">Save draft to mailbox</button></div>`
        : `<p>Copy the text above and paste it ${o.apply_method === 'platform' ? 'as your reply on the platform' : 'into the application form'}${o.kind === 'job' ? `, and upload <a href="/api/opportunities/${o.id}/cv" target="_blank" rel="noopener">your CV</a>` : ''}.</p>
           <div class="row">${o.url ? `<a class="btn" href="${esc(o.url)}" target="_blank" rel="noopener">Open the posting</a>` : ''}${!o.applied_at ? '<button class="btn primary" data-act="applied">Mark as sent</button>' : ''}</div>`}
    </div>`;

  return contact + message + send;
}

function postingTab(o) {
  return `${o.url ? `<p><a class="btn" href="${esc(o.url)}" target="_blank" rel="noopener">Open on ${esc(o.source_label)}</a></p>` : `<p class="hint">Source: ${esc(o.source_label)}</p>`}
    <div class="posting">${esc(o.description || 'No text.')}</div>
    <p class="list-h">Your notes</p>
    <textarea id="eNotes" rows="4" placeholder="Anything to remember about this one">${esc(o.notes || '')}</textarea>
    <div class="row"><button class="btn" data-act="saveNotes">Save notes</button></div>`;
}

function renderDrawer(o, tab = 'why') {
  const next = nextAction(o);
  const meta = [o.company, short(o.location, 60), short(o.salary, 60), `posted ${ago(o.posted_at || o.found_at)}`].filter(Boolean).map(esc);
  $('#drawerBody').innerHTML = `
    <div class="d-top">
      <div class="d-title">
        ${scoreHtml(o.score)}
        <div>
          <h2>${esc(o.title)}</h2>
          <p class="meta"><span class="kind">${KIND[o.kind] || o.kind}</span>${meta.join('<span class="sep">/</span>')}</p>
        </div>
        <button class="close" data-act="close" aria-label="Close">×</button>
      </div>
      ${progressSteps(o)}
      <div class="d-tabs" role="tablist">
        ${[['why', 'Why it fits'], ['apply', 'Apply'], ['posting', 'Posting and notes']].map(([k, l]) => `<button role="tab" data-tab="${k}" aria-selected="${k === tab}">${l}</button>`).join('')}
      </div>
    </div>
    <div class="d-body">${tab === 'apply' ? applyTab(o) : tab === 'posting' ? postingTab(o) : whyTab(o)}</div>
    <div class="d-foot">
      ${next && next.act !== 'open-apply' ? `<button class="btn primary" data-act="${next.act}">${next.label}</button>` : ''}
      <button class="btn quiet" data-act="star" aria-pressed="${o.starred ? 'true' : 'false'}">${o.starred ? 'Starred' : 'Star'}</button>
      <span class="grow"></span>
      <select id="dStatus" aria-label="Move to">${Object.entries(STATUS).map(([k, v]) => `<option value="${k}" ${k === o.status ? 'selected' : ''}>${v}</option>`).join('')}</select>
      <button class="btn quiet" data-act="archive">Archive</button>
    </div>`;
  $('#dStatus').addEventListener('change', async (e) => {
    await patch(o.id, { status: e.target.value });
    toast(`Moved to ${STATUS[e.target.value]}`);
    await refreshInbox();
    openDrawer(o.id, tab);
  });
}

$('#drawerBody').addEventListener('click', async (e) => {
  if (!currentId) return;
  const id = currentId;
  const tabBtn = e.target.closest('[data-tab]');
  if (tabBtn) return renderDrawer(await api(`/api/opportunities/${id}`), tabBtn.dataset.tab);
  const use = e.target.closest('[data-use]');
  if (use) {
    await patch(id, { contact_email: use.dataset.use });
    toast('Contact updated');
    return openDrawer(id, 'apply');
  }
  const btn = e.target.closest('[data-act]');
  if (!btn) return;
  const act = btn.dataset.act;
  switch (act) {
    case 'close': return closeDrawer();
    case 'star': {
      const on = btn.getAttribute('aria-pressed') !== 'true';
      await patch(id, { starred: on });
      btn.setAttribute('aria-pressed', String(on));
      btn.textContent = on ? 'Starred' : 'Star';
      return loadList();
    }
    case 'saveText':
      await patch(id, { email_subject: $('#eSubject').value, email_body: $('#eBody').value });
      return toast('Changes saved');
    case 'saveNotes':
      await patch(id, { notes: $('#eNotes').value });
      return toast('Notes saved');
    case 'copy':
      await navigator.clipboard.writeText(`${$('#eSubject').value}\n\n${$('#eBody').value}`);
      return toast('Copied to the clipboard');
    case 'setEmail': {
      const v = $('#manualEmail').value.trim();
      if (!/^[^@\s]+@[^@\s]+\.[a-z]{2,}$/i.test(v)) return toast('That does not look like an email address', true);
      await patch(id, { contact_email: v });
      toast('Contact updated');
      return openDrawer(id, 'apply');
    }
    case 'setLinkedin': {
      const v = $('#manualLinkedin').value.trim();
      if (v && !/linkedin\.com\/in\//i.test(v)) return toast('Use a profile link, like https://www.linkedin.com/in/name', true);
      await patch(id, { contact_linkedin: v || null });
      toast(v ? 'LinkedIn saved' : 'LinkedIn removed');
      return openDrawer(id, 'apply');
    }
    default:
      return doAction(act, id, btn);
  }
});

// ---------------- search status ----------------

let wasRunning = false;
async function poll() {
  let running = false;
  try {
    const { run, ai: status } = await api('/api/status');
    running = run.running;
    const el = $('#runStatus');
    const bar = $('#runProgress');
    $('#runBtn').disabled = running;
    if (running) {
      const step = { collect: 'Collecting', score: 'Scoring', contacts: 'Finding contacts', tailor: 'Writing emails', drafts: 'Saving drafts', replies: 'Checking replies' }[run.step] || 'Starting';
      el.textContent = `${step}${run.detail ? `: ${run.detail}` : ''}`;
      const idx = ['collect', 'score', 'contacts', 'tailor', 'drafts', 'replies'].indexOf(run.step);
      bar.hidden = false;
      bar.firstElementChild.style.width = `${Math.round(((Math.max(0, idx) + (run.progress || 0)) / 6) * 100)}%`;
    } else {
      bar.hidden = true;
      el.classList.toggle('bad', Boolean(status.signInError));
      el.textContent = status.signInError
        ? 'AI not signed in: see Settings'
        : status.pausedUntil
        ? `AI paused until ${time(status.pausedUntil)}: usage limit reached`
        : run.nextRunAt ? `Next search at ${time(run.nextRunAt)}` : 'Automatic search is off';
      if (wasRunning) {
        toast('Search finished');
        if (!$('#view-inbox').hidden) refreshInbox();
        if (!$('#view-activity').hidden) loadActivity();
      }
    }
  } catch {
    $('#runStatus').textContent = 'The server is not responding';
  }
  if (running && !$('#view-inbox').hidden && Date.now() - (poll.last || 0) > 15000) {
    poll.last = Date.now();
    refreshInbox(); // show results as they come in
  }
  wasRunning = running;
  setTimeout(poll, running ? 2500 : 10000);
}

$('#runBtn').addEventListener('click', async () => {
  try {
    await api('/api/run', { method: 'POST', body: {} });
    toast('Search started. Results appear as they come in.');
    $('#runBtn').disabled = true;
    setTimeout(poll, 400);
  } catch (err) {
    toast(err.message, true);
  }
});

// ---------------- add a post ----------------

$('#addBtn').addEventListener('click', () => {
  $('#addMsg').textContent = '';
  $('#addDialog').showModal();
});
$('#addForm').addEventListener('submit', async (e) => {
  if (e.submitter?.value === 'cancel') return;
  e.preventDefault();
  if (!$('#addText').value.trim() && !$('#addUrl').value.trim()) return ($('#addMsg').textContent = 'Paste the post or a link first.');
  const btn = $('#addSubmit');
  btn.disabled = true;
  $('#addMsg').textContent = 'Reading and scoring it…';
  try {
    const o = await api('/api/opportunities/manual', { method: 'POST', body: { text: $('#addText').value, url: $('#addUrl').value } });
    $('#addDialog').close();
    $('#addForm').reset();
    toast(`Added: ${o.title}`);
    await refreshInbox();
    openDrawer(o.id);
  } catch (err) {
    $('#addMsg').textContent = err.message;
  } finally {
    btn.disabled = false;
  }
});

// ---------------- activity ----------------

let lastLogId = 0;
async function loadActivity() {
  const [runs, s] = await Promise.all([api('/api/runs'), api('/api/stats')]);
  const f = s.funnel || {};
  const steps = [['found', 'Collected'], ['kept', 'Passed your rules'], ['scored', 'Scored'], ['strong', 'Score 7+'], ['tailored', 'Message written'], ['drafted', 'Drafted'], ['applied', 'Sent'], ['replied', 'Replied']];
  const max = Math.max(1, f.found || 0);
  $('#funnel').innerHTML = steps.map(([k, l]) => `<li><div class="bar"><span style="width:${Math.max(f[k] ? 2 : 0, Math.round(((f[k] || 0) / max) * 100))}%"></span></div><b>${f[k] || 0}</b><em>${l}</em></li>`).join('');

  $('#sourceTable').innerHTML = `<thead><tr><th>Source</th><th class="n">New</th><th class="n">Kept</th><th class="n">Score 7+</th><th class="n">With email</th></tr></thead>
    <tbody>${s.sources.map((r) => `<tr><td>${esc(r.label)}</td><td class="n">${r.found}</td><td class="n">${r.kept}</td><td class="n">${r.strong ?? 0}</td><td class="n">${r.emails ?? 0}</td></tr>`).join('') || '<tr><td colspan="5">Nothing yet. Run a search.</td></tr>'}</tbody>`;

  const c = s.ai;
  $('#aiUse').innerHTML = `<p class="hint">${c.today.n || 0} AI calls today (${esc(c.auth)}).${c.pausedUntil ? ` <span class="bad">Paused until ${time(c.pausedUntil)} after reaching a usage limit.</span>` : ''}</p>
    <table class="plain"><thead><tr><th>Task, last 7 days</th><th class="n">Calls</th><th class="n">Average time</th></tr></thead>
    <tbody>${c.byTask.map((t) => `<tr><td>${esc({ score: 'Scoring', contact: 'Contact search', tailor: 'Emails', 'discover:jobs': 'Web search, jobs', 'discover:clients': 'Web search, clients', 'discover:newbiz': 'Web search, new businesses', 'smart-filter': 'Ask filters', 'manual-extract': 'Added posts' }[t.task] || t.task)}</td><td class="n">${t.n}</td><td class="n">${Math.round(t.ms / 1000)} s</td></tr>`).join('') || '<tr><td colspan="3">No calls yet.</td></tr>'}</tbody></table>`;

  $('#runList').innerHTML = runs.slice(0, 12).map((r) => {
    const st = r.stats || {};
    const kept = st.collect ? Object.values(st.collect).reduce((n, x) => n + (x.kept || 0), 0) : null;
    const failed = st.collect ? Object.entries(st.collect).filter(([, x]) => x.error).map(([k]) => k) : [];
    const parts = [
      kept !== null && `${kept} new`, st.score?.scored != null && `${st.score.scored} scored`,
      st.tailor?.tailored && `${st.tailor.tailored} written`, st.drafts?.drafted && `${st.drafts.drafted} drafted`,
      st.replies?.replies && `${st.replies.replies} replies`,
    ].filter(Boolean);
    const mins = r.finished_at ? Math.max(1, Math.round((Date.parse(r.finished_at) - Date.parse(r.started_at)) / 60000)) : null;
    return `<li><b>${new Date(r.started_at).toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit' })}</b>, ${r.trigger === 'schedule' ? 'automatic' : 'by you'}${mins ? `, took ${mins} min` : ', running'}<br>${parts.join(', ') || 'nothing new'}${failed.length ? `<br><span class="bad">Could not read: ${failed.join(', ')}</span>` : ''}</li>`;
  }).join('') || '<li>No searches yet.</li>';

  lastLogId = 0;
  $('#log').textContent = '';
  tailLog();
}

async function tailLog() {
  const rows = await api(`/api/logs?after=${lastLogId}`);
  if (!rows.length) return;
  const el = $('#log');
  const atBottom = el.scrollTop + el.clientHeight >= el.scrollHeight - 20;
  el.insertAdjacentHTML('beforeend', rows.map((r) => `<span class="${r.level === 'warn' ? 'w' : r.level === 'error' ? 'e' : ''}">${new Date(r.at).toLocaleTimeString()}  ${esc(r.msg)}</span>\n`).join(''));
  lastLogId = rows[rows.length - 1].id;
  if (atBottom) el.scrollTop = el.scrollHeight;
}
setInterval(() => !$('#view-activity').hidden && tailLog(), 3000);

// ---------------- settings ----------------

const SECTIONS = {
  schedule: ['When to search', 'Searches run in the background while the app is open.'],
  sources: ['Where to look', 'AI web search works with the claude provider and takes longer; the others are free feeds.'],
  pipeline: ['What happens automatically', 'Everything below a threshold waits for you to decide.'],
  email: ['Email', ''],
  ai: ['AI', 'Leave a model empty to use the provider default. Lower effort and smaller models use less of your plan or credits.'],
  search: ['Rules and keywords', 'One per line. These run before the AI, so they cost nothing.'],
};
const LABELS = {
  reviewMinScore: 'Hide posts scored below',
  excludeLocations: 'Drop jobs limited to these places', avoidPhrases: 'Phrases emails must never contain (regular expressions)',
  enabled: 'Search automatically', intervalHours: 'Hours between searches',
  maxAgeDaysJobs: 'Ignore jobs older than (days)', maxAgeDaysFreelance: 'Ignore projects older than (days)', requireRemote: 'Jobs must be fully remote',
  dropSenior: 'Skip senior and lead titles', queriesPerRun: 'Web searches per run',
  jobKeywords: 'Job keywords (Himalayas, Remote OK, Jobicy)', excludeCompanies: 'Never show these companies', freelancerQueries: 'Freelancer.com searches', jobQueries: 'Web search: jobs', boardQueries: 'Web search: LinkedIn, WTTJ, Wellfound, Indeed', jsearchQueries: 'JSearch searches (empty = your job keywords)', jsearchCountries: 'JSearch countries (two-letter codes)', jsearchPerDay: 'JSearch searches a day (free plan: about 6)', clientQueries: 'Web search: clients',
  newBusinessQueries: 'Web search: new businesses', titleInclude: 'Job title must contain one of', titleExclude: 'Skip job titles containing',
  seniorWords: 'Words that mean senior', freelanceInclude: 'Projects must mention one of', freelanceExclude: 'Skip projects containing', doNotClaim: 'Never claim these',
  scoreModel: 'Model for scoring', scoreEffort: 'Effort for scoring', searchModel: 'Model for web search', searchEffort: 'Effort for web search',
  tailorModel: 'Model for emails', tailorEffort: 'Effort for emails', batchSize: 'Postings per scoring call', concurrency: 'AI calls at once',
  maxScorePerRun: 'Score at most, per search', contactMinScore: 'Look for contacts from score', webContactSearchPerRun: 'Web contact searches per run',
  autoTailorMinScore: 'Write the email automatically from score', maxTailorPerRun: 'Write at most, per search', autoDraft: 'Save drafts to the mailbox automatically',
  draftRequiresVerifiedEmail: 'Only to addresses confirmed on a page', attachCvForClients: 'Attach the CV to client emails too', replyCheck: 'Watch the inbox for replies',
  signature: 'Signature (empty = the one in profile.json)', bcc: 'Bcc on every draft (optional)',
};
const CLAUDE_MODELS = ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-fable-5-2'];
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];

async function loadSettings() {
  const [{ settings, sourceLabels }, health] = await Promise.all([api('/api/settings'), api('/api/health')]);
  $('#health').innerHTML = `
    <dt>AI</dt><dd>${health.ai.signInError ? `<span class="bad">${esc(health.ai.signInError)}</span>` : `${esc(health.ai.auth)}${health.ai.webSearch ? '' : ' <span class="muted">(no web search)</span>'}`}</dd>
    <dt>Profile</dt><dd>${health.profile.ok ? `${esc(health.profile.name)}, CV in ${Object.keys(health.profile.cvs).join(', ')}` : `<span class="bad">${esc(health.profile.error)}</span>`} <span class="muted">${esc(health.profile.dir || '')}</span></dd>
    <dt>Mailbox</dt><dd>${health.mail ? '<span class="ok">Connected settings found</span>' : '<span class="bad">Not set up: add IMAP_USER and IMAP_PASS to .env</span>'}</dd>`;

  const field = (section, key, value) => {
    const path = `${section}.${key}`;
    if (section === 'sources' || typeof value === 'boolean') {
      return `<label class="c"><input type="checkbox" data-path="${path}" data-type="bool" ${value ? 'checked' : ''}> ${esc(section === 'sources' ? sourceLabels[key] || key : LABELS[key] || key)}</label>`;
    }
    const label = esc(LABELS[key] || key);
    if (Array.isArray(value)) return `<label class="f full">${label}<textarea rows="${Math.min(7, Math.max(3, value.length))}" data-path="${path}" data-type="list">${esc(value.join('\n'))}</textarea></label>`;
    if (typeof value === 'number') return `<label class="f">${label}<input type="number" step="any" data-path="${path}" data-type="num" value="${value}"></label>`;
    if (/Model$/.test(key)) return `<label class="f">${label}<input type="text" list="models" placeholder="provider default" data-path="${path}" data-type="str" value="${esc(value)}"></label>`;
    if (/Effort$/.test(key)) return `<label class="f">${label}<select data-path="${path}" data-type="str">${EFFORTS.map((m) => `<option ${m === value ? 'selected' : ''}>${m}</option>`).join('')}</select></label>`;
    if (key === 'signature') return `<label class="f full">${label}<textarea rows="4" data-path="${path}" data-type="str">${esc(value)}</textarea></label>`;
    return `<label class="f">${label}<input type="text" data-path="${path}" data-type="str" value="${esc(value)}"></label>`;
  };
  $('#settingsForm').innerHTML = Object.entries(SECTIONS)
    .filter(([k]) => settings[k])
    .map(([k, [title, desc]]) => `<section class="panel"><h2>${title}</h2>${desc ? `<p class="hint desc">${desc}</p>` : ''}${Object.entries(settings[k]).map(([key, v]) => field(k, key, v)).join('')}</section>`)
    .join('');
}

$('#saveSettings').addEventListener('click', async () => {
  const out = {};
  for (const el of $$('#settingsForm [data-path]')) {
    const [section, key] = el.dataset.path.split('.');
    out[section] ??= {};
    const t = el.dataset.type;
    out[section][key] = t === 'bool' ? el.checked : t === 'num' ? Number(el.value) : t === 'list' ? el.value.split('\n').map((s) => s.trim()).filter(Boolean) : el.value;
  }
  try {
    await api('/api/settings', { method: 'PUT', body: out });
    $('#saveMsg').textContent = 'Saved. Used from the next search.';
    toast('Settings saved');
  } catch (err) {
    toast(err.message, true);
  }
});

$('#mailTest').addEventListener('click', async (e) => {
  e.target.disabled = true;
  $('#mailResult').textContent = 'Connecting…';
  try {
    const r = await api('/api/mail/test', { method: 'POST' });
    $('#mailResult').textContent = `Connected as ${r.user}. Drafts will go to “${r.drafts}”.`;
  } catch (err) {
    $('#mailResult').textContent = `Could not connect: ${err.message}`;
  } finally {
    e.target.disabled = false;
  }
});

// ---------------- start ----------------

// Who this is and which AI runs, then the first screen.
Promise.all([api('/api/profile'), api('/api/status')])
  .then(([p, st]) => {
    me = p;
    ai = st.ai;
    $('#models').innerHTML = (ai.provider === 'claude' ? CLAUDE_MODELS : []).map((m) => `<option value="${m}">`).join('');
  })
  .catch(() => {})
  .finally(() => {
    route();
    poll();
  });
