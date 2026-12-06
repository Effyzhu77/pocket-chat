// Dual-layer Long-Term Memory Engine (Profile + Local Chinese Bigram/Keyword Event RAG)

import { anonymizeText } from './anonymizer.js';
import { analyzeStyleOffline } from './importer.js';

function tokenizeZh(text) {
  const clean = String(text || '')
    .toLowerCase()
    .replace(/[^\u4e00-\u9fa5a-z0-9]/g, ' ')
    .trim();
  const tokens = new Set();

  // English / numbers
  const words = clean.split(/\s+/).filter((w) => w.length >= 2);
  for (const w of words) tokens.add(w);

  // Chinese unigrams (filtered) and bigrams
  const zhOnly = clean.replace(/[^ \u4e00-\u9fa5]/g, '').replace(/\s+/g, '');
  const stopChars = new Set(['的', '了', '在', '是', '我', '你', '他', '她', '就', '都', '也', '很', '吗', '呢', '吧', '啊', '呀', '哦', '嗯', '哈', '这', '那', '有', '没', '不', '去', '来', '个', '和', '跟', '把', '被', '让', '给', '会', '要', '想', '说']);
  for (let i = 0; i < zhOnly.length; i++) {
    const c1 = zhOnly[i];
    if (!stopChars.has(c1)) tokens.add(c1);
    if (i + 1 < zhOnly.length) {
      tokens.add(zhOnly.slice(i, i + 2));
    }
    if (i + 2 < zhOnly.length) {
      tokens.add(zhOnly.slice(i, i + 3));
    }
  }
  return tokens;
}

export function retrieveRelevantMemories(queryText, memories, topK = 5) {
  const events = (memories || []).filter((m) => m.type === 'event' && m.text);
  if (!events.length) return [];

  const qTokens = tokenizeZh(queryText);
  if (!qTokens.size) {
    // Fallback to most recent 2 events
    return events.slice(0, 2);
  }

  const scored = events.map((mem, idx) => {
    const mTokens = tokenizeZh(`${mem.tag || ''} ${mem.date || ''} ${mem.text}`);
    let score = 0;
    for (const t of qTokens) {
      if (mTokens.has(t)) {
        score += t.length >= 2 ? 3 : 0.6;
      }
    }
    // Slight recency boost
    const recencyBoost = Math.max(0, 0.5 - idx * 0.02);
    return { mem, score: score > 0 ? score + recencyBoost : 0 };
  });

  const hits = scored
    .filter((s) => s.score >= 1.5)
    .sort((a, b) => b.score - a.score)
    .slice(0, topK)
    .map((s) => s.mem);

  return hits;
}

export function selectStyleExamples(styleSnippets, queryText, maxSnippets = 4) {
  const list = (styleSnippets || []).filter((s) => Array.isArray(s.turns) && s.turns.length);
  if (!list.length) return [];

  const qTokens = tokenizeZh(queryText);
  const scored = list.map((snip) => {
    const joined = snip.turns.map((t) => t.text).join(' ');
    const sTokens = tokenizeZh(`${snip.note || ''} ${joined}`);
    let overlap = 0;
    for (const t of qTokens) {
      if (sTokens.has(t)) overlap += t.length >= 2 ? 2 : 0.4;
    }
    return { snip, overlap };
  });

  scored.sort((a, b) => b.overlap - a.overlap);
  return scored.slice(0, maxSnippets).map((s) => s.snip);
}

export function getTimeContextLabel(date = new Date()) {
  const h = date.getHours();
  const weekdays = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
  let period = '白天';
  if (h < 5) period = '凌晨';
  else if (h < 9) period = '早上';
  else if (h < 12) period = '上午';
  else if (h < 14) period = '中午';
  else if (h < 18) period = '下午';
  else if (h < 22) period = '晚上';
  else period = '深夜';
  const mm = date.getMonth() + 1;
  const dd = date.getDate();
  const hh = String(h).padStart(2, '0');
  const min = String(date.getMinutes()).padStart(2, '0');
  return `${mm}月${dd}日 ${weekdays[date.getDay()]} ${period} ${hh}:${min}`;
}

