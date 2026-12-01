# Baton

팀원과 한 채팅방에서 같은 Claude Code 대화를 이어 쓰는 macOS 앱.
Claude 에게 보낸 요청은 보낸 사람 PC에서, 그 사람의 Claude 구독으로 실행돼요.

![채팅방](docs/images/chat.png)

## 설치

준비물: macOS 14 이상 · Command Line Tools(`xcode-select --install`) · Node.js 24 이상 · Claude Code 로그인(Pro 이상)

```bash
git clone https://github.com/izgnok/baton.git ~/baton
```

```bash
cd ~/baton && npm install && npm run mac
```

`~/Applications/Baton.app` 이 생겨요. 앱이 이 폴더를 계속 쓰니 `~/baton` 은 지우지 마세요.

## 시작하기

1. 팀에서 한 명이 설정(⌘,)의 **[이 PC에서 서버 실행]** 을 켜고, 나오는 접속 주소를 팀원에게 알려 줘요.
2. 앱을 열고 서버 주소를 넣은 뒤 가입·로그인해요.
3. 사이드바의 **[+]** 로 방을 만들거나, 홈의 **[초대 코드로 참가]** 로 들어가요.
4. 입력창에 할 일을 적어 보내요. 작업할 레포도 "payment-api 로 작업해 줘"처럼 채팅으로 말하면 Claude 가 연결해요.

새 버전이 나오면 화면 위 띠의 **[업데이트]** 한 번이면 돼요.

## 기능

### 한 방, 한 대화

누가 보내든 같은 Claude 대화로 이어져요. Claude 가 일하는 중에 보낸 말은 **[지금 보내기]** 로 진행 중인 답에 바로 넣을 수 있어요.
모델·노력·권한은 입력창 아래에서 내 요청에만 따로 골라요. **[사람]** 으로 바꾸면 Claude 가 보지 않는 사람끼리 대화예요(Tab 으로 전환).

### 레포와 사본

![레포](docs/images/repos.png)

Claude 는 내 원본 폴더 대신 방 전용 사본에서 일해요. 실행이 끝나면 바뀐 내용이 참여자 모두의 사본에 맞춰지고, push 는 시킬 때만 해요.

### 공유 파일

방마다 `inputs/`·`memory/`·`outputs/` 폴더를 같이 써요. 첨부한 파일은 `inputs/` 로 올라가고, Claude 가 `outputs/` 에 만든 차트·이미지·HTML 은 답 안에 카드로 바로 보여요.

### Claude 질문과 승인

![Claude 질문](docs/images/question.png)

Claude 가 선택지를 물으면 채팅 안 카드로 떠요. 답은 요청한 사람만 고를 수 있어요. 권한을 수동으로 두면 도구를 쓰기 전에 승인 창이 떠요.

### 인용과 사이드 채팅

![글 고르기](docs/images/pick.png)

채팅 글을 드래그해 고르면 **[인용]** 으로 입력창에 넣거나, **[사이드 채팅에서 질문]** 으로 방 대화를 건드리지 않고 따로 물어볼 수 있어요.

<img src="docs/images/side-chat.png" alt="사이드 채팅" width="300">

### 명령·파일 자동완성

![자동완성](docs/images/autocomplete.png)

`/` 로 명령·스킬을, `@` 로 사람·공유 파일·레포 파일을 골라요.

### 참여자와 방 설정

<img src="docs/images/members.png" alt="참여자" width="300">

초대 코드로 사람을 부르고, 방 기본 모델·노력과 공개 여부를 정해요.

### 홈과 사이드바

![홈](docs/images/home.png)

홈에서 Claude 사용량과 참가할 수 있는 방을 봐요. 사이드바(⌘\)의 방은 고정·카테고리·드래그로 정리해요.

### 어두운 모드

![어두운 모드](docs/images/dark.png)

시스템 설정을 따라가요.
