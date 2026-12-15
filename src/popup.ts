import './styles.css';
import { send, type SessionStatus, type SessionUpdate } from './messages.ts';
import { getOrigin, readRules, RULES_KEY, type Rule } from './rules.ts';
import { byId, createEditor, renderRules, showError, updateRuleStatus } from './ui.ts';

const toggle = byId<HTMLButtonElement>('session-toggle');
const help = byId('session-help');
const badge = byId('status');
const list = byId('rules');
const feedback = byId('popup-error');
const quickEditor = byId('quick-editor');
const add = byId<HTMLButtonElement>('add-rule');
let status: SessionStatus = { phase: 'off', hits: {}, diagnostics: {} };
let busy = true;
let rules: Rule[] = [];

async function init(): Promise<void> {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const origin = getOrigin(tab?.url);
  const tabId = tab?.id;
  if (!origin || tabId === undefined) {
    byId('site').textContent = '不支持此页面';
    badge.textContent = '不可用';
    help.textContent = '请打开 HTTP 或 HTTPS 开发页面，再点击扩展图标。';
    return;
  }

  byId('site').textContent = origin;
  byId('site').title = origin;
  const optionsUrl = (id?: string) => {
    const url = new URL(chrome.runtime.getURL('options.html'));
    url.searchParams.set('origin', origin);
    if (id) url.searchParams.set('edit', id);
    return url.href;
  };
  byId<HTMLAnchorElement>('manage').href = optionsUrl();

  function renderSession(): void {
    badge.dataset.state = status.phase;
    badge.textContent = { on: '运行中', off: '未启用', starting: '启动中', stopping: '停止中' }[status.phase];
    const enabled = rules.some((rule) => rule.enabled);
    toggle.disabled = busy || status.phase === 'starting' || status.phase === 'stopping' || (!enabled && status.phase === 'off');
    toggle.textContent = status.phase === 'on' || status.phase === 'stopping' ? '停止当前标签页的 Mock' : '在当前标签页启用';
    toggle.classList.toggle('primary', status.phase !== 'on');
    toggle.classList.toggle('secondary', status.phase === 'on');
    help.textContent = status.notice ?? (status.phase === 'on'
      ? '刷新页面或重新触发请求即可使用 Mock。'
      : enabled ? '启用后仅拦截当前标签页的同源请求。' : '请先新建并开启至少一条规则。');
    updateRuleStatus(list, status);
  }

  function updateRules(all: Rule[]): void {
    rules = all.filter((rule) => rule.origin === origin);
    byId('rule-count').textContent = String(rules.length);
    renderRules(list, rules, {
      edit: (rule) => { void chrome.tabs.create({ url: optionsUrl(rule.id) }); },
      error: (error) => showError(feedback, error),
      showSessionStatus: true,
      emptyMessage: '新建一条规则，让页面先拿到模拟数据。',
    });
    renderSession();
  }

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes[RULES_KEY]) updateRules((changes[RULES_KEY].newValue ?? []) as Rule[]);
  });
  chrome.runtime.onMessage.addListener((message: SessionUpdate) => {
    if (message.type === 'session:updated' && message.tabId === tabId && message.origin === origin) {
      status = message.status;
      renderSession();
    }
  });

  toggle.addEventListener('click', async () => {
    showError(feedback);
    busy = true;
    renderSession();
    try {
      status = (await send({ type: status.phase === 'on' ? 'session:stop' : 'session:start', tabId, origin }))!;
    } catch (error) {
      showError(feedback, error);
    } finally {
      busy = false;
      renderSession();
    }
  });
  function closeEditor(): void {
    quickEditor.hidden = true;
    add.hidden = false;
    add.focus();
  }
  add.addEventListener('click', () => {
    add.hidden = true;
    quickEditor.hidden = false;
    createEditor(quickEditor, { origin, fixedOrigin: true, done: closeEditor, cancel: closeEditor }).focus();
  });

  const [allRules, current] = await Promise.all([readRules(), send({ type: 'session:get', tabId, origin })]);
  status = current!;
  busy = false;
  updateRules(allRules);
  byId('site-rules').hidden = false;
}

void init().catch((error: unknown) => showError(feedback, error));
