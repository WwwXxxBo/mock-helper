import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { chromium } from 'playwright';

const extension = fileURLToPath(new URL('../dist', import.meta.url));

test('两类 CDP 请求事件倒序到达时，仍校验来源后才返回 Mock', { timeout: 5_000 }, async (t) => {
  const origin = 'http://localhost:8417';
  const url = `${origin}/api/items?page=2`;
  const rule = { id: 'items', origin, method: 'GET', path: '/api/items', enabled: true, status: 200, delayMs: 0, body: '{"code":0}' };
  const listeners = {};
  const commands = [];
  const missingReleased = Promise.withResolvers();
  const noop = () => {};
  t.after(() => { delete globalThis.chrome; });
  globalThis.chrome = {
    storage: { local: { get: async () => ({ rules: [rule] }) }, session: { remove: async () => {} } },
    debugger: {
      attach: async () => {},
      onDetach: { addListener: noop },
      onEvent: { addListener: (fn) => { listeners.event = fn; } },
      sendCommand: async (_target, method, params) => {
        commands.push({ method, requestId: params?.requestId });
        if (method === 'Fetch.continueRequest' && params.requestId === 'fetch-missing') missingReleased.resolve();
        if (method === 'Fetch.fulfillRequest' && params.requestId === 'fetch-response-failed') throw new Error('Response rejected');
        if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'main', url: origin } } };
      },
    },
    runtime: {
      sendMessage: async () => {},
      onMessage: { addListener: (fn) => { listeners.message = fn; } },
    },
    webNavigation: { getFrame: async () => ({ url: origin }), onCommitted: { addListener: noop } },
    tabs: { onRemoved: { addListener: noop } },
  };
  await import('../src/background.ts');

  const session = (type) => new Promise((resolve) => listeners.message({ type, tabId: 1, origin }, {}, resolve));
  const emit = (method, params) => listeners.event({ tabId: 1 }, method, params);
  const request = { url, method: 'GET' };
  const pause = (id) => emit('Fetch.requestPaused', { requestId: `fetch-${id}`, networkId: id, frameId: 'main', request });
  const observe = (id, loaderId, type = 'XHR') => emit('Network.requestWillBeSent', {
    requestId: id, frameId: 'main', documentURL: origin, loaderId, type, request,
  });

  assert.equal((await session('session:start')).status.phase, 'on');
  pause('xhr');
  observe('xhr', 'document');
  const afterXhr = await session('session:get');
  assert.equal(afterXhr.status.hits.items?.count, 1);
  pause('event-source');
  observe('event-source', 'document', 'EventSource');
  pause('worker');
  observe('worker', '');
  assert.deepEqual(commands.filter(({ requestId }) => requestId), [
    { method: 'Fetch.fulfillRequest', requestId: 'fetch-xhr' },
    { method: 'Fetch.continueRequest', requestId: 'fetch-event-source' },
    { method: 'Fetch.continueRequest', requestId: 'fetch-worker' },
  ]);
  const { status } = await session('session:get');
  assert.equal(status.hits.items.count, 1);
  assert.equal(status.diagnostics.items.result, 'unsupported-source');

  pause('missing');
  await missingReleased.promise;
  assert.equal((await session('session:get')).status.diagnostics.items.result, 'uncorrelated');
  observe('missing', 'document');
  assert.equal((await session('session:get')).status.diagnostics.items.result, 'uncorrelated');

  observe('response-failed', 'document');
  pause('response-failed');
  const failed = await session('session:get');
  assert.equal(failed.status.diagnostics.items.result, 'response-failed');
  assert.equal(failed.status.hits.items.count, 1);
  assert.deepEqual(commands.at(-1), { method: 'Fetch.continueRequest', requestId: 'fetch-response-failed' });
});

