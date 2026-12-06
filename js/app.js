import {
  loadState,
  saveState,
  clearAllState,
  createDefaultState,
  estimateStorageUsage
} from './storage.js';
import {
  hashPasscode,
  verifyPasscode,
  encryptBackup,
  decryptBackup
} from './crypto.js';
import { previewAnonymization } from './anonymizer.js';
import { parseChatText, analyzeStyleOffline } from './importer.js';
import { mergeMemories } from './memory.js';
import {
  API_PRESETS,
  testApiConnection,
  generateChatReply,
  generateProactiveMessage,
  extractMemoriesFromRecentTurn,
  extractStyleAndMemoriesFromImport,
  generateMomentPost,
  generateMomentReply
} from './llm.js';

let state = null;
let isSending = false;
let pendingUserBurst = [];
let burstTimer = null;
let currentTab = 'chat';
let currentSubTab = 'notebook';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const randBetween = (min, max) => Math.round(min + Math.random() * (max - min));

function getPaceConfig() {
  const pace = state?.profile?.replyPace || 'natural';
  if (pace === 'fast') {
    return { burstWait: [350, 500], readPause: [150, 300], charMs: 18, minType: 400, maxType: 1200, betweenPause: [250, 450] };
  }
  if (pace === 'relaxed') {
    return { burstWait: [2800, 4200], readPause: [1800, 3600], charMs: 125, minType: 2200, maxType: 6200, betweenPause: [1400, 2800] };
  }
  // natural (default): feels like a real person picking up phone & typing on WeChat
  return { burstWait: [1600, 2600], readPause: [1100, 2400], charMs: 92, minType: 1500, maxType: 4600, betweenPause: [900, 1900] };
}

function calcTypingMs(text, paceCfg) {
  const len = String(text || '').length;
  const jitter = 0.85 + Math.random() * 0.3;
  const raw = (paceCfg.minType * 0.55 + len * paceCfg.charMs) * jitter;
  return Math.max(paceCfg.minType, Math.min(paceCfg.maxType, Math.round(raw)));
}

const $ = (id) => document.getElementById(id);

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

let toastTimer = null;
function showToast(msg, ms = 2400) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add('hidden'), ms);
}

function formatTime(ts) {
  const d = new Date(ts);
  const now = new Date();
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  if (sameDay) return `${hh}:${mm}`;
  return `${d.getMonth() + 1}月${d.getDate()}日 ${hh}:${mm}`;
}

function applyTheme() {
  const pref = state.profile.theme || 'auto';
  const dark =
    pref === 'dark' ||
    (pref === 'auto' && window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);
  document.documentElement.setAttribute('data-theme', dark ? 'dark' : 'light');
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', dark ? '#111317' : '#ededed');
}

function switchTab(tab) {
  currentTab = tab;
  ['chat', 'moments', 'memory', 'settings'].forEach((t) => {
    $('tab-' + t).classList.toggle('hidden', t !== tab);
  });
  document.querySelectorAll('.nav-item').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.tab === tab);
  });
  if (tab === 'chat') scrollChatBottom();
  if (tab === 'settings') refreshStorageUsage();
}

function switchSubTab(sub) {
  currentSubTab = sub;
  ['notebook', 'import', 'anonymizer'].forEach((s) => {
    $('subtab-' + s).classList.toggle('hidden', s !== sub);
  });
  document.querySelectorAll('.seg-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.subtab === sub);
  });
}

function scrollChatBottom() {
  const sc = $('chat-scroll');
  requestAnimationFrame(() => {
    sc.scrollTop = sc.scrollHeight;
  });
}

function updateHeaderUI() {
  const p = state.profile;
  $('chat-name').textContent = p.aiName || '他';
  $('chat-avatar').textContent = (p.aiAvatarChar || p.aiName || '他').slice(0, 1);
  $('chat-avatar').style.backgroundColor = p.aiAvatarColor || '#2f3542';
  $('btn-quick-lock').classList.toggle('hidden', !state.security.lockEnabled);
  const modeNote = state.api.apiKey || (state.api.baseUrl || '').includes('localhost')
    ? `在线 · 本地存 ${state.memories.length} 条记忆`
    : `离线演示模式 · 本地存 ${state.memories.length} 条记忆`;
  if (!isSending) {
    $('chat-status').textContent = modeNote;
  }
  $('memory-summary-sub').textContent = `${state.memories.length} 条记忆 · ${state.styleSnippets.length} 段语感样本`;
}

