// 从会话文件里取「用户最近说了什么」——给鱼记忆召回当查询用。
//
// 为什么不用宿主 API：不清楚 agent 对象上有没有直接给"最近一条用户消息"，
// 而会话文件是现成的、格式清楚（分段追加的 zstd 帧，一帧若干 JSON 行）。
// 只读文件尾部：整份解压几十毫秒，倒扫尾部只解最后几十帧，十几毫秒。
//
// ⚠ P1 评审后改的四处：
//   ① 缓存原来只比 size，消息被原地编辑（等长）就会一直返回旧 query → 现在比 size+mtime。
//   ② 原来只按 MAGIC 切帧，压缩数据里偶然出现同样的四字节会切错、整帧解不开被静默跳过
//      → 现在每个候选起点都试「到下一帧」和「到文件尾」两种切法，能解出可解析 JSON 才算数。
//   ③ stripMeta 原来按前缀正则丢块，会把用户自己写的「Current directory is...」误删
//      → 记忆条目块只在消息里确实出现「【你记得的事】」时才剥；元信息只认完整前缀。
//   ④ 加了 lastUserTexts(n)：上一条用户消息用来消解「那门/它/那个」这类指代。

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { SESSIONS_ROOT } from './env.mjs';

const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);
const TAIL_BYTES = 512 * 1024;

/** sessionId -> { size, mtime, texts:[...] } */
const cache = new Map();

function findSessionFile(sessionId) {
  const stack = [SESSIONS_ROOT];
  while (stack.length > 0) {
    const dir = stack.pop();
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (e.name === sessionId) {
          const hit = fs.readdirSync(full).find((f) => f.endsWith('.jsonl.zstd'));
          if (hit) return path.join(full, hit);
        }
        stack.push(full);
      }
    }
  }
  return null;
}

/** 宿主注入块的完整前缀（宁窄勿宽：误删用户真话比漏删元信息严重）。 */
const META_PREFIX = [
  'Current runtime context',
  'Current working directory',
  'Current DSH file policy',
  'Current DeepSeek Harness implementation checkout',
  'Current DeepSeek Harness Web GUI URL',
  'Approval prompts are disabled',
  'Time sampled',
  'Browser time zone',
  'Elapsed since',
  'This snapshot supersedes',
  '【你记得的事】',
  '【长期记忆】',
  '【记忆片段】',
];
const MEMORY_BULLET = /^- (今天|昨天|前天|\d{4}-\d{2}-\d{2})/;

/**
 * 剥掉宿主注入的元信息。规矩：
 *   · 元信息块只认「完整前缀」；用户自己写的「Current directory is not a repo」不会被误删
 *   · 记忆条目块（- 昨天…）只有在整条消息里出现过「【你记得的事】」时才剥
 *   · 纯元信息的合成消息会剥成空串 —— 调用方据此往前找真正说过话的那条
 */
function stripMeta(text) {
  const raw = String(text);
  const hasMemoryBlock = raw.includes('【你记得的事】') || raw.includes('【长期记忆】');
  const blocks = raw.split(/\n{2,}/).map((b) => b.trim()).filter((b) => b !== '');
  const keep = blocks.filter((b) => {
    if (META_PREFIX.some((p) => b.startsWith(p))) return false;
    if (hasMemoryBlock && MEMORY_BULLET.test(b)) return false;
    return true;
  });
  return keep.join('\n').trim();
}

/**
 * QQ 桥接会把「人设 + 规则 + 消息 JSON」拼成一条超长用户消息，
 * 直接拿它当召回查询会完全跑偏（三千多字里真正的原话只有几十字）。
 * 这里把 JSON 里所有 "text":"..." 提出来当查询；提不到就退回尾部截断。
 */
function extractQqTexts(raw) {
  const out = [];
  const re = /"text"\s*:\s*"((?:[^"\\]|\\.)*)"/g;
  let m;
  while ((m = re.exec(raw)) !== null) {
    let s = m[1];
    try { s = JSON.parse('"' + s + '"'); } catch { /* 原样 */ }
    s = String(s).trim();
    if (s && s !== '[视频]' && s !== '[图片]') out.push(s);
  }
  return out;
}

function parseMessages(text) {
  const out = [];
  for (const line of text.split('\n')) {
    if (!line) continue;
    let row;
    try { row = JSON.parse(line); } catch { continue; }
    if (String(row?.type || '') !== 'user/message') continue;
    const parts = row?.data?.content;
    const raw = Array.isArray(parts)
      ? parts.map((c) => (typeof c === 'string' ? c : c?.text || '')).join(' ').trim()
      : '';
    let clean = raw === '' ? '' : stripMeta(raw);
    // QQ 桥接的超长包装：JSON 里的 text 才是真正的用户原话
    if (raw.includes('"text":') && raw.length > 600) {
      const qt = extractQqTexts(raw);
      if (qt.length) clean = qt.slice(-3).join(' ');
    }
    if (clean !== '') out.push(clean);
  }
  return out;
}

/**
 * 试解一帧：候选起点可能落在压缩数据里的假 MAGIC 上，
 * 所以「到下一帧」和「到文件尾」都试，解出可解析 JSON 才算数。
 */
function tryFrame(buf, from, to, alsoToEnd) {
  const ranges = [[from, to]];
  if (alsoToEnd && to !== buf.length) ranges.push([from, buf.length]);
  for (const [a, b] of ranges) {
    if (b <= a) continue;
    let chunk = '';
    try { chunk = zlib.zstdDecompressSync(buf.subarray(a, b)).toString('utf8'); } catch { continue; }
    const msgs = parseMessages(chunk);
    if (msgs.length > 0) return msgs;
  }
  return null;
}

/** 从尾部往前找，凑够 n 条真正由用户说的话（新→旧的顺序返回）。 */
function readUserTexts(file, n) {
  const size = fs.statSync(file).size;
  const start = Math.max(0, size - TAIL_BYTES);
  const buf = Buffer.alloc(size - start);
  const fd = fs.openSync(file, 'r');
  try { fs.readSync(fd, buf, 0, buf.length, start); } finally { fs.closeSync(fd); }

  const starts = [];
  let i = buf.indexOf(MAGIC);
  while (i >= 0) { starts.push(i); i = buf.indexOf(MAGIC, i + 4); }

  const found = [];
  for (let k = starts.length - 1; k >= 0 && found.length < n; k -= 1) {
    const end = k + 1 < starts.length ? starts[k + 1] : buf.length;
    const msgs = tryFrame(buf, starts[k], end, true);
    if (msgs === null) continue;
    for (let j = msgs.length - 1; j >= 0 && found.length < n; j -= 1) found.push(msgs[j]);
  }
  return found;
}

/** 取最近 n 条用户消息（新→旧）。取不到返回 []。 */
export function lastUserTexts(sessionId, n = 2) {
  if (!sessionId) return [];
  const file = findSessionFile(sessionId);
  if (file === null) return [];

  let st;
  try { st = fs.statSync(file); } catch { return []; }

  const hit = cache.get(sessionId);
  if (hit && hit.size === st.size && hit.mtime === st.mtimeMs) return hit.texts.slice(0, n);

  let texts = [];
  try { texts = readUserTexts(file, Math.max(2, n)); } catch { texts = []; }
  cache.set(sessionId, { size: st.size, mtime: st.mtimeMs, texts });
  return texts.slice(0, n);
}

/** 兼容旧调用：只要最近一条。 */
export function lastUserText(sessionId) {
  return lastUserTexts(sessionId, 1)[0] || '';
}