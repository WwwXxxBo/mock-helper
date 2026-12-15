import type { RuleInput } from './rules.ts';

export interface RuleHit {
  count: number;
  lastAt: number;
}

export type RuleResult = 'observed' | 'unsupported-source' | 'uncorrelated' | 'response-failed' | 'fulfilled';

export interface RuleDiagnostic {
  result: RuleResult;
  at: number;
}

export interface SessionStatus {
  phase: 'off' | 'starting' | 'on' | 'stopping';
  hits: Record<string, RuleHit>;
  diagnostics: Record<string, RuleDiagnostic>;
  notice?: string;
}

export type Request =
  | { type: 'session:get' | 'session:start' | 'session:stop'; tabId: number; origin: string }
  | { type: 'rule:save'; id?: string; input: RuleInput }
  | { type: 'rule:toggle'; id: string; enabled: boolean }
  | { type: 'rule:delete'; id: string };

export interface SessionUpdate {
  type: 'session:updated';
  tabId: number;
  origin: string;
  status: SessionStatus;
}

export type Reply = { ok: true; status?: SessionStatus } | { ok: false; message: string };

export async function send(request: Request): Promise<SessionStatus | undefined> {
  const reply = await chrome.runtime.sendMessage<Request, Reply>(request);
  if (!reply.ok) throw new Error(reply.message);
  return reply.status;
}
