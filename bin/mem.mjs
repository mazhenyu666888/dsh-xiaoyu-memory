// 记忆核心命令行：查、加、改、删、钉、导出、校验
//
// 用法（路径都用 memory-core 自己的数据目录，不看任何插件）：
//   node memory-core/bin/mem.mjs stats
//   node memory-core/bin/mem.mjs ls [core|fish] [--limit 10]
//   node memory-core/bin/mem.mjs add --layer core --text "..." [--pin core|keep] [--importance 1] [--related "a,b"]
//   node memory-core/bin/mem.mjs replace "唯一子串" "新内容"
//   node memory-core/bin/mem.mjs rm "唯一子串" [--reason "..."]
//   node memory-core/bin/mem.mjs pin "唯一子串" core|keep
//   node memory-core/bin/mem.mjs hit "唯一子串"          # 记一次"被想起"
//   node memory-core/bin/mem.mjs export
//   node memory-core/bin/mem.mjs verify                  # 校验哈希链与预算

import path from 'node:path';
import { Store, CORE_CHAR_LIMIT } from '../src/core.mjs';
import { doctor, pruneViews } from '../src/admin.mjs';
import { DATA_DIR } from '../src/env.mjs';

const argv = process.argv.slice(2);
const cmd = argv[0] || 'stats';
const rest = argv.slice(1);

function flag(name, fallback = undefined) {
  const i = rest.indexOf(name);
  if (i < 0) return fallback;
  const v = rest[i + 1];
  rest.splice(i, 2);
  return v;
}
const has = (name) => {
  const i = rest.indexOf(name);
  if (i < 0) return false;
  rest.splice(i, 1);
  return true;
};

const store = new Store(DATA_DIR);

function die(msg) {
  console.error(msg);
  process.exitCode = 1;
}

