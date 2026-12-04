// 一次性迁移：把现有两个插件里的记忆导入事件日志
//
// 数据来源：
//   · 常驻记忆：%LOCALAPPDATA%\Programs\DeepSeek Harness\.dsh-agent-profiles-data\profiles.json
//     （56 条，含 pinned=core/keep）
//   · 鱼记忆：~/.dsh/fish-memory/ws_*default-workspace*.json
//     （工作区库，含 at/importance/related/factKey）
//
// 原则：
//   · 保留原来的 id、创建时间、钉住级别 —— 迁过去要能对得上，出问题才能逐条回退
//   · 只读源文件，一个字节都不改
//   · 重复跑会报错拦下（事件日志里已经有 id 就跳过），不会灌两遍
//
// 用法：node node_modules/dsh-xiaoyu-memory/src/migrate.mjs [--dry]

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from './core.mjs';
import { DSH_HOME, DATA_DIR } from './env.mjs';

const LOCAL_APP_DATA = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
const PROFILES = path.join(LOCAL_APP_DATA, 'Programs', 'DeepSeek Harness', '.dsh-agent-profiles-data', 'profiles.json');
const FISH_DIR = path.join(DSH_HOME, 'fish-memory');

const dry = process.argv.includes('--dry');

function loadJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); } catch { return null; }
}

/**
 * 时间戳解析（评审 P1-2）：profiles 里是毫秒数，鱼记忆里是 ISO 字符串。
 * 原来对两边都用 Number()/Date.parse()，一旦格式和预期不符就会静默落到 Date.now()，
 * 所有条目时间戳变成迁移那一刻 —— 「新近」排序全乱，而且看不出来。
 */
function parseTime(v) {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v !== '') {
    const t = Date.parse(v);
    if (Number.isFinite(t)) return t;
  }
  return null;
}

function main() {
  const store = new Store(DATA_DIR);
  store.load();
  if (store.drift) {
    console.error('[migrate] 事件日志本身有问题，先修好再迁：' + store.drift);
    process.exitCode = 1;
    return;
  }
  const existing = new Set([...store.state.core, ...store.state.fish].map((e) => e.id));

  const jobs = [];

  // ── 常驻 ──
  const prof = loadJson(PROFILES);
  if (!prof || !Array.isArray(prof.profiles)) {
    console.error('[migrate] 读不到 profiles.json');
    process.exitCode = 1;
    return;
  }
  const active = prof.profiles.find((p) => p.id === prof.activeId) || prof.profiles[0];
  for (const m of active.memories || []) {
    const text = String(m.text || '').trim();
    if (text === '') continue;
    if (existing.has(m.id)) continue;
    jobs.push({
      layer: 'core',
      id: m.id,
      text,
      pinned: m.pinned === 'core' || m.pinned === 'keep' ? m.pinned : null,
      source: 'migrate:profiles',
      at: parseTime(m.createdAt) ?? Date.now(),
    });
  }

  // ── 鱼记忆 ──
  let fishFile = null;
  for (const f of fs.readdirSync(FISH_DIR)) {
    if (!f.endsWith('.json')) continue;
    if (!/^ws_.*default-workspace--\.json$/.test(f)) continue;
    fishFile = path.join(FISH_DIR, f);
  }
  if (fishFile) {
    const j = loadJson(fishFile);
    for (const m of (j && j.memories) || []) {
      const text = String(m.text || '').trim();
      if (text === '') continue;
      if (existing.has(m.id)) continue;
      jobs.push({
        layer: 'fish',
        id: m.id,
        text,
        importance: typeof m.importance === 'number' ? m.importance : null,
        related: Array.isArray(m.related) ? m.related : [],
        factKey: m.factKey || null,
        source: 'migrate:fish',
        at: parseTime(m.at) ?? parseTime(m.createdAt) ?? Date.now(),
      });
    }
  } else {
    console.warn('[migrate] 没找到工作区鱼记忆文件，跳过鱼记忆');
  }

  const core = jobs.filter((j) => j.layer === 'core');
  const chars = core.reduce((n, j) => n + j.text.length, 0);
  console.log(`待迁：常驻 ${core.length} 条 / ${chars} 字，鱼记忆 ${jobs.length - core.length} 条`);
  if (chars > 5000) console.warn(`[migrate] ⚠ 常驻超过 5000 字上限（${chars}），之后写入会被预算拦下`);

  if (dry) {
    for (const j of jobs.slice(0, 5)) console.log(`  [dry] ${j.layer} ${j.id} ${j.text.slice(0, 30)}`);
    console.log(`[dry] 共 ${jobs.length} 条，未写入`);
    return;
  }

  let ok = 0;
  for (const j of jobs) {
    try {
      store.commit({ op: 'add', ...j });
      ok += 1;
    } catch (e) {
      console.error(`[migrate] 失败 ${j.id}: ${e.message}`);
    }
  }
  store.exportMarkdown();
  const st = store.stats();
  console.log(`已导入 ${ok} 条。当前：常驻 ${st.core} 条 / ${st.coreChars} 字，鱼记忆 ${st.fish} 条，事件 ${st.events} 条`);
  console.log(`导出：${path.join(DATA_DIR, 'export')}`);
}

main();
