// OpenAI-compatible LLM client (DeepSeek / Kimi / GLM / SiliconFlow / OpenRouter / Local Ollama)
// Zero third-party backend — calls only the exact endpoint configured by the user.

import { anonymizeText, deanonymizeText } from './anonymizer.js';
import { buildChatMessages, getTimeContextLabel } from './memory.js';

export const API_PRESETS = {
  deepseek: {
    label: 'DeepSeek 官方（推荐，性价比高）',
    baseUrl: 'https://api.deepseek.com/v1',
    model: 'deepseek-chat'
  },
  moonshot: {
    label: 'Kimi（月之暗面）',
    baseUrl: 'https://api.moonshot.cn/v1',
    model: 'moonshot-v1-8k'
  },
  zhipu: {
    label: '智谱 GLM',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    model: 'glm-4-flash'
  },
  siliconflow: {
    label: '硅基流动 SiliconFlow',
    baseUrl: 'https://api.siliconflow.cn/v1',
    model: 'deepseek-ai/DeepSeek-V3'
  },
  openrouter: {
    label: 'OpenRouter',
    baseUrl: 'https://openrouter.ai/api/v1',
    model: 'deepseek/deepseek-chat'
  },
  ollama: {
    label: '本机离线 Ollama（零联网）',
    baseUrl: 'http://localhost:11434/v1',
    model: 'qwen2.5:7b'
  },
  custom: {
    label: '自定义 OpenAI 兼容接口',
    baseUrl: '',
    model: ''
  }
};

function normalizeEndpoint(baseUrl) {
  const clean = String(baseUrl || '').trim().replace(/\/+$/, '');
  if (!clean) throw new Error('请先在「设定」里填写接口地址');
  if (clean.endsWith('/chat/completions')) return clean;
  return `${clean}/chat/completions`;
}

export async function callChatCompletion(apiConfig, messages, { temperature = 0.85, maxTokens = 600 } = {}) {
  const url = normalizeEndpoint(apiConfig.baseUrl);
  const isOllama = url.includes('localhost') || url.includes('127.0.0.1');
  if (!apiConfig.apiKey && !isOllama) {
    throw new Error('NO_API_KEY');
  }

  const headers = { 'Content-Type': 'application/json' };
  if (apiConfig.apiKey) {
    headers.Authorization = `Bearer ${apiConfig.apiKey.trim()}`;
  }

  const res = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      model: (apiConfig.model || 'deepseek-chat').trim(),
      messages,
      temperature,
      max_tokens: maxTokens
    })
  });

  if (!res.ok) {
    const bodyText = await res.text().catch(() => '');
    throw new Error(`接口返回 ${res.status}：${bodyText.slice(0, 140) || res.statusText}`);
  }

  const data = await res.json();
  const content = data?.choices?.[0]?.message?.content;
  if (!content) {
    throw new Error('模型返回内容为空');
  }
  return content.trim();
}

export async function testApiConnection(apiConfig) {
  const reply = await callChatCompletion(
    apiConfig,
    [{ role: 'user', content: '只回复两个字：连上了' }],
    { temperature: 0, maxTokens: 20 }
  );
  return reply;
}

function splitBubbles(rawText, allowSplit) {
  const clean = String(rawText || '').trim();
  if (!allowSplit) return [clean];
  let parts = clean.split('|||').map((s) => s.trim()).filter(Boolean);
  if (parts.length === 1 && parts[0].includes('\n\n')) {
    parts = parts[0].split(/\n{2,}/).map((s) => s.trim()).filter(Boolean);
  }
  return parts.slice(0, 4);
}

