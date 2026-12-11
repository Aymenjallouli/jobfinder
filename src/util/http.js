const UA = 'Mozilla/5.0 (compatible; jobfinder-personal/1.0; single-user job search)';

/**
 * GET with a timeout and one retry on network errors / 5xx. Returns text or
 * parsed JSON. Throws with the status so a source can report what failed.
 */
export async function get(url, { json = false, timeout = 25000, headers = {} } = {}) {
  let lastErr;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetch(url, {
        headers: {
          'user-agent': UA,
          accept: json ? 'application/json' : 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'accept-language': 'en,fr;q=0.8',
          ...headers,
        },
        redirect: 'follow',
        signal: AbortSignal.timeout(timeout),
      });
      if (!res.ok) {
        const err = new Error(`HTTP ${res.status} for ${url}`);
        err.status = res.status;
        if (res.status < 500) throw err;
        lastErr = err;
        continue;
      }
      return json ? await res.json() : await res.text();
    } catch (err) {
      lastErr = err;
      if (err.status && err.status < 500) throw err;
    }
  }
  throw lastErr;
}

/** Fetch a web page as text, with a size cap; returns '' on failure. */
export async function getPageText(url, htmlToText, { timeout = 15000 } = {}) {
  try {
    const html = await get(url, { timeout });
    return { html: html.slice(0, 1_500_000), text: htmlToText(html.slice(0, 1_500_000)) };
  } catch {
    return { html: '', text: '' };
  }
}
