// 100% offline local anonymizer before any text touches external LLM APIs

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function anonymizeText(text, config) {
  if (!text || !config || !config.enabled) return text || '';
  let result = String(text);

  // 1. Custom user rules (longest first to avoid partial collisions)
  const rules = Array.isArray(config.rules) ? [...config.rules] : [];
  rules.sort((a, b) => (b.raw || '').length - (a.raw || '').length);
  for (const rule of rules) {
    if (!rule.raw || !rule.alias) continue;
    const re = new RegExp(escapeRegExp(rule.raw), 'g');
    result = result.replace(re, rule.alias);
  }

  // 2. Built-in phone / ID / email masking
  if (config.maskPhonesAndIds) {
    // Chinese mobile phone numbers (11 digits starting with 1[3-9])
    result = result.replace(/(?<!\d)1[3-9]\d{9}(?!\d)/g, '[手机号]');
    // 18-char Chinese ID numbers
    result = result.replace(/(?<!\d)\d{17}[\dXx](?!\d)/g, '[证件号]');
    // Emails
    result = result.replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[邮箱]');
  }

  return result;
}

export function deanonymizeText(text, config) {
  if (!text || !config || !config.enabled || !config.restoreOnDisplay) {
    return text || '';
  }
  let result = String(text);
  const rules = Array.isArray(config.rules) ? [...config.rules] : [];
  // Longest alias first
  rules.sort((a, b) => (b.alias || '').length - (a.alias || '').length);
  for (const rule of rules) {
    if (!rule.raw || !rule.alias) continue;
    // Avoid restoring overly generic 1-char aliases like "他" or "我" accidentally everywhere
    if (rule.alias.length < 2 && !rule.alias.startsWith('[')) continue;
    const re = new RegExp(escapeRegExp(rule.alias), 'g');
    result = result.replace(re, rule.raw);
  }
  return result;
}

export function previewAnonymization(text, config) {
  const anonymized = anonymizeText(text, config);
  let replacedCount = 0;
  if (config && config.enabled && text) {
    for (const rule of config.rules || []) {
      if (!rule.raw || !rule.alias) continue;
      const matches = text.match(new RegExp(escapeRegExp(rule.raw), 'g'));
      if (matches) replacedCount += matches.length;
    }
    if (config.maskPhonesAndIds) {
      const phones = text.match(/(?<!\d)1[3-9]\d{9}(?!\d)/g);
      const ids = text.match(/(?<!\d)\d{17}[\dXx](?!\d)/g);
      const emails = text.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g);
      replacedCount += (phones ? phones.length : 0) + (ids ? ids.length : 0) + (emails ? emails.length : 0);
    }
  }
  return { anonymized, replacedCount };
}
