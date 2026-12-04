// 鱼记忆召回：把「按重要度挑」换成「按这一轮问了什么挑」
//
// 打分口径沿用 fish-memory：
//   P = 0.55×证据 C + 0.25×鲜活度 + 0.15×重要度 + 0.05×情绪（情绪先记 0）
//   C ≥ 0.3 才够格，且要求至少命中 2 个词（或 1 个 related + 1 个正文）；
//   条数跟最高分走，并加相对门槛（P ≥ 最高分×0.6）；合计 ≤800 字。
//
// 四家评审之后改的（都是实测能踩到的）：
//   ① C 的分母封顶 8 个词 + 最少命中 2 词（防长问题稀释 / 短问题饱和）
//   ② 名额外加相对门槛（防一条强的带进五条弱的）
//   ③ 上一条用户消息以 0.3 权重并入，取各查询的最高分（消解「它/那个」指代）
//   ④ **鲜活度取 max(createdAt, reinforcedAt, updatedAt)** —— 以前 reinforce 记了却不参与打分
//   ⑤ 查询 token 每轮只切一次；条目 token 按 id+updatedAt 缓存
//   ⑥ 先倒排预筛候选，再精算（鱼记忆上千条时，每轮别扫全库）

const THRESHOLD = 0.3;
const MAX_ITEMS = 6;
const MAX_CHARS = 800;
const HALF_LIFE_DAYS = 30;
const DENOM_CAP = 8;
const MIN_HITS = 2;
const RELATIVE_CUT = 0.6;
/** 问题里出现这些词，才给 procedural 加成（防止日常叙述被误提权）。 */
const TASK_MARKERS = ['怎么', '如何', '报错', '失败', '修复', '配置', '安装', '命令', '步骤', '装不上', '起不来', '连不上'];
/** 预筛上限：候选再多也只精算这么多条。 */
const PREFILTER_CAP = 300;

const STOP = new Set(['的', '了', '是', '在', '和', '与', '也', '就', '都', '我', '你', '他', '她', '它',
  '这', '那', '有', '不', '很', '吗', '呢', '吧', '啊', '把', '被', '给', '对', '一个', '什么', '怎么']);

/** 切成检索单元：ASCII 词 + 中文二元组。 */
export function tokenize(text) {
  const s = String(text || '').toLowerCase();
  const out = new Set();
  for (const w of s.match(/[a-z0-9_]{2,}/g) || []) out.add(w);
  const han = s.replace(/[^\u4e00-\u9fa5]/g, ' ');
  for (const run of han.split(/\s+/)) {
    if (run === '') continue;
    for (let i = 0; i < run.length; i += 1) {
      if (i + 1 < run.length) {
        const bi = run.slice(i, i + 2);
        if (!STOP.has(bi)) out.add(bi);
      } else if (run.length === 1) {
        if (!STOP.has(run)) out.add(run);
      }
    }
  }
  return out;
}

/** 条目 token 缓存：内容没变就不重切（key 带 updatedAt，replace 后自动失效）。 */
const tokenCache = new Map();
function tokensOf(entry, kind) {
  const key = `${entry.id}|${entry.updatedAt}|${kind}`;
  let set = tokenCache.get(key);
  if (set === undefined) {
    set = kind === 'rel' ? tokenize((entry.related || []).join(' ')) : tokenize(entry.text);
    if (tokenCache.size > 20000) tokenCache.clear();
    tokenCache.set(key, set);
  }
  return set;
}

/** 鲜活度：最后被“碰”过是什么时候（写入 / 修改 / 被想起都算）。 */
function activation(entry, now) {
  const ts = Math.max(Number(entry.createdAt) || 0, Number(entry.reinforcedAt) || 0, Number(entry.updatedAt) || 0);
  if (!ts) return 0;
  const days = Math.max(0, (now - ts) / 86400000);
  return Math.pow(0.5, days / HALF_LIFE_DAYS);
}

/**
 * 证据分：每个查询各算一遍取最高（取 max 而不是求和，否则没命中的长句会稀释）。
 * queries: [{ tokens:Set, weight }]
 */
function evidence(entry, queries) {
  const textTokens = tokensOf(entry, 'text');
  const relTokens = tokensOf(entry, 'rel');
  let best = { C: 0, hits: 0, relHits: 0, textHits: 0 };

  for (const q of queries) {
    const weight = Number(q.weight) || 0;
    if (!q.tokens || q.tokens.size === 0 || weight <= 0) continue;
    const denom = Math.min(q.tokens.size, DENOM_CAP) * 1.3 * weight;
    let got = 0;
    let relHits = 0;
    let textHits = 0;
    for (const t of q.tokens) {
      if (relTokens.has(t)) { got += 1.3 * weight; relHits += 1; }
      else if (textTokens.has(t)) { got += 1.0 * weight; textHits += 1; }
    }
    const C = denom === 0 ? 0 : Math.min(1, got / denom);
    if (C > best.C || (C === best.C && relHits + textHits > best.hits)) {
      best = { C, hits: relHits + textHits, relHits, textHits };
    }
  }
  return best;
}

