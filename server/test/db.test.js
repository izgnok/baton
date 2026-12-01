import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDb } from '../src/db.js';
import { addUser } from './helpers.js';
import { listRooms } from '../src/rooms.js';

const plan = (db, sql, ...args) => db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args).map((r) => r.detail).join(' | ');

test('messages 인덱스: (room_id, id) 와 claude_request 부분 인덱스가 있고 대화 조회·마지막 활동·대기열 조회가 쓴다', () => {
  const db = openDb(':memory:');
  const names = db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'messages'").all().map((r) => r.name);
  assert.ok(names.includes('messages_room_id') && names.includes('messages_requests'), names.join());
  // 페이지 조회·마지막 활동(listRooms 의 서브쿼리)
  assert.match(plan(db, 'SELECT * FROM messages WHERE room_id = ? AND id < ? ORDER BY id DESC LIMIT 10', 1, 99), /messages_room_id/);
  assert.match(plan(db, 'SELECT created_at FROM messages WHERE room_id = ? ORDER BY id DESC LIMIT 1', 1), /messages_room_id/);
  // 방별 대기열
  assert.match(plan(db, "SELECT 1 FROM messages WHERE room_id = ? AND kind = 'claude_request' AND status = 'running'", 1), /messages_requests/);
  // (room_id, created_at) 인덱스는 id 순 페이지 조회를 느리게 만들어 두지 않는다
  assert.equal(names.some((n) => /created/.test(n)), false);
});

test('옛 DB(인덱스 없음)를 열면 인덱스를 만들고, 다시 열어도 그대로다', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'baton-db-'));
  try {
    const file = path.join(dir, 'rooms.db');
    openDb(file).close();
    const old = openDb(file);
    old.exec('DROP INDEX messages_room_id; DROP INDEX messages_requests; DROP INDEX messages_request_id');
    old.close();
    const db = openDb(file);
    const names = db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'messages_%'").all().map((r) => r.name).sort();
    assert.deepEqual(names, ['messages_request_id', 'messages_requests', 'messages_room_id']);
    db.close();
    openDb(file).close();
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('listRooms 의 lastActivityAt: 마지막 메시지 시각, 메시지가 없으면 방 생성 시각', () => {
  const db = openDb(':memory:');
  const u = addUser(db, 'a@x.com', 'a').user.id;
  db.prepare("INSERT INTO rooms (id, name, invite_code, owner_id, created_at) VALUES (1, 'r', 'AAAAAA', ?, 100)").run(u);
  db.prepare('INSERT INTO room_members (room_id, user_id, joined_at) VALUES (1, ?, 100)').run(u);
  assert.equal(listRooms(db, u)[0].lastActivityAt, 100);
  for (const t of [200, 300]) db.prepare("INSERT INTO messages (room_id, user_id, kind, body, created_at) VALUES (1, ?, 'chat', 'x', ?)").run(u, t);
  assert.equal(listRooms(db, u)[0].lastActivityAt, 300);
});

test('파일 DB 는 WAL 모드로 열린다(메모리 DB 는 그대로)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'baton-db-'));
  try {
    const db = openDb(path.join(dir, 'rooms.db'));
    assert.equal(db.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
    db.close();
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
