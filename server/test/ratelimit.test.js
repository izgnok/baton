import test from 'node:test';
import assert from 'node:assert/strict';
import { createLimiter } from '../src/limiter.js';
import { createEnv } from './env.js';

test('limiter: 창 안에 max 번 실패하면 막고, 창이 끝나면 풀린다. 키는 따로 센다', () => {
  let t = 0;
  const l = createLimiter({ max: 3, windowMs: 1000, now: () => t });
  for (let i = 0; i < 2; i++) l.fail('a', 'ip');
  assert.equal(l.blocked('a'), false);
  l.fail('a', 'ip');
  assert.equal(l.blocked('a'), true);
  assert.equal(l.blocked('b', 'ip'), true); // 같은 주소
  assert.equal(l.blocked('b'), false);
  t = 999;
  assert.equal(l.blocked('a'), true);
  t = 1000;
  assert.equal(l.blocked('a', 'ip'), false); // 창이 끝났다
  l.fail('a');
  assert.equal(l.blocked('a'), false); // 새 창은 1회부터
});

test('POST /login: 같은 이메일이 5분에 10번 틀리면 429, 다른 이메일도 같은 주소면 막힌다. 가입은 막지 않는다', async () => {
  const env = await createEnv();
  try {
    const login = (email, password = 'wrongpass1') => fetch(`${env.base}/login`, { method: 'POST', body: JSON.stringify({ email, password }) });
    await env.signup('rl'); // rl@x.com, password1
    for (let i = 0; i < 10; i++) assert.equal((await login('rl@x.com')).status, 401, `시도 ${i + 1}`);
    const blocked = await login('rl@x.com');
    assert.deepEqual([blocked.status, (await blocked.json()).error], [429, 'TOO_MANY_ATTEMPTS']);
    assert.equal((await login('rl@x.com', 'password1')).status, 429); // 맞는 비밀번호도 창이 끝날 때까지 막힌다
    assert.equal((await login('other@x.com')).status, 429); // 같은 접속 주소
    assert.equal((await fetch(`${env.base}/signup`, { method: 'POST', body: JSON.stringify({ email: 'new@x.com', password: 'password1', name: 'n' }) })).status, 200);
  } finally { await env.close(); }
});
