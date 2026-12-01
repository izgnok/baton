// 동기 테스트용 사용자 만들기(비밀번호 해시는 비동기라 쓰지 않는다). 로그인이 필요 없는 테스트에서만 쓴다
export function addUser(db, email, name) {
  const id = Number(db.prepare('INSERT INTO users (email, password_hash, name, created_at) VALUES (?, ?, ?, ?)')
    .run(email, 'x:x', name, Date.now()).lastInsertRowid);
  return { user: { id, email, name } };
}
