// net/ocean.js — ocean 生物周期行为（LocalServer 的 mixin）
//
// 由 MOB_TRAITS[slug].onTick 声明（jellyfishTick / leechTick / shellTick /
// starfishTick / hermitTick），以及 onDeath=bubbleBurst / onHurt=bubbleSplit。
// 挂到 LocalServer.prototype 上，方法体里的 this 仍然是服务器实例。

const OceanSystem = {
_oceanMobTick(dt) {
  const src = (this._awake && this._awake.length) ? this._awake : this.ents;
  for (const m of src) {
    if (!m || m.dead || !m.type || !m.type.onTick) continue;
    const fn = this[m.type.onTick] || this['_' + m.type.onTick];
    if (typeof fn === 'function') fn.call(this, m, dt);
  }
},

_nearestPlayerTo(x, y, maxR) {
  let best = null, bestD2 = maxR * maxR;
  for (const s of this.sessions.values()) {
    const p = s.player;
    if (!p || p.dead || s.detachedAt) continue;
    const dx = p.x - x, dy = p.y - y;
    const d2 = dx * dx + dy * dy;
    if (d2 < bestD2) { bestD2 = d2; best = s; }
  }
  return best;
},

// Jellyfish：周期性对附近玩家放电（lightning 类型、无视护甲、必中；可链到附近其他玩家）；
// Super+ 额外周期性冲击波禁用附近玩家花瓣槽（无伤害）。
_jellyfishTick(m, dt) {
  const st = (m.type.rarityStats && m.type.rarityStats[m.rarity]) || {};
  if (m.jlCd == null) m.jlCd = 2.0;
  m.jlCd -= dt;
  if (m.jlCd <= 0) {
    const s = this._nearestPlayerTo(m.x, m.y, 650);
    if (s && (st.lightning || 0) > 0) {
      m.jlCd = 2.5;
      const targets = [s];
      const extra = Math.max(0, Math.round(st.bounces || 0));
      if (extra > 0) {
        for (const s2 of this.sessions.values()) {
          if (s2 === s || targets.length > extra) continue;
          const p2 = s2.player;
          if (!p2 || p2.dead || s2.detachedAt) continue;
          const dx = p2.x - s.player.x, dy = p2.y - s.player.y;
          if (dx * dx + dy * dy <= 600 * 600) targets.push(s2);
        }
      }
      for (const ts of targets) {
        const p = ts.player;
        if (!p || p.dead) continue;
        let dmg = this._dmg(st.lightning, effectiveArmor(p), 'lightning', 'normal');
        dmg = this._psionicApply(p, dmg, m);
        if (dmg > 0 && p.hurt(dmg, m, 'lightning')) {
          p.vx = 0; p.vy = 0;
          this._event(ts, { kind: 'hurt', ux: 0, uy: 0, total: 0, shake: true });
          if (this._events) this._events.push({ kind: 'bolt', x1: m.x, y1: m.y, x2: p.x, y2: p.y });
        }
      }
    } else {
      m.jlCd = 0.5;
    }
  }
  const ri = RARITY_ORDER.indexOf(m.rarity);
  if (ri >= RARITY_ORDER.indexOf('super')) {
    m.swCd = (m.swCd == null ? 4.0 : m.swCd) - dt;
    if (m.swCd <= 0) {
      const s = this._nearestPlayerTo(m.x, m.y, 550);
      if (s) {
        m.swCd = 6.0;
        this._disablePlayerSlot(s, 4.0);
        this._disablePlayerSlot(s, 4.0);
      } else m.swCd = 1.0;
    }
  }
},

// Leech：贴近玩家后每秒吸血（lifesteal 伤害并回复自身）；首次附着体伤由接触结算自动处理。
_leechTick(m, dt) {
  const st = (m.type.rarityStats && m.type.rarityStats[m.rarity]) || {};
  if (m.leechCd == null) m.leechCd = 1.0;
  m.leechCd -= dt;
  const s = this._nearestPlayerTo(m.x, m.y, 200);
  if (!s) { m.leechOn = false; return; }
  const p = s.player;
  const d = Math.hypot(p.x - m.x, p.y - m.y);
  // 附着：接触即附着（停住并跟随）；离开太远脱离
  const touchR = p.r + (m.r || 10) + 10;
  if (!m.leechOn) {
    if (d <= touchR) { m.leechOn = true; m.leechCd = 1.0; }   // 首次附着体伤由接触结算自动处理；1s 后开始吸血
    else return;
  } else if (d > touchR + 50) {
    m.leechOn = false; return;
  }
  if (m.leechOn && m.leechCd <= 0) {
    m.leechCd = 1.0;
    const base = st.lifesteal || 0;
    if (base > 0) {
      let dmg = this._dmg(base, effectiveArmor(p), 'pierce', 'normal');
      dmg = this._psionicApply(p, dmg, m);
      if (dmg > 0 && p.hurt(dmg, m)) m.hp = Math.min(m.maxHp, m.hp + dmg);
    }
  }
},

// Shell：护盾（= 初始血量）无伤 3s 后按每秒 20% maxHp 再生
_shellTick(m, dt) {
  if (!m.type.mobShield) return;
  const last = (m.shieldHitT == null) ? -999 : m.shieldHitT;
  if (m.shield < m.maxHp && ((this.t || 0) - last) > 3) {
    m.shield = Math.min(m.maxHp, m.shield + m.maxHp * 0.2 * dt);
  }
  // ---- 珍珠：普通 Shell 在地面铺珍珠；Super+ 朝目标射出并吸回 ----
  // 放置流程：头部（打开的扇形）先转向吐出方向，再从【身体中心】把珍珠吐出去
  //（客户端珍珠图层在生物之下，所以看起来是从壳里滑出来）。
  const st = (m.type.rarityStats && m.type.rarityStats[m.rarity]) || {};
  if (!(st.pearlHealth > 0) || !(st.pearlDamage > 0)) return;
  const ri = RARITY_ORDER.indexOf(m.rarity);
  const isSuper = ri >= RARITY_ORDER.indexOf('super');
  if (m.pearlWind) {
    const w = m.pearlWind;
    const cur = m.facing || 0;
    const diff = wrapAngle(w.dir - cur);
    const maxTurn = 14 * dt;
    m.facing = wrapAngle(cur + Math.max(-maxTurn, Math.min(maxTurn, diff)));
    w.t -= dt;
    if (w.t <= 0 && Math.abs(wrapAngle(w.dir - m.facing)) < 0.06) {
      const sp = 0.9 * PLAYER_BASE_SPEED;
      const pr = this._spawnShellPearl(m, Math.cos(w.dir) * sp, Math.sin(w.dir) * sp);
      // 普通珍珠：吐出后滑行一小段就停住（Super+ 的射向玩家并 1.2s 后吸回）
      if (!isSuper) pr.pearlStopT = 0.34;
      m.pearlWind = null;
      m.pearlCd = isSuper ? 3.0 : 4.0;
    }
  } else {
    m.pearlCd = (m.pearlCd == null ? 2.0 : m.pearlCd) - dt;
    if (m.pearlCd <= 0) {
      if (isSuper) {
        const s = this._nearestPlayerTo(m.x, m.y, 900);
        if (s) {
          const p = s.player;
          const dx = p.x - m.x, dy = p.y - m.y;
          m.pearlWind = { dir: Math.atan2(dy, dx), t: 0.35 };
        } else m.pearlCd = 1.0;
      } else {
        // 随机方向，避开墙体（落点不能是实心格）
        let dir = rand(0, TAU);
        for (let i = 0; i < 8; i++) {
          const tx = m.x + Math.cos(dir) * 70, ty = m.y + Math.sin(dir) * 70;
          if (!this.map || !this.map.solidAtPoint || !this.map.solidAtPoint(tx, ty)) break;
          dir = rand(0, TAU);
        }
        m.pearlWind = { dir, t: 0.35 };
      }
    }
  }
  // 已射出的珍珠：Super+ 射出 1.2s 后吸回；普通珍珠滑行一小段后停住，15s 后消失
  if (m.pearls && m.pearls.length) {
    for (let i = m.pearls.length - 1; i >= 0; i--) {
      const pr = m.pearls[i];
      if (!pr || pr.dead || pr.exiting) { m.pearls.splice(i, 1); continue; }
      if (pr.pearlStopT != null) {
        pr.pearlStopT -= dt;
        if (pr.pearlStopT <= 0) { pr.vx = 0; pr.vy = 0; pr.pearlStopT = null; }
      }
      if (isSuper && ((this.t || 0) - (pr.pearlT || 0)) > 1.2) {
        const dx = m.x - pr.x, dy = m.y - pr.y;
        const d = Math.hypot(dx, dy) || 1;
        if (d < (m.r || 20) + 18) {
          pr.dead = true; EntityFX.despawn(pr); m.pearls.splice(i, 1); continue;
        }
        const sp = 1.3 * PLAYER_BASE_SPEED;
        pr.vx = dx / d * sp; pr.vy = dy / d * sp;
      }
    }
  }
},

// 生成一颗 Shell 珍珠（走 hornetProjectiles 投射物通道：快照/碰撞/绘制全部复用）
_spawnShellPearl(m, vx, vy) {
  const st = (m.type.rarityStats && m.type.rarityStats[m.rarity]) || {};
  const seq = (this._pearlSeq = (this._pearlSeq || 0) + 1);
  const pr = {
    id: (m.netId || 0) + ':pearl:' + seq,
    parentId: m.netId, kind: 'pearl', art: 'pearl', owner: m,
    x: m.x, y: m.y, facing: 0, vx: vx || 0, vy: vy || 0,
    hp: st.pearlHealth || 1, maxHp: st.pearlHealth || 1,
    dmg: st.pearlDamage || 0, armor: 0,
    radius: Math.max(6, (m.drawSize || 24) * 0.16),
    drawSize: Math.max(12, (m.drawSize || 24) * 0.5),
    life: 15, flight: true, dead: false,
    dmgType: (st.types && st.types.pearlDamage) || 'blunt',
    hpType: (st.types && st.types.pearlHealth) || 'armored',
    pearlT: this.t || 0,
    pearlStopT: null
  };
  // 从【身体中心】吐出（不再直接生成在落点/壳边缘）：由 _shellTick 的转头动作驱动，
  // 客户端把珍珠画在生物之下，所以看起来是从扇贝身体里滑出来的。
  EntityFX.spawn(pr, 'projectile');
  this.hornetProjectiles.set(pr.id, pr);
  (m.pearls || (m.pearls = [])).push(pr);
  return pr;
},

// Starfish：血量低于 50% 进入防御（AI 逃跑）+ 每秒回复 1/3 maxHp；
// 减疗叠满（healMul <= 0.2）则不回血也不逃跑；Super+ 减疗效果减弱。
_starfishTick(m, dt) {
  const ratio = m.maxHp > 0 ? m.hp / m.maxHp : 1;
  // ---- 腕的伸缩（服务端权威、随机选腕、一次只变一条）----
  // 每损失 17% 血量缩短一条腕（共 5 条 → 损失 85% 时全部缩短，最后 15% 血不再操作腕）；
  // 回血时按同样的档位随机把一条腕长回来。一次只改一条（0.12s 间隔），避免同时变化多条。
  if (m.starArmMask == null) m.starArmMask = 0;
  m.starArmCd = (m.starArmCd == null ? 0 : m.starArmCd) - dt;
  if (m.starArmCd <= 0) {
    const want = Math.min(5, Math.max(0, Math.floor((1 - ratio) / 0.17 + 1e-6)));
    let cnt = 0;
    for (let i = 0; i < 5; i++) if (m.starArmMask & (1 << i)) cnt++;
    if (cnt !== want) {
      const shorten = cnt < want;
      const cand = [];
      for (let i = 0; i < 5; i++) {
        const bit = (m.starArmMask >> i) & 1;
        if (shorten ? !bit : bit) cand.push(i);
      }
      if (cand.length) {
        const pick = cand[(Math.random() * cand.length) | 0];
        m.starArmMask = shorten ? (m.starArmMask | (1 << pick)) : (m.starArmMask & ~(1 << pick));
        m.starArmCd = 0.12;
      }
    }
  }
  if (ratio < 0.5 && !m.defensive) m.defensive = true;
  if (!m.defensive) return;
  let hm = (typeof StatusFX !== 'undefined' && StatusFX.healMul) ? StatusFX.healMul(m) : 1;
  const ri = RARITY_ORDER.indexOf(m.rarity);
  if (ri >= RARITY_ORDER.indexOf('super')) hm = Math.min(1, hm + 0.5);
  if (hm > 0.2) {
    m.hp = Math.min(m.maxHp, m.hp + (m.maxHp / 3) * hm * dt);
    if (m.hp >= m.maxHp) m.defensive = false;
  } else {
    m.defensive = false;
  }
},

// Hermit Crab：血量首次低于 50% 时缩壳获得护盾（+50% maxHp）
_hermitTick(m, dt) {
  if (!m.guarded && m.hp < m.maxHp * 0.5) {
    m.guarded = true;
    m.shield = Math.min(m.maxHp, (m.shield || 0) + m.maxHp * 0.5);
  }
},

// Bubble 生物死亡：把附近实体从死亡点径向推开
bubbleBurst(m) {
  const R = 500, R2 = R * R;
  if (this._events) this._events.push({ kind: 'burst', x: m.x, y: m.y, r: R });
  const push = (e, total) => {
    if (!e || e.dead) return;
    const dx = e.x - m.x, dy = e.y - m.y;
    const d2 = dx * dx + dy * dy;
    if (d2 > R2 || d2 < 1) return;
    const d = Math.sqrt(d2);
    applyKnockback(e, dx / d, dy / d, total);
  };
  for (const s of this.sessions.values()) {
    const p = s.player;
    if (!p || p.dead || s.detachedAt) continue;
    push(p, 240);
  }
  for (const o of this.ents) {
    if (o === m || !o.type) continue;
    push(o, 80);
  }
},

// Bubble 生物（Super+）：受伤时快速分裂出 Mythic / Ultra Bubble
bubbleSplit(m) {
  const ri = RARITY_ORDER.indexOf(m.rarity);
  if (ri < RARITY_ORDER.indexOf('super')) return;
  const t = this.t || 0;
  if (m.splitT && (t - m.splitT) < 1.2) return;
  m.splitT = t;
  const type = m.type;
  for (const rar of ['mythic', 'ultra']) {
    const a = rand(0, TAU), rr = (m.r || 20) * 1.2;
    const b = new Mob(type, m.x + Math.cos(a) * rr, m.y + Math.sin(a) * rr, m.level || 1, rar);
    b.netId = this.nextEntityId();
    b._ensureShape();
    this._addEnt(b);
  }
}
};

if (typeof LocalServer !== 'undefined') Object.assign(LocalServer.prototype, OceanSystem);