function renderChat() {
  const list = $('chat-list');
  const p = state.profile;
  const aiChar = escapeHtml((p.aiAvatarChar || p.aiName || '他').slice(0, 1));
  const aiColor = escapeHtml(p.aiAvatarColor || '#2f3542');

  let lastTs = 0;
  const parts = [];

  state.messages.forEach((m, idx) => {
    if (!lastTs || m.ts - lastTs > 15 * 60 * 1000) {
      parts.push(`<div class="time-divider">${formatTime(m.ts)}</div>`);
    }
    lastTs = m.ts;

    if (m.role === 'user') {
      parts.push(`
        <div class="msg-row me">
          <div class="msg-col">
            <div class="bubble me">${escapeHtml(m.text)}</div>
          </div>
          <div class="avatar avatar-sm avatar-me">我</div>
        </div>
      `);
    } else {
      const hits = Array.isArray(m.memoryHits) ? m.memoryHits : [];
      const hitHtml = hits.length
        ? `
          <button type="button" class="mem-hit-btn" data-hit-toggle="${idx}">
            触发 ${hits.length} 条长期记忆 · 点开看
          </button>
          <div id="hit-box-${idx}" class="mem-hit-box hidden">
            ${hits.map((h) => `<div>• ${escapeHtml(h.date ? `(${h.date}) ` : '')}${escapeHtml(h.text)}</div>`).join('')}
          </div>
        `
        : '';
      parts.push(`
        <div class="msg-row">
          <div class="avatar avatar-sm" style="background:${aiColor};">${aiChar}</div>
          <div class="msg-col">
            <div class="bubble ai">${escapeHtml(m.text)}</div>
            ${hitHtml}
          </div>
        </div>
      `);
    }
  });

  list.innerHTML = parts.join('');
  list.querySelectorAll('[data-hit-toggle]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const box = $('hit-box-' + btn.dataset.hitToggle);
      if (box) box.classList.toggle('hidden');
    });
  });
  scrollChatBottom();
}

function renderMoments() {
  const container = $('moments-list');
  const p = state.profile;
  const aiName = escapeHtml(p.aiName || '他');
  const aiChar = escapeHtml((p.aiAvatarChar || p.aiName || '他').slice(0, 1));
  const aiColor = escapeHtml(p.aiAvatarColor || '#2f3542');

  if (!state.moments.length) {
    container.innerHTML = '<div class="card"><div class="muted">还没有动态，点右上角「刷一条新动态」试试。</div></div>';
    return;
  }

  container.innerHTML = state.moments
    .map(
      (item) => `
      <article class="card">
        <div class="row" style="align-items:flex-start;">
          <div class="avatar avatar-sm" style="background:${aiColor};">${aiChar}</div>
          <div style="flex:1; min-width:0; display:flex; flex-direction:column; gap:8px;">
            <div class="row-between">
              <strong style="font-size:14px;">${aiName}</strong>
              <span class="muted">${formatTime(item.ts)}</span>
            </div>
            <div style="font-size:14px; line-height:1.55; white-space:pre-wrap;">${escapeHtml(item.text)}</div>
            <div class="row-wrap">
              <span class="tag">${escapeHtml(item.mood || '日常')}</span>
              <button type="button" class="btn btn-xs ${item.liked ? 'tag-green' : ''}" data-like-moment="${item.id}">
                ${item.liked ? '已赞' : '赞'}
              </button>
              <button type="button" class="btn btn-xs" data-comment-toggle="${item.id}">评论</button>
              <button type="button" class="btn btn-xs btn-danger" data-del-moment="${item.id}">删除</button>
            </div>
            <div id="moment-comment-form-${item.id}" class="row hidden">
              <input type="text" class="input" id="moment-comment-input-${item.id}" placeholder="留一句评论…" />
              <button type="button" class="btn btn-primary btn-xs" data-send-comment="${item.id}">发</button>
            </div>
            ${
              item.comments && item.comments.length
                ? `<div class="comment-box">
                    ${item.comments
                      .map((c) => `<div><strong>${escapeHtml(c.who)}：</strong><span>${escapeHtml(c.text)}</span></div>`)
                      .join('')}
                  </div>`
                : ''
            }
          </div>
        </div>
      </article>
    `
    )
    .join('');

  container.querySelectorAll('[data-like-moment]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const m = state.moments.find((x) => x.id === btn.dataset.likeMoment);
      if (!m) return;
      m.liked = !m.liked;
      await saveState(state);
      renderMoments();
    });
  });

  container.querySelectorAll('[data-del-moment]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      state.moments = state.moments.filter((x) => x.id !== btn.dataset.delMoment);
      await saveState(state);
      renderMoments();
    });
  });

  container.querySelectorAll('[data-comment-toggle]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const form = $('moment-comment-form-' + btn.dataset.commentToggle);
      if (form) {
        form.classList.toggle('hidden');
        if (!form.classList.contains('hidden')) {
          $('moment-comment-input-' + btn.dataset.commentToggle)?.focus();
        }
      }
    });
  });

  container.querySelectorAll('[data-send-comment]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = btn.dataset.sendComment;
      const input = $('moment-comment-input-' + id);
      const text = (input?.value || '').trim();
      if (!text) return;
      const item = state.moments.find((x) => x.id === id);
      if (!item) return;
      item.comments = item.comments || [];
      item.comments.push({ who: '我', text });
      input.value = '';
      await saveState(state);
      renderMoments();
      try {
        const reply = await generateMomentReply(state, item.text, text);
        item.comments.push({ who: state.profile.aiName || '他', text: reply });
        await saveState(state);
        renderMoments();
        showToast(`${state.profile.aiName || '他'}回复了你的评论`);
      } catch (err) {
        showToast('评论回复失败：' + err.message);
      }
    });
  });
}

