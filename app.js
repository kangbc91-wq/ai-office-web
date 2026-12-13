/**
 * AI 비서실 웹 대시보드
 *  - Google 로그인 게이트 (세션 토큰은 sessionStorage에만)
 *  - 탭1 비서실 지시 : 대상 선택 → 1회 질문, 25초 폴링, 화면에 띄우면 즉시 ack
 *  - 탭2 에이전트 채팅방 : 28초마다 피드 동기화, 말풍선 대화, 정리·되돌리기는 화면에서만
 */
(function () {
  'use strict';

  var CONFIG = window.AI_OFFICE_CONFIG || {};
  var RELAY_BASE_URL = String(CONFIG.RELAY_BASE_URL || '').replace(/\/+$/, '');
  var GOOGLE_CLIENT_ID = String(CONFIG.GOOGLE_CLIENT_ID || '');

  var SESSION_KEY = 'ai-office.session';
  var MODE_KEY = 'ai-office.mode';
  var TURNS_KEY = 'ai-office.turns';
  var OFFICE_POLL_MS = 25000;
  var CHAT_POLL_MS = 28000;

  var state = {
    session: null,
    tab: 'office',
    officeTarget: 'pickle',
    mode: 'single',
    turns: 4,
    feed: [],
    tidied: false,
    mySent: new Set(),
    ackQueue: [],
    ackInflight: false,
    syncing: false,
    sending: false,
    firstChatRender: true,
    lastSync: null,
  };

  var $ = function (id) { return document.getElementById(id); };

  function esc(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function timeLabel(iso) {
    if (!iso) return '';
    var date = new Date(iso);
    if (isNaN(date.getTime())) return '';
    var now = new Date();
    var hm = date.toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit' });
    if (date.toDateString() === now.toDateString()) return hm;
    return (date.getMonth() + 1) + '/' + date.getDate() + ' ' + hm;
  }

  /* ── API ─────────────────────────────────────────────────────── */
  function api(path, options) {
    options = options || {};
    if (!RELAY_BASE_URL) {
      return Promise.reject(new Error('config.js 의 RELAY_BASE_URL 이 비어 있어요.'));
    }
    var headers = { Accept: 'application/json' };
    if (state.session && state.session.token) headers.Authorization = 'Bearer ' + state.session.token;
    var init = { method: options.method || 'GET', headers: headers, cache: 'no-store' };
    if (options.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(options.body);
    }
    var controller = null;
    if (window.AbortController) {
      controller = new AbortController();
      init.signal = controller.signal;
      setTimeout(function () { controller.abort(); }, 20000);
    }
    return fetch(RELAY_BASE_URL + path, init).then(function (response) {
      if (response.status === 401) {
        signOut('세션이 만료됐어요. 다시 로그인해 주세요.');
        throw new Error('unauthorized');
      }
      return response.json().catch(function () { return {}; }).then(function (data) {
        if (!response.ok) {
          var error = new Error(data && data.detail ? String(data.detail) : '요청 실패 (' + response.status + ')');
          error.status = response.status;
          error.retryAfter = response.headers.get('Retry-After');
          throw error;
        }
        return data;
      });
    });
  }

  function errorText(error) {
    if (!error) return '알 수 없는 오류가 났어요.';
    if (error.status === 429) return '요청이 너무 많아요. ' + (error.retryAfter || '잠시') + '초 뒤에 다시 시도해 주세요.';
    if (error.status === 403) return '허용되지 않은 계정이에요.';
    if (error.status === 404) return '항목을 찾지 못했어요.';
    if (error.name === 'AbortError') return '서버 응답이 느려요. 잠시 뒤 다시 시도해 주세요.';
    return error.message || '오류가 났어요.';
  }

  /* ── 토스트 ──────────────────────────────────────────────────── */
  var toastTimer = null;
  function showToast(message, kind) {
    var toast = $('toast');
    if (!toast) {
      toast = document.createElement('div');
      toast.id = 'toast';
      toast.className = 'toast';
      document.body.appendChild(toast);
    }
    toast.textContent = message;
    toast.className = 'toast is-on' + (kind === 'error' ? ' is-error' : '');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { toast.className = 'toast'; }, 4200);
  }

  /* ── 세션 / 로그인 ───────────────────────────────────────────── */
  function readSession() {
    try {
      var raw = sessionStorage.getItem(SESSION_KEY);
      if (!raw) return null;
      var saved = JSON.parse(raw);
      if (!saved || !saved.token) return null;
      if (saved.expires_at && new Date(saved.expires_at).getTime() <= Date.now()) return null;
      return saved;
    } catch (error) {
      return null;
    }
  }

  function writeSession(session) {
    state.session = session;
    try {
      sessionStorage.setItem(SESSION_KEY, JSON.stringify(session));
    } catch (error) { /* 저장 실패해도 이번 세션은 유지 */ }
  }

  function signOut(message) {
    try { sessionStorage.removeItem(SESSION_KEY); } catch (error) { /* noop */ }
    state.session = null;
    state.feed = [];
    state.mySent = new Set();
    state.ackQueue = [];
    state.tidied = false;
    state.firstChatRender = true;
    if (window.google && google.accounts && google.accounts.id) {
      try { google.accounts.id.disableAutoSelect(); } catch (error) { /* noop */ }
    }
    $('app-screen').classList.add('hidden');
    $('login-screen').classList.remove('hidden');
    var error = $('login-error');
    if (message) { error.textContent = message; error.classList.remove('hidden'); }
    else { error.classList.add('hidden'); }
    initLogin();
  }

  function onCredential(response) {
    if (!response || !response.credential) return;
    $('login-error').classList.add('hidden');
    api('/api/auth/google', { method: 'POST', body: { credential: response.credential } })
      .then(function (data) {
        writeSession({
          token: data.token,
          email: data.email,
          name: data.name || '',
          expires_at: data.expires_at,
        });
        enterApp();
      })
      .catch(function (error) {
        var errorBox = $('login-error');
        errorBox.textContent = errorText(error);
        errorBox.classList.remove('hidden');
      });
  }

  var loginStarted = false;
  function initLogin() {
    var note = $('login-note');
    if (!GOOGLE_CLIENT_ID || GOOGLE_CLIENT_ID.indexOf('YOUR_') === 0) {
      note.textContent = 'config.js 의 GOOGLE_CLIENT_ID 를 실제 클라이언트 ID로 바꿔 주세요.';
      note.classList.remove('hidden');
      return;
    }
    if (!RELAY_BASE_URL || RELAY_BASE_URL.indexOf('YOUR-') > -1) {
      note.textContent = 'config.js 의 RELAY_BASE_URL 을 Render 서버 주소로 바꿔 주세요.';
      note.classList.remove('hidden');
      return;
    }
    note.classList.add('hidden');
    if (loginStarted) return;
    loginStarted = true;

    var tries = 0;
    var timer = setInterval(function () {
      tries += 1;
      if (window.google && google.accounts && google.accounts.id) {
        clearInterval(timer);
        google.accounts.id.initialize({
          client_id: GOOGLE_CLIENT_ID,
          callback: onCredential,
          auto_select: false,
          ux_mode: 'popup',
        });
        google.accounts.id.renderButton($('g_id_button'), {
          type: 'standard',
          theme: 'outline',
          size: 'large',
          shape: 'pill',
          text: 'signin_with',
          logo_alignment: 'left',
          locale: 'ko',
          width: 300,
        });
      } else if (tries > 30) {
        clearInterval(timer);
        loginStarted = false;
        note.textContent = 'Google 로그인 스크립트를 불러오지 못했어요. 네트워크를 확인하고 새로고침해 주세요.';
        note.classList.remove('hidden');
      }
    }, 200);
  }

  /* ── 화면 전환 ───────────────────────────────────────────────── */
  function enterApp() {
    $('login-screen').classList.add('hidden');
    $('app-screen').classList.remove('hidden');
    $('user-email').textContent = state.session ? (state.session.email || '') : '';
    switchTab(state.tab);
    applyComposer();
    syncAll();
  }

  function switchTab(tab) {
    state.tab = tab === 'chat' ? 'chat' : 'office';
    $('tab-btn-office').classList.toggle('active', state.tab === 'office');
    $('tab-btn-office').setAttribute('aria-selected', String(state.tab === 'office'));
    $('tab-btn-chat').classList.toggle('active', state.tab === 'chat');
    $('tab-btn-chat').setAttribute('aria-selected', String(state.tab === 'chat'));
    $('tab-office').classList.toggle('hidden', state.tab !== 'office');
    $('tab-chat').classList.toggle('hidden', state.tab !== 'chat');
    if (state.tab === 'chat') scrollChatToBottom();
    syncAll();
  }

  /* ── 동기화 ──────────────────────────────────────────────────── */
  function syncAll() {
    if (!state.session || state.syncing) return Promise.resolve();
    state.syncing = true;
    return api('/api/agent-chat/feed?limit=200')
      .then(function (data) {
        state.feed = Array.isArray(data.items) ? data.items : [];
        state.lastSync = new Date();
        renderChat();
        renderOffice();
        updateStatus();
        updateSyncLabels();
        collectAcks();
      })
      .catch(function (error) {
        if (error.message !== 'unauthorized') showToast(errorText(error), 'error');
      })
      .then(function () {
        state.syncing = false;
      });
  }

  function updateSyncLabels() {
    var stamp = state.lastSync ? timeLabel(state.lastSync.toISOString()) : '';
    $('office-sync').textContent = stamp ? '동기화 ' + stamp + ' · 25초마다' : '';
    $('chat-sync').textContent = stamp ? '동기화 ' + stamp + ' · 28초마다' : '동기화 대기';
  }

  /* ── ack : 화면에 띄운 항목은 바로 확인 처리 ─────────────────── */
  function collectAcks() {
    var targets = [];
    state.feed.forEach(function (item) {
      if (!item || item.acked) return;
      var seenNow = state.mySent.has(item.id) || item.status === 'done';
      if (!seenNow) return;
      if (state.ackQueue.indexOf(item.id) > -1) return;
      targets.push(item.id);
      state.mySent.delete(item.id);
    });
    if (targets.length) {
      state.ackQueue = state.ackQueue.concat(targets);
      flushAcks();
    }
  }

  function flushAcks() {
    if (state.ackInflight || !state.ackQueue.length) return;
    var batch = state.ackQueue.splice(0, 20);
    state.ackInflight = true;
    api('/api/muse-chat/ack', { method: 'POST', body: { ids: batch } })
      .catch(function () { /* ack 실패는 조용히 넘긴다 */ })
      .then(function () { state.ackInflight = false; });
  }

  /* ── 1) 비서실 지시 ──────────────────────────────────────────── */
  function targetName(source) {
    return source === 'pickle' ? '피클AI' : '메타 뮤즈';
  }

  function targetChipClass(source) {
    return source === 'pickle' ? 'chip-target-pickle' : 'chip-target-muse';
  }

  function questionText(item) {
    var message = item.message || '';
    if (!item.meeting_id) return message;
    var rest = message.replace(/^\[자동 회의\s+\d+\/\d+\]\s*주제:\s*/, '');
    var blocks = rest.split(/\n{2,}/);
    var head = (blocks[0] || '').trim();
    var tail = blocks.slice(1).join('\n\n').trim();
    if (tail && head === String(item.topic || '').trim()) return tail;
    return rest.trim();
  }

  function officeText(item) {
    if (!item.meeting_id) return item.message;
    if (Number(item.turn_index || 1) === 1) return questionText(item);
    return '↪ ' + (item.topic || '자동 회의 이어가기');
  }

  function turnBadge(item, kind) {
    if (!item.meeting_id) return '';
    var cls = kind === 'chat' ? 'badge-turn' : 'chip chip-meeting';
    return '<span class="' + cls + '">회의 ' + esc(item.turn_index) + '/' + esc(item.max_turns) + '</span>';
  }

  function renderOffice() {
    var list = $('office-list');
    var items = state.feed.slice().reverse().slice(0, 40);
    $('office-empty').classList.toggle('hidden', items.length > 0);
    if (!items.length) {
      list.innerHTML = '';
      return;
    }
    list.innerHTML = items.map(function (item) {
      var statusChip = item.status === 'pending'
        ? '<span class="chip chip-pending">답변 대기</span>'
        : '<span class="chip chip-done">답변 완료</span>';
      var reply = item.reply
        ? '<p class="oi-reply">' + esc(item.reply) + '</p>'
        : '';
      return '' +
        '<article class="office-item">' +
          '<div class="oi-top">' +
            '<span class="chip ' + targetChipClass(item.source) + '">' + esc(targetName(item.source)) + '</span>' +
            turnBadge(item) +
            statusChip +
            '<span class="oi-time">' + esc(timeLabel(item.created_at)) + '</span>' +
          '</div>' +
          '<p class="oi-text">' + esc(officeText(item)) + '</p>' +
          reply +
        '</article>';
    }).join('');
  }

  function sendOffice(event) {
    event.preventDefault();
    var input = $('office-message');
    var text = input.value.trim();
    if (!text || state.sending) return;
    state.sending = true;
    $('office-send').disabled = true;
    api('/api/muse-chat/send', {
      method: 'POST',
      body: { message: text, source: state.officeTarget, meeting_turns: 1 },
    }).then(function (data) {
      if (data && data.item) state.mySent.add(data.item.id);
      input.value = '';
      showToast(targetName(state.officeTarget) + '에게 보냈어요');
      return syncAll();
    }).catch(function (error) {
      if (error.message !== 'unauthorized') showToast(errorText(error), 'error');
    }).then(function () {
      state.sending = false;
      $('office-send').disabled = false;
    });
  }

  /* ── 2) 에이전트 채팅방 ──────────────────────────────────────── */
  function speakerOf(item) {
    return item.source === 'pickle' ? 'pickle' : 'muse';
  }

  function bubbleMine(text, badgeHtml) {
    return '<div class="row row-me"><div class="col">' +
      (badgeHtml ? '<div class="name-line">' + badgeHtml + '</div>' : '') +
      '<div class="bubble bubble-me">' + esc(text) + '</div>' +
      '</div></div>';
  }

  function bubbleAi(speaker, text, badgeHtml, at) {
    var isPickle = speaker === 'pickle';
    var name = isPickle ? '피클AI' : '메타 뮤즈';
    var avatar = '<div class="avatar ' + (isPickle ? 'avatar-pickle' : 'avatar-muse') + '">' +
      (isPickle ? '피' : '뮤') + '</div>';
    return '<div class="row row-ai">' + avatar + '<div class="col">' +
      '<div class="name-line"><span>' + esc(name) + '</span>' + (badgeHtml || '') + '</div>' +
      '<div class="bubble ' + (isPickle ? 'bubble-pickle' : 'bubble-muse') + '">' + esc(text) + '</div>' +
      (at ? '<div class="msg-meta">' + esc(timeLabel(at)) + '</div>' : '') +
      '</div></div>';
  }

  function itemNodes(item) {
    var out = [];
    var meeting = !!item.meeting_id;
    var turn = Number(item.turn_index || 1);
    var max = Number(item.max_turns || 1);

    if (meeting && turn >= 2) {
      // 2턴 이후 중계문은 말풍선 대신 가운데 한 줄 배지로 접는다
      var waiting = item.status === 'pending';
      out.push('<div class="relay-badge' + (waiting ? ' is-waiting' : '') + '">🤝 회의 ' + turn + '/' + max +
        ' · ' + esc(targetName(item.source)) + '에게 전달 ' + (waiting ? '중' : '완료') + '</div>');
    } else {
      out.push(bubbleMine(questionText(item), meeting ? turnBadge(item, 'chat') : ''));
    }

    if (item.reply) {
      out.push(bubbleAi(speakerOf(item), item.reply, meeting ? turnBadge(item, 'chat') : '', item.replied_at));
    }
    return out;
  }

  function renderChat() {
    var log = $('chat-log');
    var nearBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 90;

    var nodes = [];
    state.feed.forEach(function (item) {
      nodes = nodes.concat(itemNodes(item));
    });

    if (!nodes.length) {
      log.innerHTML = '<div class="chat-empty">아직 대화가 없어요.<br />아래에서 1회 질문하거나 자동 회의를 시작해 보세요.</div>';
    } else if (state.tidied && nodes.length > 7) {
      var hidden = nodes.length - 6;
      log.innerHTML = '<div class="tidy-note">이전 대화 ' + hidden + '개 정리됨' +
        '<button type="button" data-action="undo-tidy">되돌리기</button></div>' + nodes.slice(-6).join('');
    } else {
      log.innerHTML = nodes.join('');
    }

    if (nearBottom || state.firstChatRender) {
      scrollChatToBottom();
      state.firstChatRender = false;
    }
  }

  function scrollChatToBottom() {
    var log = $('chat-log');
    if (!log) return;
    log.scrollTop = log.scrollHeight;
  }

  function updateStatus() {
    var pending = state.feed.filter(function (item) { return item.status === 'pending'; });
    var el = $('chat-status');
    if (pending.length) {
      var last = pending[pending.length - 1];
      el.textContent = '다음 답변을 기다려요 · ' + (last.meeting_id ? '회의 ' + last.turn_index + '/' + last.max_turns + ' · ' : '') + targetName(last.source) + ' 차례';
      el.classList.add('is-waiting');
    } else {
      el.textContent = '대기 중인 질문이 없어요';
      el.classList.remove('is-waiting');
    }
  }

  function sendChat(event) {
    event.preventDefault();
    var input = $('chat-message');
    var text = input.value.trim();
    if (!text || state.sending) return;
    var payload = { message: text };
    if (state.mode === 'meeting') {
      payload.meeting_turns = state.turns;
      payload.source = 'agent-room';
    } else {
      payload.source = 'web';
      payload.meeting_turns = 1;
    }
    state.sending = true;
    $('chat-send').disabled = true;
    api('/api/muse-chat/send', { method: 'POST', body: payload })
      .then(function (data) {
        if (data && data.item) state.mySent.add(data.item.id);
        input.value = '';
        autoGrow(input);
        return syncAll();
      })
      .catch(function (error) {
        if (error.message !== 'unauthorized') showToast(errorText(error), 'error');
      })
      .then(function () {
        state.sending = false;
        $('chat-send').disabled = false;
      });
  }

  /* ── 입력창 모드(1회 질문 / 자동 회의) ───────────────────────── */
  function saveMode() {
    try {
      sessionStorage.setItem(MODE_KEY, state.mode);
      sessionStorage.setItem(TURNS_KEY, String(state.turns));
    } catch (error) { /* noop */ }
  }

  function applyComposer() {
    $('mode-single').classList.toggle('is-on', state.mode === 'single');
    $('mode-meeting').classList.toggle('is-on', state.mode === 'meeting');
    $('turn-pills').classList.toggle('hidden', state.mode !== 'meeting');
    Array.prototype.forEach.call($('turn-pills').querySelectorAll('.pill'), function (pill) {
      pill.classList.toggle('is-on', Number(pill.dataset.turns) === state.turns);
    });
    var input = $('chat-message');
    if (state.mode === 'meeting') {
      input.placeholder = '회의 주제 (최대 ' + state.turns + '턴)';
    } else {
      input.placeholder = '피클AI에게 한 번 질문하기';
    }
    $('chat-hint').textContent = state.mode === 'meeting'
      ? '자동 회의 ' + state.turns + '턴 · 첫 턴은 메타 뮤즈(에이전트룸)가 시작해요'
      : '1회 질문 · 답변은 이 채팅방에 차례로 쌓여요';
  }

  function setMode(mode) {
    state.mode = mode === 'meeting' ? 'meeting' : 'single';
    saveMode();
    applyComposer();
  }

  function setTurns(turns) {
    state.turns = [4, 6, 8].indexOf(Number(turns)) > -1 ? Number(turns) : 4;
    saveMode();
    applyComposer();
  }

  function autoGrow(textarea) {
    textarea.style.height = 'auto';
    textarea.style.height = Math.min(textarea.scrollHeight, 132) + 'px';
  }

  /* ── 정리 / 되돌리기 (화면에서만) ─────────────────────────────── */
  function tidy() {
    state.tidied = true;
    renderChat();
    $('tidy').classList.add('hidden');
    $('undo-tidy').classList.remove('hidden');
    scrollChatToBottom();
  }

  function untidy() {
    state.tidied = false;
    renderChat();
    $('tidy').classList.remove('hidden');
    $('undo-tidy').classList.add('hidden');
  }

  /* ── 이벤트 연결 ─────────────────────────────────────────────── */
  function bindEvents() {
    $('logout').addEventListener('click', function () { signOut('로그아웃했어요.'); });

    $('tab-btn-office').addEventListener('click', function () { switchTab('office'); });
    $('tab-btn-chat').addEventListener('click', function () { switchTab('chat'); });

    Array.prototype.forEach.call($('office-target').querySelectorAll('.seg'), function (button) {
      button.addEventListener('click', function () {
        state.officeTarget = button.dataset.target === 'web' ? 'web' : 'pickle';
        Array.prototype.forEach.call($('office-target').querySelectorAll('.seg'), function (other) {
          var on = other === button;
          other.classList.toggle('is-on', on);
          other.setAttribute('aria-checked', String(on));
        });
        $('office-hint').textContent = targetName(state.officeTarget) + '에게 1회 질문으로 보냅니다';
      });
    });

    $('office-form').addEventListener('submit', sendOffice);
    $('chat-form').addEventListener('submit', sendChat);

    $('mode-single').addEventListener('click', function () { setMode('single'); });
    $('mode-meeting').addEventListener('click', function () { setMode('meeting'); });

    Array.prototype.forEach.call($('turn-pills').querySelectorAll('.pill'), function (pill) {
      pill.addEventListener('click', function () { setTurns(pill.dataset.turns); });
    });

    $('tidy').addEventListener('click', tidy);
    $('undo-tidy').addEventListener('click', untidy);
    $('chat-log').addEventListener('click', function (event) {
      var target = event.target.closest ? event.target.closest('[data-action="undo-tidy"]') : null;
      if (target) untidy();
    });

    var chatInput = $('chat-message');
    chatInput.addEventListener('input', function () { autoGrow(chatInput); });
    chatInput.addEventListener('keydown', function (event) {
      if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
        event.preventDefault();
        $('chat-form').dispatchEvent(new Event('submit', { cancelable: true }));
      }
    });

    document.addEventListener('visibilitychange', function () {
      if (!document.hidden && state.session) syncAll();
    });
  }

  /* ── 부팅 ────────────────────────────────────────────────────── */
  function boot() {
    try {
      state.mode = sessionStorage.getItem(MODE_KEY) === 'meeting' ? 'meeting' : 'single';
      var savedTurns = Number(sessionStorage.getItem(TURNS_KEY));
      state.turns = [4, 6, 8].indexOf(savedTurns) > -1 ? savedTurns : 4;
    } catch (error) { /* 기본값 사용 */ }

    bindEvents();
    applyComposer();

    setInterval(function () {
      if (state.tab === 'office' && !document.hidden) syncAll();
    }, OFFICE_POLL_MS);
    setInterval(function () {
      if (state.tab === 'chat' && !document.hidden) syncAll();
    }, CHAT_POLL_MS);

    var session = readSession();
    if (session) {
      state.session = session;
      enterApp();
    } else {
      initLogin();
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})();
