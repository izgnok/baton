// 점검 후속 테스트용 공용 도우미: 임시 DATA_DIR·빈 포트의 서버, 가입, 웹소켓 클라이언트
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import WebSocket from 'ws';
import { MSG } from '@baton/shared/protocol.js';
import { startServer } from '../src/index.js';

export const H1 = '1'.repeat(40);
export const H2 = '2'.repeat(40);
export const bundleOf = (s) => Buffer.from(`# v2 git bundle\n${s}`);
export const timeout = (p, ms = 3000) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), ms))]);
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** @param {object} [opts] startServer 옵션 */
export async function createEnv(opts = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'baton-audit-'));
  const srv = await startServer({ port: 0, dataDir, ...opts });
  const base = `http://localhost:${srv.port}`;
  const env = {
    srv, dataDir, base,
    roomDir: (roomId) => path.join(dataDir, 'rooms', String(roomId)),
    async close() {
      await srv.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
    },
    signup: async (n) => (await (await fetch(`${base}/signup`, { method: 'POST', body: JSON.stringify({ email: `${n}@x.com`, password: 'password1', name: n }) })).json()),
    get: (p, token) => fetch(base + p, { headers: { authorization: `Bearer ${token}` } }),
    put: (p, token, body) => fetch(base + p, { method: 'PUT', body, headers: token ? { authorization: `Bearer ${token}` } : {} }),
    // 웹소켓 연결. wsOpts 는 ws 클라이언트 옵션(autoPong 등)
    async connect(wsOpts) {
      const ws = new WebSocket(`ws://localhost:${srv.port}/ws`, wsOpts);
      const c = { ws, pushes: [], waiters: [], pending: new Map(), nextId: 1, closed: false };
      ws.on('message', (raw) => {
        const m = JSON.parse(raw.toString());
        if (m.type === 'reply') return c.pending.get(m.replyTo)?.(m);
        const w = c.waiters.findIndex((x) => x.match(m));
        if (w >= 0) c.waiters.splice(w, 1)[0].resolve(m);
        else c.pushes.push(m);
      });
      ws.on('close', () => { c.closed = true; });
      await once(ws, 'open');
      c.req = (type, payload = {}) => new Promise((resolve) => {
        const id = c.nextId++;
        c.pending.set(id, resolve);
        ws.send(JSON.stringify({ type, id, ...payload }));
      });
      c.ok = async (type, payload) => {
        const r = await c.req(type, payload);
        if (!r.ok) throw new Error(`${type}: ${r.error}`);
        return r.data;
      };
      c.next = (match) => {
        const i = c.pushes.findIndex(match);
        if (i >= 0) return Promise.resolve(c.pushes.splice(i, 1)[0]);
        return new Promise((resolve) => c.waiters.push({ match, resolve }));
      };
      c.has = (match) => c.pushes.some(match);
      c.close = () => (c.closed ? Promise.resolve() : new Promise((resolve) => { ws.once('close', resolve); ws.close(); }));
      return c;
    },
    async login(user, wsOpts) {
      const c = await env.connect(wsOpts);
      const r = await c.req(MSG.AUTH, { token: user.token });
      if (!r.ok) throw new Error(`auth: ${r.error}`);
      c.user = user;
      return c;
    },
  };
  return env;
}

/** 방장 A·멤버 B 가 있는 방 하나와, 요청을 보내 실행을 시작하는 도우미 */
export async function twoUserRoom(env, prefix) {
  const a = await env.signup(`${prefix}-a`);
  const b = await env.signup(`${prefix}-b`);
  const A = await env.login(a);
  const B = await env.login(b);
  const room = await A.ok(MSG.ROOM_CREATE, { name: '점검' });
  await B.ok(MSG.ROOM_JOIN, { inviteCode: room.inviteCode });
  // who 가 @claude 요청을 보내면 실행이 시작된다(앞 요청이 끝나 있어야 한다). 요청 id 를 돌려준다
  const run = async (who, text = '@claude 해') => {
    const p = who.next((m) => m.type === MSG.RUN_START);
    const msg = await who.ok(MSG.CHAT_SEND, { roomId: room.id, text });
    await timeout(p);
    return msg.id;
  };
  return { a, b, A, B, room, run, version: 0 };
}