function offlineDemoReply(state, userText) {
  const { memories } = state;
  const hit = (memories || []).find((m) => m.text && userText.split('').some((ch) => ch.trim() && m.text.includes(ch)));
  if (userText.includes('累') || userText.includes('忙') || userText.includes('加班')) {
    return {
      bubbles: ['忙到这会儿才歇着啊', '先把手机放一边喘口气，晚点想说话再回我也行'],
      relevantEvents: hit ? [hit] : []
    };
  }
  if (userText.includes('吃') || userText.includes('饿') || userText.includes('饭')) {
    return {
      bubbles: ['还没吃呢？', '别凑合点冷的了，随便煮点或者点个热乎的垫垫'],
      relevantEvents: hit ? [hit] : []
    };
  }
  if (userText.includes('睡') || userText.includes('晚安')) {
    return {
      bubbles: ['行，那快去睡吧', '别躺床上又刷半小时手机'],
      relevantEvents: hit ? [hit] : []
    };
  }
  if (hit) {
    return {
      bubbles: ['等下，我想起来了', `你之前提过「${hit.text.slice(0, 22)}」这事吧`],
      relevantEvents: [hit]
    };
  }
  const casualPool = [
    ['刚看到消息', '咋了，接着说'],
    ['嗯，在听', '今天怎么突然想起这个了'],
    ['行吧', '你现在人在家还是在外面呢'],
    ['哈哈怎么了这是', '慢点说，不急']
  ];
  const pick = casualPool[Math.floor(Math.random() * casualPool.length)];
  return {
    bubbles: pick,
    relevantEvents: []
  };
}

export async function generateChatReply(state, userText) {
  const isOllama = (state.api.baseUrl || '').includes('localhost') || (state.api.baseUrl || '').includes('127.0.0.1');
  if (!state.api.apiKey && !isOllama) {
    return offlineDemoReply(state, userText);
  }

  const { apiMessages, relevantEvents } = buildChatMessages(state, userText);
  const raw = await callChatCompletion(state.api, apiMessages, { temperature: 0.88, maxTokens: 420 });
  const restored = deanonymizeText(raw, state.anonymizer);
  const bubbles = splitBubbles(restored, state.profile.splitBubbles);

  return { bubbles, relevantEvents };
}

export async function generateProactiveMessage(state) {
  const isOllama = (state.api.baseUrl || '').includes('localhost') || (state.api.baseUrl || '').includes('127.0.0.1');
  if (!state.api.apiKey && !isOllama) {
    return ['在干嘛呢，刚想到你', '（离线演示模式：填上 API Key 后会根据时间和记忆主动找你聊）'];
  }
  const prompt = `现在是 ${getTimeContextLabel()}，你突然想主动给对方发 1 到 2 句自然简短的微信消息（可以是随口问候、结合过往记忆里的一个小细节，或者分享一句当下日常）。不要像客服。`;
  const { apiMessages } = buildChatMessages(state, prompt);
  const raw = await callChatCompletion(state.api, apiMessages, { temperature: 0.92, maxTokens: 200 });
  const restored = deanonymizeText(raw, state.anonymizer);
  return splitBubbles(restored, state.profile.splitBubbles);
}

