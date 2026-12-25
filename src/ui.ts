import { send, type RuleResult, type SessionStatus } from './messages.ts';
import { hasResponseBody, MAX_DELAY_MS, METHODS, type Rule, type RuleInput } from './rules.ts';

export function byId<T extends HTMLElement = HTMLElement>(id: string): T {
  return document.getElementById(id) as T;
}

export function showError(element: HTMLElement, error?: unknown): void {
  element.hidden = error === undefined;
  element.textContent = error instanceof Error ? error.message : String(error ?? '');
}

function text(tag: string, value: string, className?: string): HTMLElement {
  const element = document.createElement(tag);
  element.textContent = value;
  if (className) element.className = className;
  return element;
}

function button(label: string, action: () => void, className = 'button subtle'): HTMLButtonElement {
  const element = document.createElement('button');
  element.type = 'button';
  element.className = className;
  element.textContent = label;
  element.addEventListener('click', action);
  return element;
}

export function renderRules(container: HTMLElement, rules: Rule[], config: {
  edit: (rule: Rule) => void;
  remove?: (rule: Rule) => void;
  error: (error?: unknown) => void;
  showSessionStatus?: boolean;
  includeOrigin?: boolean;
  emptyMessage: string;
}): void {
  if (!rules.length) {
    const empty = text('div', '', 'empty-state');
    empty.append(text('strong', '暂无规则'), text('p', config.emptyMessage));
    container.replaceChildren(empty);
    return;
  }
  const cards = rules.map((rule) => {
    const card = text('article', '', 'rule-card');
    const details = text('div', '', 'rule-details');
    const endpoint = text('div', '', 'endpoint');
    endpoint.append(text('span', rule.method, 'method'), text('code', rule.path));
    details.append(endpoint);
    if (config.includeOrigin) details.append(text('div', rule.origin, 'rule-origin'));
    const condition = rule.payload ? `Payload：${JSON.stringify(rule.payload)}` : '默认规则 · 不限制请求体';
    details.append(text('div', condition, 'rule-origin'));

    const meta = text('div', '', 'rule-meta');
    const httpStatus = text('span', `HTTP ${rule.status}`, 'code-badge');
    if (rule.status >= 400) httpStatus.classList.add('error-code');
    meta.append(httpStatus);
    if (rule.delayMs) meta.append(text('span', `${rule.delayMs} ms`));
    details.append(meta);
    if (config.showSessionStatus) {
      details.dataset.ruleId = rule.id;
      details.dataset.enabled = String(rule.enabled);
      meta.append(text('span', '', 'hit-count'));
      details.append(text('p', '', 'rule-diagnostic hint'));
    }

    const actions = text('div', '', 'rule-actions');
    const toggle = document.createElement('input');
    toggle.type = 'checkbox';
    toggle.className = 'switch';
    toggle.checked = rule.enabled;
    toggle.setAttribute('aria-label', `启用规则 ${rule.method} ${rule.path} · ${condition}`);
    toggle.addEventListener('change', async () => {
      toggle.disabled = true;
      config.error();
      try {
        await send({ type: 'rule:toggle', id: rule.id, enabled: toggle.checked });
      } catch (error) {
        toggle.checked = rule.enabled;
        config.error(error);
      } finally {
        toggle.disabled = false;
      }
    });
    actions.append(toggle, button('编辑', () => config.edit(rule)));
    if (config.remove) actions.append(button('删除', () => config.remove?.(rule), 'button subtle danger'));
    card.append(details, actions);
    return card;
  });
  container.replaceChildren(...cards);
}

const diagnosticText: Record<RuleResult, string> = {
  observed: '已观察到请求，尚未返回 Mock',
  'unsupported-source': '未通过请求来源校验，已放行',
  uncorrelated: '无法关联浏览器请求事件，已放行',
  'response-failed': 'Chrome 未接受模拟响应',
  fulfilled: '已返回 Mock',
};

export function updateRuleStatus(container: HTMLElement, status: SessionStatus): void {
  for (const details of container.querySelectorAll<HTMLElement>('.rule-details[data-rule-id]')) {
    const id = details.dataset.ruleId!;
    const hit = status.hits[id];
    const result = status.diagnostics[id];
    const label = details.querySelector<HTMLElement>('.hit-count')!;
    label.textContent = hit ? `命中 ${hit.count} 次 · ${new Date(hit.lastAt).toLocaleTimeString()}` : '命中 0 次';

    const diagnostic = details.querySelector<HTMLElement>('.rule-diagnostic')!;
    diagnostic.textContent = details.dataset.enabled === 'false' ? '规则已关闭'
      : status.phase !== 'on' ? '当前标签页未启用 Mock'
      : result ? `${diagnosticText[result.result]} · ${new Date(result.at).toLocaleTimeString()}`
      : '尚未观察到与规则匹配的请求';
  }
}