function tooSimilar(a, b) {
  const A = tokensOf(a, 'text');
  const B = tokensOf(b, 'text');
  let inter = 0;
  for (const t of A) if (B.has(t)) inter += 1;
  const union = A.size + B.size - inter;
  return union > 0 && inter / union >= 0.85;
}

/**
 * 挑本轮要注入的鱼记忆。
 * @param entries 全部鱼记忆
 * @param queries [{ text, weight }]（第一条是本轮问题）
 */
export function selectFish(entries, queries, now = Date.now()) {
  const list = (Array.isArray(queries) ? queries : [{ text: String(queries || ''), weight: 1 }])
    .filter((q) => q && String(q.text || '').trim() !== '' && Number(q.weight) > 0)
    .map((q) => ({ tokens: tokenize(q.text), weight: Number(q.weight) }));

  const live = entries.filter((e) => !e.deletedAt);
  if (list.length === 0) {
    return { picked: [], scored: live.slice(0, 20).map((e) => ({ id: e.id, C: 0, P: 0, why: 'empty-query' })), reason: '空问题，不挑' };
  }
  if (live.length === 0) return { picked: [], scored: [], reason: '库是空的' };

  // 倒排预筛：只对「撞上至少一个查询词」的条目精算；候选太多就截断
  const wanted = new Set();
  for (const q of list) for (const t of q.tokens) wanted.add(t);
  const candidates = [];
  const seen = new Set();
  for (const e of live) {
    const toks = tokensOf(e, 'text');
    const rels = tokensOf(e, 'rel');
    let hit = false;
    for (const t of wanted) { if (toks.has(t) || rels.has(t)) { hit = true; break; } }
    if (hit && !seen.has(e.id)) { seen.add(e.id); candidates.push(e); }
    if (candidates.length >= PREFILTER_CAP) break;
  }

  const taskish = (Array.isArray(queries) ? queries : [{ text: String(queries || '') }])
    .some((q) => TASK_MARKERS.some((m) => String(q?.text || '').includes(m)));

  const scored = candidates.map((e) => {
    const ev = evidence(e, list);
    let P = 0.55 * ev.C + 0.25 * activation(e, now) + 0.15 * (Number(e.importance) || 0.5);
    // 类型偏置（加法，别乘——乘法会让高 C 的 procedural 压过更贴题的 fact）
    if (ev.C >= THRESHOLD) {
      if (e.type === 'procedural' && taskish) P += 0.08;
      if (e.type === 'episode' || String(e.text).startsWith('【实体卡】')) P += 0.05;
    }
    P = Math.min(1, P);
    const qualified = ev.C >= THRESHOLD && (ev.hits >= MIN_HITS || (ev.relHits >= 1 && ev.textHits >= 1));
    return { e, C: ev.C, P, hits: ev.hits, qualified };
  }).sort((a, b) => b.P - a.P);

  const pass = scored.filter((x) => x.qualified);
  if (pass.length === 0) {
    return {
      picked: [],
      scored: scored.slice(0, 20).map((x) => ({ id: x.e.id, C: +x.C.toFixed(3), P: +x.P.toFixed(3), why: 'no-hit' })),
      reason: `没有一条够格（候选 ${candidates.length} 条，C<0.3 或命中词不足 2 个）`,
    };
  }

  const top = pass[0].P;
  const capByTop = top >= 0.6 ? MAX_ITEMS : top >= 0.5 ? 4 : top >= 0.4 ? 3 : 1;
  const relative = pass.filter((x) => x.P >= top * RELATIVE_CUT);
  const cap = Math.min(capByTop, relative.length);

  const picked = [];
  let used = 0;
  for (const x of relative) {
    if (picked.length >= cap) break;
    if (picked.some((p) => tooSimilar(x.e, p))) continue;
    const len = Math.min(String(x.e.text).length, 300);
    if (used + len > MAX_CHARS) continue;
    used += len;
    picked.push(x.e);
  }

  const pickedIds = new Set(picked.map((p) => p.id));
  return {
    picked,
    // 审计只留前 20 条：全量落盘会让 views 一年涨到 GB 级（智谱评审 E1）
    scored: scored.slice(0, 20).map((x) => ({
      id: x.e.id,
      C: +x.C.toFixed(3),
      P: +x.P.toFixed(3),
      hits: x.hits,
      why: pickedIds.has(x.e.id) ? 'picked' : !x.qualified ? 'below-threshold' : 'rank',
    })),
    reason: `top=${top.toFixed(2)} cap=${cap} 合格=${pass.length} 候选=${candidates.length}`,
  };
}
