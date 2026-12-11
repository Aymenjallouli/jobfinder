import { AI } from '../config.js';

/**
 * Any OpenAI-compatible chat API: OpenAI, Google Gemini, Groq, OpenRouter,
 * Mistral, a local Ollama or LM Studio. Set AI_BASE_URL, AI_API_KEY and
 * AI_MODEL. No web search: the feeds, scoring and writing work, the
 * web-search sources and the contact search are skipped.
 */

export const name = 'openai';
export const webSearch = false;
export const defaultModel = AI.model;

export function authLabel() {
  const host = AI.baseUrl.replace(/^https?:\/\//, '').split('/')[0];
  return `${AI.model || 'no model set'} via ${host}${AI.apiKey ? '' : ' (no API key)'}`;
}

const TIMEOUT_MS = 180_000;

async function chat(body) {
  const res = await fetch(`${AI.baseUrl.replace(/\/$/, '')}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(AI.apiKey ? { authorization: `Bearer ${AI.apiKey}` } : {}) },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const text = await res.text();
  if (!res.ok) {
    const err = new Error(`HTTP ${res.status}: ${text.slice(0, 300)}`);
    err.status = res.status;
    throw err;
  }
  return JSON.parse(text);
}

/** Pull a JSON object out of a reply that may be wrapped in a code fence or prose. */
function parseJson(content) {
  const clean = String(content || '').replace(/^```(?:json)?\s*|\s*```$/g, '').trim();
  try {
    return JSON.parse(clean);
  } catch {
    const m = clean.match(/\{[\s\S]*\}/);
    if (m) return JSON.parse(m[0]);
    throw new Error('the model did not return JSON');
  }
}

export async function run({ prompt, system, schema, tools = [], model }) {
  if (tools.length) throw new Error('This AI provider has no web search. Use the claude provider for web-search sources.');
  if (!model) throw new Error('Set AI_MODEL in .env');

  const messages = [
    { role: 'system', content: system || 'You are a careful assistant.' },
    { role: 'user', content: prompt },
  ];
  if (!schema) {
    const out = await chat({ model, messages });
    return { output: out.choices?.[0]?.message?.content || '', cost: null };
  }

  // Structured output where the API supports it; plain JSON mode otherwise.
  try {
    const out = await chat({
      model,
      messages,
      response_format: { type: 'json_schema', json_schema: { name: 'result', schema, strict: false } },
    });
    return { output: parseJson(out.choices?.[0]?.message?.content), cost: null };
  } catch (err) {
    if (err.status !== 400 && err.status !== 422) throw err;
  }
  const withSchema = [
    { role: 'system', content: `${messages[0].content}\n\nReply with one JSON object only, matching this JSON Schema:\n${JSON.stringify(schema)}` },
    messages[1],
  ];
  const out = await chat({ model, messages: withSchema, response_format: { type: 'json_object' } });
  return { output: parseJson(out.choices?.[0]?.message?.content), cost: null };
}