function renderMemories() {
  const q = ($('mem-search').value || '').trim().toLowerCase();
  const filterFn = (m) => !q || `${m.tag || ''} ${m.date || ''} ${m.text || ''}`.toLowerCase().includes(q);
  const profiles = state.memories.filter((m) => m.type === 'profile' && filterFn(m));
  const events = state.memories.filter((m) => m.type !== 'profile' && filterFn(m));

  const renderList = (el, items, emptyText) => {
    if (!items.length) {
      el.innerHTML = `<div class="muted">${emptyText}</div>`;
      return;
    }
    el.innerHTML = items
      .map(
        (m) => `
        <div style="padding:9px 10px; border-radius:10px; background:var(--bg-subtle); border:1px solid var(--border); display:flex; flex-direction:column; gap:6px;">
          <div class="row-between">
            <div class="row" style="gap:5px; flex-wrap:wrap;">
              <span class="tag">${escapeHtml(m.tag || '记忆')}</span>
              ${m.date ? `<span class="muted">${escapeHtml(m.date)}</span>` : ''}
              ${m.source ? `<span class="muted">· ${escapeHtml(m.source)}</span>` : ''}
            </div>
            <div class="row" style="gap:4px;">
              <button type="button" class="btn btn-xs" data-edit-mem="${m.id}">改</button>
              <button type="button" class="btn btn-xs btn-danger" data-del-mem="${m.id}">删</button>
            </div>
          </div>
          <div style="font-size:13px; line-height:1.5;">${escapeHtml(m.text)}</div>
        </div>
      `
      )
      .join('');

    el.querySelectorAll('[data-del-mem]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        state.memories = state.memories.filter((x) => x.id !== btn.dataset.delMem);
        await saveState(state);
        renderMemories();
        updateHeaderUI();
        showToast('已删除该条记忆');
      });
    });

    el.querySelectorAll('[data-edit-mem]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const target = state.memories.find((x) => x.id === btn.dataset.editMem);
        if (!target) return;
        const next = window.prompt('修改这条记忆内容：', target.text);
        if (next === null) return;
        const trimmed = next.trim();
        if (!trimmed) return;
        target.text = trimmed;
        await saveState(state);
        renderMemories();
        showToast('记忆已更新');
      });
    });
  };

  renderList($('profile-mem-list'), profiles, '暂无长期档案，点右上角「记一条」或导入聊天提炼');
  renderList($('event-mem-list'), events, '暂无过往事件，聊天和导入都会沉淀到这里');
  updateHeaderUI();
}

function renderImportSection() {
  $('style-guide-input').value = state.profile.styleGuide || '';
  const stats = analyzeStyleOffline(state.styleSnippets);
  $('offline-style-stats').textContent = stats.totalAiLines
    ? `离线语感统计（基于 ${stats.totalAiLines} 条他的历史消息）：${stats.summary}`
    : '尚未导入语感样本。导入微信或抖音对话后，会自动在本地分析句长、连发习惯与口头禅。';

  $('snippet-count-label').textContent = `${state.styleSnippets.length} 段`;
  const list = $('snippet-list');
  if (!state.styleSnippets.length) {
    list.innerHTML = '<div class="muted">还没有导入语感范例。</div>';
    return;
  }

  const sourceMap = { wechat: '微信', douyin: '抖音', mixed: '微信+抖音' };
  list.innerHTML = state.styleSnippets
    .map((s) => {
      const preview = (s.turns || [])
        .slice(0, 4)
        .map((t) => `${t.speaker === 'ai' ? '他' : '我'}：${t.text}`)
        .join('\n');
      return `
        <div style="padding:10px; border-radius:10px; background:var(--bg-subtle); border:1px solid var(--border); display:flex; flex-direction:column; gap:6px;">
          <div class="row-between">
            <div class="row" style="gap:6px;">
              <span class="tag tag-green">${sourceMap[s.source] || '导入'}</span>
              <span style="font-size:12px; font-weight:600;">${escapeHtml(s.note || '语感切片')}</span>
              <span class="muted">${(s.turns || []).length} 句</span>
            </div>
            <button type="button" class="btn btn-xs btn-danger" data-del-snippet="${s.id}">删</button>
          </div>
          <div class="muted" style="white-space:pre-wrap;">${escapeHtml(preview)}${(s.turns || []).length > 4 ? '\n…' : ''}</div>
        </div>
      `;
    })
    .join('');

  list.querySelectorAll('[data-del-snippet]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      state.styleSnippets = state.styleSnippets.filter((x) => x.id !== btn.dataset.delSnippet);
      await saveState(state);
      renderImportSection();
      updateHeaderUI();
      showToast('已删除该段语感样本');
    });
  });
}

