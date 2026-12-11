import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Everything that comes from the environment. Personal data (name, CV,
 * signature, search rules) lives in the profile folder, never here.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const env = process.env;

export const ROOT = path.resolve(here, '..');
export const DATA_DIR = path.resolve(env.DATA_DIR || path.join(ROOT, 'data'));
export const PROFILE_DIR = path.resolve(env.PROFILE_DIR || path.join(ROOT, 'profile'));
export const PROFILE_EXAMPLE_DIR = path.join(ROOT, 'profile.example');
export const PORT = Number(env.PORT) || 4310;
export const HOST = env.HOST || '127.0.0.1';

export const AI = {
  provider: (env.AI_PROVIDER || 'claude').trim().toLowerCase(),
  baseUrl: env.AI_BASE_URL || 'https://api.openai.com/v1',
  apiKey: env.AI_API_KEY || '',
  model: env.AI_MODEL || '',
};

/** Optional keys for sources that need one. A source without its key is skipped. */
export const KEYS = {
  jsearch: env.JSEARCH_API_KEY || '',
};

export const MAIL = {
  host: env.IMAP_HOST || 'imap.gmail.com',
  port: Number(env.IMAP_PORT) || 993,
  user: env.IMAP_USER || '',
  pass: env.IMAP_PASS || '',
  draftsMailbox: env.IMAP_DRAFTS_MAILBOX || '',
  fromName: env.MAIL_FROM_NAME || '',
  fromEmail: env.MAIL_FROM_EMAIL || env.IMAP_USER || '',
};

export const mailConfigured = () => Boolean(MAIL.user && MAIL.pass && MAIL.fromEmail);

fs.mkdirSync(DATA_DIR, { recursive: true });