export function createEditor(container: HTMLElement, config: {
  origin?: string;
  fixedOrigin?: boolean;
  rule?: Rule;
  done: () => void;
  cancel: () => void;
}): HTMLInputElement {
  container.innerHTML = `
    <form class="rule-form">
      <label class="origin-field">开发站点 <input name="origin" type="url" placeholder="http://localhost:5173" required /></label>
      <div class="endpoint-fields">
        <label>方法 <select name="method">${METHODS.map((method) => `<option>${method}</option>`).join('')}</select></label>
        <label>接口路径 <input name="path" placeholder="/api/items" spellcheck="false" required /></label>
      </div>
      <label>请求体匹配（JSON，可选）
        <textarea name="payload" rows="2" spellcheck="false" placeholder='{"type": 2}'></textarea>
      </label>
      <p class="hint">只比较填写的顶层字段；留空作为默认规则。</p>
      <div class="response-fields">
        <label>HTTP 状态码 <input name="status" type="number" min="200" max="599" required /></label>
        <label>延迟（毫秒） <input name="delay" type="number" min="0" max="${MAX_DELAY_MS}" required /></label>
      </div>
      <div class="body-field">
        <label class="body-label" for="response-body">响应 JSON</label>
        <button type="button" class="button subtle format-button">格式化</button>
        <textarea id="response-body" name="body" rows="7" spellcheck="false" required></textarea>
      </div>
      <p class="hint no-body-note" hidden>此状态码或方法不会返回响应体。</p>
      <label class="checkbox-row"><input name="enabled" type="checkbox" /> 保存后启用此规则</label>
      <p class="feedback" role="alert" hidden></p>
      <div class="form-actions">
        <button type="button" class="button secondary cancel-button">取消</button>
        <button type="submit" class="button primary">保存规则</button>
      </div>
    </form>`;
  const form = container.querySelector('form')!;
  const origin = form.elements.namedItem('origin') as HTMLInputElement;
  const method = form.elements.namedItem('method') as HTMLSelectElement;
  const path = form.elements.namedItem('path') as HTMLInputElement;
  const payload = form.elements.namedItem('payload') as HTMLTextAreaElement;
  const status = form.elements.namedItem('status') as HTMLInputElement;
  const delay = form.elements.namedItem('delay') as HTMLInputElement;
  const body = form.elements.namedItem('body') as HTMLTextAreaElement;
  const enabled = form.elements.namedItem('enabled') as HTMLInputElement;
  const submit = form.querySelector<HTMLButtonElement>('button[type="submit"]')!;
  const cancel = form.querySelector<HTMLButtonElement>('.cancel-button')!;
  const format = form.querySelector<HTMLButtonElement>('.format-button')!;
  const feedback = form.querySelector<HTMLElement>('.feedback')!;
  const { rule } = config;

  origin.value = rule?.origin ?? config.origin ?? '';
  if (config.fixedOrigin) {
    origin.readOnly = true;
    origin.closest('label')!.hidden = true;
  }
  method.value = rule?.method ?? 'GET';
  path.value = rule?.path ?? '';
  payload.value = rule?.payload ? JSON.stringify(rule.payload, null, 2) : '';
  status.value = String(rule?.status ?? 200);
  delay.value = String(rule?.delayMs ?? 0);
  body.value = rule?.body ?? '{\n  "items": []\n}';
  enabled.checked = rule?.enabled ?? true;

  function updateBody(): void {
    const hasBody = hasResponseBody(method.value, status.valueAsNumber);
    body.disabled = !hasBody;
    form.querySelector<HTMLElement>('.body-field')!.hidden = !hasBody;
    form.querySelector<HTMLElement>('.no-body-note')!.hidden = hasBody;
  }
  updateBody();
  method.addEventListener('change', updateBody);
  status.addEventListener('input', updateBody);
  cancel.addEventListener('click', config.cancel);
  format.addEventListener('click', () => {
    try {
      body.value = JSON.stringify(JSON.parse(body.value), null, 2);
      showError(feedback);
    } catch {
      showError(feedback, '响应体不是有效的 JSON。');
      body.focus();
    }
  });
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    showError(feedback);
    submit.disabled = true;
    cancel.disabled = true;
    try {
      await send({
        type: 'rule:save', id: rule?.id,
        input: { origin: origin.value, method: method.value as RuleInput['method'], path: path.value,
          payload: payload.value, status: status.valueAsNumber, delayMs: delay.valueAsNumber, body: body.value, enabled: enabled.checked },
      });
      config.done();
    } catch (error) {
      showError(feedback, error);
    } finally {
      submit.disabled = false;
      cancel.disabled = false;
    }
  });
  return config.fixedOrigin || origin.value ? path : origin;
}