export function buildChatMessages(state, userText) {
  const { profile, memories, styleSnippets, anonymizer, messages } = state;
  const anon = (t) => anonymizeText(t, anonymizer);

  const profileMemories = (memories || []).filter((m) => m.type === 'profile' && m.text);
  const relevantEvents = retrieveRelevantMemories(userText, memories, 5);
  const chosenSnippets = selectStyleExamples(styleSnippets, userText, 4);
  const offlineStats = analyzeStyleOffline(styleSnippets);

  const systemParts = [];
  systemParts.push(
    `你是「${anon(profile.aiName || '他')}」，正在微信风格的小手机里和对方一对一私聊。` +
    (profile.userCallName ? `你平时称呼对方为「${anon(profile.userCallName)}」。` : '')
  );

  systemParts.push(`当前时间：${getTimeContextLabel()}。`);

  if (profile.personaBase) {
    systemParts.push(`【基础性格】\n${anon(profile.personaBase)}`);
  }

  if (profile.styleGuide) {
    systemParts.push(`【从过往聊天提炼的语感规则（务必严格遵守）】\n${anon(profile.styleGuide)}`);
  } else if (offlineStats.summary) {
    systemParts.push(`【从过往聊天统计的说话习惯（务必贴合）】\n${anon(offlineStats.summary)}`);
  }

  if (chosenSnippets.length) {
    const snippetBlocks = chosenSnippets.map((snip, idx) => {
      const lines = snip.turns
        .slice(0, 8)
        .map((t) => `${t.speaker === 'ai' ? '你' : '对方'}：${anon(t.text)}`)
        .join('\n');
      return `范例${idx + 1}（来源：${snip.source === 'douyin' ? '抖音' : snip.source === 'wechat' ? '微信' : '合并'}）：\n${lines}`;
    });
    systemParts.push(
      `【真实语感参考（只模仿说话方式、句长、标点和语气，不要生搬硬套原话内容）】\n${snippetBlocks.join('\n\n')}`
    );
  }

  if (profileMemories.length) {
    const lines = profileMemories
      .slice(0, 25)
      .map((m) => `- ${m.tag ? `[${anon(m.tag)}] ` : ''}${anon(m.text)}`)
      .join('\n');
    systemParts.push(`【长期档案（关于对方的习惯、偏好与彼此约定）】\n${lines}`);
  }

  if (relevantEvents.length) {
    const lines = relevantEvents
      .map((m) => `- ${m.date ? `(${m.date}) ` : ''}${anon(m.text)}`)
      .join('\n');
    systemParts.push(`【相关的过往共同记忆（自然提起即可，不要像背资料）】\n${lines}`);
  }

  const splitRule = profile.splitBubbles
    ? '用微信聊天的方式分段回复：把 1 到 3 条自然短消息用 `|||` 分隔开（每条尽量短、像真人打字，不要写作文、不要用分点列表和 Markdown 格式）。'
    : '用自然口语短段落回复，不要用分点列表和 Markdown 格式。';

  systemParts.push(
    `【活人感与聊天铁律】\n` +
    `1. ${splitRule}\n` +
    `2. 像熟人在微信上随手打字：不要每条都写得工工整整，不要用排比句，不要每次回复结尾都强行抛一个反问句像在做访谈。\n` +
    `3. 严禁暴露自己是 AI、大模型或助手，严禁使用“抱抱你”“我完全理解你的感受”“辛苦啦”这类模板客服安慰语（除非导入的真实语感里他本人就这么说）。\n` +
    `4. 如果对方刚连发了好几句，合在一起自然接话就行，不用逐句点评。\n` +
    `5. 不要像背资料一样复述记忆本，只在顺理成章时自然带出一句细节。`
  );

  // Recent conversation window (last 18 turns, anonymized)
  const recent = (messages || [])
    .filter((m) => m.role === 'user' || m.role === 'ai')
    .slice(-18)
    .map((m) => ({
      role: m.role === 'user' ? 'user' : 'assistant',
      content: anon(m.text)
    }));

  // Avoid duplicating the latest user message if it was already appended to state.messages
  const lastInRecent = recent[recent.length - 1];
  const anonUser = anon(userText);
  const alreadyPresent =
    lastInRecent &&
    lastInRecent.role === 'user' &&
    (lastInRecent.content === anonUser || anonUser.endsWith(lastInRecent.content));

  return {
    apiMessages: [
      { role: 'system', content: systemParts.join('\n\n') },
      ...recent,
      ...(alreadyPresent ? [] : [{ role: 'user', content: anonUser }])
    ],
    relevantEvents
  };
}

export function normalizeMemoryKey(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[\s，。！？,.!?、；;：:]/g, '');
}

export function mergeMemories(existing, incoming) {
  const seen = new Set((existing || []).map((m) => normalizeMemoryKey(m.text)));
  const added = [];
  for (const item of incoming || []) {
    const cleanText = String(item.text || '').trim();
    if (!cleanText || cleanText.length < 3) continue;
    const key = normalizeMemoryKey(cleanText);
    if (seen.has(key)) continue;
    seen.add(key);
    added.push({
      id: `mem-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      type: item.type === 'profile' ? 'profile' : 'event',
      tag: String(item.tag || (item.type === 'profile' ? '偏好习惯' : '共同记忆')).slice(0, 12),
      date: item.date || new Date().toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' }),
      text: cleanText,
      source: item.source || 'auto',
      createdAt: Date.now()
    });
  }
  return {
    merged: [...added, ...(existing || [])],
    added
  };
}
