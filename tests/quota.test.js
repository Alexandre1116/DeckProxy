const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { createRequire } = require('node:module');
const { join } = require('node:path');
const { test } = require('node:test');
const { runInNewContext } = require('node:vm');

// Synthetic fixture following the Management Center's retrieveUserQuotaSummary contract.
const account = { auth_index: 'test-antigravity', provider: 'antigravity', project_id: 'test-project' };
const summary = {groups: [
  {displayName: 'Claude and GPT models', buckets: [
    {bucketId: 'claude-weekly', window: 'weekly', remainingFraction: 0.6},
    {bucketId: 'claude-five-hour', window: '5h', remainingFraction: 0.8}
  ]},
  {displayName: 'Gemini Models', buckets: [
    {bucket_id: 'gemini-weekly', window: 'weekly', remaining_fraction: '0.4'},
    {bucket_id: 'gemini-five-hour', window: '5h', remaining_fraction: 0}
  ]}
]};
const dailyURL = 'https://daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary';
const pluginPath = join(__dirname, '../pt.cli-proxy.monitor.sdPlugin/plugin.js');

const startTime = Date.parse('2026-07-01T12:00:00Z');
const minute = 60_000;
const hour = 60 * minute;
const day = 24 * hour;

function startPlugin(apiCall, files = [account]) {
  const requests = [], events = [];
  const timers = new Map();
  let now = startTime;
  let socket;
  runInNewContext(readFileSync(pluginPath, 'utf8'), {
    require: createRequire(pluginPath),
    process: {argv: ['node', 'plugin.js', '-port', '1', '-pluginUUID', 'test']},
    WebSocket: class {
      constructor() { socket = this; }
      send(data) { events.push(JSON.parse(data)); }
    },
    Date: class extends Date { static now() { return now; } },
    setInterval(callback, delay) { timers.set(delay, callback); },
    URL, AbortSignal, Buffer,
    async fetch(url, options) {
      const route = new URL(url).pathname.replace('/v0/management/', '');
      const body = options.body ? JSON.parse(options.body) : undefined;
      requests.push({route, body});
      if (route === 'auth-files') return Response.json({files});
      if (route === 'api-call') return Response.json(await apiCall(body));
      return Response.json({}, {status: 501});
    }
  });
  const emit = (event, settings, suffix) => socket.onmessage({data: JSON.stringify({
    event, context: 'key', action: suffix && 'pt.cli-proxy.monitor.' + suffix, payload: {settings}
  })});
  emit('didReceiveGlobalSettings', {server: 'http://localhost:8317', key: 'synthetic-key'});
  return {emit, events, requests, poll: () => timers.get(15_000)(), advance(ms) {
    now += ms;
    for (const [delay, callback] of timers) if (delay < 15_000) callback();
  }};
}

const tick = () => new Promise(resolve => setImmediate(resolve));
const summaryResponse = value => ({status_code: 200, body: JSON.stringify(value)});
function assertQuotaImage(events, patterns) {
  const image = events.findLast(event => event.event === 'setImage')?.payload?.image;
  const svg = image && Buffer.from(image.split(',')[1], 'base64').toString();
  assert.ok(svg, `No quota image; last title: ${events.findLast(event => event.event === 'setTitle')?.payload.title}`);
  for (const pattern of patterns) assert.match(svg, pattern);
  assert.equal(events.findLast(event => event.event === 'setTitle')?.payload.title, '');
  return svg;
}

test('Usage remaining renders the selected Antigravity account instead of a blank tile', async () => {
  const {emit, events, requests} = startPlugin(() => summaryResponse(summary));
  emit('willAppear', {auth: account.auth_index}, 'weeklyremaining');
  await tick();
  assertQuotaImage(events, [/\b0%<\/text>/, />40%<\/text>/, />5H<\/text>/, />WK<\/text>/]);
  assert.deepEqual(requests.map(({route}) => route), ['auth-files', 'api-call']);
  assert.deepEqual(requests[1].body, {
    auth_index: account.auth_index, method: 'POST', url: dailyURL,
    header: {Authorization:'Bearer $TOKEN$', 'Content-Type':'application/json', 'User-Agent':'antigravity/hub/2.23.0 darwin/arm64'},
    data: JSON.stringify({project: 'test-project'})
  });
});

