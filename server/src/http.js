import { signup, login, userByToken } from './auth.js';
import { isMember, ownRunningRequest, listCodeParts } from './rooms.js';
import { createLimiter } from './limiter.js';

const MAX_BODY = 1024 * 1024;

function send(res, status, body, type = 'application/json; charset=utf-8') {
  res.writeHead(status, { 'content-type': type });
  res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}
const fail = (res, status, error) => send(res, status, { error });

function readJson(req, res) {
  return new Promise((resolve) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        fail(res, 413, 'PAYLOAD_TOO_LARGE');
        req.destroy();
        resolve(undefined);
      } else chunks.push(c);
    });
    req.on('end', () => {
      try {
        const v = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (v && typeof v === 'object') return resolve(v);
      } catch { /* 아래에서 처리 */ }
      fail(res, 400, 'INVALID_INPUT');
      resolve(undefined);
    });
    req.on('error', () => resolve(undefined));
  });
}

/**
 * @param {{db: import('node:sqlite').DatabaseSync, files: ReturnType<typeof import('./files.js').createFileStore>, commit?: string|null,
 *   onSharedChanged?: (roomId: number, userId: number) => void}} deps onSharedChanged: 공유 파일이 바뀐 것을 방에 알린다(웹소켓 쪽)
 */
