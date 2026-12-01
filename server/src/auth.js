import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';

const scryptAsync = promisify(scrypt); // 이벤트 루프를 막지 않는다(동기 scrypt 는 로그인 한 번에 수십 ms 서버 전체가 멈춘다)
const MAX_NAME = 50;

async function hashPassword(password) {
  const salt = randomBytes(16);
  return `${salt.toString('hex')}:${(await scryptAsync(password, salt, 64)).toString('hex')}`;
}

async function checkPassword(password, stored) {
  const [saltHex, hashHex] = stored.split(':');
  return timingSafeEqual(await scryptAsync(password, Buffer.from(saltHex, 'hex'), 64), Buffer.from(hashHex, 'hex'));
}

function newSession(db, user) {
  const token = randomBytes(32).toString('hex');
  db.prepare('INSERT INTO sessions (token, user_id, created_at) VALUES (?, ?, ?)')
    .run(token, user.id, Date.now());
  return { token, user: { id: user.id, email: user.email, name: user.name } };
}

/** 회원가입 후 토큰 발급 */
export async function signup(db, { email, password, name }) {
  email = String(email ?? '').trim().toLowerCase();
  name = String(name ?? '').trim();
  password = String(password ?? '');
  if (!email || !name || name.length > MAX_NAME) throw new Error('INVALID_INPUT');
  if (password.length < 8) throw new Error('WEAK_PASSWORD');
  const taken = () => db.prepare('SELECT 1 FROM users WHERE email = ?').get(email);
  if (taken()) throw new Error('EMAIL_TAKEN');
  const hash = await hashPassword(password);
  if (taken()) throw new Error('EMAIL_TAKEN'); // 해시를 만드는 사이 같은 이메일이 먼저 들어왔을 수 있다
  const { lastInsertRowid } = db
    .prepare('INSERT INTO users (email, password_hash, name, created_at) VALUES (?, ?, ?, ?)')
    .run(email, hash, name, Date.now());
  return newSession(db, { id: Number(lastInsertRowid), email, name });
}

/** 로그인 후 토큰 발급 */
export async function login(db, { email, password }) {
  email = String(email ?? '').trim().toLowerCase();
  const row = db.prepare('SELECT * FROM users WHERE email = ?').get(email);
  if (!row || !await checkPassword(String(password ?? ''), row.password_hash)) {
    throw new Error('BAD_CREDENTIALS');
  }
  return newSession(db, row);
}

/** 토큰의 사용자. 없으면 null */
export function userByToken(db, token) {
  const row = db.prepare(
    'SELECT u.id, u.email, u.name FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token = ?',
  ).get(String(token ?? ''));
  return row ? { ...row } : null;
}
