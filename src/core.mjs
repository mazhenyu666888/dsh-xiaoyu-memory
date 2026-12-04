// 记忆核心：只追加的事件日志 + 重放 + 导出
//
// 为什么是事件日志而不是直接改 JSON：
//   ① 任何一次误操作都能回放撤销（不用靠备份回滚那么重）
//   ② 能回答「这条是谁、什么时候、为什么改的」
//   ③ 格式可以演进：老事件照旧能读，新字段只是多出来
//   ④ 文件坏了只坏最后一行，前面的记录还在
//
// 一条事件：
//   { v:1, n:<序号>, at:<毫秒>, op, id, ..., ph:<上一条哈希>, h:<本条哈希> }
//
// ⚠ 哈希怎么算（这版改过，踩过坑）：
//   以前用 JSON.stringify(ev, Object.keys(ev).sort())，靠「数组 replacer 会把 undefined 值跳过」
//   才碰巧对得上 —— 那属于靠巧合成立，不是靠约定。现在显式构造 body（去掉 h/ph、
//   丢掉 undefined），再做递归键排序的稳定序列化，写入和校验共用这一个函数。
//
// 用法（库）：import { Store } from './core.mjs'; const s = new Store(dir);

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { scan } from './security.mjs';

export const LAYERS = ['core', 'fish'];
/** 记忆类型（仿人脑分类）：事实不会变、偏好长期、状态会过期、事件一次性、反思是自己的判断。null = 未分类。 */
export const TYPES = ['fact', 'preference', 'state', 'event', 'reflection', 'procedural'];
/** 常驻记忆的总字数上限（他定的，不扩）。 */
export const CORE_CHAR_LIMIT = 5000;
/** 常驻条数上限：防碎片化（100 条 50 字也能顶破字数）。他认可 5000 字不扩，条数给 80。 */
export const CORE_ITEM_LIMIT = 80;
/** 单条上限：超过会被注入时截断，与其悄悄丢内容，不如写入时就拒绝。 */
export const MAX_ENTRY_CHARS = 800;
/** 鱼记忆条数上限（超了提示归档；不做自动删除）。 */
export const FISH_ITEM_LIMIT = 3000;
/** 锁文件超过这么久没删，视为上次进程崩了留下的，可以抢。 */
const LOCK_STALE_MS = 10_000;

/** 稳定序列化：对象键递归排序，数组保持顺序，undefined 直接丢。 */
function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(stableStringify).join(',') + ']';
  const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort();
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + stableStringify(value[k])).join(',') + '}';
}

/** 参与哈希的正文：去掉 h / ph，其余按稳定序列化。 */
function canonical(ev) {
  const body = { ...ev };
  delete body.h;
  delete body.ph;
  return stableStringify(body);
}

const hashOf = (prevHash, ev) => crypto.createHash('sha256').update(prevHash + canonical(ev)).digest('hex').slice(0, 16);