test('Antigravity counts down to the reset of the bucket that supplied each percentage', async () => {
  const payload = structuredClone(summary);
  const [claude, gemini] = payload.groups.map(group => group.buckets);
  // The earlier, less restrictive pool does not supply the reset for either row.
  claude[0].resetTime = new Date(startTime + day).toISOString();
  claude[1].resetTime = new Date(startTime + hour).toISOString();
  gemini[0].reset_time = new Date(startTime + 2 * day + 4 * hour + 32 * minute).toISOString();
  gemini[1].resetTime = '2026-07-01T17:32:00.000123456+01:00';
  const {emit, events, requests, advance} = startPlugin(() => summaryResponse(payload));
  emit('willAppear', {auth: account.auth_index}, 'weeklyremaining');
  await tick();
  assertQuotaImage(events, [/>0%<\/text>/, />40%<\/text>/, />4h 32m<\/text>/, />2d 04h 32m<\/text>/]);
  const images = () => events.filter(event => event.event === 'setImage').length;
  const count = images();
  advance(750);
  assert.equal(images(), count);
  advance(minute - 750);
  assertQuotaImage(events, [/>4h 31m<\/text>/, />2d 04h 31m<\/text>/]);
  assert.equal(requests.length, 2);
  emit('willDisappear', {});
  advance(minute);
  assert.equal(images(), count + 1);
});

test('Antigravity keeps window labels for the limiting buckets with missing or elapsed resets', async () => {
  const payload = structuredClone(summary);
  payload.groups[0].buckets[0].resetTime = new Date(startTime + 2 * day).toISOString();
  payload.groups[1].buckets[0].reset_time = 'not a timestamp';
  payload.groups[1].buckets[1].resetTime = new Date(startTime + minute).toISOString();
  const {emit, events, advance} = startPlugin(() => summaryResponse(payload));
  emit('willAppear', {auth: account.auth_index}, 'weeklyremaining');
  await tick();
  assertQuotaImage(events, [/>1m<\/text>/, />WK<\/text>/]);
  advance(minute);
  assertQuotaImage(events, [/>5H<\/text>/, />WK<\/text>/, />0%<\/text>/, />40%<\/text>/]);
});

test('Antigravity does not normalize an invalid calendar date into a future reset', async () => {
  const payload = structuredClone(summary);
  payload.groups[1].buckets[0].reset_time = '2027-02-29T00:00:00Z';
  const {emit, events} = startPlugin(() => summaryResponse(payload));
  emit('willAppear', {auth: account.auth_index}, 'weeklyremaining');
  await tick();
  assertQuotaImage(events, [/>WK<\/text>/, />40%<\/text>/]);
});

const codexAccount = {auth_index: 'test-codex', provider: 'codex'};

for (const action of ['weeklyremaining', 'codex']) {
  test(`Codex ${action} renders absolute and relative resets without extra requests`, async () => {
    const body = {rateLimit: {
      primaryWindow: {limitWindowSeconds: '604800', usedPercent: 0,
        resetAt: String((startTime + day) / 1000), resetAfterSeconds: 30},
      secondary_window: {limit_window_seconds: 18000, used_percent: 67, reset_after_seconds: 3600}
    }};
    const {emit, events, requests, advance} = startPlugin(() => summaryResponse(body), [codexAccount]);
    emit('willAppear', {auth: codexAccount.auth_index}, action);
    await tick();
    assertQuotaImage(events, [/>33%<\/text>/, />100%<\/text>/, />1h 00m<\/text>/, />1d 00h 00m<\/text>/]);
    advance(minute);
    assertQuotaImage(events, [/>59m<\/text>/, />23h 59m<\/text>/]);
    advance(hour - minute - 1);
    assertQuotaImage(events, [/>1m<\/text>/]);
    advance(1);
    assertQuotaImage(events, [/>5H<\/text>/, />33%<\/text>/]);
    assert.equal(requests.filter(({route}) => route === 'api-call').length, 1);
  });
}

