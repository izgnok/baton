import { createInterface } from 'node:readline';

/**
 * 한 줄에 JSON 하나로 주고받는 코어 통신.
 * 요청 {"id","call","args"} → 응답 {"id","ok":true,"data"} / {"id","ok":false,"error"}, 알림 {"event","payload"}
 * @param {{input: import('node:stream').Readable, output: import('node:stream').Writable,
 *   handlers: Record<string, (args: any) => any>, onEnd?: () => void, log?: (msg: string) => void, slowMs?: number}} p
 *   slowMs 이상 걸린 호출은 처리·보내기 시간과 크기를 log 로 남긴다
 */
export function createStdioServer({ input, output, handlers, onEnd = () => {}, log = (m) => process.stderr.write(`${m}\n`), slowMs = 1000 }) {
  const table = { ...handlers };
  const send = (obj) => { const s = `${JSON.stringify(obj)}\n`; output.write(s); return s.length; };

  const rl = createInterface({ input, crlfDelay: Infinity });
  rl.on('line', async (line) => {
    if (!line.trim()) return;
    let m;
    try { m = JSON.parse(line); } catch { return log(`잘못된 줄: ${line.slice(0, 200)}`); }
    if (m?.id == null || typeof m.call !== 'string') return log(`id·call 없는 줄: ${line.slice(0, 200)}`);
    const fn = Object.hasOwn(table, m.call) ? table[m.call] : null;
    if (!fn) return send({ id: m.id, ok: false, error: 'UNKNOWN_CALL' });
    const t0 = performance.now();
    let reply;
    try {
      reply = { id: m.id, ok: true, data: (await fn(m.args ?? {})) ?? null };
    } catch (e) {
      reply = { id: m.id, ok: false, error: String(e?.message ?? e) };
    }
    const t1 = performance.now();
    const size = send(reply);
    const t2 = performance.now();
    if (t2 - t0 >= slowMs) log(`느린 호출 ${m.call} 처리 ${Math.round(t1 - t0)}ms · 보내기 ${Math.round(t2 - t1)}ms · ${(size / 1048576).toFixed(1)}MB`);
  });
  rl.on('close', onEnd);

  return {
    emit: (event, payload) => send({ event, payload: payload ?? null }),
    setHandler: (name, fn) => { table[name] = fn; },
  };
}
