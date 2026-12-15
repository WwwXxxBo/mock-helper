export const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'HEAD'] as const;
export const MAX_DELAY_MS = 10_000;
export const RULES_KEY = 'rules';

type Method = typeof METHODS[number];

export interface RuleInput {
  origin: string;
  method: Method;
  path: string;
  status: number;
  delayMs: number;
  body: string;
  enabled: boolean;
}

export interface Rule extends RuleInput {
  id: string;
}

export function getOrigin(url?: string): string | undefined {
  if (!url) return;
  const parsed = URL.parse(url);
  if (parsed?.protocol === 'http:' || parsed?.protocol === 'https:') return parsed.origin;
}

export function hasResponseBody(method: string, status: number): boolean {
  return method !== 'HEAD' && ![204, 205, 304].includes(status);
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
  if (rules.some((rule) => rule.id !== id && rule.origin === origin && rule.method === input.method && rule.path === pathname)) {
    throw new Error('同一站点下已存在相同方法和路径的规则。');
  }
  if (id && !rules.some((rule) => rule.id === id)) throw new Error('规则已删除，请重新创建。');

  const saved = { ...input, origin, path: pathname, id: id ?? crypto.randomUUID() };
  return id ? rules.map((rule) => rule.id === id ? saved : rule) : [...rules, saved];
}

export function matchRule(rules: readonly Rule[], origin: string, url: string, method: string): Rule | undefined {
  const request = URL.parse(url);
  if (!request || request.origin !== origin) return;
  return rules.find((rule) => rule.enabled && rule.origin === origin && rule.method === method && rule.path === request.pathname);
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
