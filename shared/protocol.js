// 웹소켓 메시지 타입
export const MSG = Object.freeze({
  AUTH: 'auth',
  ERROR: 'error',
  ROOM_LIST: 'room.list',
  ROOM_CREATE: 'room.create',
  ROOM_JOIN: 'room.join',
  ROOM_LEAVE: 'room.leave',
  ROOM_OPEN: 'room.open',
  ROOM_STATE_GET: 'room.state_get', // 방 상태만(메시지 본문 없이) 불러오기
  ROOM_HISTORY: 'room.history', // 이 id 보다 오래된 메시지 더 불러오기
  ROOM_STATE: 'room.state',
  ROOM_RENAME: 'room.rename',
  ROOM_DELETE: 'room.delete',
  INVITE_REGENERATE: 'invite.regenerate',
  CHAT_SEND: 'chat.send',
  MESSAGE_NEW: 'message.new',
  MESSAGE_UPDATE: 'message.update',
  RUN_START: 'run.start',
  RUN_EVENT: 'run.event',
  RUN_HEARTBEAT: 'run.heartbeat',
  RUN_FINISH: 'run.finish',
  RUN_FAIL: 'run.fail',
  RUN_APPROVAL: 'run.approval',
  REQUEST_RETRY: 'request.retry',
  REQUEST_CANCEL: 'request.cancel',
  RUN_CANCEL: 'run.cancel',
  REQUEST_INJECT: 'request.inject', // 대기 요청을 실행 중인 Claude 에게 바로 끼워 넣기(화면 → 서버)
  RUN_INJECT: 'run.inject', // 끼워 넣을 글을 실행 중인 맥에 전달(서버 → 맥)
  RUN_INJECTED: 'run.injected', // 끼워 넣기 결과(맥 → 서버)
  TASK_STOP: 'task.stop', // 백그라운드 작업 중단(화면 → 서버)
  TASK_OUTPUT: 'task.output', // 백그라운드 작업 출력 읽기(화면 → 서버)
  RUN_CONTROL: 'run.control', // 실행 중인 Claude 에 제어 요청 전달(서버 → 맥)
  RUN_CONTROL_RESULT: 'run.control_result', // 제어 요청 결과(맥 → 서버)
  MEMBER_STATUS: 'member.status',
  ROOM_SETTINGS: 'room.settings',
  ROOM_JOIN_PUBLIC: 'room.join_public', // 공개 방에 초대 코드 없이 참가
  ROOM_FORK: 'room.fork', // 이 방의 Claude 대화를 이어 받은 새 방 만들기
  ROOMS_CHANGED: 'rooms.changed', // 공개 방 목록이 바뀌었으니 다시 불러오라는 알림
  SHARED_PUT: 'shared.put', // 사람이 직접 고친 공유 파일 올리기
  SHARED_CHANGED: 'shared.changed', // 공유 파일이 바뀌었다는 알림
  ROOM_REPO_SET: 'room.repo_set', // 실행 중 Claude 의 방 도구: 레포 추가·기준/작업 브랜치 변경
  ROOM_REPO_REMOVE: 'room.repo_remove', // 실행 중 Claude 의 방 도구: 레포 빼기
  CATEGORY_CREATE: 'category.create', // 내 방 목록의 카테고리 만들기
  CATEGORY_UPDATE: 'category.update', // 카테고리 이름·접힘·순서(대상은 categoryId — id 는 요청 번호)
  CATEGORY_DELETE: 'category.delete', // 카테고리 지우기(안의 방은 분류 안 됨)
  ROOM_PLACE: 'room.place', // 내 목록에서 방의 고정·카테고리·순서
  PLACES_CHANGED: 'places.changed', // 내 다른 연결에서 목록 배치를 바꿨다는 알림
  CODE_CHANGED: 'code.changed', // 레포의 공유 사본(코드 상태)이 바뀌었다는 알림
});

const MENTION = /^\s*@claude(?=\s|$)/i;

/**
 * Claude 요청 여부와 본문. 맨 앞(앞 공백 허용)이 @claude 면 그 뒤 본문, / 로 시작하면 원문 그대로(명령·스킬)
 * @param {string} text
 * @returns {{isClaude: boolean, body: string}}
 */
export function parseClaudeMention(text) {
  const m = MENTION.exec(text);
  if (m) return { isClaude: true, body: text.slice(m[0].length).trim() };
  const t = text.trim();
  if (t.startsWith('/')) return { isClaude: true, body: t === '/' ? '' : t };
  return { isClaude: false, body: text };
}