async function startSite(t) {
  let requests = 0;
  const server = createServer((req, res) => {
    if (req.url === '/no-navigation') {
      res.writeHead(204).end();
      return;
    }
    if (req.headers.accept === 'text/event-stream') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.end('data: real event\n\n');
      return;
    }
    if (req.url.startsWith('/api/')) {
      requests++;
      // Simulate an endpoint not yet available through the development proxy.
      res.writeHead(404, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ source: 'proxy', method: req.method }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end(`<!doctype html><title>Development frontend</title><script>
      if (location.search === '?auto-fetch') {
        window.bootResponse = fetch('/api/items').then(async (result) => ({ status: result.status, body: await result.json() }));
      }
    </script>`);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return { origin: `http://127.0.0.1:${server.address().port}`, requests: () => requests };
}

const fetchJson = (page, path, method = 'GET') => page.evaluate(async ({ path, method }) => {
  const result = await fetch(path, { method, headers: { Accept: 'application/json', 'Content-Type': 'application/json' } });
  return { status: result.status, body: await result.json() };
}, { path, method });

const xhr = (page, path) => page.evaluate((url) => new Promise((resolve, reject) => {
  const request = new XMLHttpRequest();
  request.open('GET', url);
  request.responseType = 'json';
  request.onload = () => resolve({ status: request.status, body: request.response });
  request.onerror = reject;
  request.send();
}), path);

test('Chrome 扩展：创建与更新规则、标签页隔离、刷新、关闭及跨站导航', { timeout: 45_000 }, async (t) => {
  const context = await chromium.launchPersistentContext('', {
    channel: 'chromium',
    args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`],
  });
  t.after(() => context.close());
  const site = await startSite(t);
  const otherSite = await startSite(t);
  const worker = context.serviceWorkers()[0] ?? await context.waitForEvent('serviceworker');
  const extensionUrl = (path) => new URL(path, worker.url()).href;
  const [app] = context.pages();
  await app.goto(site.origin);
  const sameSite = await context.newPage();
  await sameSite.goto(site.origin);
  const options = await context.newPage();
  await options.goto(extensionUrl('/options.html'));

  await app.bringToFront();
  const tabId = await options.evaluate(async () => (await chrome.tabs.query({ active: true, currentWindow: true }))[0].id);

  // A Playwright page shows the real popup DOM but is itself a tab, so supply the
  // inspected tab metadata that Chrome normally grants to the toolbar popup.
  const popup = await context.newPage();
  await popup.addInitScript(({ id, url }) => {
    const query = chrome.tabs.query.bind(chrome.tabs);
    chrome.tabs.query = (info) => info.active && info.currentWindow ? Promise.resolve([{ id, url }]) : query(info);
  }, { id: tabId, url: site.origin });
  await popup.goto(extensionUrl('/popup.html'));
  const session = (type) => options.evaluate((data) => chrome.runtime.sendMessage(data), { type, tabId, origin: site.origin });
  const toggle = popup.locator('#session-toggle');
  const status = popup.locator('#status');
  const realResponse = { status: 404, body: { source: 'proxy', method: 'GET' } };
  const mockResponse = { status: 503, body: { message: '模拟响应' } };

  await popup.getByRole('button', { name: '新建' }).click();
  await popup.getByLabel('接口路径').fill('/api/items');
  await popup.getByLabel('HTTP 状态码').fill('503');
  await popup.getByLabel('响应 JSON').fill(JSON.stringify(mockResponse.body));
  await popup.getByRole('button', { name: '保存规则' }).click();
  await popup.getByText('/api/items', { exact: true }).waitFor();
  assert.deepEqual(await fetchJson(app, '/api/items'), realResponse);

  await toggle.click();
  await status.getByText('运行中', { exact: true }).waitFor();
  await popup.getByText('尚未观察到与规则匹配的请求').waitFor();
  const requestsBefore = site.requests();
  assert.deepEqual(await fetchJson(app, '/api/items?page=2'), mockResponse);
  assert.deepEqual(await xhr(app, '/api/items'), mockResponse);
  assert.equal(site.requests(), requestsBefore);
  await popup.getByText(/命中 2 次/).waitFor();
  await popup.getByText(/已返回 Mock ·/).waitFor();
  assert.deepEqual(await fetchJson(app, '/api/items', 'POST'), { status: 404, body: { source: 'proxy', method: 'POST' } });
  assert.deepEqual(await fetchJson(app, '/api/other'), realResponse);
  assert.deepEqual(await fetchJson(sameSite, '/api/items'), realResponse);
  await app.evaluate(() => new Promise((resolve) => {
    const iframe = document.createElement('iframe');
    iframe.src = '/frame';
    iframe.onload = resolve;
    document.body.append(iframe);
  }));
  assert.deepEqual(await fetchJson(app.frames()[1], '/api/items'), realResponse);
  await popup.getByText(/未通过请求来源校验，已放行/).waitFor();
  assert.deepEqual(await app.evaluate(() => new Promise((resolve, reject) => {
    const source = URL.createObjectURL(new Blob([
      `fetch(new URL('/api/items', self.location.origin)).then(async (result) => {
        postMessage({ status: result.status, body: await result.json() });
      });`,
    ], { type: 'text/javascript' }));
    const worker = new Worker(source);
    worker.onmessage = ({ data }) => { worker.terminate(); URL.revokeObjectURL(source); resolve(data); };
    worker.onerror = reject;
  })), realResponse);

  await popup.close();
  await app.goto(`${site.origin}/?auto-fetch`);
  assert.deepEqual(await app.evaluate(() => window.bootResponse), mockResponse);
  await app.reload();
  assert.deepEqual(await app.evaluate(() => window.bootResponse), mockResponse);
  const beforeEdit = await session('session:get');
  assert.equal(beforeEdit.status.phase, 'on');
  assert.equal(Object.values(beforeEdit.status.hits)[0].count, 4);
  const diagnostic = Object.values(beforeEdit.status.diagnostics)[0];
  assert.equal(diagnostic.result, 'fulfilled');
  assert.deepEqual(Object.keys(diagnostic).sort(), ['at', 'result']);

  await options.getByRole('button', { name: '编辑' }).click();
  await options.getByLabel('HTTP 状态码').fill('499');
  await options.getByLabel('延迟（毫秒）').fill('350');
  await options.getByRole('button', { name: '保存规则' }).click();
  await options.getByText('350 ms').waitFor();
  const start = performance.now();
  const delayedResponse = { ...mockResponse, status: 499 };
  assert.deepEqual(await fetchJson(app, '/api/items'), delayedResponse);
  assert.ok(performance.now() - start >= 300);

  assert.equal(await app.evaluate(() => new Promise((resolve, reject) => {
    const events = new EventSource('/api/items');
    events.onmessage = ({ data }) => { events.close(); resolve(data); };
    events.onerror = () => { events.close(); reject(new Error('EventSource did not reach the frontend server')); };
  })), 'real event');

  await app.goto(`${otherSite.origin}/no-navigation`).catch((error) => {
    if (!String(error).includes('net::ERR_ABORTED')) throw error;
  });
  assert.equal(app.url(), `${site.origin}/?auto-fetch`);
  assert.deepEqual(await fetchJson(app, '/api/items'), delayedResponse);
  await options.getByRole('checkbox', { name: /启用规则/ }).uncheck();
  assert.deepEqual(await fetchJson(app, '/api/items'), realResponse);
  await options.getByRole('checkbox', { name: /启用规则/ }).check();

  await options.getByRole('button', { name: '编辑' }).click();
  await options.getByLabel('延迟（毫秒）').fill('10000');
  await options.getByRole('button', { name: '保存规则' }).click();
  await options.getByText('10000 ms').waitFor();
  const requested = app.waitForRequest((request) => request.url().endsWith('/api/items?pending'));
  const pending = fetchJson(app, '/api/items?pending');
  await requested;
  assert.equal((await session('session:stop')).status.phase, 'off');
  assert.deepEqual(await pending, realResponse);
  assert.deepEqual(await fetchJson(app, '/api/items'), realResponse);
  assert.equal((await session('session:start')).status.phase, 'on');
  await app.goto(otherSite.origin);
  await app.goto(site.origin);
  assert.equal((await session('session:get')).status.phase, 'off');
  assert.deepEqual(await fetchJson(app, '/api/items'), realResponse);

  assert.equal((await session('session:start')).status.phase, 'on');
  await app.close();
  assert.equal((await session('session:get')).status.phase, 'off');
  options.once('dialog', (dialog) => dialog.accept());
  await options.getByRole('button', { name: '删除' }).click();
  await options.getByText('暂无规则').waitFor();
});
