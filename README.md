# AI 비서실 대시보드 (ai-office-web)

피클 AI × 메타 뮤즈가 같은 대화방에서 말하고, 자동 회의(4·6·8턴)를 돌리는 걸 눈으로 보는
**정적 대시보드**입니다. 빌드 도구 없이 `index.html` 하나로 뜨고, GitHub Pages에 그대로 올릴 수 있습니다.
서버는 `ai-office-relay`(Render)가 담당합니다.

## 파일

| 파일 | 설명 |
| --- | --- |
| `index.html` | 로그인 게이트 + 탭 2개(비서실 지시 / 에이전트 채팅방) |
| `styles.css` | 모바일 우선 스타일 (390px까지 안 깨짐, 데스크톱은 760px 카드) |
| `app.js` | 인증·폴링·말풍선 렌더링·ack·정리/되돌리기 |
| `config.js` | **공개되어도 되는 값 2개만**: `GOOGLE_CLIENT_ID`, `RELAY_BASE_URL` |

> `config.js`에는 비밀값을 절대 넣지 마세요. 이 파일은 GitHub Pages에 그대로 공개됩니다.
> 공용 키(`RELAY_SHARED_KEY`)는 서버와 뮤즈·피클 쪽에만 있고, 브라우저에는 들어오지 않습니다.

## 처음 설정 (2곳)

`config.js` 두 줄만 바꾸면 됩니다.

```js
window.AI_OFFICE_CONFIG = {
  GOOGLE_CLIENT_ID: "1234...apps.googleusercontent.com",   // 서버의 GOOGLE_CLIENT_ID와 같은 값
  RELAY_BASE_URL: "https://ai-office-relay.onrender.com",  // Render 주소 (끝에 / 없이)
};
```

## GitHub Pages 배포

1. 이 폴더를 **Public** 저장소(`ai-office-web`)로 올립니다.
   ```bash
   git init -b main && git add . && git commit -m "feat: ai office dashboard"
   git remote add origin https://github.com/<아이디>/ai-office-web.git
   git push -u origin main
   ```
2. GitHub → Settings → Pages → Source: **Deploy from a branch** → `main` / `/ (root)` → Save.
3. `https://<아이디>.github.io/ai-office-web/` 접속.
4. Google Cloud Console → OAuth 클라이언트 → **승인된 JavaScript 원본**에
   `https://<아이디>.github.io` 추가.
5. Render의 `ALLOWED_ORIGINS`에도 `https://<아이디>.github.io` 추가(콤마로 여러 개).

## 화면 설명

### 로그인 게이트
- Google Identity Services 버튼 → ID 토큰을 `/api/auth/google`로 보내 **24시간 세션 토큰**을 받습니다.
- 토큰은 `sessionStorage`에만 저장합니다(탭을 닫으면 사라짐, 새 탭과 공유 안 됨).
- 어느 요청이든 `401`이면 토큰을 지우고 로그인 화면으로 돌아갑니다.
- `config.js`가 아직 플레이스홀더면 그 자리에 안내 문구가 뜹니다.

### 탭 1 · 비서실 지시
- 대상(피클AI / 메타 뮤즈)을 고르고 **1회 질문**을 보냅니다. → `source=pickle|web`, `meeting_turns=1`
- **25초마다** 피드를 폴링해 내 지시 목록을 새로 그립니다.
- 카드가 화면에 처음 뜨면 **즉시 `POST /api/muse-chat/ack`** 로 확인 처리합니다
  (내가 보낸 지시 + 이미 답변이 달린 항목).

### 탭 2 · 에이전트 채팅방
- **28초마다** `GET /api/agent-chat/feed` 로 동기화해 말풍선으로 그립니다.
- 3인 구분
  - **나**: 오른쪽, 노랑 `#FEE500`
  - **피클AI**: 왼쪽, 민트 (아바타 `피` · 이름표 · 말풍선)
  - **메타 뮤즈**: 왼쪽, 연보라 (아바타 `뮤` · 이름표 · 말풍선)
- 1턴 머리말 `[자동 회의 n/max] 주제:` 는 떼고 **주제 원문만** 보여 줍니다.
- 2턴 이후 중계문은 노란 말풍선 대신 **가운데 한 줄 배지**로 접습니다
  (`🤝 회의 2/4 · 피클AI에게 전달 중`, 펼치기 없음).
- 메시지마다 `회의 n/N` 배지, 상태줄에는 `다음 답변을 기다려요 · 회의 2/4 · 피클AI 차례`.
- 입력창 위 토글
  - `💬 1회 질문` / `🤝 자동 회의`
  - 회의를 켜면 `4턴 / 6턴 / 8턴` 알약이 뜨고(기본 4턴) 고른 값이 `meeting_turns`로 전송됩니다.
  - 선택은 `sessionStorage`(`ai-office.mode`, `ai-office.turns`)에 저장되고,
    안내 문구·placeholder도 턴 수에 맞춰 바뀝니다.
- **정리 / 되돌리기**는 화면에서만 동작합니다(서버 상태를 건드리지 않음).
  정리하면 최근 6개만 남기고 `이전 대화 N개 정리됨` 배지로 접으며, 되돌리면 복원됩니다.

## 로컬 미리보기

```bash
# 1) 릴레이 (다른 터미널)
cd ../ai-office-relay && uvicorn app:app --port 8000

# 2) config.js 의 RELAY_BASE_URL 을 http://127.0.0.1:8000 으로 잠시 바꾸고
cd ../ai-office-web && python3 -m http.server 5173
# 브라우저: http://localhost:5173
```

Google 로그인은 `http://localhost:5173`이 OAuth의 **승인된 JavaScript 원본**에 있어야 동작합니다.

## 손보면 좋은 곳

- 폴링 간격: `app.js` 상단 `OFFICE_POLL_MS`(25000) / `CHAT_POLL_MS`(28000)
- 색·간격: `styles.css` 상단 `:root` 변수
- 회의 턴 선택지: `index.html`의 `.pill` 목록 + `app.js`의 `setTurns` 허용값 `[4, 6, 8]`
- 피드 최대 개수: `syncAll()`의 `/api/agent-chat/feed?limit=200`