function renderAnonymizerSection() {
  const a = state.anonymizer;
  $('anon-enabled').checked = !!a.enabled;
  $('anon-phones').checked = !!a.maskPhonesAndIds;
  $('anon-restore').checked = !!a.restoreOnDisplay;

  const list = $('anon-rule-list');
  if (!a.rules.length) {
    list.innerHTML = '<div class="muted">还没有自定义敏感词规则。建议把真实姓名、居住地加进来。</div>';
  } else {
    list.innerHTML = a.rules
      .map(
        (r) => `
        <div class="row-between" style="padding:7px 10px; border-radius:8px; background:var(--bg-subtle); border:1px solid var(--border); font-size:12px;">
          <span>${escapeHtml(r.raw)} → <strong>${escapeHtml(r.alias)}</strong></span>
          <button type="button" class="btn btn-xs btn-danger" data-del-anon="${r.id}">删</button>
        </div>
      `
      )
      .join('');
    list.querySelectorAll('[data-del-anon]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        state.anonymizer.rules = state.anonymizer.rules.filter((x) => x.id !== btn.dataset.delAnon);
        await saveState(state);
        renderAnonymizerSection();
        updateAnonPreview();
      });
    });
  }
  updateAnonPreview();
}

function updateAnonPreview() {
  const sample = $('anon-test-in').value;
  if (!sample) {
    $('anon-test-out').textContent = '脱敏预览会显示在这里';
    return;
  }
  const { anonymized, replacedCount } = previewAnonymization(sample, state.anonymizer);
  $('anon-test-out').textContent = `${anonymized}\n（本地已替换 ${replacedCount} 处敏感信息）`;
}

function renderSettings() {
  const p = state.profile;
  $('set-ai-name').value = p.aiName || '';
  $('set-ai-char').value = p.aiAvatarChar || '';
  $('set-ai-color').value = p.aiAvatarColor || '#2f3542';
  $('set-user-call').value = p.userCallName || '';
  $('set-persona-base').value = p.personaBase || '';
  $('set-split-bubbles').checked = !!p.splitBubbles;
  $('set-reply-pace').value = p.replyPace || 'natural';
  $('set-auto-memory').checked = !!p.autoExtractMemory;
  $('set-theme').value = p.theme || 'auto';

  const provSelect = $('set-api-provider');
  provSelect.innerHTML = Object.entries(API_PRESETS)
    .map(([key, val]) => `<option value="${key}">${escapeHtml(val.label)}</option>`)
    .join('');
  provSelect.value = state.api.provider || 'deepseek';
  $('set-api-url').value = state.api.baseUrl || '';
  $('set-api-model').value = state.api.model || '';
  $('set-api-key').value = state.api.apiKey || '';

  const locked = !!state.security.lockEnabled;
  $('lock-status-tag').textContent = locked ? '已开启' : '未开启';
  $('lock-status-tag').classList.toggle('tag-green', locked);
  $('btn-disable-lock').classList.toggle('hidden', !locked);
  refreshStorageUsage();
}

async function refreshStorageUsage() {
  const bytes = await estimateStorageUsage();
  const kb = (bytes / 1024).toFixed(1);
  const approxJsonKb = (new Blob([JSON.stringify(state)]).size / 1024).toFixed(1);
  $('storage-usage-sub').textContent = `纯本地存储 · 当前数据约 ${approxJsonKb} KB${bytes ? `（浏览器缓存 ${kb} KB）` : ''}`;
}

