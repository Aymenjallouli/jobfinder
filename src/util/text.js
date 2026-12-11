const ENTITIES = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“',
  ndash: '–', mdash: '—', hellip: '…', eacute: 'é', egrave: 'è', ecirc: 'ê', agrave: 'à', acirc: 'â', ccedil: 'ç',
  ocirc: 'ô', ucirc: 'û', ugrave: 'ù', icirc: 'î', iuml: 'ï', euml: 'ë', uuml: 'ü', ouml: 'ö', auml: 'ä', szlig: 'ß',
  Eacute: 'É', Agrave: 'À', euro: '€', middot: '·', bull: '•', laquo: '«', raquo: '»', copy: '©', reg: '®', trade: '™',
};

export function decodeEntities(s = '') {
  return String(s).replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (m, e) => {
    if (e[0] === '#') {
      const code = e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : m;
    }
    return ENTITIES[e] ?? m;
  });
}

/** HTML to readable plain text, keeping paragraph and list breaks. */
export function htmlToText(html = '') {
  return decodeEntities(
    String(html)
      .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
      .replace(/<(script|style|noscript|svg|head)[\s\S]*?<\/\1>/gi, ' ')
      .replace(/<a\s[^>]*href=["']mailto:([^"'?]+)[^>]*>/gi, ' $1 ')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<li[^>]*>/gi, '\n• ')
      .replace(/<\/(p|div|h[1-6]|li|ul|ol|tr|section|article|header|footer)>/gi, '\n')
      .replace(/<[^>]+>/g, ' ')
  )
    .replace(/[ \t\f\v ]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

const tag = (block, name) => {
  const m = block.match(new RegExp(`<${name}[^>]*>([\\s\\S]*?)</${name}>`, 'i'));
  return m ? m[1].replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').trim() : '';
};

/** Minimal RSS 2.0 parser: enough for job feeds. */
export function parseRss(xml = '') {
  const items = [];
  for (const m of String(xml).matchAll(/<item\b[^>]*>([\s\S]*?)<\/item>/gi)) {
    const b = m[1];
    items.push({
      title: decodeEntities(tag(b, 'title')),
      link: decodeEntities(tag(b, 'link')),
      guid: decodeEntities(tag(b, 'guid')),
      pubDate: tag(b, 'pubDate'),
      description: decodeEntities(tag(b, 'description')),
      region: decodeEntities(tag(b, 'region')),
      country: decodeEntities(tag(b, 'country')),
      skills: decodeEntities(tag(b, 'skills')),
      category: decodeEntities(tag(b, 'category')),
      type: decodeEntities(tag(b, 'type')),
    });
  }
  return items;
}

const EMAIL_RE = /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,24}/gi;
const BAD_EMAIL =
  /(\.(png|jpe?g|gif|svg|webp|css|js)$)|(@(example|domain|email|sentry|wixpress|sentry-next)\.)|(^(no-?reply|donotreply|privacy|gdpr|dpo|abuse|security|legal|billing|invoice|unsubscribe|postmaster|mailer-daemon|webmaster)@)|(@\d+x\.)/i;

/** Pull email addresses out of text, including "name [at] domain [dot] com". */
export function extractEmails(text = '') {
  const plain = String(text)
    .replace(/\s*[[(]\s*at\s*[\])]\s*/gi, '@')
    .replace(/\s*[[(]\s*dot\s*[\])]\s*/gi, '.');
  // Bare " at " is deliberately not decoded: "apply at careers.acme.com"
  // would turn into an address nobody published.
  const found = new Set();
  for (const m of plain.matchAll(EMAIL_RE)) {
    const e = m[0].toLowerCase().replace(/\.+$/, '');
    if (!BAD_EMAIL.test(e)) found.add(e);
  }
  return [...found];
}

const FR = /\b(nous|vous|le|la|les|des|une|pour|avec|dans|est|sur|recherchons|poste|expérience|télétravail|développeur|entreprise|projet|site)\b/gi;
const EN = /\b(the|and|you|we|with|for|our|are|will|this|experience|team|role|looking|remote|developer|company)\b/gi;
const DE = /\b(und|wir|sie|der|die|das|mit|für|eine|unser|erfahrung|entwickler|bewerbung|stelle)\b/gi;

/** Rough language guess from word frequency; good enough to pick EN or FR. */
export function detectLang(text = '') {
  const sample = String(text).slice(0, 4000);
  const fr = (sample.match(FR) || []).length;
  const en = (sample.match(EN) || []).length;
  const de = (sample.match(DE) || []).length;
  if (de > en && de > fr) return 'de';
  return fr > en * 1.2 ? 'fr' : 'en';
}

export const norm = (s = '') =>
  String(s)
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/\(.*?\)/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();

export const fingerprint = (company, title) => `${norm(company).slice(0, 40)}|${norm(title).slice(0, 80)}`;

export function toIso(value) {
  if (value === null || value === undefined || value === '') return null;
  const d = typeof value === 'number' ? new Date(value < 1e12 ? value * 1000 : value) : new Date(value);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

export const domainOf = (url = '') => {
  try {
    return new URL(url).hostname.replace(/^www\./, '').toLowerCase();
  } catch {
    return '';
  }
};

export const safeName = (s = '') =>
  norm(s)
    .split(' ')
    .filter(Boolean)
    .map((w) => w[0].toUpperCase() + w.slice(1))
    .join('_')
    .slice(0, 60) || 'Opportunity';

/** A person's LinkedIn profile URL, normalised; null for anything else (company pages, posts, search links). */
export function linkedinProfile(url) {
  const m = String(url || '').match(/^(?:https?:\/\/)?(?:[a-z]{2,3}\.)?linkedin\.com\/in\/([^/?#\s]+)/i);
  return m ? `https://www.linkedin.com/in/${m[1]}` : null;
}
