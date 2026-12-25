export const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'HEAD'] as const;
export const MAX_DELAY_MS = 10_000;
export const RULES_KEY = 'rules';

type Method = typeof METHODS[number];
type JsonObject = Record<string, unknown>;

export interface RuleInput {
  origin: string;
  method: Method;
  path: string;
  payload?: string;
  status: number;
  delayMs: number;
  body: string;
  enabled: boolean;
}

export interface Rule extends Omit<RuleInput, 'payload'> {
  id: string;
  payload?: JsonObject;
}

export function getOrigin(url?: string): string | undefined {
  if (!url) return;
  const parsed = URL.parse(url);
  if (parsed?.protocol === 'http:' || parsed?.protocol === 'https:') return parsed.origin;
}

export function hasResponseBody(method: string, status: number): boolean {
  return method !== 'HEAD' && ![204, 205, 304].includes(status);
}

function isJsonObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function parsePayload(raw?: string): JsonObject | undefined {
  if (!raw) return;
  try {
    const value: unknown = JSON.parse(raw);
    if (isJsonObject(value)) return value;
  } catch {
    // Non-JSON request bodies do not match a JSON condition.
  }
}

function equalJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((value, i) => equalJson(value, b[i]));
  }
  return isJsonObject(a) && isJsonObject(b) && Object.keys(a).length === Object.keys(b).length && matchesFields(a, b);
}

function matchesFields(condition: JsonObject, payload: JsonObject): boolean {
  return Object.entries(condition).every(([key, value]) => Object.hasOwn(payload, key) && equalJson(value, payload[key]));
}

export function saveRule(rules: readonly Rule[], input: RuleInput, id?: string): Rule[] {
  const origin = getOrigin(input.origin);
  if (!origin) throw new Error('请输入 HTTP 或 HTTPS 站点地址。');
  if (!METHODS.includes(input.method)) throw new Error('请选择请求方法。');

  const path = input.path.trim();
  if (!path.startsWith('/') || /[?#\\]/.test(path)) {
    throw new Error('接口路径必须以 / 开头，且不能包含查询参数或片段。');
  }
  const pathname = new URL(origin + path).pathname;
  if (!Number.isInteger(input.status) || input.status < 200 || input.status > 599) {
    throw new Error('状态码必须是 200 到 599 的整数。');
  }
  if (!Number.isInteger(input.delayMs) || input.delayMs < 0 || input.delayMs > MAX_DELAY_MS) {
    throw new Error(`延迟必须是 0 到 ${MAX_DELAY_MS} 毫秒的整数。`);
  }
  if (hasResponseBody(input.method, input.status)) {
    try {
      JSON.parse(input.body);
    } catch {
      throw new Error('响应体不是有效的 JSON。');
    }
  }
  const condition = input.payload?.trim();
  const payload = parsePayload(condition);
  if (condition && (!payload || !Object.keys(payload).length)) {
    throw new Error('请求体匹配必须是包含字段的 JSON 对象；默认规则请留空。');
  }
  if (rules.some((rule) => rule.id !== id && rule.origin === origin && rule.method === input.method && rule.path === pathname && equalJson(rule.payload, payload))) {
    throw new Error('已存在相同站点、方法、路径和请求体条件的规则。');
  }
  if (id && !rules.some((rule) => rule.id === id)) throw new Error('规则已删除，请重新创建。');

  const saved: Rule = { ...input, origin, path: pathname, payload, id: id ?? crypto.randomUUID() };
  return id ? rules.map((rule) => rule.id === id ? saved : rule) : [...rules, saved];
}

export function findRules(rules: readonly Rule[], origin: string, url: string, method: string): Rule[] {
  const request = URL.parse(url);
  if (!request || request.origin !== origin) return [];
  return rules.filter((rule) => rule.enabled && rule.origin === origin && rule.method === method && rule.path === request.pathname);
}

export function matchRule(candidates: readonly Rule[], postData?: string): Rule | undefined {
  let best: Rule | undefined;
  let specificity = -1;
  const payload = candidates.some((rule) => rule.payload) ? parsePayload(postData) : undefined;
  for (const rule of candidates) {
    const condition = rule.payload;
    const size = condition ? Object.keys(condition).length : 0;
    if (size > specificity && (!condition || (payload && matchesFields(condition, payload)))) {
      best = rule;
      specificity = size;
    }
  }
  return best;
}

export function encodeBody(body: string): string {
  const bytes = new TextEncoder().encode(body);
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += 8192) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
  }
  return btoa(binary);
}

export async function readRules(): Promise<Rule[]> {
  const data = await chrome.storage.local.get({ [RULES_KEY]: [] });
  return data[RULES_KEY] as Rule[];
}