test('Codex does not revive an expired absolute reset or guess from a window duration', async () => {
  const body = {rate_limit: {
    primary_window: {limit_window_seconds: 18000, used_percent: 5,
      reset_at: startTime / 1000 - 1, reset_after_seconds: 3600},
    secondary_window: {limit_window_seconds: 604800, used_percent: 8, reset_at: true, reset_after_seconds: -1}
  }};
  const {emit, events} = startPlugin(() => summaryResponse(body), [codexAccount]);
  emit('willAppear', {auth: codexAccount.auth_index}, 'codex');
  await tick();
  const svg = assertQuotaImage(events, [/>95%<\/text>/, />92%<\/text>/, />5H<\/text>/, />WK<\/text>/]);
  assert.doesNotMatch(svg, /\d[dhm]<\/text>/);
});

test('changing a saved Codex key to an Antigravity account replaces its Codex display', async () => {
  const codex = {auth_index: 'test-codex', provider: 'codex'};
  const {emit, events, requests} = startPlugin(({url}) => url === dailyURL
    ? summaryResponse(summary)
    : summaryResponse({rate_limit: {primary_window: {used_percent: 5}}}),
  [codex, {...account, provider: undefined, type: ' Antigravity '}]);
  emit('willAppear', {auth: codex.auth_index}, 'codex');
  await tick();
  assertQuotaImage(events, [/>95%<\/text>/]);
  emit('didReceiveSettings', {auth: account.auth_index});
  await tick();
  assertQuotaImage(events, [/>0%<\/text>/, />40%<\/text>/]);
  assert.deepEqual(requests.filter(({route}) => route === 'api-call').map(({body}) => body.auth_index),
    [codex.auth_index, account.auth_index]);
});

test('switching back to a single-window Codex key clears the Antigravity image', async () => {
  const codex = {auth_index: 'test-codex', provider: 'codex'};
  const {emit, events} = startPlugin(({url}) => url === dailyURL
    ? summaryResponse(summary)
    : summaryResponse({rate_limit: {primary_window: {used_percent: 5}}}), [codex, account]);
  emit('willAppear', {auth: account.auth_index}, 'codex5');
  await tick();
  assertQuotaImage(events, [/>40%<\/text>/]);
  emit('didReceiveSettings', {auth: codex.auth_index});
  await tick();
  assert.deepEqual(events.findLast(event => event.event === 'setImage').payload, {});
  assert.equal(events.findLast(event => event.event === 'setTitle').payload.title, 'Codex 5h\n95%');
});

test('Antigravity merges quota buckets from the fallback hosts without replacing earlier values', async () => {
  const {emit, events, requests} = startPlugin(({url}) => {
    if (url === dailyURL) return summaryResponse({groups: [{displayName: 'Claude and GPT models', buckets: [
      {bucketId: 'claude-weekly', displayName: 'Weekly Limit Remaining', remainingFraction: 0.6},
      {bucketId: 'claude-invalid', window: 'daily', remainingFraction: ' '}
    ]}]});
    if (url.includes('.sandbox.')) return {status_code: 404, body: '{}'};
    return {statusCode: 200, body: {groups: [
      {displayName: 'Claude and GPT models', buckets: [{bucketId: 'claude-weekly', window: 'weekly', remainingFraction: 0.1}]},
      {displayName: 'Gemini Models', buckets: [{bucket_id: 'gemini-daily', window: 'daily', remaining_fraction: 0.75}]}
    ]}};
  });
  emit('willAppear', {auth: account.auth_index}, 'weeklyremaining');
  await tick();
  assertQuotaImage(events, [/>75%<\/text>/, />DAY<\/text>/, />60%<\/text>/, />WK<\/text>/]);
  assert.equal(requests.filter(({route}) => route === 'api-call').length, 3);
});