export function createHttpHandler({ db, files, commit = null, onSharedChanged = () => {}, loginLimiter = createLimiter() }) {
  async function auth(req, res, isSignup) {
    const body = await readJson(req, res);
    if (!body) return;
    // 로그인 실패가 쌓인 이메일·접속 주소는 비밀번호 해시를 계산하기 전에 막는다
    const keys = [`email:${String(body.email ?? '').trim().toLowerCase().slice(0, 200)}`, `addr:${req.socket.remoteAddress}`];
    if (!isSignup && loginLimiter.blocked(...keys)) return fail(res, 429, 'TOO_MANY_ATTEMPTS');
    try {
      send(res, 200, isSignup ? await signup(db, body) : await login(db, body));
    } catch (e) {
      if (e.message === 'BAD_CREDENTIALS') loginLimiter.fail(...keys);
      fail(res, e.message === 'BAD_CREDENTIALS' ? 401 : 400, e.message);
    }
  }

  // Bearer 토큰의 사용자가 그 방 멤버인지 본다. 아니면 응답까지 보내고 undefined
  function memberOf(req, res, roomId) {
    const token = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1];
    const user = token && userByToken(db, token);
    if (!user) return void fail(res, 401, 'UNAUTHENTICATED');
    if (!db.prepare('SELECT 1 FROM rooms WHERE id = ?').get(roomId)) return void fail(res, 404, 'NOT_FOUND');
    if (!isMember(db, user.id, roomId)) return void fail(res, 403, 'FORBIDDEN');
    return user;
  }

  // 파일 스트림을 content-length 와 함께 보낸다. 받는 쪽이 끊으면 파일도 닫는다
  function pipeFile(res, { size, stream }, type) {
    res.writeHead(200, { 'content-type': type, 'content-length': size });
    stream.on('error', () => res.destroy());
    res.on('close', () => stream.destroy());
    stream.pipe(res);
  }

  async function roomFile(req, res, url, m) {
    const roomId = Number(m[1]);
    if (!memberOf(req, res, roomId)) return;
    try {
      if (m[3] !== undefined) { // 코드 조각: 목록(JSON) 또는 한 조각(바이트 스트림)
        const repoId = Number(m[3]);
        if (!db.prepare('SELECT 1 FROM room_repos WHERE id = ? AND room_id = ?').get(repoId, roomId)) return fail(res, 404, 'NOT_FOUND');
        if (m[4] === undefined) return send(res, 200, { parts: listCodeParts(db, repoId) });
        const part = db.prepare('SELECT 1 FROM code_parts WHERE repo_id = ? AND seq = ?').get(repoId, Number(m[4])) && files.openPart(roomId, repoId, m[4]);
        if (!part) return fail(res, 404, 'NOT_FOUND');
        return pipeFile(res, part, 'application/octet-stream');
      }
      if (m[2] === 'transcript') { // 대화 원본: 문자열로 읽지 않고 스트림으로 흘린다(같은 바디)
        const t = files.openTranscript(roomId);
        return t === null ? (res.writeHead(204), res.end()) : pipeFile(res, t, 'text/plain; charset=utf-8');
      }
      if (m[2] === 'shared-manifest') return send(res, 200, await files.manifest(roomId));
      return pipeFile(res, files.openShared(roomId, url.searchParams.get('path')), 'application/octet-stream'); // 공유 파일: 바이트 스트림
    } catch (e) {
      return fail(res, e.message === 'BAD_PATH' ? 400 : e.message === 'NOT_FOUND' ? 404 : 500,
        e.message === 'BAD_PATH' || e.message === 'NOT_FOUND' ? e.message : 'INTERNAL');
    }
  }

  // 요청자의 실행 중 요청에 딸린 업로드: 본문은 메모리에 모으지 않고 스트림으로 저장한다(readJson 의 크기 제한과 무관).
  // 코드 묶음(receiveBundle)·대화 원본(receiveTranscript) 공통. max 는 읽기 전에 content-length 로 거르는 상한, tooBig 은 상한 초과 오류 이름
  async function runUpload(req, res, url, m, { max, receive, tooBig }) {
    const token = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1];
    const user = token && userByToken(db, token);
    if (!user) return fail(res, 401, 'UNAUTHENTICATED');
    let own;
    try { own = ownRunningRequest(db, user.id, url.searchParams.get('requestId')); } catch { return fail(res, 403, 'FORBIDDEN'); }
    if (own.roomId !== Number(m[1])) return fail(res, 403, 'FORBIDDEN');
    if (Number(req.headers['content-length']) > max) return fail(res, 413, tooBig); // 읽기 전에 거른다
    try {
      files.purgeOldUploads(own.roomId);
      send(res, 200, await receive(own.roomId, req));
    } catch (e) {
      if (!res.writable) return; // 업로드 중 끊김: 임시 파일은 receiveBundle 이 지웠다
      if (e.message === tooBig) {
        res.setHeader('connection', 'close');
        return fail(res, 413, tooBig);
      }
      if (e.message === 'INVALID_INPUT') return fail(res, 400, 'INVALID_INPUT');
      if (req.destroyed) return; // 끊김
      console.error(e);
      fail(res, 500, 'INTERNAL');
    }
  }
  const codeUpload = (req, res, url, m) => runUpload(req, res, url, m,
    { max: files.maxBundle, receive: (roomId, body) => files.receiveBundle(roomId, body), tooBig: 'BUNDLE_TOO_BIG' });
  const transcriptUpload = (req, res, url, m) => runUpload(req, res, url, m,
    { max: files.maxTranscript, receive: (roomId, body) => files.receiveTranscript(roomId, body), tooBig: 'TRANSCRIPT_TOO_BIG' });

  // 공유 파일 업로드: 본문은 메모리에 모으지 않고 스트림으로 저장한다. force=1 이면 충돌 검사 없이 덮는다
  async function sharedUpload(req, res, url, m) {
    const roomId = Number(m[1]);
    const user = memberOf(req, res, roomId);
    if (!user) return;
    // 본문을 읽지 않고 답한다. 연결은 끊지 않는다(RST 로 응답이 클라이언트에 닿기 전에 사라지지 않게) — 남은 본문은 노드가 버린다
    const early = (status, error) => fail(res, status, error);
    if (Number(req.headers['content-length']) > files.maxShared) return early(413, 'FILE_TOO_LARGE'); // 읽기 전에 거른다
    try {
      const r = await files.receiveShared(roomId, url.searchParams.get('path'), url.searchParams.get('baseSha') || null, req,
        { force: url.searchParams.get('force') === '1' });
      if (r.applied) onSharedChanged(roomId, user.id);
      send(res, 200, r);
    } catch (e) {
      if (!res.writable) return; // 업로드 중 끊김: 임시 파일은 receiveShared 가 지웠다
      if (e.message === 'FILE_TOO_LARGE') return early(413, 'FILE_TOO_LARGE');
      if (e.message === 'BAD_PATH') return early(400, 'BAD_PATH');
      if (req.destroyed) return; // 끊김
      console.error(e);
      fail(res, 500, 'INTERNAL');
    }
  }

  return (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (req.method === 'POST' && (url.pathname === '/signup' || url.pathname === '/login')) {
      return void auth(req, res, url.pathname === '/signup');
    }
    if (req.method === 'GET' && url.pathname === '/version') return send(res, 200, { commit });
    const up = /^\/rooms\/(\d+)\/code-upload$/.exec(url.pathname);
    if (req.method === 'PUT' && up) return void codeUpload(req, res, url, up);
    const tu = /^\/rooms\/(\d+)\/transcript-upload$/.exec(url.pathname);
    if (req.method === 'PUT' && tu) return void transcriptUpload(req, res, url, tu);
    const su = /^\/rooms\/(\d+)\/shared-upload$/.exec(url.pathname);
    if (req.method === 'PUT' && su) return void sharedUpload(req, res, url, su);
    const m = /^\/rooms\/(\d+)\/(?:(transcript|shared-manifest|shared)|code\/(\d+)(?:\/(\d+))?)$/.exec(url.pathname);
    if (req.method === 'GET' && m) return void roomFile(req, res, url, m);
    return fail(res, 404, 'NOT_FOUND');
  };
}
