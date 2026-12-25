import type { Reply, Request, RuleResult, SessionStatus, SessionUpdate } from './messages.ts';
import { encodeBody, findRules, getOrigin, hasResponseBody, matchRule, readRules, RULES_KEY, saveRule, type Rule } from './rules.ts';

interface Session {
  tabId: number;
  origin: string;
  phase: Exclude<SessionStatus['phase'], 'off'>;
  frameId?: string;
  attached: boolean;
  ready: Promise<void>;
  pending: Map<string, ReturnType<typeof setTimeout>>;
  readingPayload: Set<string>;
  requestSources: Map<string, RequestSource>;
  expiredNetworkIds: Set<string>;
  awaitingNetwork: Map<string, { paused: PausedRequest; timer: ReturnType<typeof setTimeout> }>;
  hits: SessionStatus['hits'];
  diagnostics: SessionStatus['diagnostics'];
}

interface RequestData {
  url: string;
  method: string;
  hasPostData?: boolean;
  postData?: string;
}

interface RequestSource {
  request: RequestData;
  verified: boolean;
}

interface PausedRequest extends Record<string, unknown> {
  requestId: string;
  frameId: string;
  networkId?: string;
  request: RequestData;
}

interface PageRequest extends Record<string, unknown> {
  requestId: string;
  frameId?: string;
  documentURL: string;
  loaderId: string;
  type?: string;
  request: RequestData;
}

// Fetch and Network notifications can arrive in either order. Do not hold a request indefinitely.
const NETWORK_EVENT_TIMEOUT_MS = 200;
const sessions = new Map<number, Session>();
let rules: Rule[] = [];
const loadedRules = readRules().then((stored) => { rules = stored; });
let ruleWrites = Promise.resolve();

const noticeKey = (tabId: number) => `notice:${tabId}`;
const offStatus = (notice?: string): SessionStatus => ({ phase: 'off', hits: {}, diagnostics: {}, notice });

function currentStatus({ phase, hits, diagnostics }: Session): SessionStatus {
  return { phase, hits, diagnostics };
}

function publish(session: Session, status: SessionStatus = currentStatus(session)): void {
  const update: SessionUpdate = {
    type: 'session:updated', tabId: session.tabId, origin: session.origin, status,
  };
  void chrome.runtime.sendMessage(update).catch(() => { /* Popup may be closed. */ });
}

function recordResult(session: Session, rule: Rule, result: RuleResult): void {
  if (session.phase !== 'on' || sessions.get(session.tabId) !== session) return;
  const at = Date.now();
  session.diagnostics[rule.id] = { result, at };
  if (result === 'fulfilled') {
    session.hits[rule.id] = { count: (session.hits[rule.id]?.count ?? 0) + 1, lastAt: at };
  }
  publish(session);
}

function changeRules(update: (current: Rule[]) => Rule[]): Promise<void> {
  const write = ruleWrites.then(async () => {
    await loadedRules;
    const next = update(rules);
    await chrome.storage.local.set({ [RULES_KEY]: next });
    rules = next;
  });
  ruleWrites = write.catch(() => { /* A rejected edit must not block later edits. */ });
  return write;
}

function continueRequest(tabId: number, requestId: string): Promise<unknown> {
  return chrome.debugger.sendCommand({ tabId }, 'Fetch.continueRequest', { requestId });
}

