import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.js';
import { signup, login, userByToken } from '../src/auth.js';

const A = { email: 'a@x.com', password: 'password1', name: '가' };

test('signup → login → userByToken 이 같은 사용자', async () => {
  const db = openDb(':memory:');
  const s = await signup(db, A);
  const l = await login(db, { email: A.email, password: A.password });
  assert.deepEqual(l.user, s.user);
  assert.notEqual(l.token, s.token);
  assert.deepEqual(userByToken(db, s.token), s.user);
  assert.deepEqual(userByToken(db, l.token), s.user);
});

test('같은 이메일(대소문자 다름 포함) 재가입은 EMAIL_TAKEN', async () => {
  const db = openDb(':memory:');
  await signup(db, A);
  await assert.rejects(signup(db, A), { message: 'EMAIL_TAKEN' });
  await assert.rejects(signup(db, { ...A, email: ' A@X.COM ' }), { message: 'EMAIL_TAKEN' });
});

test('틀린 비밀번호, 없는 이메일은 BAD_CREDENTIALS', async () => {
  const db = openDb(':memory:');
  await signup(db, A);
  await assert.rejects(login(db, { email: A.email, password: 'wrongpass1' }), { message: 'BAD_CREDENTIALS' });
  await assert.rejects(login(db, { email: 'no@x.com', password: A.password }), { message: 'BAD_CREDENTIALS' });
});

test('7자 비밀번호는 WEAK_PASSWORD', async () => {
  const db = openDb(':memory:');
  await assert.rejects(signup(db, { ...A, password: '1234567' }), { message: 'WEAK_PASSWORD' });
});

test('이메일·이름이 비면 INVALID_INPUT', async () => {
  const db = openDb(':memory:');
  await assert.rejects(signup(db, { ...A, email: ' ' }), { message: 'INVALID_INPUT' });
  await assert.rejects(signup(db, { ...A, name: '' }), { message: 'INVALID_INPUT' });
});

test('모르는 토큰은 null', async () => {
  const db = openDb(':memory:');
  assert.equal(userByToken(db, 'nope'), null);
});

test('비밀번호 원문은 DB 에 저장되지 않는다', async () => {
  const db = openDb(':memory:');
  await signup(db, A);
  const { password_hash } = db.prepare('SELECT password_hash FROM users').get();
  assert.ok(!password_hash.includes(A.password));
  assert.match(password_hash, /^[0-9a-f]{32}:[0-9a-f]{128}$/);
});

test('이름 50자까지, 넘으면 INVALID_INPUT', async () => {
  const db = openDb(':memory:');
  await assert.rejects(signup(db, { ...A, name: '가'.repeat(51) }), { message: 'INVALID_INPUT' });
  assert.equal((await signup(db, { ...A, name: '가'.repeat(50) })).user.name.length, 50);
});

test('같은 이메일로 동시에 가입해도 하나만 되고 나머지는 EMAIL_TAKEN', async () => {
  const db = openDb(':memory:');
  const r = await Promise.allSettled([signup(db, A), signup(db, A), signup(db, A)]);
  assert.equal(r.filter((x) => x.status === 'fulfilled').length, 1);
  assert.deepEqual(r.filter((x) => x.status === 'rejected').map((x) => x.reason.message), ['EMAIL_TAKEN', 'EMAIL_TAKEN']);
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM users').get().c, 1);
});
