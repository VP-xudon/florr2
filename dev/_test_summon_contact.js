// 召唤物 ↔ 敌对生物：接触伤害必须"一碰就结算"
// 复现真实 tick 顺序：移动 -> sysPush（把重叠推到相切）-> sysCombat（判伤害）。
// 每 tick 前把两者摆成"刚好贴着"，断言双方都掉血；隔开则不掉血。
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const src = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
const list = (() => {
  const m = src.match(/const WORLD_SCRIPTS\s*=\s*\[([\s\S]*?)\];/);
  return m[1].split('\n').map((l) => (l.match(/'([^']+)'/) || [])[1]).filter(Boolean);
})();

const sb = { console, Math, Date, JSON, setTimeout: () => 0, clearTimeout: () => {}, setInterval: () => 0, clearInterval: () => {}, fetch: () => Promise.reject(new Error('x')) };
sb.window = sb; sb.globalThis = sb;
const ctx = vm.createContext(sb);
sb.window.GAME_DATA = require(path.join(ROOT, 'server.js')).loadGameData();
for (const rel of list) {
  const p = path.join(ROOT, rel);
  if (fs.existsSync(p)) { try { vm.runInContext(fs.readFileSync(p, 'utf8'), ctx, { filename: rel }); } catch (e) {} }
}
vm.runInContext(fs.readFileSync(path.join(ROOT, 'assets/data/mob-shapes.js'), 'utf8'), ctx);
vm.runInContext('function convexHull(pts){ return pts; }', ctx);
vm.runInContext(`
  var SpriteStore = {
    ready: function(key){ return this.shapePoly(key) != null; },
    artCanvas: function(){ return null; }, svg: function(){ return null; },
    shapePoly: function(key){
      var k=String(key||'').replace(/^mob/,'');
      var s=(typeof MOB_SHAPES!=='undefined')?MOB_SHAPES[k]:null;
      if(!s||!s.pts||s.pts.length<3) return null;
      var out=[],rr=0;
      for(var i=0;i<s.pts.length;i++){
        var x=s.pts[i][0]-0.5,y=s.pts[i][1]-0.5;
        var d=Math.sqrt(x*x+y*y); if(d>rr)rr=d;
        out.push([x,y]);
      }
      return rr>0?{pts:out,r:rr}:null;
    },
    contour: function(key){ return this.shapePoly(key); },
  };
`, ctx);

const g = (n) => vm.runInContext(n, ctx);
const LS = g('LocalServer');
const MobCls = g('Mob');
const MT = g('MOB_TYPES');
const _pairHit = g('_pairHit');
const SKIN = g('MOB_CONTACT_SKIN');

let pass = 0, fail = 0;
const ok = (c, n, x) => { if (c) { pass++; console.log('  ✓ ' + n); } else { fail++; console.log('  ✗ ' + n + (x ? ' -> ' + x : '')); } };

// 找"刚好接触"的中心距：从远到近扫，第一次 _pairHit 为真的距离
function contactDist(a, b) {
  for (let d = 200; d > 0; d -= 0.05) {
    b.x = d; b.y = 0;
    if (_pairHit(a, b)) return d;
  }
  return null;
}

const srv = new LS();
const flatMap = {
  move(x, y, dx, dy) { return { x: x + dx, y: y + dy, normals: [] }; },
  clampTo(x, y) { return [x, y]; },
  mobBlockedAt() { return false; },
  lineBlocked() { return false; },
  circleContact() { return null; },
  tileAt() { return 0; },
};
srv.map = flatMap;
const fakeP = {
  x: 0, y: -3000, r: 16, dead: false, stealth: false, faction: 0,
  petals: [], armor: 0, bodyDmg: 0, burrowT: 1e9, hp: 100, maxHp: 100, hurt: () => true, xp: 0, level: 1,
};
srv.sessions.set('s1', { id: 's1', player: fakeP, viewR: 900 });
srv.player = fakeP;
srv._inited = true;

const summon = g('SysSystem')._spawnSummon.call(srv, { x: 0, y: 0, slotIndex: 0 },
  { type: { slug: 'ant_egg' }, rarity: 'common' }, { slug: 'soldier_ant', scale: 0.25 }, fakeP);
const enemy = new MobCls(MT.find((t) => t && t.slug === 'ladybug'), 0, 0, 1, 'common');
enemy._ensureShape();
srv._addEnt(enemy);
srv._rebuildPartition();

console.log('召唤物 r=%s dmg=%s armor=%s', summon.r.toFixed(2), summon.dmg, summon.armor);
console.log('敌人   r=%s dmg=%s armor=%s', enemy.r.toFixed(2), enemy.dmg, enemy.armor);
console.log('接触皮肤 MOB_CONTACT_SKIN =', SKIN);

// ---- ① 刚好贴着：双方都要掉血 ----
console.log('\n[① 刚好贴着]');
const cd = contactDist(summon, enemy);
ok(cd != null, '能找到接触距离', String(cd));
enemy.x = cd; enemy.y = 0;

const eHp0 = enemy.hp, sHp0 = summon.hp;
for (let i = 0; i < 5; i++) {
  // 每 tick 前摆回"刚好贴着"：等价于召唤物每 tick 都主动撞上去
  enemy.x = cd; enemy.y = 0;
  summon.x = 0; summon.y = 0;
  srv._awake = [summon, enemy];
  srv._summonList = null;
  srv._combatAcc = 0;
  srv._combatTick();
}
console.log('  敌人 hp %s -> %s ; 召唤物 hp %s -> %s', eHp0, enemy.hp, sHp0, summon.hp);
ok(enemy.hp < eHp0, '贴着就掉血（敌人）', eHp0 + ' -> ' + enemy.hp);
ok(summon.hp < sHp0, '贴着就掉血（召唤物，双向结算）', sHp0 + ' -> ' + summon.hp);

// ---- ② 推挤之后仍然判得到（真实顺序）----
console.log('\n[② push 之后仍判得到]');
// ① 里召唤物被打死了：这里必须把双方的"活着"状态一起复位，
// 否则 combat 的 `if (s.dead) continue` 直接跳过，测的就不是碰撞了。
for (const e of [summon, enemy]) {
  e.hp = e.maxHp; e.dead = false; e.exiting = false; e.deadT = 0;
  if (typeof g('EntityFX') !== 'undefined' && g('EntityFX').spawn) { try { g('EntityFX').spawn(e, 'mob'); } catch (err) {} }
}
const eHp1 = enemy.hp;
for (let i = 0; i < 5; i++) {
  enemy.x = cd - 3; enemy.y = 0;      // 故意重叠 3px（AI 撞上去的样子）
  summon.x = 0; summon.y = 0;
  srv._awake = [summon, enemy];
  srv._summonList = null;
  srv.sysPush(0.04);                  // 真实顺序：先推挤
  srv._combatAcc = 0;
  srv._combatTick();                  // 再结算
}
ok(enemy.hp < eHp1, 'push 把重叠推平后仍结算伤害', eHp1 + ' -> ' + enemy.hp);

// ---- ③ 隔开：不掉血 ----
console.log('\n[③ 隔开]');
enemy.hp = enemy.maxHp;
const eHp2 = enemy.hp;
enemy.x = cd + 30; enemy.y = 0;
for (let i = 0; i < 5; i++) {
  srv._awake = [summon, enemy];
  srv._summonList = null;
  srv._combatAcc = 0;
  srv._combatTick();
}
ok(enemy.hp === eHp2, '隔开不误伤', eHp2 + ' -> ' + enemy.hp);

// ---- ④ 皮肤不应变成"远程打击"：超过皮肤距离就打不到 ----
console.log('\n[④ 皮肤不越界]');
enemy.hp = enemy.maxHp;
const eHp3 = enemy.hp;
enemy.x = cd + SKIN + 2; enemy.y = 0;
for (let i = 0; i < 5; i++) {
  srv._awake = [summon, enemy];
  srv._summonList = null;
  srv._combatAcc = 0;
  srv._combatTick();
}
ok(enemy.hp === eHp3, '超出皮肤距离（' + (SKIN + 2) + 'px）不再命中', eHp2 + ' -> ' + enemy.hp);

console.log('\n结果: ' + pass + ' 通过, ' + fail + ' 失败');
process.exit(fail ? 1 : 0);