async function connect(session: Session): Promise<void> {
  const { tabId, origin } = session;
  const target = { tabId };
  const frame = await chrome.webNavigation.getFrame({ tabId, frameId: 0 });
  if (getOrigin(frame?.url) !== origin) throw new Error('标签页已切换，请重新打开弹窗。');
  if (session.phase !== 'starting') return;

  await chrome.debugger.attach(target, '1.3');
  session.attached = true;
  if (session.phase !== 'starting' || sessions.get(tabId) !== session) return;

  const { frameTree } = await chrome.debugger.sendCommand(target, 'Page.getFrameTree') as {
    frameTree: { frame: { id: string; url: string } };
  };
  if (getOrigin(frameTree.frame.url) !== origin) throw new Error('标签页已切换，请重新打开弹窗。');
  session.frameId = frameTree.frame.id;
  if (session.phase !== 'starting' || sessions.get(tabId) !== session) return;

  const urlPattern = origin.replace(/[?*\\]/g, '\\$&') + '/*';
  await chrome.debugger.sendCommand(target, 'Network.enable');
  if (session.phase !== 'starting' || sessions.get(tabId) !== session) return;
  await chrome.debugger.sendCommand(target, 'Fetch.enable', {
    patterns: ['Fetch', 'XHR'].map((resourceType) => ({ urlPattern, resourceType, requestStage: 'Request' })),
  });
}

async function startSession(tabId: number, origin: string): Promise<SessionStatus> {
  await loadedRules;
  const existing = sessions.get(tabId);
  if (existing) {
    if (existing.origin === origin) return currentStatus(existing);
    throw new Error('上一站点的 Mock 正在停止，请稍后重试。');
  }
  if (!rules.some((rule) => rule.origin === origin && rule.enabled)) {
    throw new Error('请先创建并开启至少一条规则。');
  }

  const session: Session = {
    tabId, origin, phase: 'starting', attached: false, hits: {}, diagnostics: {},
    pending: new Map(), readingPayload: new Set(), requestSources: new Map(), awaitingNetwork: new Map(), expiredNetworkIds: new Set(),
    ready: Promise.resolve(),
  };
  sessions.set(tabId, session);
  session.ready = connect(session);
  try {
    await session.ready;
  } catch (error) {
    await stopSession(session);
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`无法启用 Mock。请确认未打开当前标签页的 DevTools。${detail ? `（${detail}）` : ''}`);
  }
  if (session.phase !== 'starting' || sessions.get(tabId) !== session) return getStatus(tabId, origin);

  session.phase = 'on';
  void chrome.storage.session.remove(noticeKey(tabId));
  publish(session);
  return currentStatus(session);
}

async function stopSession(session: Session): Promise<void> {
  const { tabId } = session;
  if (sessions.get(tabId) !== session || session.phase === 'stopping') return;
  session.phase = 'stopping';
  publish(session);

  await session.ready.catch(() => { /* A partially opened session still needs cleanup. */ });
  if (sessions.get(tabId) !== session) return;

  const pending = [...session.pending];
  for (const { paused, timer } of session.awaitingNetwork.values()) pending.push([paused.requestId, timer]);
  session.pending.clear();
  session.awaitingNetwork.clear();
  for (const [, timer] of pending) clearTimeout(timer);
  const pausedIds = [...session.readingPayload, ...pending.map(([requestId]) => requestId)];
  session.readingPayload.clear();
  if (session.attached) {
    await Promise.allSettled(pausedIds.map((requestId) => continueRequest(tabId, requestId)));
    await chrome.debugger.sendCommand({ tabId }, 'Fetch.disable').catch(() => { /* May already be detached. */ });
    await chrome.debugger.detach({ tabId }).catch(() => { /* May already be detached. */ });
  }
  if (sessions.get(tabId) !== session) return;
  sessions.delete(tabId);
  publish(session, offStatus());
}

async function getStatus(tabId: number, origin: string): Promise<SessionStatus> {
  const session = sessions.get(tabId);
  if (session?.origin === origin) return currentStatus(session);
  const key = noticeKey(tabId);
  const data = await chrome.storage.session.get(key);
  const last = data[key] as { origin: string; text: string } | undefined;
  return offStatus(last?.origin === origin ? last.text : undefined);
}

