// 游客号段淘汰测试（进程内直接驱动 AccountStore，不需要起服务器）。
// 覆盖：号段满 -> 覆盖最久未上线的游客；旧 key 立即失效；正式账户永远不被覆盖。
// 用法：node dev/_test_evict.js
'use strict';
const fs = require('fs');
const path = require('path');
const { AccountStore, GUEST_MIN, GUEST_MAX, USER_MIN } = require('../server/db');

const ROOT = path.resolve(__dirname, '..');
const DB = path.join(ROOT, 'dev', '_test', 'evict.db');
const RND_DB = path.join(ROOT, 'dev', '_test', 'evict-rnd.db');

let failed = 0;
function check(name, cond, extra) {
  if (!cond) failed++;
  console.log((cond ? 'PASS ' : 'FAIL ') + name + (cond ? '' : ('  -> ' + JSON.stringify(extra))));
}

// 0) 随机取号：连建 40 个游客，id 互不相同、落在号段内，且不是连号
{
  const rs = new AccountStore(RND_DB).open({ adminPass: 'evict-admin-1' });
  const ids = [];
  for (let i = 0; i < 40; i++) ids.push(rs.createGuest().id);
  rs.close();
  const sorted = ids.slice().sort((a, b) => a - b);
  let consec = true;
  for (let i = 1; i < sorted.length; i++) if (sorted[i] !== sorted[i - 1] + 1) { consec = false; break; }
  check('游客 id 互不重复', new Set(ids).size === ids.length, sorted);
  check('游客 id 都在 2..9999 号段内', ids.every((id) => id >= GUEST_MIN && id <= GUEST_MAX), sorted);
  check('游客 id 不是顺序连号发放', !consec, sorted);
}

const store = new AccountStore(DB).open({ adminPass: 'evict-admin-1' });

try {
  // 1) 把 2..9999 全部占满。last_seen 递增：id 2 是最久没上线的。
  const ins = store.db.prepare(`INSERT INTO accounts(id,name,name_key,kind,pass_salt,pass_hash,is_admin,level,xp,created_at,last_seen,data)
                                VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`);
  store.db.exec('BEGIN');
  for (let id = GUEST_MIN; id <= GUEST_MAX; id++) {
    ins.run(id, 'Guest #' + String(id).padStart(4, '0'), 'guest #' + id, 'guest', null, null, 0, 1, 0, 1000, 1000 + id, '{}');
  }
  store.db.exec('COMMIT');

  // 2) 给最老的那个游客绑一枚 key，并塞一份存档
  const OLD_KEY = 'k'.repeat(43);
  store.bindKey(OLD_KEY, GUEST_MIN, 'test');
  store.saveState(GUEST_MIN, { inventory: { 'p1|common': 7 } }, 9, 40);
  // saveState 会刷新 last_seen，这里把它压回最旧，确保 #2 是"最久没上线"的那个
  store._q('UPDATE accounts SET last_seen = 1 WHERE id = ?').run(GUEST_MIN);
  check('旧游客的 key 可用', !!store.accountByKey(OLD_KEY), null);

  // 3) 再建一个游客：号段满了 -> 覆盖 #2
  const g = store.createGuest();
  check('号段满时覆盖最久未上线的游客', g && g.id === GUEST_MIN, g && g.id);
  check('覆盖后的账户名跟随新 id', g.name === 'Guest #' + String(GUEST_MIN).padStart(4, '0'), g.name);
  check('被覆盖账户的存档已清空', store.loadState(g.id).state.inventory['p1|common'] === undefined, store.loadState(g.id).state);
  check('旧 key 立即失效（原页面登不上新账户）', store.accountByKey(OLD_KEY) === null, store.accountByKey(OLD_KEY));
  check('被覆盖账户的 key 行已删除', store.keyCount(GUEST_MIN) === 0, store.keyCount(GUEST_MIN));

  // 4) 正式账户永远不会被覆盖：注册一个正式号，再把游客号段占满一次
  const regKey = 'r'.repeat(43);
  const guestForReg = store.createGuest();        // 号段仍满 -> 再淘汰一个（最久未上线的）
  check('号段满时继续按最久未上线淘汰', guestForReg && guestForReg.id > GUEST_MIN && guestForReg.id <= GUEST_MAX, guestForReg && guestForReg.id);

  store.bindKey(regKey, guestForReg.id, 'test');
  const reg = store.register(guestForReg.id, 'Persist', 'pass1234', regKey, 'test');
  check('游客能注册成正式账户', reg.ok && reg.account.id >= USER_MIN, reg && reg.account.id);
  check('注册后旧游客号已回收', store.get(guestForReg.id) === null, store.get(guestForReg.id));
  check('注册后 key 指向新号', (store.accountByKey(regKey) || {}).id === reg.account.id, store.accountByKey(regKey));

  // 现在号段里有一个空位（注册回收的那个）。先填空位，再占满 -> 正式号必须毫发无损。
  const filler = store.createGuest();
  check('空位优先于淘汰', filler && filler.id === guestForReg.id, filler && filler.id);
  const evicted2 = store.createGuest();
  check('再次满了才淘汰', evicted2 && evicted2.id !== filler.id, evicted2 && evicted2.id);
  check('正式账户不被游客淘汰影响', (store.get(reg.account.id) || {}).name === 'Persist', store.get(reg.account.id));
  check('正式账户的 key 仍然有效', (store.accountByKey(regKey) || {}).id === reg.account.id, store.accountByKey(regKey));
} finally {
  store.close();
  for (const f of [DB, DB + '-wal', DB + '-shm', RND_DB, RND_DB + '-wal', RND_DB + '-shm']) {
    try { fs.rmSync(f, { force: true }); } catch (e) { /* ignore */ }
  }
}

console.log(failed ? ('\n失败 ' + failed + ' 项') : '\n全部通过');
process.exit(failed ? 1 : 0);
