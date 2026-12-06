// Unified WeChat & Douyin chat parser + offline speaking-style analyzer

const TIME_ONLY_RE = /^(?:(?:20\d{2}[-/.年]\d{1,2}[-/.月]\d{1,2}日?\s*)?(?:上午|下午|晚上|凌晨|昨天|前天|星期[一二三四五六日天]|周[一二三四五六日天])?\s*\d{1,2}:\d{2}(?::\d{2})?)$/;
const WECHAT_HEADER_RE = /^(.{1,30}?)\s+(?:20\d{2}[-/.]\d{1,2}[-/.]\d{1,2}\s+)?(\d{1,2}:\d{2}(?::\d{2})?)$/;
const COLON_LINE_RE = /^([^:：\n]{1,20})[:：]\s*(.+)$/;
const TIMESTAMP_PREFIX_RE = /^(?:\[?\d{4}[-/.]\d{1,2}[-/.]\d{1,2}\s+\d{1,2}:\d{2}(?::\d{2})?\]?)\s+([^:：\s]{1,24})[:：]?\s*(.*)$/;

function normalizeName(s) {
  return String(s || '').trim().toLowerCase();
}

export function parseChatText(rawText, { aiAliases = [], userAliases = [] } = {}) {
  const text = String(rawText || '').replace(/\r\n/g, '\n').trim();
  if (!text) return [];

  // 1. Try JSON import first
  if (text.startsWith('[') || text.startsWith('{')) {
    try {
      const parsed = JSON.parse(text);
      const arr = Array.isArray(parsed) ? parsed : (parsed.messages || parsed.turns || parsed.records || []);
      if (Array.isArray(arr) && arr.length) {
        return arr
          .map((item) => {
            const content = String(item.text || item.content || item.msg || '').trim();
            if (!content) return null;
            const sp = normalizeName(item.speaker || item.role || item.sender || '');
            let speaker = 'ai';
            if (['user', 'me', '我', 'self'].includes(sp) || userAliases.some((a) => a && sp.includes(normalizeName(a)))) {
              speaker = 'user';
            }
            return { speaker, text: content };
          })
          .filter(Boolean);
      }
    } catch {
      // fall through to text parsing
    }
  }

  const aiSet = new Set(['他', 'ai', '对方', '男友', ...aiAliases.map(normalizeName)].filter(Boolean));
  const userSet = new Set(['我', 'user', 'me', '自己', ...userAliases.map(normalizeName)].filter(Boolean));

  const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);
  const turns = [];
  let currentSpeaker = null;
  let buffer = [];

  const flush = () => {
    if (!buffer.length) return;
    const joined = buffer.join('\n').trim();
    if (joined) {
      turns.push({ speaker: currentSpeaker || 'ai', text: joined });
    }
    buffer = [];
  };

  const classifySpeaker = (name) => {
    const n = normalizeName(name);
    if (!n) return null;
    if (userSet.has(n)) return 'user';
    if (aiSet.has(n)) return 'ai';
    for (const u of userSet) {
      if (u.length >= 2 && n.includes(u)) return 'user';
    }
    for (const a of aiSet) {
      if (a.length >= 2 && n.includes(a)) return 'ai';
    }
    return null;
  };

  const unknownSpeakerMap = new Map();
  const resolveSpeaker = (rawName) => {
    const known = classifySpeaker(rawName);
    if (known) return known;
    const key = normalizeName(rawName);
    if (!unknownSpeakerMap.has(key)) {
      // First unseen name defaults to 'ai', second to 'user'
      unknownSpeakerMap.set(key, unknownSpeakerMap.size === 0 ? 'ai' : 'user');
    }
    return unknownSpeakerMap.get(key);
  };

  for (const line of lines) {
    if (TIME_ONLY_RE.test(line)) continue;
    if (/^[-—=]{3,}$/.test(line)) continue;

    // Pattern A: "2025-11-20 22:15 昵称: 内容" or "[2025-11-20 22:15] 昵称 内容"
    const tsMatch = line.match(TIMESTAMP_PREFIX_RE);
    if (tsMatch) {
      flush();
      currentSpeaker = resolveSpeaker(tsMatch[1]);
      if (tsMatch[2] && tsMatch[2].trim()) {
        buffer.push(tsMatch[2].trim());
      }
      continue;
    }

    // Pattern B: WeChat copy header "昵称 22:15"
    const wcMatch = line.match(WECHAT_HEADER_RE);
    if (wcMatch) {
      flush();
      currentSpeaker = resolveSpeaker(wcMatch[1]);
      continue;
    }

    // Pattern C: "他：xxx" / "我：xxx" / "昵称: xxx"
    const colMatch = line.match(COLON_LINE_RE);
    if (colMatch && !/^https?$/i.test(colMatch[1])) {
      const candidate = colMatch[1].trim();
      // Only treat as speaker prefix if plausible (short, no sentence punctuation)
      if (candidate.length <= 16 && !/[，。！？,.!?]/.test(candidate)) {
        flush();
        currentSpeaker = resolveSpeaker(candidate);
        buffer.push(colMatch[2].trim());
        continue;
      }
    }

    // Otherwise continuation line
    buffer.push(line);
  }
  flush();

  return turns;
}