async function fulfill(session: Session, requestId: string, rule: Rule): Promise<void> {
  const { tabId } = session;
  if (sessions.get(tabId) !== session || session.phase !== 'on') {
    await continueRequest(tabId, requestId).catch(() => { /* Request may have been canceled. */ });
    return;
  }
  const body = hasResponseBody(rule.method, rule.status) ? encodeBody(rule.body) : '';
  try {
    await chrome.debugger.sendCommand({ tabId }, 'Fetch.fulfillRequest', {
      requestId,
      responseCode: rule.status,
      responsePhrase: 'Mock Response',
      responseHeaders: [
        ...(body ? [{ name: 'Content-Type', value: 'application/json; charset=utf-8' }] : []),
        { name: 'Cache-Control', value: 'no-store' },
      ],
      body,
    });
  } catch {
    recordResult(session, rule, 'response-failed');
    await continueRequest(tabId, requestId).catch(() => { /* Request may have been canceled. */ });
    return;
  }

  recordResult(session, rule, 'fulfilled');
}

function releaseRequest(tabId: number, requestId: string): void {
  void continueRequest(tabId, requestId).catch(() => { /* Request may have been canceled. */ });
}

async function applyRule(session: Session, paused: PausedRequest, source?: RequestSource): Promise<void> {
  const { requestId, networkId, request } = paused;
  let candidates = findRules(rules, session.origin, request.url, request.method);
  const sameRequest = source?.request.url === request.url && source.request.method === request.method;
  let postData = request.postData ?? (sameRequest ? source.request.postData : undefined);
  if (!sameRequest || !source.verified) {
    const rule = matchRule(candidates, postData);
    if (rule) recordResult(session, rule, sameRequest ? 'unsupported-source' : 'uncorrelated');
    releaseRequest(session.tabId, requestId);
    return;
  }

  if (networkId && postData === undefined && (request.hasPostData || source.request.hasPostData) && candidates.some((rule) => rule.payload)) {
    session.readingPayload.add(requestId);
    try {
      const result = await chrome.debugger.sendCommand({ tabId: session.tabId }, 'Network.getRequestPostData', { requestId: networkId }) as { postData: string };
      postData = result.postData;
    } catch {
      // If Chrome cannot supply the body, only the default rule can match.
    } finally {
      session.readingPayload.delete(requestId);
    }
    if (sessions.get(session.tabId) !== session || session.phase !== 'on') return;
    candidates = findRules(rules, session.origin, request.url, request.method);
  }
  const rule = matchRule(candidates, postData);
  if (!rule) {
    releaseRequest(session.tabId, requestId);
    return;
  }

  recordResult(session, rule, 'observed');
  if (!rule.delayMs) {
    void fulfill(session, requestId, rule);
    return;
  }
  const timer = setTimeout(() => {
    session.pending.delete(requestId);
    void fulfill(session, requestId, rule);
  }, rule.delayMs);
  session.pending.set(requestId, timer);
}

