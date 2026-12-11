import fs from 'node:fs';
import path from 'node:path';
import { ImapFlow } from 'imapflow';
import MailComposer from 'nodemailer/lib/mail-composer';
import { MAIL, mailConfigured } from '../config.js';
import { db, getOpp, now, updateOpp } from '../db.js';
import { log } from '../log.js';
import { cvPdf, loadProfile } from '../profile.js';

/**
 * Drafts go into the mailbox's Drafts folder over IMAP (Gmail: an app
 * password). The app only ever creates drafts; sending is always done by hand
 * from the mail client. There is no send code in this project.
 */

async function withImap(fn) {
  if (!mailConfigured()) throw new Error('Mailbox not configured: set IMAP_USER, IMAP_PASS and MAIL_FROM_EMAIL in .env');
  const client = new ImapFlow({
    host: MAIL.host,
    port: MAIL.port,
    secure: MAIL.port === 993,
    auth: { user: MAIL.user, pass: MAIL.pass },
    logger: false,
  });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.logout().catch(() => {});
  }
}

async function draftsPath(client) {
  if (MAIL.draftsMailbox) return MAIL.draftsMailbox;
  const boxes = await client.list();
  return boxes.find((b) => b.specialUse === '\\Drafts')?.path || boxes.find((b) => /drafts|brouillons/i.test(b.path))?.path || 'Drafts';
}

export async function testMailbox() {
  return withImap(async (c) => ({ ok: true, drafts: await draftsPath(c), user: MAIL.user }));
}

function buildText(o, signature) {
  return `${(o.email_body || '').trim()}\n\n${signature || ''}`.trim() + '\n';
}

export async function createDraft(id, settings) {
  const o = getOpp(id);
  if (!o) throw new Error(`No opportunity ${id}`);
  if (!o.email_body) throw new Error('Nothing to draft yet: tailor it first');
  if (!o.contact_email) throw new Error('No contact email: use the proposal/letter text instead');
  const attachCv = o.kind === 'job' || settings.pipeline.attachCvForClients;
  // The user's own CV PDF, as it is, read now so the latest version goes out.
  const cvFile = cvPdf(o.tailor?.cv_lang || o.lang);
  if (attachCv && !(cvFile && fs.existsSync(cvFile))) throw new Error(`CV PDF not found: ${cvFile || 'set "cv" in profile.json'}`);
  const profile = loadProfile();

  const messageId = `<jobfinder-${id}-${Date.now()}@${MAIL.fromEmail.split('@')[1] || 'localhost'}>`;
  const mail = new MailComposer({
    from: { name: MAIL.fromName || profile.name, address: MAIL.fromEmail },
    to: o.contact_name ? { name: o.contact_name, address: o.contact_email } : o.contact_email,
    bcc: settings.email.bcc || undefined,
    subject: o.email_subject || o.title,
    text: buildText(o, settings.email.signature || profile.signature),
    messageId,
    attachments: attachCv ? [{ filename: path.basename(cvFile), path: cvFile, contentType: 'application/pdf' }] : [],
  });
  const raw = await mail.compile().build();

  const ref = await withImap(async (c) => {
    const box = await draftsPath(c);
    // Replace the previous draft for this opportunity, if any.
    if (o.draft_ref?.uid && o.draft_ref.mailbox === box) {
      const lock = await c.getMailboxLock(box);
      try {
        await c.messageDelete(String(o.draft_ref.uid), { uid: true });
      } catch {
        /* already gone */
      } finally {
        lock.release();
      }
    }
    const res = await c.append(box, raw, ['\\Draft', '\\Seen']);
    return { mailbox: box, uid: res?.uid || null, messageId };
  });

  updateOpp(id, {
    draft_ref: ref,
    drafted_at: now(),
    status: ['ready', 'scored'].includes(o.status) ? 'drafted' : o.status,
  });
  log.info(`Draft saved for #${id} to ${o.contact_email} in "${ref.mailbox}"${attachCv ? ' with CV' : ''}`, id);
  return getOpp(id);
}

/** Auto-draft tailored items that have a (verified) email. */
export async function draftPending(settings, onProgress = () => {}) {
  if (!settings.pipeline.autoDraft || !mailConfigured()) return { drafted: 0, skipped: 'auto-draft off or mailbox not configured' };
  const rows = db
    .prepare(
      `SELECT id FROM opportunities WHERE status = 'ready' AND contact_email IS NOT NULL AND drafted_at IS NULL
       ${settings.pipeline.draftRequiresVerifiedEmail ? 'AND contact_verified = 1' : ''}
       ORDER BY score DESC LIMIT 20`
    )
    .all();
  let drafted = 0;
  for (const [i, r] of rows.entries()) {
    onProgress(`drafting ${i + 1}/${rows.length}`, i / rows.length);
    try {
      await createDraft(r.id, settings);
      drafted++;
    } catch (err) {
      log.error(`Draft #${r.id} failed: ${err.message}`, r.id);
      if (/auth|login|credentials/i.test(err.message)) break;
    }
  }
  return { drafted };
}

/** Mark opportunities as replied when the contact has written back. */
export async function checkReplies() {
  if (!mailConfigured()) return { replies: 0 };
  const rows = db
    .prepare(
      `SELECT id, contact_email, drafted_at FROM opportunities
       WHERE contact_email IS NOT NULL AND drafted_at IS NOT NULL AND replied_at IS NULL
       AND status IN ('drafted', 'applied') AND drafted_at > datetime('now', '-60 days')`
    )
    .all();
  if (!rows.length) return { replies: 0 };
  let replies = 0;
  await withImap(async (c) => {
    const lock = await c.getMailboxLock('INBOX');
    try {
      for (const r of rows) {
        const uids = await c.search({ from: r.contact_email, since: new Date(r.drafted_at) }, { uid: true });
        if (uids && uids.length) {
          updateOpp(r.id, { status: 'replied', replied_at: now() });
          log.info(`Reply received for #${r.id} from ${r.contact_email}`, r.id);
          replies++;
        }
      }
    } finally {
      lock.release();
    }
  });
  return { replies };
}
