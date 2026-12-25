import assert from 'node:assert/strict';
import test from 'node:test';
import { encodeBody, findRules, getOrigin, hasResponseBody, matchRule, saveRule } from '../src/rules.ts';

const origin = 'http://localhost:5173';
const input = { origin, method: 'GET', path: '/api/items', status: 200, delayMs: 0, body: '{"items":[]}', enabled: true };
const match = (rules, site, url, method, body) => matchRule(findRules(rules, site, url, method), body);

test('匹配同源的方法和路径，忽略 query', () => {
  const rules = saveRule([], input);
  assert.equal(match(rules, origin, `${origin}/api/items?page=2`, 'GET'), rules[0]);
  assert.equal(match(rules, origin, `${origin}/api/items`, 'POST'), undefined);
  assert.equal(match(rules, origin, `${origin}/api/items/`, 'GET'), undefined);
  assert.equal(match(rules, origin, 'http://localhost:5174/api/items', 'GET'), undefined);
  assert.equal(match(rules, 'https://example.com', 'https://example.com/api/items', 'GET'), undefined);
  assert.equal(match(saveRule([], { ...input, enabled: false }), origin, `${origin}/api/items`, 'GET'), undefined);
});

test('站点按 origin 保存，中文路径按浏览器规则编码', () => {
  const rules = saveRule([], { ...input, origin: `${origin}/dashboard`, path: '/api/商品' });
  assert.equal(rules[0].origin, origin);
  assert.equal(match(rules, origin, `${origin}/api/%E5%95%86%E5%93%81`, 'GET'), rules[0]);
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

test('同接口按顶层字段匹配，更多条件优先，同分保留创建顺序', () => {
  const request = (payload) => ({ ...input, method: 'POST', payload });
  let rules = saveRule([], request(''));
  for (const condition of ['{"type":2}', '{"poiId":10009}', '{"poiId":10009,"type":2}', '{"type":"2"}']) {
    rules = saveRule(rules, request(condition));
  }
  const select = (payload, all = rules) => match(all, origin, `${origin}/api/items`, 'POST', payload);
  assert.equal(select('{"type":2,"poiId":10010}'), rules[1]);
  assert.equal(select('{"type":2,"poiId":10009}'), rules[3]);
  assert.equal(select('{"type":2,"poiId":10009}', rules.filter((_, i) => i !== 3)), rules[1]);
  assert.equal(select('{"type":"2"}'), rules[4]);
  assert.equal(select('{"type":2}', rules.filter((_, i) => i !== 1)), rules[0]);
  assert.equal(select('{"type":3}'), rules[0]);
  assert.equal(select('type=2'), rules[0]);
  assert.equal(select('{"type":3}', rules.slice(1)), undefined);
  assert.throws(() => saveRule(rules, request('{"type":2,"poiId":10009}')), /已存在/);
  for (const invalid of ['{', '[]', '{}', 'null']) {
    assert.throws(() => saveRule([], request(invalid)), /请求体匹配/);
  }
});

test('顶层字段的对象值按内容完整比较，数组顺序有意义', () => {
  const rules = saveRule([], { ...input, method: 'POST', payload: '{"filter":{"a":1,"b":[2,3]}}' });
  assert.equal(matchRule(rules, '{"filter":{"b":[2,3],"a":1},"extra":true}'), rules[0]);
  assert.equal(matchRule(rules, '{"filter":{"a":1,"b":[3,2]}}'), undefined);
  assert.equal(matchRule(rules, '{"filter":{"a":1,"b":[2,3],"extra":true}}'), undefined);
});

test('CDP 响应体使用 UTF-8 Base64 编码', () => {
  const body = JSON.stringify({ message: '你好'.repeat(5000) });
  assert.equal(encodeBody(body), Buffer.from(body, 'utf8').toString('base64'));
});