chrome.debugger.onEvent.addListener(({ tabId }, method, params) => {
  if (tabId === undefined) return;
  const session = sessions.get(tabId);
  if (session?.phase === 'on' && method === 'Network.requestWillBeSent') {
    const { requestId, frameId, documentURL, loaderId, type, request } = params as PageRequest;
    session.requestSources.delete(requestId);
    if (session.expiredNetworkIds.delete(requestId)) return;
    const candidates = findRules(rules, session.origin, request.url, request.method);
    // Fetch.requestPaused alone can classify EventSource as XHR or use a Worker owner's frame ID.
    const verified = Boolean(loaderId) && session.frameId === frameId && (type === 'Fetch' || type === 'XHR') &&
      getOrigin(documentURL) === session.origin;
    const source = { request, verified };
    const waiting = session.awaitingNetwork.get(requestId);
    if (waiting) {
      clearTimeout(waiting.timer);
      session.awaitingNetwork.delete(requestId);
      void applyRule(session, waiting.paused, source);
    } else if (candidates.length) {
      session.requestSources.set(requestId, source);
      if (request.postData !== undefined || !candidates.some((rule) => rule.payload)) {
        const rule = matchRule(candidates, request.postData);
        if (rule) recordResult(session, rule, verified ? 'observed' : 'unsupported-source');
      }
    }
    return;
  }
  if (method === 'Network.loadingFinished' || method === 'Network.loadingFailed') {
    if (session && typeof params?.requestId === 'string') {
      session.requestSources.delete(params.requestId);
      session.expiredNetworkIds.delete(params.requestId);
    }
    return;
  }
  if (method !== 'Fetch.requestPaused') return;
  const paused = params as PausedRequest;
  const { requestId, frameId, networkId, request } = paused;
  const source = session && networkId ? session.requestSources.get(networkId) : undefined;
  // Network IDs are reused on redirects; consume the source even when this hop is not mocked.
  if (networkId) session?.requestSources.delete(networkId);
  const candidates = session?.phase === 'on' ? findRules(rules, session.origin, request.url, request.method) : [];
  if (!session || !candidates.length) {
    releaseRequest(tabId, requestId);
    return;
  }
  if (session.frameId !== frameId) {
    const rule = matchRule(candidates, request.postData);
    if (rule) recordResult(session, rule, 'unsupported-source');
    releaseRequest(tabId, requestId);
    return;
  }
  if (!networkId || source) {
    void applyRule(session, paused, source);
    return;
  }
  const previous = session.awaitingNetwork.get(networkId);
  if (previous) {
    clearTimeout(previous.timer);
    void applyRule(session, previous.paused);
  }
  const timer = setTimeout(() => {
    session.awaitingNetwork.delete(networkId);
    session.expiredNetworkIds.add(networkId);
    void applyRule(session, paused);
  }, NETWORK_EVENT_TIMEOUT_MS);
  session.awaitingNetwork.set(networkId, { paused, timer });
});

chrome.debugger.onDetach.addListener(({ tabId }, reason) => {
  if (tabId === undefined) return;
  const session = sessions.get(tabId);
  if (!session) return;
  sessions.delete(tabId);
  for (const timer of session.pending.values()) clearTimeout(timer);
  for (const { timer } of session.awaitingNetwork.values()) clearTimeout(timer);
  const notice = reason === 'canceled_by_user' && session.phase !== 'stopping'
    ? '调试连接已断开，Mock 已停止。若打开了 DevTools，请关闭后重新启用。'
    : undefined;
  if (notice) void chrome.storage.session.set({ [noticeKey(tabId)]: { origin: session.origin, text: notice } });
  publish(session, offStatus(notice));
});

function stopForOtherOrigin({ tabId, frameId, url }: { tabId: number; frameId: number; url: string }): void {
  const session = sessions.get(tabId);
  if (frameId === 0 && session && getOrigin(url) !== session.origin) void stopSession(session);
}

chrome.webNavigation.onCommitted.addListener(stopForOtherOrigin);
chrome.tabs.onRemoved.addListener((tabId) => {
  const session = sessions.get(tabId);
  if (session) void stopSession(session);
  void chrome.storage.session.remove(noticeKey(tabId));
});

chrome.runtime.onMessage.addListener((request: Request, _sender, respond: (reply: Reply) => void) => {
  void handle(request).then(
    (status) => respond(status ? { ok: true, status } : { ok: true }),
    (error: unknown) => respond({ ok: false, message: error instanceof Error ? error.message : String(error) }),
  );
  return true;
});

async function handle(request: Request): Promise<SessionStatus | void> {
  switch (request.type) {
    case 'rule:save':
      return changeRules((current) => saveRule(current, request.input, request.id));
    case 'rule:toggle':
      return changeRules((current) => current.map((rule) => rule.id === request.id ? { ...rule, enabled: request.enabled } : rule));
    case 'rule:delete':
      return changeRules((current) => current.filter((rule) => rule.id !== request.id));
    case 'session:start':
      return startSession(request.tabId, request.origin);
    case 'session:stop': {
      const session = sessions.get(request.tabId);
      if (session?.origin === request.origin) await stopSession(session);
      return getStatus(request.tabId, request.origin);
    }
    case 'session:get':
      return getStatus(request.tabId, request.origin);
  }
}
