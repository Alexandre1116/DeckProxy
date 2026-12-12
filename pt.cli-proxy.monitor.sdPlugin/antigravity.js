// CLIProxyAPI Management Center's retrieveUserQuotaSummary request and response contract:
// https://github.com/router-for-me/Cli-Proxy-API-Management-Center/blob/34951f816c2f55b736616b24c2e8e5e14c7af3d4/src/features/quota/providers/antigravity/data.ts
const hosts = [
  'daily-cloudcode-pa.googleapis.com',
  'daily-cloudcode-pa.sandbox.googleapis.com',
  'cloudcode-pa.googleapis.com'
];
const header = {
  Authorization: 'Bearer $TOKEN$',
  'Content-Type': 'application/json',
  'User-Agent': 'antigravity/hub/2.23.0 darwin/arm64'
};
const periods = [
  ['5H', /^(5h|(5|five)[ _-]hour)( limit)?$/],
  ['DAY', /^(day|daily)( limit)?$/],
  ['WK', /^(week|weekly)( limit)?$/],
  ['MO', /^(month|monthly)( limit)?$/]
];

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

function parseBuckets(payload) {
  const buckets = new Map();
  for (const [groupIndex, group] of (Array.isArray(payload?.groups) ? payload.groups : []).entries()) {
    if (!Array.isArray(group?.buckets)) continue;
    const groupName = String(group.displayName ?? group.display_name ?? '').trim().toLowerCase();
    for (const bucket of group.buckets) {
      const raw = bucket?.remainingFraction ?? bucket?.remaining_fraction;
      if (typeof raw !== 'number' && !(typeof raw === 'string' && raw.trim())) continue;
      const fraction = Number(raw);
      if (!Number.isFinite(fraction) || fraction < 0 || fraction > 1) continue;
      const text = String(bucket.displayName ?? bucket.display_name ?? '').trim().toLowerCase()
        .replace(/\s*(?:-|:)?\s*remaining$/, '').trim();
      const window = String(bucket.window ?? '').trim().toLowerCase();
      const label = (periods.find(([, pattern]) => pattern.test(text)) ??
        periods.find(([, pattern]) => pattern.test(window)))?.[0];
      if (!label) continue;
      const id = String(bucket.bucketId ?? bucket.bucket_id ?? '').trim().toLowerCase();
      const resetAtMs = parseResetTime(bucket.resetTime ?? bucket.reset_time);
      buckets.set(JSON.stringify([groupName || groupIndex, id || label]), {
        label, fraction, resetAtMs, gemini: id.startsWith('gemini-') || groupName === 'gemini models'
      });
    }
  }
  return buckets;
}

async function fetchAntigravityQuota(file, apiCall) {
  const project = [file.project_id, file.projectId, file.metadata?.project_id, file.metadata?.projectId,
    file.attributes?.project_id, file.attributes?.projectId]
    .find(value => typeof value === 'string' && value.trim())?.trim();
  if (!project) throw Error('Missing project');
  const buckets = new Map();
  let error = Error('No quota');
  for (const host of hosts) {
    try {
      const response = await apiCall({
        method: 'POST', url: `https://${host}/v1internal:retrieveUserQuotaSummary`,
        header, data: JSON.stringify({project})
      });
      const status = Number(response.status_code ?? response.statusCode);
      if (!Number.isFinite(status) || status < 200 || status >= 300) {
        throw Error(status ? 'Account ' + status : 'Invalid API data');
      }
      let body = response.body;
      try { if (typeof body === 'string') body = JSON.parse(body); }
      catch { throw Error('Invalid API data'); }
      const parsed = parseBuckets(body);
      for (const [id, bucket] of parsed) if (!buckets.has(id)) buckets.set(id, bucket);
      // The daily hosts can return only the Claude/GPT pool; the next host may add Gemini.
      if ([...parsed.values()].some(bucket => bucket.gemini)) break;
    } catch (err) {
      error = err;
      if (/429/.test(err.message)) break;
    }
  }
  if (!buckets.size) throw error;
  // The key has two rows. Keep the short and weekly windows when both exist,
  // taking the most restrictive quota across pools for each reported window.
  const windows = [];
  const values = [...buckets.values()];
  const short = values.some(bucket => bucket.label === '5H') ? '5H' : 'DAY';
  const other = short === '5H' ? 'DAY' : '5H';
  for (const label of [short, 'WK', other, 'MO']) {
    let limiting;
    for (const bucket of values) {
      if (bucket.label === label && (!limiting || bucket.fraction < limiting.fraction)) limiting = bucket;
    }
    if (limiting) windows.push({label, percent: Math.round(limiting.fraction * 100), resetAtMs: limiting.resetAtMs});
  }
  return windows.slice(0, 2);
}

module.exports = { fetchAntigravityQuota };
