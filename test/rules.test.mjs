import assert from 'node:assert/strict';
import test from 'node:test';
import { encodeBody, getOrigin, hasResponseBody, matchRule, saveRule } from '../src/rules.ts';

const origin = 'http://localhost:5173';
const input = { origin, method: 'GET', path: '/api/items', status: 200, delayMs: 0, body: '{"items":[]}', enabled: true };

test('匹配同源的方法和路径，忽略 query', () => {
  const rules = saveRule([], input);
  assert.equal(matchRule(rules, origin, `${origin}/api/items?page=2`, 'GET'), rules[0]);
  assert.equal(matchRule(rules, origin, `${origin}/api/items`, 'POST'), undefined);
  assert.equal(matchRule(rules, origin, `${origin}/api/items/`, 'GET'), undefined);
  assert.equal(matchRule(rules, origin, 'http://localhost:5174/api/items', 'GET'), undefined);
  assert.equal(matchRule(rules, 'https://example.com', 'https://example.com/api/items', 'GET'), undefined);
  assert.equal(matchRule(saveRule([], { ...input, enabled: false }), origin, `${origin}/api/items`, 'GET'), undefined);
});

test('站点按 origin 保存，中文路径按浏览器规则编码', () => {
  const rules = saveRule([], { ...input, origin: `${origin}/dashboard`, path: '/api/商品' });
  assert.equal(rules[0].origin, origin);
  assert.equal(matchRule(rules, origin, `${origin}/api/%E5%95%86%E5%93%81`, 'GET'), rules[0]);
  assert.equal(getOrigin('chrome://extensions'), undefined);
});

test('禁止重复规则，允许原位编辑', () => {
  const rules = saveRule([], input);
  assert.throws(() => saveRule(rules, { ...input, enabled: false }), /已存在/);
  const updated = saveRule(rules, { ...input, status: 500 }, rules[0].id);
  assert.equal(updated.length, 1);
  assert.equal(updated[0].id, rules[0].id);
  assert.equal(updated[0].status, 500);
});

test('验证规则的 JSON、路径、状态码和延迟', () => {
  assert.throws(() => saveRule([], { ...input, body: '{' }), /JSON/);
  assert.throws(() => saveRule([], { ...input, path: '/api/items?page=2' }), /路径/);
  assert.throws(() => saveRule([], { ...input, status: 101 }), /状态码/);
  assert.throws(() => saveRule([], { ...input, delayMs: -1 }), /延迟/);
  assert.doesNotThrow(() => saveRule([], { ...input, status: 204, body: '' }));
  assert.equal(hasResponseBody('HEAD', 200), false);
  assert.equal(hasResponseBody('GET', 304), false);
});

test('CDP 响应体使用 UTF-8 Base64 编码', () => {
  const body = JSON.stringify({ message: '你好'.repeat(5000) });
  assert.equal(encodeBody(body), Buffer.from(body, 'utf8').toString('base64'));
});
