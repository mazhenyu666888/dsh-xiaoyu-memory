// 召回兜底：同义词表 → 仍为空时用 deepseek-chat 做查询扩展（带缓存）
// 只在「词匹配一条都没召回」时触发，避免每轮都花钱。
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { CACHE_DIR, CREDENTIALS_FILE } from './env.mjs';

const CACHE_FILE = CACHE_DIR + '/recall-expand.json';
const ENDPOINT = 'https://api.deepseek.com/chat/completions';
const TTL_OK = 7 * 24 * 3600 * 1000;
const TTL_MISS = 60 * 60 * 1000;
const MAX_ENTRIES = 500;

// 小而准的同义词表：只收高频、易换说法的词
const SYNONYMS = {
  记忆: ['回忆', '记住', '记得', '印象'],
  吵架: ['吵', '闹', '不愉快', '冲突'],
  电脑: ['机器', '这台', '主机'],
  卡: ['卡顿', '慢', '不流畅'],
  睡觉: ['睡', '熬夜', '作息', '起床'],
  吃饭: ['吃', '饭', '饿'],
  插件: ['plugin', '扩展'],
  群: ['群聊', 'QQ群', '群里'],
  人格: ['人设', '性格', '人格设定'],
  钱: ['余额', '花费', '消费', '额度'],
  车: ['打车', '网约车', '出租车'],
  工作: ['上班', '单位', '资料'],
  语音: ['声音', '音色', 'TTS'],
  备份: ['快照', 'backup'],
};

function normalize(text) {
  return String(text || '').toLowerCase().replace(/[\s，。！？、,.!?;；:：'"“”‘’()（）\[\]【】]/g, '').trim();
}

function loadCache() {
  try {
    if (!existsSync(CACHE_FILE)) return {};
    return JSON.parse(readFileSync(CACHE_FILE, 'utf8')) || {};
  } catch { return {}; }
}

function saveCache(cache) {
  try {
    if (!existsSync(CACHE_DIR)) mkdirSync(CACHE_DIR, { recursive: true });
    const keys = Object.keys(cache);
    if (keys.length > MAX_ENTRIES) {
      keys.sort((a, b) => (cache[a].at || 0) - (cache[b].at || 0));
      for (const k of keys.slice(0, keys.length - MAX_ENTRIES)) delete cache[k];
    }
    writeFileSync(CACHE_FILE, JSON.stringify(cache), 'utf8');
  } catch { /* 缓存写不进去不影响召回 */ }
}

function readKey() {
  try {
    const raw = readFileSync(CREDENTIALS_FILE, 'utf8');
    const m = /DEEPSEEK_API_KEY:\s*([A-Za-z0-9_-]+)/.exec(raw);
    return m ? m[1] : null;
  } catch { return null; }
}

function synonymTerms(text) {
  const out = new Set();
  for (const [k, list] of Object.entries(SYNONYMS)) {
    if (text.includes(k)) { out.add(k); for (const w of list) out.add(w); }
    else if (list.some((w) => text.includes(w))) { out.add(k); for (const w of list) out.add(w); }
  }
  return [...out];
}

async function llmExpand(text) {
  const key = readKey();
  if (!key) return [];
  const res = await fetch(ENDPOINT, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
    body: JSON.stringify({
      model: 'deepseek-chat',
      messages: [{
        role: 'user',
        content: `把这句用户的话改写成检索关键词，用于在长期记忆里查旧事。\n只输出 5~8 个词，用逗号分隔，不要解释。\n话：${text.slice(0, 120)}`,
      }],
      max_tokens: 120,
      temperature: 0.2,
    }),
    signal: AbortSignal.timeout(20000),
  });
  if (!res.ok) return [];
  const j = await res.json();
  const raw = String(j?.choices?.[0]?.message?.content || '');
  return raw.split(/[，,、\n]/).map((s) => s.replace(/[。．.\s]/g, '').trim()).filter((s) => s && s.length <= 12).slice(0, 8);
}

/**
 * 给一组 query 补充检索词。
 * 返回新的 query 列表（原 query 在前），没有可补的就返回原样。
 */
export async function expandRecallQueries(queries) {
  const list = (Array.isArray(queries) ? queries : []).filter((q) => q && String(q.text || '').trim());
  if (!list.length) return queries;
  const text = list.map((q) => String(q.text)).join(' ').slice(0, 200);
  const norm = normalize(text);
  if (!norm) return queries;

  const extra = [];
  for (const q of list) {
    for (const t of synonymTerms(String(q.text))) extra.push({ ...q, text: t });
  }

  const cache = loadCache();
  const hit = cache[norm];
  const fresh = hit && Date.now() - (hit.at || 0) < (hit.terms && hit.terms.length ? TTL_OK : TTL_MISS);
  let terms = fresh ? (hit.terms || []) : null;
  if (terms === null) {
    try { terms = await llmExpand(text); } catch { terms = []; }
    cache[norm] = { at: Date.now(), terms };
    saveCache(cache);
  }
  for (const t of terms) extra.push({ ...list[0], text: t });

  const seen = new Set();
  const out = [];
  for (const q of [...list, ...extra]) {
    const k = normalize(String(q.text));
    if (!k || seen.has(k)) continue;
    seen.add(k);
    out.push(q);
  }
  return out;
}

/** 同步版：只用同义词表扩词（不调网络），每轮都能用。 */
export function synonymExpandQueries(queries) {
  const list = (Array.isArray(queries) ? queries : []).filter((q) => q && String(q.text || '').trim());
  if (!list.length) return queries;
  const extra = [];
  for (const q of list) {
    for (const t of synonymTerms(String(q.text))) extra.push({ ...q, text: t });
  }
  const seen = new Set();
  const out = [];
  for (const q of [...list, ...extra]) {
    const k = normalize(String(q.text));
    if (!k || seen.has(k)) continue;
    seen.add(k);
    out.push(q);
  }
  return out;
}

/** 异步预热：把 LLM 扩展结果写进缓存，供后续轮次同步使用（失败不影响本轮）。 */
export function warmExpansion(queries) {
  // 默认不自动调用 API：扩展预热会在后台请求 DeepSeek（按 token 计费）。
  // 需要显式设置 DSH_MY_MEMORY_AUTO_EXPAND=1 才启用；同义词扩词不受影响。
  if (process.env.DSH_MY_MEMORY_AUTO_EXPAND !== '1') return;
  try {
    Promise.resolve()
      .then(() => expandRecallQueries(queries))
      .catch(() => {});
  } catch { /* 忽略 */ }
}