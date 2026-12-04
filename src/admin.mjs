// 体检（P2）：把「需要人处理」的事一次列出来
//
// 为什么要有：事件日志和召回都在自动跑，但有些问题不会自己暴露 ——
// 重复条目、从没被想起的、可疑内容、预算临界、以及和旧插件的残留。
// 这个模块只做**报告**，不改任何东西：改不改由人决定，工具负责把事实摆清楚。

import fs from 'node:fs';
import path from 'node:path';
import { tokenize } from './recall.mjs';
import { CORE_CHAR_LIMIT, CORE_ITEM_LIMIT } from './core.mjs';

const HALF_LIFE_DAYS = 30;

function similar(a, b) {
  const A = tokenize(a);
  const B = tokenize(b);
  let inter = 0;
  for (const t of A) if (B.has(t)) inter += 1;
  const union = A.size + B.size - inter;
  return union === 0 ? 0 : inter / union;
}

/** 从 views/*.ndjson 里统计每个条目被挑中过几次。 */
export function readPicked(viewsDir) {
  const counts = new Map();
  let rows = 0;
  let files = [];
  try { files = fs.readdirSync(viewsDir).filter((f) => f.endsWith('.ndjson')); } catch { return { counts, rows }; }
  for (const f of files) {
    let text = '';
    try { text = fs.readFileSync(path.join(viewsDir, f), 'utf8'); } catch { continue; }
    for (const line of text.split('\n')) {
      if (!line) continue;
      try {
        const row = JSON.parse(line);
        rows += 1;
        for (const id of row.picked || []) counts.set(id, (counts.get(id) || 0) + 1);
      } catch { /* 坏行跳过 */ }
    }
  }
  return { counts, rows };
}

/** 审计日志只留最近 N 个月（评审 P2-G）：账本是给人看的，不是无限留底。 */
export function pruneViews(viewsDir, keepMonths = 6) {
  const removed = [];
  const cutoff = new Date();
  cutoff.setMonth(cutoff.getMonth() - keepMonths);
  const cut = `${cutoff.getFullYear()}-${String(cutoff.getMonth() + 1).padStart(2, '0')}`;
  let files = [];
  try { files = fs.readdirSync(viewsDir).filter((f) => f.endsWith('.ndjson')); } catch { return removed; }
  for (const f of files) {
    const ym = f.replace('.ndjson', '');
    if (/^\d{4}-\d{2}$/.test(ym) && ym < cut) {
      try { fs.unlinkSync(path.join(viewsDir, f)); removed.push(f); } catch { /* 删不掉算了 */ }
    }
  }
  return removed;
}

/**
 * 跑一遍体检。
 * @returns {{critical:Array, warnings:Array, info:Object}}
 */
export function doctor(store, viewsDir, now = Date.now()) {
  store.load({ verifyFull: true });
  const critical = [];
  const warnings = [];

  if (store.drift) critical.push(`事件日志校验失败：${store.drift}`);

  const core = store.state.core.filter((e) => !e.deletedAt);
  const fish = store.state.fish.filter((e) => !e.deletedAt);
  const coreChars = core.reduce((n, e) => n + String(e.text).length, 0);

  if (coreChars > CORE_CHAR_LIMIT) critical.push(`常驻超字数：${coreChars}/${CORE_CHAR_LIMIT}`);
  if (CORE_ITEM_LIMIT > 0 && core.length > CORE_ITEM_LIMIT) critical.push(`常驻超条数：${core.length}/${CORE_ITEM_LIMIT}`);

  const { counts, rows } = readPicked(viewsDir);

  // 重复条目（只看同层，跨层重复有别的语义）
  //
  // 评审 P2-E：原来是无脑两两比较，1000 条要 50 万次 tokenize，体检能跑十几秒。
  // 现在三层剪枝：① 长度差太大直接跳过 ② 只比「共享至少一个词」的（倒排索引） ③ 才精算 Jaccard。
  for (const [layer, list] of [['core', core], ['fish', fish]]) {
    const items = list.map((e) => ({ e, toks: tokenize(e.text), len: String(e.text).length }));
    const index = new Map(); // token -> 下标列表
    items.forEach((it, i) => {
      for (const t of it.toks) {
        if (!index.has(t)) index.set(t, []);
        index.get(t).push(i);
      }
    });
    const seen = new Set();
    for (let i = 0; i < items.length; i += 1) {
      const candidates = new Set();
      for (const t of items[i].toks) for (const j of index.get(t) || []) if (j > i) candidates.add(j);
      for (const j of candidates) {
        const key = `${i}|${j}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const a = items[i];
        const b = items[j];
        const maxLen = Math.max(a.len, b.len) || 1;
        if (Math.abs(a.len - b.len) / maxLen > 0.35) continue; // 长度差太大，Jaccard 上不去
        const s = similar(a.e.text, b.e.text);
        if (s >= 0.7) {
          warnings.push(`[${layer}] 两条很像（${(s * 100).toFixed(0)}%）：\n  - ${a.e.id} ${String(a.e.text).slice(0, 36)}\n  - ${b.e.id} ${String(b.e.text).slice(0, 36)}`);
        }
      }
    }
  }

  for (const e of [...core, ...fish]) {
    if (Number(e.suspicious) > 0) warnings.push(`[可疑] ${e.id} ${String(e.text).slice(0, 40)}`);
    if (e.layer === 'fish' && (!Array.isArray(e.related) || e.related.length === 0)) {
      warnings.push(`[缺检索词] ${e.id} ${String(e.text).slice(0, 40)}（换说法会搜不到）`);
    }
  }

  // 「从没被想起」只对鱼记忆有意义 —— 常驻每轮全量注入，不存在没被用上这回事
  const neverPicked = fish.filter((e) => !counts.has(e.id))
    .map((e) => ({ id: e.id, layer: e.layer, text: String(e.text).slice(0, 40) }));
  const stale = [...fish].filter((e) => (now - Number(e.createdAt)) / 86400000 > HALF_LIFE_DAYS && (counts.get(e.id) || 0) === 0)
    .map((e) => ({ id: e.id, days: Math.floor((now - Number(e.createdAt)) / 86400000), text: String(e.text).slice(0, 40) }));

  if (neverPicked.length > 0) warnings.push(`从没被想起：${neverPicked.length} 条（见 info.neverPicked）`);
  if (stale.length > 0) warnings.push(`超过 ${HALF_LIFE_DAYS} 天且从没被想起：${stale.length} 条`);

  return {
    critical,
    warnings,
    info: {
      events: store.count,
      core: core.length,
      coreChars,
      fish: fish.length,
      removed: store.state.removed.length,
      viewRows: rows,
      pickedEntries: counts.size,
      neverPicked,
      stale,
    },
  };
}