export function analyzeStyleOffline(styleSnippets) {
  const aiLines = [];
  let consecutiveBursts = 0;
  let burstCount = 0;

  for (const snip of styleSnippets || []) {
    const turns = snip.turns || [];
    let run = 0;
    for (const t of turns) {
      if (t.speaker === 'ai' && t.text) {
        aiLines.push(t.text.trim());
        run += 1;
      } else {
        if (run > 0) {
          consecutiveBursts += run;
          burstCount += 1;
          run = 0;
        }
      }
    }
    if (run > 0) {
      consecutiveBursts += run;
      burstCount += 1;
    }
  }

  if (!aiLines.length) {
    return {
      totalAiLines: 0,
      avgLen: 0,
      avgBurst: 1,
      summary: ''
    };
  }

  const totalChars = aiLines.reduce((sum, s) => sum + s.length, 0);
  const avgLen = Math.round(totalChars / aiLines.length);
  const avgBurst = burstCount ? Number((consecutiveBursts / burstCount).toFixed(1)) : 1;

  const endWithPeriod = aiLines.filter((s) => s.endsWith('。')).length / aiLines.length;
  const hasTilde = aiLines.filter((s) => /[~～]/.test(s)).length / aiLines.length;
  const hasHaha = aiLines.filter((s) => /哈哈|笑死|hhh/i.test(s)).length / aiLines.length;
  const hasEllipsis = aiLines.filter((s) => /\.\.\.|……/.test(s)).length / aiLines.length;

  // Detect recurring short phrases (2-4 chars) at start or end of messages
  const freq = new Map();
  for (const line of aiLines) {
    const clean = line.replace(/[，。！？~～…\s]/g, '');
    if (clean.length >= 2 && clean.length <= 6) {
      freq.set(clean, (freq.get(clean) || 0) + 1);
    }
    const particles = line.match(/(嘛|呀|啦|呗|捏|喔|呢|吧|哈|额|嗯|行吧|好家伙|干嘛|咋了|没事|快去)/g);
    if (particles) {
      for (const p of particles) {
        freq.set(p, (freq.get(p) || 0) + 1);
      }
    }
  }
  const topWords = [...freq.entries()]
    .filter(([, count]) => count >= 2)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 6)
    .map(([w]) => w);

  const traits = [];
  if (avgLen <= 12) traits.push(`回复偏简短利落（平均每条约 ${avgLen} 字）`);
  else if (avgLen <= 26) traits.push(`回复长度自然适中（平均每条约 ${avgLen} 字）`);
  else traits.push(`会顺着把话说完整（平均每条约 ${avgLen} 字）`);

  if (avgBurst >= 1.6) traits.push(`习惯连发多条短消息（平均连发 ${avgBurst} 条）`);
  if (endWithPeriod < 0.15) traits.push('句尾很少打句号，口语化强');
  else if (endWithPeriod > 0.5) traits.push('习惯句尾加句号，语气偏稳');
  if (hasTilde > 0.15) traits.push('偶尔用波浪号缓和语气');
  if (hasHaha > 0.12) traits.push('会用“哈哈”接梗');
  if (hasEllipsis > 0.12) traits.push('偶尔用省略号留停顿');
  if (topWords.length) traits.push(`高频语气词/常用表达：${topWords.join('、')}`);

  return {
    totalAiLines: aiLines.length,
    avgLen,
    avgBurst,
    topWords,
    summary: traits.join('；') + '。'
  };
}
