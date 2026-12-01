// 방 대화 원본(JSONL)의 마지막 Claude 답에서 지금 컨텍스트 크기를 뽑는다.
// 방 멤버 모두 같은 대화를 이어 쓰므로 방마다 하나의 값이다

/**
 * 대화 원본 끝부분만 읽어 컨텍스트를 구한다(원본이 수백 MB 여도 서버가 안 멈춘다). 끝 256KB 에 답·압축 표시가 없으면 4배씩 늘려 더 앞을 읽는다
 * @param {(bytes: number) => {text: string, whole: boolean}|null} readTail 끝 bytes 바이트를 줄 경계에 맞춰 읽는 함수. 원본이 없으면 null
 */
export function contextFromTail(readTail, first = 256 * 1024) {
  for (let n = first; ; n *= 4) {
    const t = readTail(n);
    if (!t) return null;
    const r = contextFromTranscript(t.text);
    if (r || t.whole) return r;
  }
}

/**
 * @param {string|null} text 대화 원본
 * @returns {{tokens: number, model: string|null, compacted?: true}|null} 답이 없으면 null, 압축 뒤 아직 답이 없으면 compacted
 */
export function contextFromTranscript(text) {
  if (!text) return null;
  const lines = text.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i]) continue;
    let e;
    try { e = JSON.parse(lines[i]); } catch { continue; }
    if (e.type === 'system' && e.subtype === 'compact_boundary') return { tokens: 0, model: null, compacted: true }; // 압축 뒤 아직 답이 없음
    const u = e.type === 'assistant' ? e.message?.usage : null;
    if (!u) continue;
    const n = (k) => (Number.isFinite(u[k]) ? u[k] : 0);
    const tokens = n('input_tokens') + n('cache_creation_input_tokens') + n('cache_read_input_tokens') + n('output_tokens');
    return { tokens, model: typeof e.message.model === 'string' ? e.message.model : null };
  }
  return null;
}
