// 100% local IndexedDB storage — zero server persistence

const DB_NAME = 'xiaoshouji_local_v1';
const DB_VERSION = 1;
const STORE_NAME = 'kv';
const STATE_KEY = 'app_state';

export function createDefaultState() {
  const now = Date.now();
  return {
    version: 1,
    updatedAt: now,
    profile: {
      aiName: '他',
      aiAvatarChar: '他',
      aiAvatarColor: '#2f3542',
      userName: '我',
      userCallName: '',
      personaPreset: 'custom',
      personaBase: '说话自然、像平时微信聊天一样短句来回，不写长篇大论，不端着、不讲大道理。会根据记忆里了解的习惯来关心人，有自己的节奏和情绪。',
      styleGuide: '',
      splitBubbles: true,
      replyPace: 'natural',
      autoExtractMemory: true,
      autoGreeting: true,
      theme: 'auto'
    },
    api: {
      provider: 'deepseek',
      baseUrl: 'https://api.deepseek.com/v1',
      model: 'deepseek-chat',
      apiKey: ''
    },
    security: {
      lockEnabled: false,
      passcodeSalt: '',
      passcodeHash: ''
    },
    anonymizer: {
      enabled: true,
      maskPhonesAndIds: true,
      restoreOnDisplay: true,
      rules: [] // [{ id, raw, alias }]
    },
    messages: [
      {
        id: 'welcome-1',
        role: 'ai',
        text: '刚打开这里。现在是纯本地模式，所有记录只存在你自己这台设备里。',
        ts: now - 2000,
        memoryHits: []
      },
      {
        id: 'welcome-2',
        role: 'ai',
        text: '你可以先去底栏「记忆 → 微信/抖音导入」粘几段聊天，或者去「设定」填上你自己的模型 API Key，就能按熟悉的方式接着聊了。',
        ts: now - 1000,
        memoryHits: []
      }
    ],
    memories: [], // [{ id, type: 'profile'|'event', tag, date, text, source, createdAt }]
    styleSnippets: [], // [{ id, source: 'wechat'|'douyin'|'mixed', note, turns: [{speaker:'ai'|'user', text}], createdAt }]
    moments: [
      {
        id: 'moment-welcome',
        ts: now - 3600 * 1000,
        text: '先把这里收拾好了。以后想发动态或者想让我记住什么，随时点进来就行。',
        mood: '日常',
        liked: false,
        comments: []
      }
    ]
  };
}

function openDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export async function loadState() {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readonly');
    const store = tx.objectStore(STORE_NAME);
    const req = store.get(STATE_KEY);
    req.onsuccess = () => {
      const saved = req.result;
      if (!saved) {
        resolve(createDefaultState());
      } else {
        const def = createDefaultState();
        resolve({
          ...def,
          ...saved,
          profile: { ...def.profile, ...(saved.profile || {}) },
          api: { ...def.api, ...(saved.api || {}) },
          security: { ...def.security, ...(saved.security || {}) },
          anonymizer: { ...def.anonymizer, ...(saved.anonymizer || {}) },
          messages: Array.isArray(saved.messages) ? saved.messages : def.messages,
          memories: Array.isArray(saved.memories) ? saved.memories : [],
          styleSnippets: Array.isArray(saved.styleSnippets) ? saved.styleSnippets : [],
          moments: Array.isArray(saved.moments) ? saved.moments : def.moments
        });
      }
    };
    req.onerror = () => reject(req.error);
  });
}

export async function saveState(state) {
  state.updatedAt = Date.now();
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    const store = tx.objectStore(STORE_NAME);
    const req = store.put(state, STATE_KEY);
    req.onsuccess = () => resolve(true);
    req.onerror = () => reject(req.error);
  });
}

export async function clearAllState() {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    const store = tx.objectStore(STORE_NAME);
    const req = store.delete(STATE_KEY);
    req.onsuccess = () => resolve(true);
    req.onerror = () => reject(req.error);
  });
}

export async function estimateStorageUsage() {
  if (navigator.storage && navigator.storage.estimate) {
    try {
      const { usage } = await navigator.storage.estimate();
      return usage || 0;
    } catch {
      return 0;
    }
  }
  return 0;
}
