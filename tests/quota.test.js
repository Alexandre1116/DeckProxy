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

function startPlugin(apiCall, files = [account]) {
  const requests = [], events = [];
  let socket;
  runInNewContext(readFileSync(pluginPath, 'utf8'), {
    require: createRequire(pluginPath),
    process: {argv: ['node', 'plugin.js', '-port', '1', '-pluginUUID', 'test']},
    WebSocket: class {
      constructor() { socket = this; }
      send(data) { events.push(JSON.parse(data)); }
    },
    setInterval() {}, URL, AbortSignal, Buffer,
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
  return {emit, events, requests};
}

const tick = () => new Promise(resolve => setImmediate(resolve));
const summaryResponse = value => ({status_code: 200, body: JSON.stringify(value)});
function assertQuotaImage(events, patterns) {
  const image = events.findLast(event => event.event === 'setImage')?.payload?.image;
  const svg = image && Buffer.from(image.split(',')[1], 'base64').toString();
  assert.ok(svg, `No quota image; last title: ${events.findLast(event => event.event === 'setTitle')?.payload.title}`);
  for (const pattern of patterns) assert.match(svg, pattern);
  assert.equal(events.findLast(event => event.event === 'setTitle')?.payload.title, '');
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

test('a rate-limited manual refresh keeps the last Antigravity image marked stale', async () => {
  let throttled = false;
  const {emit, events, requests} = startPlugin(() => throttled ? {status_code: 429, body: '{}'} : summaryResponse(summary));
  emit('willAppear', {auth: account.auth_index}, 'weeklyremaining');
  await tick();
  throttled = true;
  emit('keyDown', {});
  await tick();
  assertQuotaImage(events, [/>40%<\/text>/, />STALE<\/text>/]);
  assert.equal(events.at(-1).event, 'showAlert');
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
