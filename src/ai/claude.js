import fs from 'node:fs';
import path from 'node:path';
import { query } from '@anthropic-ai/claude-agent-sdk';
import { DATA_DIR } from '../config.js';

/**
 * Claude through the Claude Agent SDK. Authenticates with, in order:
 * CLAUDE_CODE_OAUTH_TOKEN (a Claude subscription, from `claude setup-token`),
 * ANTHROPIC_API_KEY, or the Claude Code login on this machine.
 *
 * The only provider with web search, so it is the only one that can run the
 * web-search sources and the contact search.
 */

export const name = 'claude';
export const webSearch = true;
export const defaultModel = 'claude-opus-5-5';

export function authLabel() {
  if (process.env.CLAUDE_CODE_OAUTH_TOKEN) return 'Claude subscription (CLAUDE_CODE_OAUTH_TOKEN)';
  if (process.env.ANTHROPIC_API_KEY) return 'Anthropic API key (ANTHROPIC_API_KEY)';
  return 'Claude Code login on this machine';
}

const WORKDIR = path.join(DATA_DIR, 'claude-work');
fs.mkdirSync(WORKDIR, { recursive: true });

/**
 * maxBudgetUsd is Claude Code's own cost estimate. On a subscription nothing is
 * billed, but it measures how much of the plan a call uses, so every call has a
 * cap: a research agent that wanders stops instead of burning the quota.
 */
export async function run({ prompt, system, schema, tools = [], model, effort = 'medium', maxTurns, maxBudgetUsd }) {
  let result = null;
  let lastText = '';
  const q = query({
    prompt,
    options: {
      systemPrompt: system,
      model,
      effort,
      tools,
      allowedTools: tools,
      permissionMode: 'dontAsk',
      settingSources: [],
      persistSession: false,
      cwd: WORKDIR,
      maxTurns: maxTurns ?? (tools.length ? 10 : 4),
      maxBudgetUsd: maxBudgetUsd ?? (tools.length ? 1.5 : 1),
      outputFormat: schema ? { type: 'json_schema', schema } : undefined,
      // Empty values in .env (e.g. ANTHROPIC_API_KEY=) must not reach the SDK.
      env: { ...Object.fromEntries(Object.entries(process.env).filter(([, v]) => v !== '')), CLAUDE_AGENT_SDK_CLIENT_APP: 'jobfinder/1.0' },
    },
  });
  for await (const msg of q) {
    if (msg.type === 'assistant') {
      const text = msg.message?.content?.filter((b) => b.type === 'text').map((b) => b.text).join('');
      if (text) lastText = text;
    }
    if (msg.type === 'result') result = msg;
  }

  if (!result) throw new Error('no result message');
  const cost = result.total_cost_usd ?? null;
  if (result.subtype !== 'success') {
    const err = new Error(`${result.subtype}${result.errors ? `: ${JSON.stringify(result.errors).slice(0, 300)}` : ''}`);
    err.detail = lastText;
    err.cost = cost;
    throw err;
  }
  if (result.is_error) {
    const err = new Error(String(result.result || lastText).slice(0, 300));
    err.cost = cost;
    throw err;
  }

  if (!schema) return { output: result.result || lastText, cost };
  if (result.structured_output != null) return { output: result.structured_output, cost };
  const m = String(result.result || lastText).match(/\{[\s\S]*\}/);
  if (m) return { output: JSON.parse(m[0]), cost };
  throw new Error('no structured output');
}