function main() {
  store.load();

  switch (cmd) {
    case 'stats': {
      const s = store.stats();
      console.log(`事件 ${s.events} 条｜常驻 ${s.core} 条 / ${s.coreChars} 字（上限 ${CORE_CHAR_LIMIT}，余 ${CORE_CHAR_LIMIT - s.coreChars}）｜鱼记忆 ${s.fish} 条｜已删 ${s.removed} 条`);
      if (s.drift) console.log(`⚠ 校验异常：${s.drift}`);
      break;
    }

    case 'verify': {
      const s = store.stats();
      if (s.drift) {
        die(`校验失败：${s.drift}`);
        break;
      }
      const core = store.state.core.filter((e) => !e.deletedAt);
      const chars = core.reduce((n, e) => n + e.text.length, 0);
      console.log(`哈希链完整（${s.events} 条事件，尾 ${s.tail}）`);
      console.log(`常驻 ${core.length} 条 / ${chars} 字${chars > CORE_CHAR_LIMIT ? ' ⚠ 超限' : ''}`);
      const pinned = core.filter((e) => e.pinned);
      console.log(`钉住 ${pinned.length} 条：${pinned.map((e) => e.pinned).join(' / ') || '无'}`);
      break;
    }

    case 'ls': {
      const layer = rest[0] === 'fish' ? 'fish' : rest[0] === 'core' ? 'core' : null;
      const limit = Number(flag('--limit', '0')) || 0;
      const pool = [...store.state.core, ...store.state.fish]
        .filter((e) => !e.deletedAt && (layer === null || e.layer === layer));
      const list = limit > 0 ? pool.slice(-limit) : pool;
      for (const e of list) {
        const tag = e.pinned ? `[${e.pinned}]` : `[${e.layer}]`;
        const when = new Date(e.createdAt).toISOString().slice(0, 10);
        console.log(`${tag} ${e.id} ${when} ${String(e.text).slice(0, 70)}`);
      }
      console.log(`共 ${pool.length} 条`);
      break;
    }

    case 'add': {
      const layer = flag('--layer', 'fish');
      const text = flag('--text', '');
      const pin = flag('--pin', null);
      const imp = flag('--importance', null);
      const rel = flag('--related', '');
      try {
        const ev = store.add({
          layer,
          text,
          pinned: pin,
          importance: imp === null ? null : Number(imp),
          related: rel ? rel.split(/[,，、]/).map((s) => s.trim()).filter(Boolean) : [],
        });
        console.log(`已记：${ev.id}（${layer}）`);
        const s = store.stats();
        console.log(`常驻 ${s.core} 条 / ${s.coreChars} 字`);
      } catch (e) {
        die(e.message);
      }
      break;
    }

    case 'replace': {
      const [needle, text] = rest;
      if (!needle || !text) { die('用法：replace "唯一子串" "新内容"'); break; }
      try {
        const ev = store.replace(needle, text);
        console.log(`已改：${ev.id}`);
      } catch (e) { die(e.message); }
      break;
    }

    case 'rm': {
      const [needle] = rest;
      const reason = flag('--reason', '');
      if (!needle) { die('用法：rm "唯一子串"'); break; }
      try {
        const ev = store.remove(needle, reason);
        console.log(`已删：${ev.id}（事件日志里留痕，可回放恢复）`);
      } catch (e) { die(e.message); }
      break;
    }

    case 'pin': {
      const [needle, level] = rest;
      if (!needle) { die('用法：pin "唯一子串" core|keep|none'); break; }
      try {
        const ev = store.pin(needle, level === 'none' ? null : level);
        console.log(`已改钉住：${ev.id} -> ${level || '无'}`);
      } catch (e) { die(e.message); }
      break;
    }

    case 'hit': {
      const [needle] = rest;
      if (!needle) { die('用法：hit "唯一子串"'); break; }
      try {
        store.reinforce(needle);
        console.log('已记一次被想起');
      } catch (e) { die(e.message); }
      break;
    }

    case 'export': {
      const r = store.exportMarkdown();
      console.log(`导出完成：常驻 ${r.core} 条 / 鱼记忆 ${r.fish} 条 → ${path.join(DATA_DIR, 'export')}`);
      break;
    }

    case 'trash': {
      const list = store.trash();
      if (list.length === 0) { console.log('回收站是空的'); break; }
      for (const e of list) {
        const when = new Date(Number(e.deletedAt)).toLocaleString('zh-CN');
        console.log(`- ${e.id} [${e.layer}] 删于 ${when}｜${String(e.text).slice(0, 50)}`);
      }
      console.log(`\n共 ${list.length} 条（restore 可还原）`);
      break;
    }

    case 'restore': {
      const [needle] = rest;
      if (!needle) { die('用法：restore "id 或唯一子串"'); break; }
      try {
        const ev = store.restore(needle);
        console.log(`已还原：${ev.id}`);
      } catch (e) { die(e.message); }
      break;
    }

    case 'undo': {
      try {
        const ev = store.undo();
        console.log(`已撤销上一步（${ev.op} ${ev.id}）`);
      } catch (e) { die(e.message); }
      break;
    }

    case 'doctor': {
      const r = doctor(store, path.join(DATA_DIR, 'views'));
      console.log(`事件 ${r.info.events}｜常驻 ${r.info.core} 条 ${r.info.coreChars}/5000 字｜鱼记忆 ${r.info.fish} 条｜回收站 ${r.info.removed} 条`);
      console.log(`审计 ${r.info.viewRows} 轮，被想起过 ${r.info.pickedEntries} 条`);
      if (r.critical.length) {
        console.log('\n【必须处理】');
        for (const x of r.critical) console.log('  ' + x);
      }
      if (r.warnings.length) {
        console.log('\n【建议处理】');
        for (const x of r.warnings) console.log('  ' + x);
      }
      if (r.info.neverPicked.length) {
        console.log('\n从没被想起的条目：');
        for (const x of r.info.neverPicked) console.log(`  - [${x.layer}] ${x.id} ${x.text}`);
      }
      if (r.critical.length === 0 && r.warnings.length === 0) console.log('\n没有发现需要处理的问题。');
      break;
    }

    case 'prune-views': {
      const months = Number(flag('--months', '6')) || 6;
      const gone = pruneViews(path.join(DATA_DIR, 'views'), months);
      console.log(gone.length ? `已清理 ${gone.length} 个旧审计文件：${gone.join(', ')}` : '没有需要清理的审计文件');
      break;
    }

    default:
      die(`不认识：${cmd}\n可用：stats | verify | ls | add | replace | rm | pin | hit | export | trash | restore | undo | doctor | prune-views`);
  }
}

main();
