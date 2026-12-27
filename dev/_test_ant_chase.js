// 蚁族抖动频率的依据：mob.chasing 必须在"追"时为 true、"游荡"时为 false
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
const MobCls = g('Mob');
const MT = g('MOB_TYPES');
const flatMap = {
  move(x, y, dx, dy) { return { x: x + dx, y: y + dy, normals: [] }; },
  clampTo(x, y) { return [x, y]; },
  mobBlockedAt() { return false; },
  lineBlocked() { return false; },
  circleContact() { return null; },
  tileAt() { return 0; },
};

let pass = 0, fail = 0;
const ok = (c, n, x) => { if (c) { pass++; console.log('  ✓ ' + n); } else { fail++; console.log('  ✗ ' + n + (x ? ' -> ' + x : '')); } };

const slug = process.argv[2] || 'worker_ant';
const type = MT.find((t) => t && t.slug === slug);
if (!type) { console.log('找不到物种', slug); process.exit(1); }
const ant = new MobCls(type, 0, 0, 1, 'common');
ant._ensureShape();
console.log('%s wanderSpeed=%s chaseSpeed=%s sightR=%s', slug,
  ant.wanderSpeed.toFixed(1), ant.chaseSpeed.toFixed(1), ant.sightR);

const player = { x: 0, y: 0, r: 16, dead: false, stealth: false, faction: 0, petals: [] };

function step(n, px, py) {
  player.x = px; player.y = py;
  for (let i = 0; i < n; i++) ant.update(1 / 25, player, flatMap, []);
  return ant.chasing;
}

// 玩家贴脸：应当追击
// 中立蚁（worker）没挨打是不会追的 —— 这是设计如此，所以先给它一条仇恨记录，
// 让"是否追击"这个标记真的处于追击状态（hostile 的兵蚁不需要这一步）。
ant.x = 0; ant.y = 0;
ant._addThreat(player, 1);
let c1 = step(40, 0, 120);
ok(c1 === true, '玩家在附近（有仇恨）-> chasing = true', String(c1));

// 玩家远在天边：应当只是游荡
ant.x = 0; ant.y = 0;
ant.threat = []; ant.aggro = false;
let c2 = step(60, 0, 100000);
ok(c2 === false, '玩家很远 -> chasing = false（游荡频率）', String(c2));

// 连续切换时 chasing 能来回变
ant.x = 0; ant.y = 0; ant.threat = [];
ant._addThreat(player, 1);
let c3 = step(40, 0, 120);
let c4 = step(60, 0, 100000);
ok(c3 === true && c4 === false, '追击/游荡可来回切换', c3 + ' -> ' + c4);

console.log('\n结果: ' + pass + ' 通过, ' + fail + ' 失败');
process.exit(fail ? 1 : 0);