function appendLine(file, line) {
  const fd = fs.openSync(file, 'a');
  try {
    fs.writeSync(fd, line + '\n');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/** 原子写：先写临时文件、刷盘、再 rename —— 断电不会留下半截文件。 */
function atomicWrite(file, text) {
  const tmp = file + '.tmp';
  const fd = fs.openSync(tmp, 'w');
  try {
    fs.writeSync(fd, text);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  // Windows 上目标文件被别的进程（比如 doctor 正在读）占着时 rename 会 EPERM，重试几次
  for (let i = 0; i < 5; i += 1) {
    try {
      fs.renameSync(tmp, file);
      return;
    } catch (e) {
      if (!['EPERM', 'EBUSY', 'EACCES'].includes(e.code) || i === 4) throw e;
      try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20 * (i + 1)); } catch { /* 兜底 */ }
    }
  }
}

function readLines(file) {
  try {
    return fs.readFileSync(file, 'utf8').split('\n').filter((l) => l !== '');
  } catch {
    return [];
  }
}

/** 只读文件的 [from, to) 字节。增量重放用：起点必须是行边界（我们记录的 offset 永远是文件尾）。 */
function readRange(file, from, to) {
  const len = Math.max(0, to - from);
  if (len === 0) return '';
  const buf = Buffer.alloc(len);
  const fd = fs.openSync(file, 'r');
  try {
    fs.readSync(fd, buf, 0, len, from);
  } finally {
    fs.closeSync(fd);
  }
  return buf.toString('utf8');
}

/**
 * 写入侧的可疑内容扫描（评审 P0-1 的最小防护之一）。
 *
 * P2 起把扫描搬到 src/security.mjs，并区分两档：
 *   · 控制字符/零宽字符 → 直接拒绝（block）
 *   · 指令式措辞/超长 → 照存但打标（warn），注入时加「⚠未核实」
 * 为什么不一刀切拒绝措辞：讨论插件机制时正文里必然出现「系统提示」「已授权」这类词。
 */
function looksSuspicious(text) {
  const r = scan(text);
  return r.reasons.length;
}

export class Store {
  constructor(dir) {
    this.dir = dir;
    this.file = path.join(dir, 'events.jsonl');
    this.tailFile = path.join(dir, 'tail.json');
    this.lockFile = path.join(dir, '.lock');
    this.exportDir = path.join(dir, 'export');
    this.bakDir = path.join(dir, '.bak');
    fs.mkdirSync(this.exportDir, { recursive: true });
    this.state = { core: [], fish: [], removed: [] };
    this.count = 0;
    this.maxN = 0;
    this.tail = '';
    this.drift = null;
    /** 重放缓存：文件字节数 + 条目表。每轮注入都要读状态，不能每次都全量重放。 */
    this._cache = { size: -1 };
    this._entries = new Map();
    /** 锁的重入深度（迁移会先拿锁再逐条 commit）。 */
    this._lockDepth = 0;
  }

  // ── 锁（单机并发写唯一入口；两个 CLI 同时跑也不会把链写分叉）──────

  acquireLock() {
    // 可重入：迁移这类批量操作会先拿锁再逐条 commit，commit 里也会拿锁。
    if (this._lockDepth > 0) { this._lockDepth += 1; return true; }
    for (let attempt = 0; attempt < 50; attempt += 1) {
      try {
        fs.mkdirSync(this.lockFile);
        // owner 里写 pid，供别人探活（四家评审都提到：只靠 mtime 年龄会误杀活进程）
        fs.writeFileSync(path.join(this.lockFile, 'owner'), String(process.pid), 'utf8');
        this._lockDepth = 1;
        return true;
      } catch (e) {
        if (e.code !== 'EEXIST') throw e;
        if (!this.tryTakeStaleLock()) { /* 活的，等一下再试 */ }
        const wait = 15 + (attempt % 5) * 10; // 15~55ms 退避
        try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, wait); } catch { /* 兜底：不阻塞太久 */ }
      }
    }
    return false;
  }

  /**
   * 抢残留锁：先看 owner 进程还活着吗，活着就不抢；
   * 判定死亡后用 **rename 原子接管**（评审指出的 TOCTOU：删了再建会让两个进程都以为拿到了锁）。
   * @returns {boolean} 是否真的接管成功（成功的话下一轮循环会 mkdir 成功）
   */
  tryTakeStaleLock() {
    let owner = 0;
    let age = 0;
    try {
      owner = Number(fs.readFileSync(path.join(this.lockFile, 'owner'), 'utf8').trim()) || 0;
      age = Date.now() - fs.statSync(this.lockFile).mtimeMs;
    } catch { /* 读不到就按无主处理 */ }

    if (owner > 0 && owner !== process.pid) {
      try {
        process.kill(owner, 0); // 不杀，只探活
        if (age < LOCK_STALE_MS) return false; // 活着且没超时 → 等
      } catch { /* 进程不存在 → 可以抢 */ }
    } else if (age < LOCK_STALE_MS) {
      return false;
    }

    const stale = `${this.lockFile}.stale-${process.pid}-${Date.now()}`;
    try {
      fs.renameSync(this.lockFile, stale); // 原子：只有一个进程能成功
    } catch {
      return false; // 被别人抢先了，等下一轮
    }
    try { fs.rmSync(stale, { recursive: true, force: true }); } catch { /* 删不掉也不影响 */ }
    return true;
  }

  releaseLock() {
    if (this._lockDepth > 1) { this._lockDepth -= 1; return; }
    this._lockDepth = 0;
    try { fs.rmSync(this.lockFile, { recursive: true, force: true }); } catch { /* 已经不是我们的了 */ }
  }

  // ── 读 ────────────────────────────────────────────────────

  /**
   * 读日志并重放出当前状态。
   * 出现以下任一情况就记 drift（并停止继续重放，后面的行已不可信）：
   *   · 序号不连续 / 哈希对不上 / 有无法解析的行 / 事件指向不存在的条目 / 重复 add
   *
   * ⚠ 性能（评审提的 P0-2）：每轮注入都调它。全量重放 5 万条要几百毫秒、还会阻塞事件循环。
   *   所以：
   *     · 文件没变 → 直接返回上次结果（每轮注入走这条，成本≈0）
   *     · 文件变长 → 只解析新增的那些行（单次写入成本≈0）
   *     · `verifyFull: true` 或日志异常 → 才全量重算哈希链（CLI verify 和每进程首次用）
   */
  load(options = {}) {
    const verifyFull = options.verifyFull === true;

    let size = 0;
    try { size = fs.statSync(this.file).size; } catch { size = 0; }

    // ① 没变化：用缓存（⚠ 缓存里必须带着上次的 drift —— 智谱评审抓到的 P0：
    //   以前这里先 this.drift = null，再判 drift === null，等于每次缓存命中都把
    //   「日志坏了」这件事洗白，commit 会继续往坏链上追加，从"拒绝写入"退化成"带病写入"）
    if (!verifyFull && this._cache.size === size && this.count > 0 && this._entries.size > 0) {
      this.drift = this._cache.drift || null;
      return this;
    }

    this.drift = null;

    // ② 变长了且上次干净：只读增量
    if (!verifyFull && this._cache.size >= 0 && size > this._cache.size && this.count > 0
        && this._entries.size > 0 && !this._cache.drift) {
      const chunk = readRange(this.file, this._cache.size, size);
      const r = this.replay(chunk.split('\n').filter((l) => l !== ''), this._entries, this.count, this.tail);
      this.finish(r, this._entries, size);
      return this;
    }

    // ③ 全量
    const entries = new Map();
    const r = this.replay(readLines(this.file), entries, 0, '');
    this.finish(r, entries, size);
    return this;
  }

  /** 从 startN / startPrev 起把若干行事件作用到 entries 上。 */
  replay(lines, entries, startN, startPrev) {
    let prev = startPrev;
    let n = startN;
    let maxN = this.maxN;
    let drift = null;

    for (const line of lines) {
      let ev;
      try { ev = JSON.parse(line); } catch {
        drift = `第 ${n + 1} 行解析失败（可能是断电写了半行）`;
        break;
      }
      if (!ev || typeof ev !== 'object') { drift = `第 ${n + 1} 行不是对象`; break; }
      n += 1;
      if (Number(ev.n) !== n) { drift = `第 ${n} 条序号写的是 ${ev.n}（中间被删过行？）`; break; }
      if (ev.ph !== prev) { drift = `第 ${n} 条接不上前一条的哈希`; break; }
      if (ev.h !== hashOf(ev.ph, ev)) { drift = `第 ${n} 条内容被改过`; break; }
      const problem = this.apply(ev, entries);
      if (problem) { drift = `第 ${n} 条无法应用：${problem}`; break; }
      prev = ev.h;
      maxN = Math.max(maxN, n);
    }
    return { n, maxN, prev, drift };
  }

  finish(result, entries, size) {
    this.count = result.n;
    this.maxN = result.maxN;
    this.tail = result.prev;
    this.drift = result.drift;

    const saved = this.readTail();
    if (!this.drift && saved !== null && saved.count !== this.count) {
      this.drift = `日志有 ${this.count} 条，tail.json 记的是 ${saved.count} 条（被截断或回滚过）`;
    }
    if (!this.drift && saved !== null && saved.h !== this.tail) {
      this.drift = '尾部哈希与 tail.json 不符（日志被改过）';
    }

    this._entries = entries;
    // 缓存里带上 drift：坏状态要一直脏着，直到有人修好（否则下一次缓存命中就把它洗白）
    this._cache = { size, drift: this.drift };
    this.state = {
      core: [...entries.values()].filter((e) => e.layer === 'core'),
      fish: [...entries.values()].filter((e) => e.layer === 'fish'),
      removed: [...entries.values()].filter((e) => e.deletedAt),
    };
    return this;
  }

  readTail() {
    try { return JSON.parse(fs.readFileSync(this.tailFile, 'utf8')); } catch { return null; }
  }

  /** 把一条事件作用到条目表上。返回字符串表示「应用不了」，返回 null 表示正常。 */
  apply(ev, entries) {
    const need = () => entries.get(ev.id);
    switch (ev.op) {
      case 'add': {
        if (entries.has(ev.id)) return `重复 id：${ev.id}`;
        entries.set(ev.id, {
          id: ev.id,
          layer: ev.layer,
          text: ev.text,
          pinned: ev.pinned || null,
          importance: ev.importance ?? null,
          type: TYPES.includes(ev.type) ? ev.type : null,
          // srcs 不落盘：由重放推导，断电尾部自愈删掉的事件号不会残留成悬空引用
          srcs: [ev.n],
          related: Array.isArray(ev.related) ? ev.related : [],
          factKey: ev.factKey || null,
          source: ev.source || null,
          createdAt: ev.at,
          updatedAt: ev.at,
          reinforcedAt: null,
          hits: 0,
          suspicious: Number(ev.suspicious) || 0,
          stitched: ev.stitched === true,
          deletedAt: null,
        });
        return null;
      }
      case 'replace': {
        const e = need();
        if (!e) return `replace 指向不存在的条目：${ev.id}`;
        if (typeof ev.text === 'string') e.text = ev.text;
        if (Array.isArray(ev.related)) e.related = ev.related;
        if (ev.importance !== undefined) e.importance = ev.importance;
        if (TYPES.includes(ev.type)) e.type = ev.type;
        if (Array.isArray(e.srcs)) e.srcs.push(ev.n);
        else e.srcs = [ev.n];
        if (ev.suspicious !== undefined) e.suspicious = Number(ev.suspicious) || 0;
        e.updatedAt = ev.at;
        return null;
      }
      case 'pin': {
        const e = need();
        if (!e) return `pin 指向不存在的条目：${ev.id}`;
        e.pinned = ev.level || null;
        e.updatedAt = ev.at;
        return null;
      }
      case 'move': {
        const e = need();
        if (!e) return `move 指向不存在的条目：${ev.id}`;
        if (!LAYERS.includes(ev.to)) return `move 目标层不合法：${ev.to}`;
        e.layer = ev.to;
        e.updatedAt = ev.at;
        return null;
      }
      case 'reinforce': {
        const e = need();
        if (!e) return `reinforce 指向不存在的条目：${ev.id}`;
        e.hits += 1;
        e.reinforcedAt = ev.at;
        return null;
      }
      case 'remove': {
        const e = need();
        if (!e) return `remove 指向不存在的条目：${ev.id}`;
        e.deletedAt = ev.at;
        e.deletedReason = ev.reason || null;
        return null;
      }
      case 'restore': {
        const e = need();
        if (!e) return `restore 指向不存在的条目：${ev.id}`;
        e.deletedAt = null;
        e.deletedReason = null;
        e.updatedAt = ev.at;
        return null;
      }
      default:
        return `不认识的事件类型：${ev.op}`;
    }
  }

  // ── 写 ────────────────────────────────────────────────────

  /** 追加一条事件。加锁 → 重新加载校验 → 显式构造 payload（顺序固定）→ 落盘 → 更新 tail。 */
  commit(ev) {
    if (!this.acquireLock()) throw new Error('拿不到写锁（有别的进程在写，或锁文件残留超过 10 秒）');
    try {
      this.load();
      if (this.drift) {
        // 断电半行 / tail 落后一条：先自愈（内部会备份），修不好才拒写。
        // 「中间哈希链断了」是篡改特征，isTailRepairable() 会拒绝自动修。
        if (this.isTailRepairable()) {
          const r = this.repair();
          if (!r.ok) {
            this.backup(`漂移：${this.drift}`);
            throw new Error(`事件日志校验失败（${this.drift}）。自动修复没成功：${r.reason}`);
          }
        } else {
          this.backup(`漂移：${this.drift}`);
          throw new Error(`事件日志校验失败（${this.drift}）。已把当前日志备份到 .bak，拒绝写入。`);
        }
      }
      // ⚠ 顺序固定、逐个字段写：不能用 ...ev 直接展开，否则调用方塞了 h/ph/at/n 就能篡改链条
      //
      // ⚠ 时间戳这里踩过坑：add() 的默认参数是 at=null，而 Number(null) === 0 且 isFinite(0) 为真，
      //   于是每条新记忆都写成 1970-01-01，排序和"新近"全乱。null/undefined 都必须当"没传"处理。
      const atRaw = ev.at;
      const atNum = (atRaw === null || atRaw === undefined || atRaw === '') ? NaN : Number(atRaw);
      const payload = {
        v: 1,
        n: this.maxN + 1,
        at: Number.isFinite(atNum) ? atNum : Date.now(),
        op: ev.op,
        id: ev.id,
      };
      for (const [k, val] of Object.entries(ev)) {
        if (['v', 'n', 'at', 'op', 'id', 'h', 'ph'].includes(k)) continue;
        if (val !== undefined) payload[k] = val;
      }
      payload.ph = this.tail;
      payload.h = hashOf(payload.ph, payload);

      appendLine(this.file, JSON.stringify(payload));
      atomicWrite(this.tailFile, JSON.stringify({ count: payload.n, h: payload.h, at: payload.at }));
      this.load();
      return payload;
    } finally {
      this.releaseLock();
    }
  }

  backup(reason) {
    try {
      fs.mkdirSync(this.bakDir, { recursive: true });
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      fs.copyFileSync(this.file, path.join(this.bakDir, `events-${stamp}.jsonl`));
      fs.writeFileSync(path.join(this.bakDir, `events-${stamp}.why.txt`), String(reason), 'utf8');
    } catch { /* 备份失败不阻塞主流程 */ }
  }

  /** drift 是不是「尾部可修」那种：断电半行，或 tail 比日志少一条（都只影响末尾）。 */
  isTailRepairable() {
    const d = String(this.drift || '');
    return /解析失败/.test(d) || /tail\.json 记的是/.test(d);
  }

  /**
   * 尾部自愈（四家评审都提到的断电场景）。
   *
   * 为什么只修尾部：断电写半行是**高频现实故障**，前面所有事件都完好，只因为最后半行
   * 就整库拒写，等于一次断电永久锁死记忆。而「中间哈希链断了」是篡改特征，绝不能自动修。
   * 修之前一定先备份，修完把结果记进返回值，doctor 仍会报出来让人复核。
   */
  repair() {
    this.load({ verifyFull: true });
    if (!this.drift) return { ok: false, reason: '没有漂移，不需要修' };
    if (!this.isTailRepairable()) return { ok: false, reason: '不是尾部损坏，拒绝自动修：' + this.drift };

    this.backup('自动修复前：' + this.drift);
    const lines = readLines(this.file);
    let dropped = 0;
    while (lines.length > 0) {
      try { JSON.parse(lines[lines.length - 1]); break; } catch { lines.pop(); dropped += 1; }
    }
    atomicWrite(this.file, lines.length ? lines.join('\n') + '\n' : '');

    const entries = new Map();
    const r = this.replay(lines, entries, 0, '');
    this.finish(r, entries, fs.statSync(this.file).size);
    if (this.drift) return { ok: false, reason: '修完仍有问题：' + this.drift, dropped };

    atomicWrite(this.tailFile, JSON.stringify({ count: this.count, h: this.tail, at: Date.now() }));
    this.load({ verifyFull: true });
    return { ok: true, dropped, count: this.count };
  }

  // ── 业务操作 ──────────────────────────────────────────────

  add({ layer, text, pinned = null, importance = null, related = [], factKey = null, source = null, id = null, at = null, type = null }) {
    if (!LAYERS.includes(layer)) throw new Error('layer 必须是 core 或 fish');
    if (type !== null && !TYPES.includes(type)) throw new Error(`type 不合法：${type}`);
    const body = String(text || '').trim();
    if (body === '') throw new Error('内容不能为空');
    if (body.length > MAX_ENTRY_CHARS) throw new Error(`单条太长：${body.length} 字，上限 ${MAX_ENTRY_CHARS} 字`);
    if (layer === 'core') this.assertCoreBudget(body, null);
    if (layer === 'fish') {
      this.load();
      const n = this.state.fish.filter((e) => !e.deletedAt).length;
      if (n >= FISH_ITEM_LIMIT) throw new Error(`鱼记忆到上限（${FISH_ITEM_LIMIT} 条），先归档/删掉一些再写`);
    }
    const newId = id || 'm' + crypto.randomBytes(5).toString('hex');
    this.load();
    if (this.drift) {
      // 尾部损坏（断电半行）先自愈再写；中间链断了才拒绝
      if (this.isTailRepairable()) this.repair();
      if (this.drift) throw new Error('事件日志校验失败，先修：' + this.drift);
    }
    if ([...this.state.core, ...this.state.fish].some((e) => e.id === newId)) {
      throw new Error(`id 已存在：${newId}`);
    }
    // 拼句检测：本条 + 同层最近三条拼起来扫一遍（评审 P2-A7）
    const recent = [...this.state.core, ...this.state.fish]
      .filter((e) => e.layer === layer && !e.deletedAt)
      .slice(-3).map((e) => String(e.text));
    const sc = scan(body, recent);
    if (sc.level === 'block') throw new Error('拒绝写入：' + sc.reasons.join('；'));
    const suspicious = sc.level === 'warn' ? sc.reasons.length : 0;
    return this.commit({ op: 'add', id: newId, layer, text: body, pinned, importance, related, factKey, source, at, type: type ?? undefined, suspicious, stitched: sc.stitched });
  }

  /** 按 id 或唯一子串找条目。子串撞多条时报错并列出候选。 */
  find(needle, layer = null) {
    this.load();
    const pool = [...this.state.core, ...this.state.fish].filter((e) => !e.deletedAt);
    const hit = pool.filter((e) => (layer === null || e.layer === layer)
      && (e.id === needle || String(e.text).includes(needle)));
    if (hit.length === 0) throw new Error(`没找到：${needle}`);
    if (hit.length > 1) {
      const exact = hit.find((e) => e.id === needle);
      if (exact) return exact;
      throw new Error(`「${needle}」撞上 ${hit.length} 条，请说得更具体：\n` + hit.map((e) => `- ${e.id} ${String(e.text).slice(0, 40)}`).join('\n'));
    }
    return hit[0];
  }

  replace(needle, text, related, type = null) {
    const e = this.find(needle);
    const body = String(text).trim();
    if (body === '') throw new Error('内容不能为空');
    if (body.length > MAX_ENTRY_CHARS) throw new Error(`单条太长：${body.length} 字，上限 ${MAX_ENTRY_CHARS} 字`);
    if (type !== null && !TYPES.includes(type)) throw new Error(`type 不合法：${type}`);
    if (e.layer === 'core') this.assertCoreBudget(body, e.id);
    const recent = [...this.state.core, ...this.state.fish]
      .filter((x) => x.layer === e.layer && !x.deletedAt && x.id !== e.id)
      .slice(-3).map((x) => String(x.text));
    const sc = scan(body, recent);
    if (sc.level === 'block') throw new Error('拒绝写入：' + sc.reasons.join('；'));
    return this.commit({ op: 'replace', id: e.id, text: body, before: e.text, related, type: type ?? undefined, suspicious: sc.level === 'warn' ? sc.reasons.length : 0, stitched: sc.stitched });
  }

  remove(needle, reason = '') {
    const e = this.find(needle);
    return this.commit({ op: 'remove', id: e.id, reason });
  }

  /** 回收站：删掉的条目还在事件日志里，这里列出来（可还原）。 */
  trash() {
    this.load();
    return this.state.removed;
  }

  /** 从回收站还原（按 id 或唯一子串在已删条目里找）。 */
  restore(needle) {
    this.load();
    const pool = this.state.removed;
    const hit = pool.filter((e) => e.id === needle || String(e.text).includes(needle));
    if (hit.length === 0) throw new Error(`回收站里没有：${needle}`);
    if (hit.length > 1) {
      throw new Error(`「${needle}」在回收站撞上 ${hit.length} 条：\n` + hit.map((e) => `- ${e.id} ${String(e.text).slice(0, 30)}`).join('\n'));
    }
    const e = hit[0];
    if (e.layer === 'core') {
      try {
        this.assertCoreBudget(e.text, e.id);
      } catch (err) {
        throw new Error(err.message + '\n提示：删掉/合并占预算的条目再还原，或把这个条目改成鱼记忆（restore 会回到原来那一层）。');
      }
    }
    return this.commit({ op: 'restore', id: e.id });
  }

  /** 撤销最近一次写入（追加一条反向事件，不改历史）。 */
  undo() {
    this.load();
    if (this.drift) throw new Error('日志处于漂移状态，先跑 repair 或 doctor：' + this.drift);
    // 读最后一行事件，按类型生成反向操作
    const lines = readLines(this.file);
    const last = lines.length > 0 ? JSON.parse(lines[lines.length - 1]) : null;
    if (!last) throw new Error('日志是空的，没有可撤销的');
    switch (last.op) {
      case 'add': return this.commit({ op: 'remove', id: last.id, reason: 'undo' });
      case 'remove': return this.commit({ op: 'restore', id: last.id });
      case 'restore': return this.commit({ op: 'remove', id: last.id, reason: 'undo-restore' });
      case 'replace': {
        // 撤销改内容：把 before 再写回去（本身仍是一条 replace 事件，历史不变）
        const cur = [...this.state.core, ...this.state.fish].find((e) => e.id === last.id);
        if (!cur) throw new Error('这条已经不在库里了，撤销改内容没意义');
        if (last.before === undefined) throw new Error('这条 replace 没留前像（老事件），改不回去');
        return this.commit({ op: 'replace', id: last.id, text: last.before, before: cur.text });
      }
      default: throw new Error(`最近一条是 ${last.op}，不支持撤销（改内容请用 replace 改回去）`);
    }
  }

  pin(needle, level) {
    const e = this.find(needle);
    if (!['core', 'keep', null, ''].includes(level)) throw new Error('level 只能是 core / keep / 空');
    // 评审 P1-1：pin 只影响「压缩时动不动 + 排序」，不换层。给鱼记忆钉 core 会让人以为它进了常驻，
    // 实际渲染时按 layer 分组，它还是待在鱼记忆段 —— 语义对不上，所以直接拦住，让他先 move。
    if (e.layer !== 'core' && level) {
      throw new Error('钉住只对常驻层有意义。要让它进常驻请先 move 到 core（会过预算校验），否则它仍在鱼记忆里。');
    }
    return this.commit({ op: 'pin', id: e.id, level: level || null });
  }

  /** 换层：搬到常驻要先过预算，不然「搬进去就超了」。 */
  move(needle, to) {
    const e = this.find(needle);
    if (!LAYERS.includes(to)) throw new Error('目标层必须是 core 或 fish');
    if (to === 'core' && e.layer !== 'core') this.assertCoreBudget(e.text, e.id);
    return this.commit({ op: 'move', id: e.id, to });
  }

  reinforce(needle) {
    const e = this.find(needle);
    return this.commit({ op: 'reinforce', id: e.id });
  }

  /**
   * 常驻预算校验：加/改/搬之前先算总量和条数。
   *
   * 两条硬约束：字数 5000（他定的，不扩）+ 条数上限（评审 P1-1：碎片化能绕过字数限制——
   * 100 条 50 字的小句子每条都能过，加起来就爆了）。拒绝时要给出**可操作**的信息：
   * 最长的几条（该合并）+ 最近的几条（可能是刚写的废话）+ 条数。
   */
  assertCoreBudget(newText, skipId) {
    this.load();
    let total = 0;
    let count = 0;
    for (const e of this.state.core) {
      if (e.deletedAt || e.id === skipId) continue;
      total += String(e.text || '').length;
      count += 1;
    }
    const afterChars = total + String(newText).length;
    const afterCount = count + 1;
    const overChars = afterChars > CORE_CHAR_LIMIT;
    const overCount = CORE_ITEM_LIMIT > 0 && afterCount > CORE_ITEM_LIMIT;
    if (overChars || overCount) {
      // 评审（千问+豆包）：候选列表不列 pinned 条目 —— 那是钉死的护栏，不该被建议删；
      // 报错里也不回显正文（只给 id 和字数），避免隐私内容随错误信息扩散到日志/界面。
      const pool = this.state.core.filter((e) => !e.deletedAt && e.id !== skipId && !e.pinned);
      const longest = pool.slice().sort((a, b) => String(b.text).length - String(a.text).length).slice(0, 5);
      const newest = pool.slice().sort((a, b) => b.createdAt - a.createdAt).slice(0, 3);
      const fmt = (e) => `- ${e.id}（${String(e.text).length} 字）`;
      throw new Error(
        `常驻记忆放不下：现在 ${count} 条 / ${total} 字；加这条（${String(newText).length} 字）会变成 ${afterCount} 条 / ${afterChars} 字。`
        + `上限：${CORE_CHAR_LIMIT} 字${CORE_ITEM_LIMIT > 0 ? ` / ${CORE_ITEM_LIMIT} 条` : ''}。\n`
        + `该合并或删掉的候选（最长，已排除钉死的）：\n${longest.map(fmt).join('\n')}\n`
        + `最近写进来的（如果只是流水账，直接删）：\n${newest.map(fmt).join('\n')}`,
      );
    }
    return { total, count, afterChars, afterCount };
  }

  // ── 导出 ──────────────────────────────────────────────────

  exportMarkdown() {
    this.load();
    const rank = (e) => (e.pinned === 'core' ? 0 : e.pinned === 'keep' ? 2 : 1);
    const live = (list) => list.filter((e) => !e.deletedAt).slice().sort((a, b) => rank(a) - rank(b));
    const day = (ts) => {
      const d = new Date(Number(ts));
      return Number.isNaN(d.getTime()) ? '未知日期' : d.toISOString().slice(0, 10);
    };
    const d = new Date();
    const pad = (x) => String(x).padStart(2, '0');
    const stamp = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;

    const core = live(this.state.core);
    const fish = live(this.state.fish);
    const coreChars = core.reduce((n, e) => n + e.text.length, 0);

    const coreLines = [
      `# 常驻记忆（${core.length} 条 / ${coreChars} 字，上限 ${CORE_CHAR_LIMIT}）`,
      `> 导出于 ${stamp}，由 events.jsonl 重放生成；手改这份文件会被下次导出覆盖。`,
      '',
      ...core.map((e) => `- ${e.pinned ? `[${e.pinned}] ` : ''}${e.text}`),
      '',
    ];
    const fishLines = [
      `# 鱼记忆（${fish.length} 条）`,
      `> 导出于 ${stamp}，由 events.jsonl 重放生成。`,
      '',
      ...fish.map((e) => {
        const rel = e.related && e.related.length ? `  ⟵ ${e.related.join(' / ')}` : '';
        return `- [${day(e.createdAt)}] ${e.text}${rel}`;
      }),
      '',
    ];

    fs.writeFileSync(path.join(this.exportDir, 'core.md'), coreLines.join('\n'), 'utf8');
    fs.writeFileSync(path.join(this.exportDir, 'fish.md'), fishLines.join('\n'), 'utf8');
    fs.writeFileSync(path.join(this.exportDir, 'all.md'), [...coreLines, ...fishLines].join('\n'), 'utf8');
    return { core: core.length, fish: fish.length, coreChars };
  }

  stats() {
    this.load();
    const core = this.state.core.filter((e) => !e.deletedAt);
    const fish = this.state.fish.filter((e) => !e.deletedAt);
    return {
      events: this.count,
      core: core.length,
      coreChars: core.reduce((n, e) => n + e.text.length, 0),
      fish: fish.length,
      removed: this.state.removed.length,
      drift: this.drift,
      tail: this.tail,
    };
  }
}
