import { db, now } from './db.js';

const insert = db.prepare('INSERT INTO logs (at, level, msg, opp_id) VALUES (?, ?, ?, ?)');

function write(level, msg, oppId = null) {
  const text = typeof msg === 'string' ? msg : JSON.stringify(msg);
  insert.run(now(), level, text.slice(0, 2000), oppId);
  const line = `[${new Date().toLocaleTimeString()}] ${level.toUpperCase().padEnd(5)} ${text}`;
  (level === 'error' ? console.error : console.log)(line);
}

export const log = {
  info: (msg, oppId) => write('info', msg, oppId),
  warn: (msg, oppId) => write('warn', msg, oppId),
  error: (msg, oppId) => write('error', msg, oppId),
};

// Keep the log table small: drop entries older than 30 days on start.
db.prepare("DELETE FROM logs WHERE at < datetime('now', '-30 days')").run();
