const { DatabaseSync } = require('node:sqlite');

function starts(now = new Date()) {
  const hour = new Date(now);
  hour.setMinutes(0, 0, 0);
  const day = new Date(now);
  day.setHours(0, 0, 0, 0);
  const week = new Date(day);
  week.setDate(day.getDate() - (day.getDay() + 6) % 7);
  const month = new Date(day);
  month.setDate(1);
  return { hour: +hour, day: +day, week: +week, month: +month };
}

class History {
  constructor(file) {
    this.db = new DatabaseSync(file);
    this.db.exec('CREATE TABLE IF NOT EXISTS counts (server TEXT, minute INTEGER, n INTEGER, PRIMARY KEY(server, minute))');
    this.add = this.db.prepare('INSERT INTO counts VALUES (?, ?, 1) ON CONFLICT(server,minute) DO UPDATE SET n=n+1');
    this.sum = this.db.prepare('SELECT coalesce(sum(n),0) AS n FROM counts WHERE server=? AND minute BETWEEN ? AND ?');
  }
  record(server, rows) {
    if (!Array.isArray(rows)) throw Error('Invalid API data');
    this.db.exec('BEGIN');
    try {
      for (const row of rows) {
        const stamp = Date.parse(row?.timestamp);
        if (!Number.isFinite(stamp)) throw Error('Invalid API data');
        this.add.run(server, Math.floor(stamp / 60000) * 60000);
      }
      this.db.prepare('DELETE FROM counts WHERE minute < ?').run(Date.now() - 32 * 86400000);
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }
  counts(server, now = new Date()) {
    return Object.fromEntries(Object.entries(starts(now)).map(([period, start]) =>
      [period, this.sum.get(server, start, +now).n]));
  }
}

function parseResetTime(value) {
  if (typeof value !== 'string') return undefined;
  const reset = value.trim();
  const match = /^(\d{4}-\d{2}-\d{2})T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/i.exec(reset);
  if (!match) return undefined;
  // Date.parse can roll an invalid calendar day into the next month.
  const day = new Date(`${match[1]}T00:00:00Z`);
  if (!Number.isFinite(+day) || !day.toISOString().startsWith(match[1])) return undefined;
  const ms = Date.parse(reset);
  return Number.isFinite(ms) ? ms : undefined;
}

function positiveNumber(value) {
  const number = typeof value === 'string' && /^\d+(?:\.\d+)?$/.test(value.trim()) ? Number(value) : value;
  return typeof number === 'number' && Number.isFinite(number) && number > 0 ? number : undefined;
}

// Kimi and xAI field contracts: https://github.com/router-for-me/Cli-Proxy-API-Management-Center/blob/34951f816c2f55b736616b24c2e8e5e14c7af3d4/src/utils/quota/builders.ts
function kimiResetTime(detail, receivedAt) {
  for (const raw of [detail.reset_at, detail.resetAt, detail.reset_time, detail.resetTime]) {
    const iso = parseResetTime(raw);
    if (iso !== undefined) return iso;
    const timestamp = positiveNumber(raw);
    const ms = timestamp < 1e11 ? timestamp * 1000 : timestamp;
    if (Number.isSafeInteger(ms)) return ms;
  }
  for (const raw of [detail.reset_in, detail.resetIn, detail.ttl]) {
    const ms = receivedAt + positiveNumber(raw) * 1000;
    if (Number.isSafeInteger(ms)) return ms;
  }
}

// wham/usage gives Unix seconds plus a relative fallback, not window lengths:
// https://github.com/openai/codex/blob/f2f97bcf3d365a5025aad242376794df3694a88e/codex-rs/codex-backend-openapi-models/src/models/rate_limit_window_snapshot.rs
function codexWindow(payload, period, receivedAt) {
  const limit = payload.rate_limit ?? payload.rateLimit;
  const primary = limit?.primary_window ?? limit?.primaryWindow;
  const secondary = limit?.secondary_window ?? limit?.secondaryWindow;
  const expected = period === 'five' ? 18000 : 604800;
  const windows = [primary, secondary].filter(Boolean);
  const duration = window => {
    const value = window.limit_window_seconds ?? window.limitWindowSeconds;
    return value === undefined || value === null || value === '' ? null : Number(value);
  };
  let selected = windows.find(window => duration(window) === expected);
  if (!selected) {
    const fallback = period === 'five' ? primary : secondary;
    if (fallback && duration(fallback) === null) selected = fallback;
  }
  if (!selected) throw Error('No quota');
  const raw = selected.used_percent ?? selected.usedPercent;
  if (raw === undefined || raw === null || raw === '') throw Error('No quota');
  const used = Number(raw);
  if (!Number.isFinite(used) || used < 0 || used > 100) throw Error('No quota');
  const toMillis = value => {
    const seconds = typeof value === 'string' && /^\d+$/.test(value.trim()) ? Number(value) : value;
    const ms = typeof seconds === 'number' ? seconds * 1000 : NaN;
    return Number.isSafeInteger(ms) && ms > 0 ? ms : undefined;
  };
  const absolute = toMillis(selected.reset_at ?? selected.resetAt);
  const offset = toMillis(selected.reset_after_seconds ?? selected.resetAfterSeconds);
  const relative = receivedAt + offset;
  return {
    percent: Math.round(100 - used),
    // An expired absolute timestamp stays expired even if a relative value is present.
    resetAtMs: absolute ?? (Number.isSafeInteger(relative) ? relative : undefined)
  };
}

module.exports = { History, codexWindow, parseResetTime, kimiResetTime };