function parseJsonBlock(text) {
  const cleaned = String(text || '')
    .replace(/^```json\s*/i, '')
    .replace(/^```\s*/i, '')
    .replace(/```\s*$/i, '')
    .trim();
  try {
    return JSON.parse(cleaned);
  } catch {
    const match = cleaned.match(/(\{[\s\S]*\}|\[[\s\S]*\])/);
    if (match) {
      return JSON.parse(match[1]);
    }
    return null;
  }
}

export async function extractMemoriesFromRecentTurn(state, userText, aiReplyText) {
  const isOllama = (state.api.baseUrl || '').includes('localhost') || (state.api.baseUrl || '').includes('127.0.0.1');
  if (!state.api.apiKey && !isOllama) return [];

  const anon = (t) => anonymizeText(t, state.anonymizer);
  const prompt = [
    {
      role: 'system',
      content:
        '你是长期记忆提炼器。只从下面这轮对话中提取【真正值得以后长期记住的新事实】（如对方的偏好、忌口、雷点、称呼约定、重要经历、近期计划、情绪触发点）。' +
        '如果只是普通寒暄没有值得记的新信息，返回空数组 []。' +
        '严格输出 JSON 数组，每项格式：{"type":"profile"|"event","tag":"2到6字标签","text":"简洁客观的一句话"}。不要输出任何多余文字。'
    },
    {
      role: 'user',
      content: `对方说：${anon(userText)}\n他回复：${anon(aiReplyText)}`
    }
  ];

  const raw = await callChatCompletion(state.api, prompt, { temperature: 0.2, maxTokens: 320 });
  const parsed = parseJsonBlock(raw);
  if (!Array.isArray(parsed)) return [];
  return parsed.map((item) => ({
    ...item,
    text: deanonymizeText(item.text || '', state.anonymizer),
    source: 'auto'
  }));
}

export async function extractStyleAndMemoriesFromImport(state, turns, sourceLabel) {
  const anon = (t) => anonymizeText(t, state.anonymizer);
  const sampleText = turns
    .slice(0, 80)
    .map((t) => `${t.speaker === 'ai' ? '他' : '我'}：${anon(t.text)}`)
    .join('\n');

  const prompt = [
    {
      role: 'system',
      content:
        '你是语感与记忆提取专家。请阅读一段已脱敏的真实聊天记录（“他”是目标人物，“我”是用户），输出严格 JSON 对象：\n' +
        '{\n' +
        '  "styleGuide": "150字以内，精准总结‘他’的说话习惯：平均句长、连发习惯、常用口头禅/语气词、标点习惯、开玩笑或安慰人的方式、绝不会说的话",\n' +
        '  "memories": [{"type":"profile"|"event","tag":"标签","date":"日期或过往","text":"从聊天里看出的共同记忆、偏好或重要细节"}]\n' +
        '}\n' +
        '只输出 JSON，不要解释。最多提取 10 条高价值记忆。'
    },
    {
      role: 'user',
      content: `来源：${sourceLabel}\n\n${sampleText}`
    }
  ];

  const raw = await callChatCompletion(state.api, prompt, { temperature: 0.3, maxTokens: 900 });
  const parsed = parseJsonBlock(raw);
  if (!parsed) throw new Error('未能解析提炼结果，请重试');
  return {
    styleGuide: deanonymizeText(parsed.styleGuide || '', state.anonymizer),
    memories: Array.isArray(parsed.memories)
      ? parsed.memories.map((m) => ({
          ...m,
          text: deanonymizeText(m.text || '', state.anonymizer),
          source: sourceLabel
        }))
      : []
  };
}

export async function generateMomentPost(state) {
  const isOllama = (state.api.baseUrl || '').includes('localhost') || (state.api.baseUrl || '').includes('127.0.0.1');
  if (!state.api.apiKey && !isOllama) {
    return {
      text: '刚忙完手头的事出来透口气，外面风挺舒服的。（离线演示动态）',
      mood: '日常'
    };
  }

  const prompt = `现在是 ${getTimeContextLabel()}。请你以自己平时的语感发一条 20 到 60 字的微信朋友圈动态（像真人随手发的生活碎片，不带标签、不用 emoji、不强行煽情）。只输出正文。`;
  const { apiMessages } = buildChatMessages(state, prompt);
  const raw = await callChatCompletion(state.api, apiMessages, { temperature: 0.95, maxTokens: 160 });
  return {
    text: deanonymizeText(raw.replace(/\|\|\|/g, ' '), state.anonymizer).trim(),
    mood: getTimeContextLabel().split(' ')[2] || '日常'
  };
}

export async function generateMomentReply(state, momentText, userComment) {
  const isOllama = (state.api.baseUrl || '').includes('localhost') || (state.api.baseUrl || '').includes('127.0.0.1');
  if (!state.api.apiKey && !isOllama) {
    return '收到，下次带你一起。';
  }
  const anon = (t) => anonymizeText(t, state.anonymizer);
  const prompt = `你刚发了这条朋友圈：「${anon(momentText)}」。对方在下面评论：「${anon(userComment)}」。请用你平时的语感简短回复这一条评论（15到35字，不要用 |||）。`;
  const { apiMessages } = buildChatMessages(state, prompt);
  const raw = await callChatCompletion(state.api, apiMessages, { temperature: 0.85, maxTokens: 120 });
  return deanonymizeText(raw.replace(/\|\|\|/g, ' '), state.anonymizer).trim();
}