test('missing Antigravity project metadata does not query another account or download its OAuth file', async () => {
  const {emit, events, requests} = startPlugin(() => summaryResponse(summary), [{...account, project_id: undefined}]);
  emit('willAppear', {auth: account.auth_index}, 'codex');
  await tick();
  assert.deepEqual(requests.map(({route}) => route), ['auth-files']);
  assert.equal(events.findLast(event => event.event === 'setTitle').payload.title, 'Antigravity\nMissing project');
});

test('a rate-limited manual refresh keeps the last Antigravity countdown marked stale', async () => {
  let throttled = false;
  const payload = structuredClone(summary);
  payload.groups[1].buckets[0].reset_time = new Date(startTime + 2 * minute).toISOString();
  const {emit, events, requests, advance, poll} = startPlugin(() =>
    throttled ? {status_code: 429, body: '{}'} : summaryResponse(payload));
  emit('willAppear', {auth: account.auth_index}, 'weeklyremaining');
  await tick();
  throttled = true;
  emit('keyDown', {});
  await tick();
  assertQuotaImage(events, [/>40%<\/text>/, />2m<\/text>/, />STALE<\/text>/]);
  assert.equal(events.at(-1).event, 'showAlert');
  advance(minute);
  await poll();
  assertQuotaImage(events, [/>40%<\/text>/, />1m<\/text>/, />STALE<\/text>/]);
  assert.equal(requests.filter(({route}) => route === 'api-call').length, 2);
});

test('the legacy property inspector saves the Antigravity account by auth index', () => {
  const html = readFileSync(join(__dirname, '../pt.cli-proxy.monitor.sdPlugin/settings.html'), 'utf8');
  const nodes = Object.fromEntries([...html.matchAll(/\bid="([^"]+)"/g)].map(([, id]) => [id, {
    id, value: '', validity: {valid: true}, listeners: {}, options: [],
    addEventListener(event, handler) { this.listeners[event] = handler; },
    add(option) { this.options.push(option); },
    replaceChildren(option) { this.options = [option]; }
  }]));
  const window = {addEventListener() {}};
  const sent = [];
  let socket;
  runInNewContext(html.match(/<script>([\s\S]+)<\/script>/)[1], {
    window, document: {getElementById: id => nodes[id]},
    Option: class { constructor(text, value) { Object.assign(this, {text, value}); } },
    WebSocket: class {
      static OPEN = 1;
      readyState = 1;
      constructor() { socket = this; }
      send(data) { sent.push(JSON.parse(data)); }
    },
    setTimeout() {}, clearTimeout() {}
  });
  const action = 'pt.cli-proxy.monitor.codex';
  window.connectElgatoStreamDeckSocket(1, 'key', 'register', '', JSON.stringify({action, payload: {settings: {}}}));
  const receive = (event, payload) => socket.onmessage({data: JSON.stringify({event, payload})});
  receive('didReceiveGlobalSettings', {settings: {key: 'synthetic-key'}});
  const req = sent.find(msg => msg.payload?.type === 'credentials');
  receive('sendToPropertyInspector', {type: 'credentials', requestId: req.payload.requestId, files: [
    {index: account.auth_index, name: 'Test subscription', provider: 'antigravity'}
  ]});
  assert.match(nodes.auth.options[1].text, /Test subscription \(antigravity\)/);
  nodes.auth.value = account.auth_index;
  nodes.auth.onchange?.();
  nodes.form.listeners.change({target: nodes.auth});
  nodes.form.listeners.focusout();
  assert.equal(sent.at(-1).event, 'setSettings');
  assert.equal(sent.at(-1).payload.auth, account.auth_index);
  assert.equal(nodes.appearance.hidden, false);
  assert.equal(nodes.antigravityHint?.hidden, false);
});
