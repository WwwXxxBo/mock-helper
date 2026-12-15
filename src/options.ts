import './styles.css';
import { send } from './messages.ts';
import { getOrigin, readRules, RULES_KEY, type Rule } from './rules.ts';
import { byId, createEditor, renderRules, showError } from './ui.ts';

const params = new URL(location.href).searchParams;
const initialOrigin = getOrigin(params.get('origin') ?? undefined) ?? '';
const filter = byId<HTMLSelectElement>('origin-filter');
const dialog = byId<HTMLDialogElement>('editor-dialog');
const feedback = byId('options-error');
const list = byId('rules');
let rules: Rule[] = [];

function openEditor(rule?: Rule): void {
  byId('editor-title').textContent = rule ? '编辑规则' : '新建规则';
  const close = () => dialog.close();
  const input = createEditor(byId('rule-editor'), { origin: filter.value, rule, done: close, cancel: close });
  dialog.showModal();
  input.focus();
}

async function deleteRule(rule: Rule): Promise<void> {
  if (!confirm(`删除 ${rule.method} ${rule.path}？`)) return;
  showError(feedback);
  try {
    await send({ type: 'rule:delete', id: rule.id });
  } catch (error) {
    showError(feedback, error);
  }
}

function renderList(): void {
  const selected = rules.filter((rule) => !filter.value || rule.origin === filter.value);
  byId('rule-count').textContent = String(selected.length);
  renderRules(list, selected, {
    edit: openEditor,
    remove: (rule) => { void deleteRule(rule); },
    error: (error) => showError(feedback, error),
    includeOrigin: true,
    emptyMessage: '为开发站点添加第一条 Mock 规则。',
  });
}

function updateRules(all: Rule[], selected = filter.value): void {
  rules = all;
  const origins = [...new Set([...all.map((rule) => rule.origin), ...(selected ? [selected] : [])])].sort();
  filter.replaceChildren(new Option('全部站点', ''), ...origins.map((origin) => new Option(origin, origin)));
  filter.value = selected;
  renderList();
}

filter.addEventListener('change', renderList);
byId('add-rule').addEventListener('click', () => openEditor());
byId('close-editor').addEventListener('click', () => dialog.close());
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes[RULES_KEY]) updateRules((changes[RULES_KEY].newValue ?? []) as Rule[]);
});

void readRules().then((all) => {
  updateRules(all, initialOrigin);
  const edit = params.get('edit');
  if (!edit) return;
  const rule = all.find((item) => item.id === edit);
  if (rule) openEditor(rule);
  else showError(feedback, '规则已删除。');
}).catch((error: unknown) => showError(feedback, error));