async function handleSendMessage(e) {
  e.preventDefault();
  const input = $('chat-input');
  const text = input.value.trim();
  if (!text) return;

  input.value = '';
  input.style.height = 'auto';

  // Append immediately so user can send multiple consecutive WeChat messages naturally
  state.messages.push({
    id: `u-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
    role: 'user',
    text,
    ts: Date.now()
  });
  await saveState(state);
  renderChat();

  pendingUserBurst.push(text);
  clearTimeout(burstTimer);

  const paceCfg = getPaceConfig();
  const waitMs = randBetween(paceCfg.burstWait[0], paceCfg.burstWait[1]);
  burstTimer = setTimeout(() => {
    if (!isSending) processPendingBurst();
  }, waitMs);
}

async function processPendingBurst() {
  if (isSending || !pendingUserBurst.length) return;
  const combinedText = pendingUserBurst.join('\n');
  pendingUserBurst = [];
  isSending = true;

  const paceCfg = getPaceConfig();

  try {
    // Phase 1: Natural "reading message" pause (do NOT flash "typing..." instantaneously)
    const readWait = randBetween(paceCfg.readPause[0], paceCfg.readPause[1]);
    // Fire LLM request in parallel while simulating reading time
    const llmPromise = generateChatReply(state, combinedText);
    await sleep(readWait);

    // Phase 2: Show "对方正在输入…" and ensure realistic typing duration for first bubble
    $('chat-status').textContent = '对方正在输入…';
    const typingStart = Date.now();
    const { bubbles, relevantEvents } = await llmPromise;

    for (let i = 0; i < bubbles.length; i++) {
      const bubbleText = bubbles[i];
      const targetTypeMs = calcTypingMs(bubbleText, paceCfg);

      if (i === 0) {
        const elapsed = Date.now() - typingStart;
        if (elapsed < targetTypeMs) {
          await sleep(targetTypeMs - elapsed);
        }
      } else {
        // Brief idle breath between bubbles, then "typing..." again
        updateHeaderUI();
        await sleep(randBetween(paceCfg.betweenPause[0], paceCfg.betweenPause[1]));
        $('chat-status').textContent = '对方正在输入…';
        await sleep(targetTypeMs);
      }

      state.messages.push({
        id: `a-${Date.now()}-${i}`,
        role: 'ai',
        text: bubbleText,
        ts: Date.now(),
        memoryHits: i === bubbles.length - 1 ? relevantEvents : []
      });
      await saveState(state);
      renderChat();
    }

    // Background automatic memory extraction
    if (state.profile.autoExtractMemory) {
      const joinedReply = bubbles.join(' ');
      extractMemoriesFromRecentTurn(state, combinedText, joinedReply)
        .then(async (extracted) => {
          if (!extracted.length) return;
          const { merged, added } = mergeMemories(state.memories, extracted);
          if (added.length) {
            state.memories = merged;
            await saveState(state);
            renderMemories();
            showToast(`已自动记入 ${added.length} 条新记忆`);
          }
        })
        .catch(() => {});
    }
  } catch (err) {
    state.messages.push({
      id: `err-${Date.now()}`,
      role: 'ai',
      text: `刚才消息没发出去：${err.message}`,
      ts: Date.now(),
      memoryHits: []
    });
    await saveState(state);
    renderChat();
  } finally {
    isSending = false;
    updateHeaderUI();
    if (pendingUserBurst.length) {
      const nextWait = randBetween(paceCfg.burstWait[0], paceCfg.burstWait[1]);
      clearTimeout(burstTimer);
      burstTimer = setTimeout(() => processPendingBurst(), nextWait);
    }
  }
}

async function handleProactive() {
  if (isSending) return;
  isSending = true;
  $('btn-proactive').disabled = true;
  const paceCfg = getPaceConfig();
  $('chat-status').textContent = '对方正在输入…';
  try {
    const typingStart = Date.now();
    const bubbles = await generateProactiveMessage(state);
    for (let i = 0; i < bubbles.length; i++) {
      const targetMs = calcTypingMs(bubbles[i], paceCfg);
      if (i === 0) {
        const elapsed = Date.now() - typingStart;
        if (elapsed < targetMs) await sleep(targetMs - elapsed);
      } else {
        updateHeaderUI();
        await sleep(randBetween(paceCfg.betweenPause[0], paceCfg.betweenPause[1]));
        $('chat-status').textContent = '对方正在输入…';
        await sleep(targetMs);
      }
      state.messages.push({
        id: `pro-${Date.now()}-${i}`,
        role: 'ai',
        text: bubbles[i],
        ts: Date.now(),
        memoryHits: []
      });
      await saveState(state);
      renderChat();
    }
  } catch (err) {
    showToast('主动发消息失败：' + err.message);
  } finally {
    isSending = false;
    $('btn-proactive').disabled = false;
    updateHeaderUI();
  }
}

function getImportTurns() {
  const raw = $('import-raw-text').value.trim();
  if (!raw) {
    showToast('先粘一段微信或抖音聊天记录，或者选个本地文件');
    return null;
  }
  const aiAliases = $('import-ai-alias')
    .value.split(/[,，]/)
    .map((s) => s.trim())
    .filter(Boolean);
  const userAliases = $('import-user-alias')
    .value.split(/[,，]/)
    .map((s) => s.trim())
    .filter(Boolean);

  if (state.profile.aiName) aiAliases.push(state.profile.aiName);
  const turns = parseChatText(raw, { aiAliases, userAliases });
  if (!turns.length) {
    showToast('没有识别出对话内容，可以试试写成“他：… / 我：…”');
    return null;
  }
  return turns;
}

async function handleImportOffline() {
  const turns = getImportTurns();
  if (!turns) return;

  const source = $('import-source').value;
  const note = $('import-note').value.trim() || `${source === 'douyin' ? '抖音' : source === 'wechat' ? '微信' : '合并'}聊天切片`;

  state.styleSnippets.unshift({
    id: `snip-${Date.now()}`,
    source,
    note,
    turns: turns.slice(0, 80),
    createdAt: Date.now()
  });

  const stats = analyzeStyleOffline(state.styleSnippets);
  if (!state.profile.styleGuide && stats.summary) {
    state.profile.styleGuide = stats.summary;
  }

  $('import-raw-text').value = '';
  $('import-note').value = '';
  await saveState(state);
  renderImportSection();
  updateHeaderUI();
  showToast(`已离线入库 ${turns.length} 句对话，已更新本地语感`);
}

async function handleImportAI() {
  const turns = getImportTurns();
  if (!turns) return;

  const isOllama = (state.api.baseUrl || '').includes('localhost') || (state.api.baseUrl || '').includes('127.0.0.1');
  if (!state.api.apiKey && !isOllama) {
    showToast('请先去「设定」填好你自己的 API Key，或先点「纯离线解析入库」');
    return;
  }

  const btn = $('btn-import-ai');
  btn.disabled = true;
  btn.textContent = '脱敏提炼中…';

  try {
    const source = $('import-source').value;
    const sourceLabel = source === 'douyin' ? '抖音' : source === 'wechat' ? '微信' : '微信+抖音';
    const note = $('import-note').value.trim() || `${sourceLabel}提炼切片`;

    // Save snippet locally first
    state.styleSnippets.unshift({
      id: `snip-${Date.now()}`,
      source,
      note,
      turns: turns.slice(0, 80),
      createdAt: Date.now()
    });

    const { styleGuide, memories } = await extractStyleAndMemoriesFromImport(state, turns, sourceLabel);
    if (styleGuide) {
      state.profile.styleGuide = state.profile.styleGuide
        ? `${state.profile.styleGuide}\n${styleGuide}`.slice(0, 500)
        : styleGuide;
    }

    const { merged, added } = mergeMemories(state.memories, memories);
    state.memories = merged;

    $('import-raw-text').value = '';
    $('import-note').value = '';
    await saveState(state);
    renderImportSection();
    renderMemories();
    updateHeaderUI();
    showToast(`提炼完成：更新语感并新增 ${added.length} 条历史记忆`, 3200);
  } catch (err) {
    showToast('提炼失败：' + err.message, 3200);
  } finally {
    btn.disabled = false;
    btn.textContent = '脱敏后 AI 深度提炼';
  }
}

function lockApp() {
  if (!state.security.lockEnabled) return;
  $('unlock-input').value = '';
  $('unlock-error').classList.add('hidden');
  $('lock-overlay').classList.remove('hidden');
  setTimeout(() => $('unlock-input').focus(), 50);
}

async function handleUnlock() {
  const pass = $('unlock-input').value;
  if (!pass) return;
  const ok = await verifyPasscode(pass, state.security.passcodeSalt, state.security.passcodeHash);
  if (ok) {
    $('lock-overlay').classList.add('hidden');
    $('unlock-input').value = '';
  } else {
    $('unlock-error').textContent = '密码不对，请重试';
    $('unlock-error').classList.remove('hidden');
  }
}

function bindEvents() {
  // Bottom nav
  document.querySelectorAll('.nav-item').forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });

  // Memory subtabs
  document.querySelectorAll('.seg-btn').forEach((btn) => {
    btn.addEventListener('click', () => switchSubTab(btn.dataset.subtab));
  });

  // Lock screen
  $('unlock-btn').addEventListener('click', handleUnlock);
  $('unlock-input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') handleUnlock();
  });
  $('btn-quick-lock').addEventListener('click', lockApp);

  // Chat
  $('chat-form').addEventListener('submit', handleSendMessage);
  $('chat-input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      handleSendMessage(e);
    }
  });
  $('chat-input').addEventListener('input', (e) => {
    e.target.style.height = 'auto';
    e.target.style.height = Math.min(e.target.scrollHeight, 100) + 'px';
  });
  $('btn-proactive').addEventListener('click', handleProactive);

  // Moments
  $('btn-new-moment').addEventListener('click', async () => {
    const btn = $('btn-new-moment');
    btn.disabled = true;
    btn.textContent = '生成中…';
    try {
      const post = await generateMomentPost(state);
      state.moments.unshift({
        id: `mom-${Date.now()}`,
        ts: Date.now(),
        text: post.text,
        mood: post.mood,
        liked: false,
        comments: []
      });
      await saveState(state);
      renderMoments();
      showToast('已更新一条新动态');
    } catch (err) {
      showToast('生成失败：' + err.message);
    } finally {
      btn.disabled = false;
      btn.textContent = '刷一条新动态';
    }
  });

  // Memory notebook
  $('mem-search').addEventListener('input', renderMemories);
  $('btn-toggle-add-mem').addEventListener('click', () => {
    $('add-mem-card').classList.toggle('hidden');
  });
  $('btn-cancel-add-mem').addEventListener('click', () => {
    $('add-mem-card').classList.add('hidden');
  });
  $('btn-save-add-mem').addEventListener('click', async () => {
    const text = $('add-mem-text').value.trim();
    if (!text) {
      showToast('先填一下记忆内容');
      return;
    }
    const { merged } = mergeMemories(state.memories, [
      {
        type: $('add-mem-type').value,
        tag: $('add-mem-tag').value.trim() || ($('add-mem-type').value === 'profile' ? '长期档案' : '过往记忆'),
        date: $('add-mem-date').value.trim() || new Date().toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' }),
        text,
        source: '手动'
      }
    ]);
    state.memories = merged;
    $('add-mem-text').value = '';
    $('add-mem-tag').value = '';
    $('add-mem-date').value = '';
    $('add-mem-card').classList.add('hidden');
    await saveState(state);
    renderMemories();
    showToast('已存入本地记忆本');
  });

  // Importer
  $('import-file-input').addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const text = await file.text();
    $('import-raw-text').value = text;
    showToast(`已读取文件：${file.name}`);
    e.target.value = '';
  });
  $('btn-import-offline').addEventListener('click', handleImportOffline);
  $('btn-import-ai').addEventListener('click', handleImportAI);
  $('btn-save-style-guide').addEventListener('click', async () => {
    state.profile.styleGuide = $('style-guide-input').value.trim();
    await saveState(state);
    showToast('语感规则已保存');
  });

  // Anonymizer
  $('anon-enabled').addEventListener('change', async (e) => {
    state.anonymizer.enabled = e.target.checked;
    await saveState(state);
    updateAnonPreview();
  });
  $('anon-phones').addEventListener('change', async (e) => {
    state.anonymizer.maskPhonesAndIds = e.target.checked;
    await saveState(state);
    updateAnonPreview();
  });
  $('anon-restore').addEventListener('change', async (e) => {
    state.anonymizer.restoreOnDisplay = e.target.checked;
    await saveState(state);
  });
  $('btn-add-anon').addEventListener('click', async () => {
    const raw = $('anon-raw').value.trim();
    const alias = $('anon-alias').value.trim();
    if (!raw || !alias) {
      showToast('真实词和替换代称都要填');
      return;
    }
    state.anonymizer.rules.push({ id: `an-${Date.now()}`, raw, alias });
    $('anon-raw').value = '';
    $('anon-alias').value = '';
    await saveState(state);
    renderAnonymizerSection();
    showToast('脱敏规则已添加');
  });
  $('anon-test-in').addEventListener('input', updateAnonPreview);

  // Settings: Profile
  $('btn-save-profile').addEventListener('click', async () => {
    state.profile.aiName = $('set-ai-name').value.trim() || '他';
    state.profile.aiAvatarChar = $('set-ai-char').value.trim() || state.profile.aiName.slice(0, 1);
    state.profile.aiAvatarColor = $('set-ai-color').value || '#2f3542';
    state.profile.userCallName = $('set-user-call').value.trim();
    state.profile.personaBase = $('set-persona-base').value.trim();
    state.profile.splitBubbles = $('set-split-bubbles').checked;
    state.profile.replyPace = $('set-reply-pace').value || 'natural';
    state.profile.autoExtractMemory = $('set-auto-memory').checked;
    state.profile.theme = $('set-theme').value;
    await saveState(state);
    applyTheme();
    updateHeaderUI();
    renderChat();
    renderMoments();
    showToast('角色设定已保存');
  });

  // Settings: API
  $('set-api-provider').addEventListener('change', (e) => {
    const preset = API_PRESETS[e.target.value];
    if (preset && e.target.value !== 'custom') {
      $('set-api-url').value = preset.baseUrl;
      $('set-api-model').value = preset.model;
    }
  });
  $('btn-save-api').addEventListener('click', async () => {
    state.api.provider = $('set-api-provider').value;
    state.api.baseUrl = $('set-api-url').value.trim();
    state.api.model = $('set-api-model').value.trim();
    state.api.apiKey = $('set-api-key').value.trim();
    await saveState(state);
    updateHeaderUI();
    showToast('接口配置已保存在本地');
  });
  $('btn-test-api').addEventListener('click', async () => {
    const cfg = {
      baseUrl: $('set-api-url').value.trim(),
      model: $('set-api-model').value.trim(),
      apiKey: $('set-api-key').value.trim()
    };
    const btn = $('btn-test-api');
    btn.disabled = true;
    btn.textContent = '测试中…';
    try {
      const reply = await testApiConnection(cfg);
      showToast(`连接成功：${reply}`);
    } catch (err) {
      showToast('连接失败：' + err.message, 3400);
    } finally {
      btn.disabled = false;
      btn.textContent = '测试连接';
    }
  });

  // Settings: Local Passcode Lock
  $('btn-set-lock').addEventListener('click', async () => {
    const pass = $('set-lock-pass').value;
    if (!pass || pass.length < 4) {
      showToast('密码至少需要 4 位');
      return;
    }
    const { salt, hash } = await hashPasscode(pass);
    state.security.lockEnabled = true;
    state.security.passcodeSalt = salt;
    state.security.passcodeHash = hash;
    $('set-lock-pass').value = '';
    await saveState(state);
    renderSettings();
    updateHeaderUI();
    showToast('本地密码锁已开启');
  });
  $('btn-disable-lock').addEventListener('click', async () => {
    state.security.lockEnabled = false;
    state.security.passcodeSalt = '';
    state.security.passcodeHash = '';
    await saveState(state);
    renderSettings();
    updateHeaderUI();
    showToast('已关闭本地密码锁');
  });

  // Encrypted Backup Export / Restore
  $('btn-export-enc').addEventListener('click', async () => {
    const pass = $('backup-password').value;
    if (!pass || pass.length < 4) {
      showToast('请先输入至少 4 位的加密密码');
      return;
    }
    try {
      const payload = structuredClone(state);
      if ($('backup-exclude-key').checked && payload.api) {
        payload.api.apiKey = '';
      }
      const envelope = await encryptBackup(payload, pass);
      const blob = new Blob([JSON.stringify(envelope, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      const stamp = new Date().toISOString().slice(0, 10);
      a.href = url;
      a.download = `xiaoshouji-backup-${stamp}.enc.json`;
      a.click();
      URL.revokeObjectURL(url);
      showToast('已导出 AES-256 加密备份文件');
    } catch (err) {
      showToast('导出失败：' + err.message);
    }
  });

  $('import-enc-file').addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const pass = $('backup-password').value;
    if (!pass) {
      showToast('请先在上方输入框填好备份密码再选文件');
      e.target.value = '';
      return;
    }
    try {
      const envelope = JSON.parse(await file.text());
      const restored = await decryptBackup(envelope, pass);
      // Preserve current API key if backup excluded it
      const existingKey = state.api.apiKey;
      state = { ...createDefaultState(), ...restored };
      if (!state.api.apiKey && existingKey) {
        state.api.apiKey = existingKey;
      }
      await saveState(state);
      renderAll();
      showToast('密文解密成功，已恢复全部本地记录');
    } catch (err) {
      showToast(err.message, 3200);
    } finally {
      e.target.value = '';
    }
  });

  // Danger zone
  $('btn-clear-chat').addEventListener('click', async () => {
    if (!window.confirm('确认只清空聊天记录？（长期记忆本和语感范例会保留）')) return;
    state.messages = [];
    await saveState(state);
    renderChat();
    showToast('已清空聊天记录');
  });
  $('btn-clear-all').addEventListener('click', async () => {
    if (!window.confirm('确认彻底清空本机所有记录、记忆、语感和设定？此操作不可撤销。')) return;
    await clearAllState();
    state = createDefaultState();
    await saveState(state);
    renderAll();
    showToast('已彻底清空本地数据');
  });
}

function renderAll() {
  applyTheme();
  updateHeaderUI();
  renderChat();
  renderMoments();
  renderMemories();
  renderImportSection();
  renderAnonymizerSection();
  renderSettings();
}

async function init() {
  state = await loadState();
  bindEvents();
  renderAll();

  if (state.security.lockEnabled) {
    lockApp();
  }

  if ('serviceWorker' in navigator && location.protocol.startsWith('http')) {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  }
}

init();
