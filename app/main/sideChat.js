import fs from 'node:fs';
import { runClaude } from './runner/claude.js';
import { transcriptPath } from './runner/sync.js';

/** 사이드 채팅이 쓸 수 있는 도구(읽기만). Read·Grep·Glob 은 원래 허락이 필요 없다 */
export const SIDE_TOOLS = ['Read', 'Grep', 'Glob', 'WebFetch', 'WebSearch'];
const SIDE_ALLOWED = ['WebFetch', 'WebSearch'];
const SIDE_SYSTEM = '지금은 방 대화에서 갈라진 옆 대화다. 읽기만 할 수 있다. 사용자가 고른 글에 대해 묻는다.';

/** 첫 질문 프롬프트: 고른 글을 줄마다 `> `(빈 줄은 `>`)로 인용한 뒤 빈 줄, 질문 */
export function sidePrompt(quote, text) {
  if (!quote) return text;
  const block = quote.split('\n').map((l) => (l ? `> ${l}` : '>')).join('\n');
  return `${block}\n\n${text}`;
}

/**
 * 방마다 사이드 채팅 하나. 첫 질문은 방 세션을 갈라(--fork-session) 묻고, 이어 묻기는 갈라진 세션을 잇는다.
 * 서버에는 아무것도 보내지 않는다. 이벤트는 side:event, 끝은 side:done 으로 알린다
 * @param {{emit: (channel: string, payload: object) => void,
 *   getHttp: () => {downloadTranscript: (roomId: number, file: string) => Promise<boolean>},
 *   roomDirOf: (roomId: number) => string, isRunning: (roomId: number) => boolean,
 *   stateOf: (roomId: number) => Promise<any>, modelOf: (roomId: number, state: any) => {model?: string, effort?: string},
 *   claudeBin?: string}} p
 */
export function createSideChats({ emit, getHttp, roomDirOf, isRunning, stateOf, modelOf, claudeBin }) {
  const chats = new Map(); // roomId → {sideId, sessionId, abort}

  async function run(roomId, chat, text, quote) {
    const { sideId } = chat;
    const ac = chat.abort;
    const done = (ok, error) => emit('side:done', { roomId, sideId, ok, ...(error ? { error } : {}) });
    let roomSession = null;
    // 갈라진 세션 id 만 잇는다(방 세션 id 를 이으면 방 대화 원본 파일에 덧붙는다)
    const keep = (id) => { if (id && id !== roomSession) chat.sessionId = id; };
    try {
      const state = await stateOf(roomId);
      const roomDir = roomDirOf(roomId);
      fs.mkdirSync(roomDir, { recursive: true });
      let resume = chat.sessionId;
      let fork = false;
      let prompt = text;
      if (!resume) {
        // 첫 질문(또는 앞 질문이 세션 id 없이 끝남): 방 세션에서 갈라진다
        prompt = sidePrompt(quote, text);
        roomSession = state?.room?.claudeSessionId ?? null;
        if (roomSession) {
          resume = roomSession;
          fork = true;
          if (!isRunning(roomId)) { // 이 맥에서 방 실행이 돌면 그 파일을 덮지 않고 로컬 것을 쓴다
            try {
              await getHttp().downloadTranscript(roomId, transcriptPath({ cwd: roomDir, sessionId: roomSession }));
            } catch {
              return done(false, 'TRANSCRIPT_FAILED');
            }
          }
        }
      }
      if (ac.signal.aborted) return done(false, 'CANCELED');
      const result = await runClaude({
        cwd: roomDir, prompt, sessionId: resume, fork, systemPrompt: SIDE_SYSTEM,
        tools: SIDE_TOOLS, allowedTools: SIDE_ALLOWED, ...modelOf(roomId, state),
        onEvent: (event) => { if (!ac.signal.aborted) emit('side:event', { roomId, sideId, event }); },
        claudeBin, signal: ac.signal,
      });
      keep(result.sessionId);
      done(true);
    } catch (e) {
      keep(e.sessionId);
      done(false, ac.signal.aborted ? 'CANCELED' : e.message);
    } finally {
      if (chat.abort === ac) chat.abort = null;
    }
  }
  return {
    ask: async ({ roomId, sideId, text, quote }) => {
      let chat = chats.get(roomId);
      if (chat && chat.sideId !== sideId) {
        chat.abort?.abort();
        chat = null;
      }
      if (chat?.abort) throw new Error('BUSY');
      if (!chat) { chat = { sideId, sessionId: null, abort: null }; chats.set(roomId, chat); }
      chat.abort = new AbortController();
      run(roomId, chat, text, quote);
      return { started: true };
    },
    /** 방을 나가거나 지웠을 때: 도는 질문을 멈추고 잊는다 */
    forget: (roomId) => {
      chats.get(roomId)?.abort?.abort();
      chats.delete(roomId);
    },
    stop: ({ roomId, sideId }) => {
      const chat = chats.get(roomId);
      if (!chat || chat.sideId !== sideId || !chat.abort) return { stopped: false };
      chat.abort.abort();
      return { stopped: true };
    },
  };
}
