import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createServerClient } from '../main/serverClient.js';

// 가짜 서버: PUT /rooms/:id/transcript-upload 를 받아 본문·헤더를 기록하고 status·본문으로 답한다
async function fakeServer(reply) {
  const seen = [];
  const srv = http.createServer((req, res) => {
    if (req.method !== 'PUT') { res.writeHead(404); res.end(); return; } // 클라이언트가 붙으려는 웹소켓 요청은 무시
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      seen.push({ method: req.method, url: req.url, auth: req.headers.authorization, body: Buffer.concat(chunks) });
      const { status, json } = reply(seen.length);
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(json));
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  return { seen, port: srv.address().port, close: () => new Promise((r) => srv.close(r)) };
}

test('uploadTranscript: PUT /rooms/:roomId/transcript-upload?requestId= 로 파일을 그대로 올리고 {uploadId} 를 받는다', async () => {
  const fake = await fakeServer(() => ({ status: 200, json: { uploadId: 'abc123' } }));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rooms-tu-'));
  const file = path.join(tmp, 't.jsonl');
  const body = Buffer.concat(Array.from({ length: 50 }, (_, i) => Buffer.from(`{"i":${i},"한글":"가나다"}\n`)));
  fs.writeFileSync(file, body);
  const c = createServerClient({ serverUrl: `http://127.0.0.1:${fake.port}`, token: 'tok', backoffMs: [60000] });
  try {
    assert.deepEqual(await c.http.uploadTranscript(7, 42, file), { uploadId: 'abc123' });
    assert.equal(fake.seen[0].method, 'PUT');
    assert.equal(fake.seen[0].url, '/rooms/7/transcript-upload?requestId=42');
    assert.equal(fake.seen[0].auth, 'Bearer tok');
    assert.deepEqual(fake.seen[0].body, body);
    await assert.rejects(c.http.uploadTranscript(7, 42, path.join(tmp, 'none.jsonl')), { code: 'ENOENT' }); // 파일이 없으면 요청 전에 던진다
    assert.equal(fake.seen.length, 1);
  } finally {
    c.close();
    await fake.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('uploadTranscript: 서버 상한을 넘으면 TRANSCRIPT_TOO_BIG, 그 밖의 오류는 서버 오류 코드', async () => {
  const codes = [{ status: 413, json: {} }, { status: 403, json: { error: 'FORBIDDEN' } }];
  const fake = await fakeServer((n) => codes[n - 1]);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rooms-tu-'));
  const file = path.join(tmp, 't.jsonl');
  fs.writeFileSync(file, 'x\n');
  const c = createServerClient({ serverUrl: `http://127.0.0.1:${fake.port}`, token: 'tok', backoffMs: [60000] });
  try {
    await assert.rejects(c.http.uploadTranscript(7, 42, file), { message: 'TRANSCRIPT_TOO_BIG' });
    await assert.rejects(c.http.uploadTranscript(7, 42, file), { message: 'FORBIDDEN' });
  } finally {
    c.close();
    await fake.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
