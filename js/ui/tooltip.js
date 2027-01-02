// ui/tooltip.js — 悬浮框：卡牌详情 canvas 与简易按钮提示
'use strict';

Object.assign(UI, {
  // ---------------- 简易文字悬浮框（按钮提示） ----------------
  // 样式与卡牌悬浮框一致：同底色透明度、同渐变高光；单行、宽度自适应
  _bindSimpleTip(el, textFn) {
    el.addEventListener('mouseenter', () => this._showSimpleTip(textFn(), el));
    el.addEventListener('mouseleave', () => this._hideTip());
  },
  _showSimpleTip(str, el) {
    const now = performance.now();
    this._tipSlide = !!(this._tipOn || (now - (this._tipHideAt || 0) < 120));
    if (this._tipSlide) this._tipAlpha = 1;
    this._tip = { simple: str, anchor: el };
    this._tipOn = true;
  },
  // 字号与背包窗口小标题(.win-subtitle)一致
  _subtitleFontSize() {
    if (this._subFS) return this._subFS;
    const el = document.querySelector('.win-subtitle');
    this._subFS = el ? (parseFloat(getComputedStyle(el).fontSize) || 10.8) : 10.8;
    return this._subFS;
  },
  _simpleTipLayout(ctx, t) {
    const FS = this._subtitleFontSize();
    const str = String(t.simple || '');
    ctx.font = `900 ${FS}px ${CardRenderer.FONT}`;
    const tw = ctx.measureText(str).width;
    const PADX = 11, PADY = 6, RAD = 7;
    return { W: Math.ceil(tw) + PADX * 2, H: Math.ceil(FS * 1.15) + PADY * 2, FS, PADX, RAD, tw };
  },

      // 参考空间排版：宽度由内容自适应（介绍优先单行不换行），数值统一排在左下角
      _tipLayout(ctx, t) {
        // 尺寸统一按官方悬浮窗的观感放大过一轮（原来整体小一圈、行距也紧）：
        // 字号 +2~4、行距 19->22、数值行间距 21->25。改这些数不会影响内容量。
        const PADX = 18, RH = 16, LH = 22, BLANK = LH, MIN_W = 200, MAX_W = 680;
        const ICON = 17;                                   // 冷却后的"旋转"静态图标边长
        // 名称上方留一点、最后一行数据下方也留一点
        const titleY = 40, reloadY = 39, rarityY = 66;
        const FS_TITLE = 30, FS_RELOAD = 24, FS_RAR = 19, FS_DESC = 17, FS_STAT = 17;
        const W_ALL = 700;                      // 全局加粗 Ubuntu
        const F = CardRenderer.FONT;
        const measure = (size, str) => { ctx.font = `${W_ALL} ${size}px ${F}`; return ctx.measureText(str).width; };
        const desc = String(t.desc || '');
        // 冷却展示：优先用 reloadText（如 "3.5s + 1.5s"）；否则按秒数生成。
        // 生物悬浮框没有冷却，右上角改为"菱形 + XP Reward"，所以这里为空。
        const reload = t.mob ? '' : (t.reloadText || fmtReloadSec(t.reload));
        // 生物右上角：菱形 + "数值 XP"（XP 是两种语言下的通用单位，不额外翻译）
        const xpTxt = t.mob ? (fmtNum(t.xp) + ' XP') : '';
        const titleW = measure(FS_TITLE, t.name);
        const rarW = measure(FS_RAR, t.rarityName);
        const reloadW = reload ? measure(FS_RELOAD, reload) : 0;
        // 数值行：{ label, value, labelColor?, valueColor? }
        // 规则：这张卡**没有的数值整行不画**（Damage 为 0 就是没有伤害，如 Honey）。
        const STAT_GAP = 8;                                     // 标签与数值的间距（参考空间）
        const rows = [];
        if (t.mob) {
          // 生物悬浮框 = 和卡牌同一套口径：【有的属性才显示，没有就不显示】。
          // 不再死板地固定画 Health / Damage（血量 0 的生物就不该有 Health 行），
          // 也不再漏掉中毒（蜘蛛有 Poison 却不显示）。
          // 标签颜色一律按【属性】取（见 data.js 的 STAT_LABEL_COLORS），与行序无关。
          if (t.hp > 0) rows.push({ label: statLabel('Mob/Attribute/Health', 'Health:'), value: t.hp, labelColor: STAT_LABEL_COLORS.health, type: (t.types && t.types.hp) || null, bodyType: true });
          if (t.dmg > 0) rows.push({ label: statLabel('Mob/Attribute/Damage', 'Damage:'), value: t.dmg, labelColor: STAT_LABEL_COLORS.damage, type: (t.types && t.types.dmg) || null });
          if (t.armor > 0) rows.push({ label: statLabel('Mob/Attribute/Armor', 'Armor:'), value: t.armor, labelColor: STAT_LABEL_COLORS.armor });
          if (t.evasion > 0) {
            const es = statParts('Mob/Attribute/Evasion', 'Evasion: {0:perc}%', [Math.round(t.evasion * 100)]);
            rows.push({ label: es.label, value: es.value, labelColor: STAT_LABEL_COLORS.bonus });
          }
          if (t.missileHp > 0) rows.push({ label: statLabel('UI/Mob/MissileHealth', 'Missile Health:'), value: t.missileHp, labelColor: STAT_LABEL_COLORS.health, type: (t.types && t.types.missileHp) || null, bodyType: true });
          if (t.missileDmg > 0) rows.push({ label: statLabel('UI/Mob/MissileDamage', 'Missile Damage:'), value: t.missileDmg, labelColor: STAT_LABEL_COLORS.damage, type: (t.types && t.types.missileDmg) || null });
          // ---- Jungle 生物属性行（官方模板拆分）----
          if (t.mantisPeaHp > 0) rows.push({ label: statLabel('Mob/Attribute/MantisPeaHealth', 'Pea Health:'), value: t.mantisPeaHp, labelColor: STAT_LABEL_COLORS.health, type: (t.types && t.types.mantisPeaHealth) || null, bodyType: true });
          if (t.mantisPeaDmg > 0) rows.push({ label: statLabel('Mob/Attribute/MantisPeaDamage', 'Pea Damage:'), value: t.mantisPeaDmg, labelColor: STAT_LABEL_COLORS.damage, type: (t.types && t.types.mantisPeaDamage) || null });
          if (t.armorDebuff) {
            const ad = statParts('Mob/Attribute/ArmorDebuff', 'Armor Debuff: {0:tooltip}', [fmtNum(t.armorDebuff)]);
            rows.push({ label: ad.label, value: ad.value, labelColor: STAT_LABEL_COLORS.armor });
          }
          if (t.duration > 0) {
            const du = statParts('Mob/Attribute/Duration', 'Duration: {0:tooltipTime}', [fmtNum(t.duration)]);
            rows.push({ label: du.label, value: du.value, labelColor: STAT_LABEL_COLORS.duration });
          }
          if (t.lightning > 0) {
            const ls = statParts('Mob/Attribute/Lightning', 'Lightning: {0:tooltip}', [fmtNum(t.lightning)]);
            rows.push({ label: ls.label, value: ls.value, labelColor: '#36ffe7' });
          }
          if (t.bounces > 0) {
            const bs = statParts('Mob/Attribute/Bounces', 'Bounces: {0:tooltip}', [fmtNum(t.bounces)]);
            rows.push({ label: bs.label, value: bs.value, labelColor: STAT_LABEL_COLORS.bonus });
          }
          // 中毒（Poison）：官方模板是 "Poison: {0:tooltip} ({1:tooltip}/s)" ——
          // 标签与数值一起拆出来，单位（/s 还是 /秒）跟着语言走。
          if (t.poison > 0) {
            const ps = statParts('Mob/Attribute/Poison', 'Poison: {0:tooltip} ({1:tooltip}/s)',
              [fmtNum(t.poison), fmtNum(t.poisonRate || 0)]);
            rows.push({ label: ps.label, value: ps.value, labelColor: MOB_POISON_COLOR });
          }
        } else {
          // 【花瓣的行序 = 官方卡面】：先伤害、再耐久（幸运草官方截图：伤害 / 耐久 / 幸运值）。
          // 成长型（Tomato，DamageRange）：显示 "下限~上限"；叠加型（Triangle，DamagePlusPerPetal）：
          // 显示 "基础 (+每副本加成)"；其余普通花瓣显示固定 Damage。
          if (t.damagePlusPerPetal > 0) {
            rows.push({
              label: statLabel('Petal/Attribute/Damage', 'Damage:'),
              value: fmtNum(t.damagePlusPerPetal) + ' (+' + fmtNum(t.damagePerTriangle || 0) + ')',
              labelColor: STAT_LABEL_COLORS.damage, type: (t.types && t.types.dmg) || null
            });
          } else if (t.damageRange > 0) {
            rows.push({
              label: statLabel('Petal/Attribute/DamageRange', 'Damage:'),
              value: fmtNum(t.damageRange) + '~' + fmtNum(t.damageRangeMax || 0),
              labelColor: STAT_LABEL_COLORS.damage, type: (t.types && t.types.dmg) || null
            });
          } else if (t.dmg > 0) {
            rows.push({ label: statLabel('Petal/Attribute/Damage', 'Damage:'), value: t.dmg, labelColor: STAT_LABEL_COLORS.damage, type: (t.types && t.types.dmg) || null });
          }
          if (t.maxDamage > 0) {
            rows.push({ label: statLabel('UI/Petal/MaxDamageLabel', 'Max Damage:'), value: t.maxDamage, labelColor: STAT_LABEL_COLORS.damage });
          }
          if (t.hp > 0) rows.push({ label: statLabel('Petal/Attribute/Health', 'Health:'), value: t.hp, labelColor: STAT_LABEL_COLORS.health, type: (t.types && t.types.hp) || null, bodyType: true });
          // 花瓣护甲（Bone）：每次受击护甲减半
          if (t.armor > 0) rows.push({ label: statLabel('Petal/Attribute/Armor', 'Armor:'), value: t.armor, labelColor: STAT_LABEL_COLORS.armor });
          // 导弹类（Broccoli）：数量 / 导弹耐久 / 导弹伤害
          if (t.missiles > 0) {
            const ms = statParts('Petal/Attribute/Missiles', 'Missiles: {0:tooltip}', [fmtNum(t.missiles)]);
            rows.push({ label: ms.label, value: ms.value, labelColor: STAT_LABEL_COLORS.bonus });
          }
          if (t.missileHp > 0) rows.push({ label: statLabel('Petal/Attribute/MissileHealth', 'Missile Health:'), value: t.missileHp, labelColor: STAT_LABEL_COLORS.health });
          if (t.missileDmg > 0) rows.push({ label: statLabel('Petal/Attribute/MissileDamage', 'Missile Damage:'), value: t.missileDmg, labelColor: STAT_LABEL_COLORS.damage, type: (t.types && (t.types.missileDmg || t.types.dmg)) || null });
          // Flower Health（Soil）：装备时给花朵加的生命上限；标签色【与 Health 完全相同】
          if (t.flowerHp > 0) {
            rows.push({
              label: statLabel('UI/Petal/FlowerHealthLabel', 'Flower Health:'),
              value: t.flowerHp,
              labelColor: STAT_LABEL_COLORS.health
            });
          }
          if (t.heal > 0) rows.push({ label: statLabel('Petal/Attribute/Heal', 'Heal:'), value: t.heal + (t.healPerSec ? '/s' : ''), labelColor: STAT_LABEL_COLORS.heal });
          // 过量治疗转化（Amulet）与花朵生命上限加成（Relic）
          if (t.overhealConversion > 0) {
            const os = statParts('Petal/Attribute/OverhealConversion', 'Overheal Conversion: +{0:perc}%', [Math.round(t.overhealConversion * 100)]);
            rows.push({ label: os.label, value: os.value, labelColor: STAT_LABEL_COLORS.heal });
          }
          if (t.flowerHealthPerc > 0) {
            const fs = statParts('Petal/Attribute/FlowerHealthPerc', 'Flower Health: +{0:perc}%', [Math.round(t.flowerHealthPerc * 100)]);
            rows.push({ label: fs.label, value: fs.value, labelColor: STAT_LABEL_COLORS.health });
          }
          // Healing Bonus（Basil）：回血增幅百分比；标签色【与 Heal 属性完全相同】
          if (t.healBonus > 0) {
            rows.push({
              label: statLabel('UI/Petal/HealingBonusLabel', 'Healing Bonus:'),
              value: '+' + Math.round(t.healBonus * 100) + '%',
              labelColor: STAT_LABEL_COLORS.heal
            });
          }
          if (t.maxMobRarityName) {
            rows.push({
              // 官方 Petal/Attribute/MaxMobRarity 是"带参数"的模板
              // （{#Rarities/{0}/NameColored}），当纯文本标签用会漏出碎片，
              // 所以用本项目自己的纯文本键。
              label: statLabel('UI/Petal/MaxMobRarityLabel', 'Max Mob Rarity:'),
              value: t.maxMobRarityName,
              labelColor: STAT_LABEL_COLORS.bonus,
              valueColor: t.maxMobRarityColor || '#ffffff'      // 稀有度名用它自己的颜色
            });
          }
          // 装备加成（标签色与 Max Mob Rarity 同一支 #d2eb34）：
          //   Rotation Speed = Faster 给主角叠加的最大转速
          //   Attack Range   = Third Eye 在 reach 模式下额外伸出的距离
          const bonusColor = STAT_LABEL_COLORS.bonus;
          // Extra Radius（Soil）：装备时主人物的半径加成；标签色与 Max Mob Rarity 同一支
          if (t.extraRadius > 0) {
            rows.push({
              label: statLabel('UI/Petal/ExtraRadiusLabel', 'Extra Radius:'),
              value: '+' + fmtNum(t.extraRadius),
              labelColor: bonusColor
            });
          }
          if (t.rotSpeed > 0) {
            rows.push({
              label: statLabel('UI/Petal/RotSpeedLabel', 'Rotation Speed:'),
              value: '+' + fmtNum(t.rotSpeed) + ' rad/s',
              labelColor: bonusColor
            });
          }
          if (t.attackRange > 0) {
            rows.push({
              label: statLabel('UI/Petal/AttackRangeLabel', 'Attack Range:'),
              value: '+' + fmtNum(t.attackRange),
              labelColor: bonusColor
            });
          }
          // 视野扩大（Antennae）：相机拉远，能看到的世界范围变大
          if (t.sight > 0) {
            rows.push({
              label: statLabel('UI/Petal/SightLabel', 'Vision:'),
              value: '+' + fmtNum(Math.round(t.sight * 1000) / 10) + '%',
              labelColor: bonusColor
            });
          }
          // 环境幸运值加成（Clover）：【标签】颜色与 Max Mob Rarity 同一支，数值白色
          if (t.luck > 0) {
            rows.push({
              label: statLabel('UI/Petal/LuckLabel', 'Luck:'),
              value: '+' + fmtNum(Math.round(t.luck * 10) / 10),
              labelColor: bonusColor
            });
          }
          // 伤害间隔（Glass）：与右上角的装填（reload）是两个不同的概念
          if (t.interval > 0) {
            rows.push({
              label: statLabel('UI/Petal/IntervalLabel', 'Interval:'),
              value: fmtNum(t.interval) + 's',
              labelColor: bonusColor
            });
          }
          // 内容物（Ant Egg）：与 Radius 同色（官方表里 Contents 与 Radius 一个颜色），
          // 数值形如 "4x Soldier Ant"，数量随这张卡的子实体数动态变化。
          if (t.contents) {
            rows.push({
              label: statLabel('UI/Petal/ContentsLabel', 'Contents:'),
              value: t.contents,
              labelColor: bonusColor
            });
          }
          // 场地型（Web）：半径用 Max Mob Rarity 同色，持续时间用 Rare 的稀有度色
          if (t.radius > 0) {
            rows.push({
              label: statLabel('UI/Petal/RadiusLabel', 'Radius:'),
              value: t.radius,
              labelColor: bonusColor
            });
          }
          if (t.duration > 0) {
            rows.push({
              label: statLabel('UI/Petal/DurationLabel', 'Duration:'),
              value: fmtNum(t.duration) + 's',
              labelColor: STAT_LABEL_COLORS.duration
            });
          }
          // ---- ocean 扩展属性行（官方模板拆分）----
          if (t.extraDamage > 0) {
            const es = statParts('Petal/Attribute/ExtraDamage', 'Extra Damage: {0:tooltip}', [fmtNum(t.extraDamage)]);
            rows.push({ label: es.label, value: es.value, labelColor: STAT_LABEL_COLORS.damage });
          }
          if (t.knockback > 0) {
            const ks = statParts('Petal/Attribute/Knockback', 'Knockback: {0:tooltip}', [fmtNum(t.knockback)]);
            rows.push({ label: ks.label, value: ks.value, labelColor: STAT_LABEL_COLORS.bonus });
          }
          if (t.lightning > 0) {
            const ls = statParts('Petal/Attribute/Lightning', 'Lightning: {0:tooltip}', [fmtNum(t.lightning)]);
            rows.push({ label: ls.label, value: ls.value, labelColor: '#36ffe7' });
          }
          if (t.bounces > 0) {
            const bs = statParts('Petal/Attribute/Bounces', 'Bounces: {0:tooltip}', [fmtNum(t.bounces)]);
            rows.push({ label: bs.label, value: bs.value, labelColor: STAT_LABEL_COLORS.bonus });
          }
          if (t.shield > 0) {
            const ss = statParts('Petal/Attribute/Shield', 'Shield: {0:tooltip}', [fmtNum(t.shield)]);
            rows.push({ label: ss.label, value: ss.value, labelColor: STAT_LABEL_COLORS.bonus });
          }
          if (t.period > 0) {
            const ps = statParts('Petal/Attribute/Period', 'Period: {0:tooltipTime}', [fmtNum(t.period)]);
            rows.push({ label: ps.label, value: ps.value, labelColor: STAT_LABEL_COLORS.bonus });
          }
          if (t.flowerHealthPercNeg > 0) {
            rows.push({
              label: statLabel('Petal/Attribute/FlowerHealthPerc', 'Flower Health:'),
              value: '-' + Math.round(t.flowerHealthPercNeg * 100) + '%',
              labelColor: STAT_LABEL_COLORS.health
            });
          }
          if (t.damageHealed > 0) {
            const ds = statParts('Petal/Attribute/DamageHealed', 'Damage Healed: {0:perc}%', [Math.round(t.damageHealed * 100)]);
            rows.push({ label: ds.label, value: ds.value, labelColor: STAT_LABEL_COLORS.heal });
          }
          if (t.pickUpRange > 0) {
            const ms = statParts('Petal/Attribute/PickUpRange', 'Pickup Range: +{0:tooltip}', [fmtNum(t.pickUpRange)]);
            rows.push({ label: ms.label, value: ms.value, labelColor: STAT_LABEL_COLORS.bonus });
          }
          if (t.damageReflection > 0) {
            const rs2 = statParts('Petal/Attribute/DamageReflection', 'Damage Reflection: {0:perc}%', [Math.round(t.damageReflection * 100)]);
            rows.push({ label: rs2.label, value: rs2.value, labelColor: STAT_LABEL_COLORS.bonus });
          }
          if (t.petalHealthBonus > 0) {
            const hs = statParts('Petal/Attribute/PetalHealthBonus', 'Petal Health: +{0:perc}%', [Math.round(t.petalHealthBonus * 100)]);
            rows.push({ label: hs.label, value: hs.value, labelColor: STAT_LABEL_COLORS.health });
          }
          if (t.reloadPercInc > 0) {
            const rs3 = statParts('Petal/Attribute/ReloadPercInc', 'Reload: +{0:perc}%', [Math.round(t.reloadPercInc * 100)]);
            rows.push({ label: rs3.label, value: rs3.value, labelColor: STAT_LABEL_COLORS.bonus });
          }
          // ---- Sewers 扩展属性行（官方模板拆分）----
          if (t.mobAggroRange > 0) {
            const ms2 = statParts('Petal/Attribute/MobAggroRange', 'Mob Aggro Range: -{0:perc}%', [Math.round(t.mobAggroRange * 100)]);
            rows.push({ label: ms2.label, value: ms2.value, labelColor: STAT_LABEL_COLORS.bonus });
          }
          if (t.flowerEvasion > 0) {
            const es = statParts('Petal/Attribute/FlowerEvasion', 'Flower Evasion: +{0:perc}%', [Math.round(t.flowerEvasion * 100)]);
            rows.push({ label: es.label, value: es.value, labelColor: STAT_LABEL_COLORS.bonus });
          }
          if (t.poisonResistance > 0) {
            const pr = statParts('Petal/Attribute/PoisonResistance', 'Poison Resistance: {0:tooltip}/s', [fmtNum(t.poisonResistance)]);
            rows.push({ label: pr.label, value: pr.value, labelColor: MOB_POISON_COLOR });
          }
          if (t.charges > 0) {
            const cs = statParts('Petal/Attribute/Charges', 'Charges: {0:tooltip}', [fmtNum(t.charges)]);
            rows.push({ label: cs.label, value: cs.value, labelColor: STAT_LABEL_COLORS.bonus });
          }
          if (t.flowerKnockback > 0) {
            const fk = statParts('Petal/Attribute/FlowerKnockback', 'Flower Knockback: +{0:tooltip}', [fmtNum(t.flowerKnockback)]);
            rows.push({ label: fk.label, value: fk.value, labelColor: STAT_LABEL_COLORS.bonus });
          }
          // ---- Jungle 扩展属性行（官方模板拆分）----
          if (t.armorDebuff) {
            const ad = statParts('Petal/Attribute/ArmorDebuff', 'Armor Debuff: {0:tooltip}', [fmtNum(t.armorDebuff)]);
            rows.push({ label: ad.label, value: ad.value, labelColor: STAT_LABEL_COLORS.armor });
          }
          if (t.flowerArmor > 0) {
            const fa = statParts('Petal/Attribute/FlowerArmor', 'Flower Armor: +{0:tooltip}', [fmtNum(t.flowerArmor)]);
            rows.push({ label: fa.label, value: fa.value, labelColor: STAT_LABEL_COLORS.armor });
          }
          if (t.limit > 0) {
            const lm = statParts('Petal/Attribute/Limit', 'Limit: {0:tooltip}', [fmtNum(t.limit)]);
            rows.push({ label: lm.label, value: lm.value, labelColor: STAT_LABEL_COLORS.bonus });
          }
          if (t.reloadPerc > 0) {
            const rp = statParts('Petal/Attribute/ReloadPerc', 'Reload: -{0:perc}%', [Math.round(t.reloadPerc * 100)]);
            rows.push({ label: rp.label, value: rp.value, labelColor: STAT_LABEL_COLORS.bonus });
          }
          if (t.poison > 0) {
            const ps = statParts('Petal/Attribute/Poison', 'Poison: {0:tooltip} ({1:tooltip}/s)', [fmtNum(t.poison), fmtNum(t.poisonRate || 0)]);
            rows.push({ label: ps.label, value: ps.value, labelColor: MOB_POISON_COLOR });
          }
          if (t.selfDamage > 0) {
            const sd = statParts('Petal/Attribute/SelfDamage', 'Self Damage: {0:tooltip}', [fmtNum(t.selfDamage)]);
            rows.push({ label: sd.label, value: sd.value, labelColor: STAT_LABEL_COLORS.damage });
          }
          // 损坏（Compass 低档）：整行红字提示
          if (t.broken) {
            rows.push({ label: statLabel('Petal/Attribute/Broken', 'Broken.'), value: '', labelColor: '#ff8a8a' });
          }
        }
        // 数值区宽度 = 最宽一行（标签 + 间距 + 数值）。绘制时数值【统一右对齐】到这一列的右缘，
        // 左边只放标签 —— 就是官方那种"标签一列、数值一列"的两列排版，不会每行参差不齐。
        let statW = 0;
        for (const r of rows) {
          const w = measure(FS_STAT, r.label) + STAT_GAP
            + measure(FS_STAT, (typeof r.value === 'number' ? fmtNum(r.value) : String(r.value)))
            + (r.type && r.type !== 'normal' ? measure(FS_STAT, this._typeSuffix(r.type, r.bodyType)) : 0);
          if (w > statW) statW = w;
        }
        // 介绍：先按官方的换行标记 <n/> 强制断行（Honey 等卡面的介绍里带这个），
        // 每段再按宽度折行；不拆分会把 "<n/>" 当普通文字显示出来。
        const limit = MAX_W - PADX * 2;
        const lines = [];
        if (desc) {
          const paras = String(desc).split(/<n\s*\/?>|\r?\n/gi);
          for (const raw of paras) {
            const seg = raw.trim();
            if (!seg) { if (lines.length) lines.push(''); continue; }   // 保留段落间空行
            if (measure(FS_DESC, seg) <= limit) { lines.push(seg); continue; }
            let cur = '';
            for (const word of seg.split(' ')) {
              const test = cur ? cur + ' ' + word : word;
              if (cur && measure(FS_DESC, test) > limit) { lines.push(cur); cur = word; }
              else cur = test;
            }
            if (cur) lines.push(cur);
          }
          while (lines.length && !lines[lines.length - 1]) lines.pop();   // 去掉尾部空行
        }
        // 宽度 = 最宽一行 + 左右留白；标题、冷却与旋转图标都不重叠
        let contentW = Math.max(titleW, rarW, statW);
        for (const l of lines) contentW = Math.max(contentW, measure(FS_DESC, l));
        let W = Math.max(MIN_W, PADX * 2 + contentW);
        // 不可堆叠花瓣（Third Eye）在右上角最右侧再加一个图标，其它图标整体左移给它让位
        const STACK_ICON = t.noStack ? (ICON + 8) : 0;
        if (reload) W = Math.max(W, PADX + titleW + 14 + reloadW + 8 + ICON + RH + STACK_ICON);
        // 饰品的"加号圆"占位也要留出右上角宽度（没有冷却文字，但有图标）
        else if (t.accessory) W = Math.max(W, PADX + titleW + 14 + 8 + ICON + RH + STACK_ICON);
        // 生物：右上角 = 菱形图标 + 右侧 XP 数值（两者都要塞进标题右侧）
        if (t.mob) W = Math.max(W, PADX + titleW + 14 + measure(FS_RELOAD, xpTxt) + 8 + ICON + RH);
        W = Math.min(MAX_W, W);
        // 介绍上下各空出一行；数值统一在左下角，自上而下：Health / Damage / (Heal)
        const descTop = rarityY + 24 + BLANK;
        const descBottom = descTop + Math.max(0, lines.length - 1) * LH;
        const statY = [];
        for (let i = 0; i < rows.length; i++) statY.push(descBottom + 24 + BLANK + i * 25);
        // ---- 掉落物区（仅生物悬浮框）----
        // 每种花瓣一行；行内并排该花瓣的各掉落稀有度卡面，卡面下方标概率。
        // CS = 背包卡（44.544px）的 0.8 倍再换算到参考空间：44.544×0.8÷0.6 ≈ 59.4
        const drops = (t.mob && t.drops) ? t.drops : [];
        const CS = 59.4, CGAP = 8, PCT_H = 23, DROP_GAP = 12;   // 参考空间尺寸（绘制时整体 × S）
        const lastStat = statY.length ? statY[statY.length - 1] : descBottom;
        // ---- 附注行（官方 Petal/Attribute/ExtraDropChance）----
        // 它不是"标签: 数值"行，而是一整句金色说明（传奇幸运草的 1% 额外掉落），
        // 位置和数值行同一栏、贴在最后一行下面。文本由调用方按 i18n 准备好放进 t.perkText。
        const perk = t.perkText || null;
        const perkY = perk ? lastStat + 38 : 0;
        const tailY = perk ? perkY : lastStat;
        const dropTop = lastStat + 36;
        const dropRowH = CS + PCT_H + DROP_GAP;
        if (drops.length) {
          let wMax = 0;
          for (const d of drops) {
            wMax = Math.max(wMax, d.items.length * CS + (d.items.length - 1) * CGAP);
          }
          W = Math.max(W, PADX * 2 + wMax);
        }
        // 高度：有掉落物 -> 末尾掉落行之后；否则数值行之后
        // 高度：有掉落物 -> 末尾掉落行之后；否则数值行（或附注行）之后
        const H = (drops.length ? dropTop + (drops.length - 1) * dropRowH + CS + PCT_H : tailY) + 20;
        // 特殊属性倍率小框（与主悬浮框平行）：只在当前悬浮框有非 normal 类型时生成
        const side = this._sideLayout(ctx, t);
        return { W, H, RH, PADX, LH, ICON, lines, titleY, reloadY, rarityY, descTop, rows, statY, W_ALL, STAT_GAP, statW,
          xpTxt, drops, dropTop, dropRowH, CS, CGAP, STACK_ICON, perk, perkY, side,
          FS_TITLE, FS_RELOAD, FS_RAR, FS_DESC, FS_STAT };
      },

    // 特殊属性倍率：按当前悬浮框里出现的非 normal 类型分组。
    // 体质（Health / Missile Health，受击方）与伤害（Damage / Missile Damage，攻击方）是两套独立属性：
    // 即使类型同名（如都是 Soft）也必须分节，不能合并。
    // 标题走官方模板：受击方 "vs Soft:"（Attribute/DamageTakenVs），攻击方 "Pierce vs:"（Attribute/DamageDealtVs）。
    _sideSections(t) {
      const types = t.types || {};
      if (typeof combatTypeMul !== 'function') return [];
      const out = [];
      const byKey = {};
      const mulColor = (m) => (m > 1 ? '#9be09b' : (m < 1 ? '#ecdc94' : '#ee9a9a'));
      // 官方模板的引用在 I18N.tf 里先于参数解析，{0} 替换后会残留 {#Attribute/.../<type>}，这里再解一次。
      const sideHeader = (key, type, fallback) => String(I18N.tf(key, { 0: type }, fallback))
        .replace(/\{#([^{}#]+)\}/g, (m, k) => I18N.t(k, k));
      const push = (type, isBody) => {
        if (!type || type === 'normal') return;
        const secKey = (isBody ? 'body:' : 'dmg:') + type;   // 同名类型按 受击/攻击 两套分开
        let sec = byKey[secKey];
        if (!sec) {
          sec = byKey[secKey] = {
            type,
            header: isBody
              ? sideHeader('Attribute/DamageTakenVs', type, 'vs {0}:')
              : sideHeader('Attribute/DamageDealtVs', type, '{0} vs:'),
            headerColor: combatTypeColor(type), items: [], names: {}
          };
          out.push(sec);
        }
        if (isBody) {
          for (const dt of ['poison', 'lightning', 'blunt', 'pierce', 'soft']) {
            const mul = combatTypeMul(dt, type);
            if (mul === 1) continue;
            const name = I18N.t('Attribute/DamageTypeName/' + dt, dt);
            if (sec.names[name]) continue;
            sec.names[name] = 1;
            sec.items.push({ name, color: combatTypeColor(dt), mulText: fmtNum(mul) + 'x', mulColor: mulColor(mul) });
          }
        } else {
          for (const bt of ['armored', 'tough', 'soft']) {
            const mul = combatTypeMul(type, bt);
            if (mul === 1) continue;
            const name = I18N.t('Attribute/BodyTypeName/' + bt, bt);
            if (sec.names[name]) continue;
            sec.names[name] = 1;
            sec.items.push({ name, color: combatTypeColor(bt), mulText: fmtNum(mul) + 'x', mulColor: mulColor(mul) });
          }
        }
      };
      push(types.hp, true);
      push(types.dmg, false);
      push(types.missileHp, true);
      push(types.missileDmg, false);
      return out.filter((s) => s.items.length);
    },

    _sideLayout(ctx, t) {
      const secs = this._sideSections(t);
      if (!secs.length) return null;
      const FS_H = 17, FS_I = 16, LH = 22, PADX = 13, PADY = 11, SECGAP = 5, W_ALL = 700;
      const measure = (size, str) => { ctx.font = `${W_ALL} ${size}px ${CardRenderer.FONT}`; return ctx.measureText(str).width; };
      let contentW = 0, h = PADY;
      for (const s of secs) {
        contentW = Math.max(contentW, measure(FS_H, s.header));
        h += LH;
        for (const it of s.items) {
          contentW = Math.max(contentW, measure(FS_I, '- ' + it.name + ' ' + it.mulText));
          h += LH;
        }
        h += SECGAP;
      }
      h = h - SECGAP + PADY;
      return { W: Math.ceil(contentW) + PADX * 2, H: h, secs, FS_H, FS_I, LH, PADX, PADY, SECGAP, W_ALL };
    },

    // 类型后缀文本：官方模板 Attribute/HealthWithType/<t>（体质）/ Attribute/DamageWithType/<t>（伤害），
    // 如英文 " (Armored)"、中文 "（装甲）"；normal 不显示。
    _typeSuffix(type, bodyType) {
      if (!type || type === 'normal') return '';
      const key = (bodyType ? 'Attribute/HealthWithType/' : 'Attribute/DamageWithType/') + type;
      const s = I18N.tf(key, { '0:tooltip': '' }, '');
      return s || (' (' + type + ')');
    },

    _drawTip(ctx, t, alpha) {
        const S = TIP_SCALE;                       // 整体 0.6 倍
        // 简易模式（按钮提示）：单行、宽度自适应、绘制用真实像素；卡牌模式照旧
        let L = null, W, H;
        if (t.simple) { const m = this._simpleTipLayout(ctx, t); W = m.W; H = m.H; }
        else { L = this._tipLayout(ctx, t); W = L.W * S; H = L.H * S; }
        const pad = 10 * S;
        // 目标位置：卡牌正上方居中；顶部放不下则改到下方；再夹进视口
    // 锚点元素可能被重渲染销毁（点击装备 -> renderInvBar 重建卡槽），
    // 此时沿用最后一次有效矩形原地渐隐，不能回退到屏幕中心。
    if (this._tipOn && t.anchor && t.anchor.isConnected) {
      const ar = t.anchor.getBoundingClientRect();
      const last = this._tipLastRect;
      // 只有"同一个元素"发生位移才算内容在滚动/重排 —— 换到另一张卡时矩形当然不同，
      // 那是一次正常的悬浮切换，不能误判成移动（否则悬浮栏会只闪一下就再也不出现）。
      const sameAnchor = (this._tipAnchor === t.anchor);
      if (sameAnchor && last && (Math.abs(ar.left - last.left) > 0.5 || Math.abs(ar.top - last.top) > 0.5)) {
        this._hideTip();          // 锚点开始移动（滚动/重排/缩放）-> 立刻渐隐
      } else {
        this._tipAnchor = t.anchor;
        this._tipLastRect = ar;
      }
    }
    const r = this._tipLastRect || null;
    if (this._tipOn && r) {
      let tx = r.left + r.width / 2 - W / 2;
      let ty = r.top - H - 8;
      if (ty < 4) ty = r.bottom + 8;
      tx = Math.max(4, Math.min(tx, innerWidth - W - 4));
      ty = Math.max(4, Math.min(ty, innerHeight - H - 4));
      // 首次出现直接落位；相邻卡之间移动时把框平移过去
      if (!this._tipSlide || !this._tipPos) this._tipPos = { x: tx, y: ty };
      else {
        this._tipPos.x += (tx - this._tipPos.x) * 0.4;
        this._tipPos.y += (ty - this._tipPos.y) * 0.4;
      }
    }
    if (!this._tipPos) this._tipPos = { x: innerWidth / 2 - W / 2, y: innerHeight / 2 - H / 2 };
    const x = this._tipPos.x, y = this._tipPos.y;

        ctx.save();
        ctx.globalAlpha = alpha;
        // 面板：半透明纯黑底（官方口径约 0.5~0.6）+ 极淡高光；无描边。
        // 底层文字会隐隐透出来，这是官方悬浮窗的样子；靠更大的阴影把框和背景分开，
        // 文字本身全部带纯黑描边，透出来的底图不会影响阅读。
        ctx.shadowColor = 'rgba(0,0,0,.55)'; ctx.shadowBlur = 22 * S; ctx.shadowOffsetY = 7 * S;
        roundRectPath(ctx, x, y, W, H, pad);
        ctx.fillStyle = 'rgba(0,0,0,0.58)';
        ctx.fill();
        ctx.shadowColor = 'transparent'; ctx.shadowBlur = 0; ctx.shadowOffsetY = 0;
        ctx.save();
        roundRectPath(ctx, x, y, W, H, pad);
        ctx.clip();
        // 轻微提亮：纯色（项目规则禁止渐变，用一层极淡白代替原来的斜向 sheen）
        ctx.fillStyle = 'rgba(255,255,255,.04)';
        ctx.fillRect(x, y, W, H);
        ctx.restore();

        // ---- 特殊属性倍率小框：与主框平行并排（优先右侧，放不下改左侧），同一套底板样式、无分割线 ----
        const sideL = L ? (L.side || null) : null;
        let sx = 0, sy = 0, sideW = 0, sideH = 0;
        if (sideL) {
          sideW = sideL.W * S; sideH = sideL.H * S;
          const sgap = 8 * S;
          if (x + W + sgap + sideW <= innerWidth - 4) sx = x + W + sgap;
          else if (x - sgap - sideW >= 4) sx = x - sgap - sideW;
          else sx = Math.max(4, Math.min(x + W + sgap, innerWidth - sideW - 4));
          sy = Math.max(4, Math.min(y, innerHeight - sideH - 4));
          ctx.save();
          ctx.shadowColor = 'rgba(0,0,0,.55)'; ctx.shadowBlur = 22 * S; ctx.shadowOffsetY = 7 * S;
          roundRectPath(ctx, sx, sy, sideW, sideH, pad);
          ctx.fillStyle = 'rgba(0,0,0,0.58)';
          ctx.fill();
          ctx.shadowColor = 'transparent'; ctx.shadowBlur = 0; ctx.shadowOffsetY = 0;
          ctx.save();
          roundRectPath(ctx, sx, sy, sideW, sideH, pad);
          ctx.clip();
          ctx.fillStyle = 'rgba(255,255,255,.04)';
          ctx.fillRect(sx, sy, sideW, sideH);
          ctx.restore();
          ctx.restore();
        }

        if (t.simple) {
          // 单行提示：Ubuntu 900、字号与背包窗口小标题一致、同比例黑描边
          const m = this._simpleTipLayout(ctx, t);
          ctx.textBaseline = 'middle';
          ctx.font = `900 ${m.FS}px ${CardRenderer.FONT}`;
          ctx.textAlign = 'left';
          ctx.lineJoin = 'round';
          ctx.miterLimit = 2;
          ctx.lineWidth = m.FS * 0.15;           // 与卡牌悬浮框相同的描边比例
          ctx.strokeStyle = '#000';
          const ty = y + H / 2 + 0.5;
          ctx.strokeText(t.simple, x + m.PADX, ty);
          ctx.fillStyle = '#ffffff';
          ctx.fillText(t.simple, x + m.PADX, ty);
          ctx.restore();
          return;
        }

        // 文字：Ubuntu 加粗 + 纯黑描边（描边宽度随字号等比缩放）
        ctx.textBaseline = 'alphabetic';
        const bx = x + L.PADX * S, rx = x + W - L.RH * S;
        const text = (str, tx2, ty2, refSize, weight, color, align) => {
          const size = Math.round(refSize * S * 100) / 100;
          ctx.font = `${weight} ${size}px ${CardRenderer.FONT}`;
          ctx.textAlign = align || 'left';
          ctx.lineJoin = 'round';
          ctx.miterLimit = 2;
          ctx.lineWidth = size * 0.15;
          ctx.strokeStyle = '#000';
          ctx.strokeText(str, tx2, ty2);
          ctx.fillStyle = color;
          ctx.fillText(str, tx2, ty2);
        };
        // 名称（左上）
        text(t.name, bx, y + L.titleY * S, L.FS_TITLE, L.W_ALL, '#ffffff');
        // 生物：右上角 = 菱形（稀有度色 + 黑描边）+ 右侧 XP 数值
            if (t.mob) {
              const cy = y + L.reloadY * S;
              const icon = L.ICON * S, gap = 6 * S;
              const txt = L.xpTxt || fmtNum(t.xp);
              // 先量宽度（与 text() 用同一字体/字号），才能把菱形排在数值左边
              ctx.font = `${L.W_ALL} ${Math.round(L.FS_RELOAD * S * 100) / 100}px ${CardRenderer.FONT}`;
              const vw = ctx.measureText(txt).width;
              text(txt, rx, cy, L.FS_RELOAD, L.W_ALL, '#ffffff', 'right');
              const dr = icon * 0.5;
              const dcx = rx - vw - gap - dr, dcy = cy - L.FS_RELOAD * S * 0.34;
              ctx.save();
              ctx.translate(dcx, dcy);
              ctx.beginPath();
              ctx.moveTo(0, -dr); ctx.lineTo(dr, 0); ctx.lineTo(0, dr); ctx.lineTo(-dr, 0);
              ctx.closePath();
              ctx.lineJoin = 'round';
              ctx.lineWidth = Math.max(1.2, icon * 0.16);
              ctx.strokeStyle = '#000';
              ctx.stroke();
              ctx.fillStyle = t.rarityColor || '#fff';
              ctx.fill();
              ctx.restore();
            }
        // 不可堆叠图标占位：右上角的所有图标整体左移，把最右侧那一格让给它
            const rx2 = rx - (L.STACK_ICON || 0);
        // 冷却（白字）+ 后面紧跟一个表示旋转的静态图标
            if (t.reload > 0) {
              const cy = y + L.reloadY * S;
              const icon = L.ICON * S, gap = 6 * S;
              text(t.reloadText || fmtReloadSec(t.reload), rx2 - icon - gap, cy,
                L.FS_RELOAD, L.W_ALL, '#ffffff', 'right');
              // 图标：270° 圆环 + 端点箭头（静态，不旋转）
              const icx = rx2 - icon / 2, icy = cy - L.FS_RELOAD * S * 0.34, rad = icon * 0.42;
              ctx.save();
              ctx.translate(icx, icy);
              ctx.lineCap = 'butt';
              ctx.lineWidth = Math.max(1.2, icon * 0.16);              // 先画黑描边
              ctx.strokeStyle = '#000';
              ctx.beginPath();
              ctx.arc(0, 0, rad, -Math.PI * 0.72, Math.PI * 0.72);      // 270° 弧
              ctx.stroke();
              ctx.lineWidth = Math.max(1, icon * 0.11);                 // 再画白色弧线（半透明底上也清晰）
              ctx.strokeStyle = '#fff';
              ctx.stroke();
              ctx.beginPath();                                          // 箭头（弧的起点方向）
              ctx.moveTo(-rad - rad * 0.12, -rad * 0.58);
              ctx.lineTo(-rad * 0.14, -rad * 1.04);
              ctx.lineTo(-rad * 0.58, 0);
              ctx.closePath();
              ctx.lineWidth = Math.max(1, icon * 0.11);
              ctx.strokeStyle = '#000';
              ctx.stroke();
              ctx.fillStyle = '#fff';
              ctx.fill();
              ctx.restore();
            } else if (t.accessory) {
              // 装备型饰品没有装填：右上角改画「淡灰圆 + 加号」，表示它是纯加成件
              const cy = y + L.reloadY * S;
              const icon = L.ICON * S;
              const icx = rx2 - icon / 2, icy = cy - L.FS_RELOAD * S * 0.34, rad = icon * 0.42;
              ctx.save();
              ctx.translate(icx, icy);
              ctx.beginPath(); ctx.arc(0, 0, rad, 0, TAU);
              ctx.fillStyle = 'rgba(226,235,230,0.30)';
              ctx.fill();
              ctx.lineWidth = Math.max(1, icon * 0.1);
              ctx.strokeStyle = 'rgba(238,244,240,0.85)';
              ctx.stroke();
              const k = rad * 0.5;
              ctx.beginPath();
              ctx.moveTo(-k, 0); ctx.lineTo(k, 0);
              ctx.moveTo(0, -k); ctx.lineTo(0, k);
              ctx.lineCap = 'round';
              ctx.stroke();
              ctx.restore();
            }
            // 不可堆叠图标（排在最右侧）：灰色梯形 + 白色 ×
            if (L.STACK_ICON) {
              const cy = y + L.reloadY * S;
              const icon = L.ICON * S;
              const icx = rx - icon / 2, icy = cy - L.FS_RELOAD * S * 0.34;
              const w = icon * 0.92, h = icon * 0.66;
              ctx.save();
              ctx.translate(icx, icy);
              ctx.beginPath();                       // 上窄下宽的梯形
              ctx.moveTo(-w * 0.30, -h * 0.5);
              ctx.lineTo(w * 0.30, -h * 0.5);
              ctx.lineTo(w * 0.50, h * 0.5);
              ctx.lineTo(-w * 0.50, h * 0.5);
              ctx.closePath();
              ctx.fillStyle = 'rgba(150,158,154,0.95)';
              ctx.fill();
              ctx.lineJoin = 'round';
              ctx.lineWidth = Math.max(1.2, icon * 0.14);
              ctx.strokeStyle = '#000';
              ctx.stroke();
              const k = h * 0.26;                    // 白色 ×
              ctx.beginPath();
              ctx.moveTo(-k, -k); ctx.lineTo(k, k);
              ctx.moveTo(k, -k); ctx.lineTo(-k, k);
              ctx.lineCap = 'round';
              ctx.lineWidth = Math.max(1, icon * 0.13);
              ctx.strokeStyle = '#ffffff';
              ctx.stroke();
              ctx.restore();
            }
        // 稀有度名（稀有度本色）
        text(t.rarityName, bx, y + L.rarityY * S, L.FS_RAR, L.W_ALL, t.rarityColor);
        // 介绍（上下各空一行；宽度自适应时不会换行）
        for (let i = 0; i < L.lines.length; i++) {
          text(L.lines[i], bx, y + (L.descTop + i * L.LH) * S, L.FS_DESC, L.W_ALL, '#e9f2ec');
        }
        // 数值行：标签彩色 + 数值紧跟冒号后面（默认黄色）。
        // 标签颜色只来自【属性本身】（data.js 的 STAT_LABEL_COLORS，每行在构建时写入 labelColor）——
        // 绝不按行序取色：卡上缺一项或新增一项属性时，其它属性的颜色不会串位。
        // 【数值紧跟在标签冒号后面】，不做右对齐：官方就是一句 "伤害：12"，
        // 右对齐会把它拉到框的另一端，读起来像表格而不是一句话（用户口径）。
        // 标签宽度用与 text() 完全相同的字体量出来，所以不会压字。
        // 数值颜色默认【白字】：与标签同一档亮度，整行读起来是一句话
        // （官方 {0:tooltip} 里数值与冒号同色）。显式给了 valueColor 的（如稀有度名）用它自己的。
        const gapPx = L.STAT_GAP * S;
        for (let i = 0; i < L.rows.length; i++) {
          const row = L.rows[i];
          const size = Math.round(L.FS_STAT * S * 100) / 100;
          ctx.font = `${L.W_ALL} ${size}px ${CardRenderer.FONT}`;
          const lw = ctx.measureText(row.label).width;
          const ty = y + L.statY[i] * S;
          text(row.label, bx, ty, L.FS_STAT, L.W_ALL, row.labelColor || '#ffffff');
          const vStr = (typeof row.value === 'number' ? fmtNum(row.value) : String(row.value));
          const vx = bx + lw + gapPx;
          text(vStr, vx, ty, L.FS_STAT, L.W_ALL, row.valueColor || '#ffffff');
          // 类型后缀（非 normal 才显示）：与数值同一行、括号 + 类型名，颜色取官方类型色
          if (row.type && row.type !== 'normal') {
            const suffix = this._typeSuffix(row.type, row.bodyType);
            ctx.font = `${L.W_ALL} ${size}px ${CardRenderer.FONT}`;
            const vw = ctx.measureText(vStr).width;
            text(suffix, vx + vw, ty, L.FS_STAT, L.W_ALL,
              (typeof combatTypeColor === 'function') ? combatTypeColor(row.type) : '#ffffff');
          }
        }
        // 附注行（官方 Petal/Attribute/ExtraDropChance）：整句金色说明，
        // 与数值行同栏、贴在数值行下方 —— 传奇幸运草的"1% 概率额外掉落"就是这一行。
        if (L.perk) {
          text(L.perk, bx, y + L.perkY * S, L.FS_STAT, L.W_ALL, '#f2c14e');
        }
        // 掉落物：每种花瓣一行（紧接在数值行下方），行内是该花瓣的各掉落稀有度；
        // 卡面 = 与背包卡完全同一条绘制管线（缩放 0.8 倍），概率标在卡面正下方。
        if (L.drops && L.drops.length) {
          const cs = L.CS * S, gap = L.CGAP * S;
          for (let r = 0; r < L.drops.length; r++) {
            const d = L.drops[r];
            const rowY = y + (L.dropTop + r * L.dropRowH) * S;
            for (let i = 0; i < d.items.length; i++) {
              const it = d.items[i];
              const px0 = bx + i * (cs + gap);
              // 卡面：与背包/卡槽【完全同一条绘制管线】（外框、内板、名称文字、留白），
              // 只是整张卡等比缩放到 0.8 倍于背包卡。
              const card = this._dropCard(d.svg, it.rarity, d.name);
              if (card) ctx.drawImage(card, px0, rowY, cs, cs);
              // 概率：卡面正下方居中（与卡面留出空隙，避免压到卡片底边/名称）
              text(fmtChance(it.chance), px0 + cs / 2, rowY + cs + 17 * S,
                17, L.W_ALL, '#ffffff', 'center');
            }
          }
        }
        // ---- 特殊属性倍率小框的文字（标题与条目都带对应属性色；无分割线） ----
        if (sideL) {
          const sbx = sx + sideL.PADX * S;
          let cy = sy + (sideL.PADY + 15) * S;
          for (const sec of sideL.secs) {
            text(sec.header, sbx, cy, sideL.FS_H, sideL.W_ALL, sec.headerColor);
            cy += sideL.LH * S;
            for (const it of sec.items) {
              const fsize = Math.round(sideL.FS_I * S * 100) / 100;
              ctx.font = `${sideL.W_ALL} ${fsize}px ${CardRenderer.FONT}`;
              const bw = ctx.measureText('- ').width;
              text('- ', sbx, cy, sideL.FS_I, sideL.W_ALL, '#e9f2ec');
              text(it.name, sbx + bw, cy, sideL.FS_I, sideL.W_ALL, it.color);
              const nw = ctx.measureText(it.name).width;
              text(it.mulText, sbx + bw + nw + 4 * S, cy, sideL.FS_I, sideL.W_ALL, it.mulColor);
              cy += sideL.LH * S;
            }
            cy += sideL.SECGAP * S;
          }
        }
        ctx.restore();
      },

      // 掉落物卡面（离屏渲染 + 缓存）。
      // 与背包卡同一套 CardRenderer 绘制：稀有度外框 + 内板 + 花瓣贴图 + 底部名称文字，
      // 内板/圆角比例也一致（pad 0.0756 / radius 0.0588）；这里只做 4 倍超采样，
      // 绘制时缩到 0.8 × 背包卡尺寸（44.544 → 35.635px）。
      _dropCard(svg, rarity, name) {
        this._dc = this._dc || {};
        const key = svg + '|' + rarity;
        if (this._dc[key]) return this._dc[key];
        const cv = document.createElement('canvas');
        if (typeof CardRenderer.renderCardTo === 'function') {
          CardRenderer.renderCardTo(cv, {
            svg: (svg != null) ? svg : null, name: name || null,
            rarity, px: 144, pad: 0.0756, radius: 0.0588
          });
        }
        this._dc[key] = cv;
        return cv;
      },

    // Enter 聊天热键：非输入态下按 Enter 进入聊天输入态。
    // 注意三点：
    //   ① 输入框自己处理 Enter/Esc（chat.js 内已 stopPropagation），这里只在非输入态生效；
    //   ② 任意窗口（背包/合成/图鉴/设置/账户）开着时不抢 Enter，避免把焦点从窗口里拽走；
    //   ③ 同时认 e.code 与 e.key，主键盘/小键盘 Enter 都覆盖。
    // 【TAB = 直接开小队频道】（官方：/squad 前缀或按 TAB；不在小队里会提示一句）
    _initChatKeys() {
      window.addEventListener('keydown', (e) => {
        const isTab = (e.code === 'Tab' || e.key === 'Tab');
        const isEnter = (e.code === 'Enter' || e.key === 'Enter');
        if (!isEnter && !isTab) return;
        if (typeof Chat === 'undefined' || Chat.inputMode) return;
        if (isTypingTarget(e.target)) return;
        if (this.isAnyWindowOpen && this.isAnyWindowOpen()) return;
        e.preventDefault();
        if (isTab) Chat.enterSquad();
        else Chat.enter();
      });
    },

    // 悬浮框 / 小地图覆盖层：0.2s 渐显渐隐，自带 rAF 循环。
    // 【性能】画布不再固定全屏：只有悬浮框出现时才铺满视口；平时只覆盖小地图那一小块
    // （由 loop 按需设置 left/top/width/height）。全屏 canvas 每帧 clear + 合成在
    // 软件合成 / 高 DPR 下非常贵，会直接把帧率压下去。
    _initOverlay() {
      const cv = document.createElement('canvas');
      cv.id = 'uiOverlay';
      document.body.appendChild(cv);
      this.refs.overlay = cv;
      if (typeof CanvasGuard !== 'undefined') CanvasGuard.watch(cv);
          this._tipAlpha = 0;
          this._tipPos = null;      // 悬浮框当前位置（相邻卡之间平移用）
              this._tipLastRect = null; // 锚点最后一次有效矩形：锚点被重建后据此原地渐隐
    this._tipAnchor = null;  // 上一次记录的锚点元素（用于区分"换卡"与"元素移动"）
              this._tipSlide = false;   // 是否处于"卡与卡之间平移"
          this._tipHideAt = 0;      // 上次隐藏时刻（120ms 宽限期内移动到新卡则不淡出）
      cv._ovKey = '';
      const resize = () => {
        // 视口 / UI 缩放变化：作废当前画布尺寸，下一帧 loop 按新 dpr 重新分配
        cv._ovKey = '';
        cv._dpr = canvasPix(4);
      };
      this._resizeOverlay = resize;
      resize();
      // 尺寸/UI 缩放变化统一由 Game._resize -> UI.onViewportResize 驱动：
      // 那个监听在 --ui-k 写完之后才执行，能保证 canvasPix 读到的是新倍率；
      // 这里不再单独挂 window resize（UI.init 早于 Game.init，先跑会读到旧 --ui-k）。
            // Ubuntu 网络字体就绪后重绘一次（canvas 文字会立刻改用 Ubuntu；离线时自动回退系统字体）
            if (document.fonts && document.fonts.load) {
              Promise.all([
                document.fonts.load('700 26px Ubuntu'),
                document.fonts.load('400 15px Ubuntu'),
                document.fonts.load('700 15px Ubuntu')
              ]).catch(() => {}).then(() => { if (window.__uiBooted) CardRenderer.repaintAll(); });
            }
      const loop = () => {
        // 小地图动画推进（三档切换 = 0.6s 平滑过渡）
        const now = performance.now();
        const dt = this._mmLast ? Math.min(0.05, (now - this._mmLast) / 1000) : 0.016;
        this._mmLast = now;
        this._mmTick(dt);
        this._reloadTick(dt);   // 主槽装填阴影 + 水缸阴影推进（带平滑）
        // 状态效果条：按获得顺序刷新（内部有签名判重，没变化时零开销）
        this.renderStatus(window.__game && window.__game.player);
        if (typeof Chat !== 'undefined') Chat.tick(dt);   // 聊天漂浮态渐隐推进
        const target = this._tipOn && this._tip ? 1 : 0;
        const cur = this._tipAlpha;
        if (cur !== target) {
          // 0.2s 线性渐变（与原 CSS transition .2s 一致）
          const step = 1 / 12 * (target ? 1 : -1);
          this._tipAlpha = (target > cur) ? Math.min(target, cur + step) : Math.max(target, cur + step);
        }
        const ctx = cv.getContext('2d');
        // 本帧要画的东西：悬浮框 和/或 小地图。两者共用一张画布，所以必须
        // 同一次清屏 + 同一次 dpr 变换里画完 —— 谁先清谁就把对方擦掉。
        const drawTip = this._tipAlpha > 0.01 && !!this._tip;
        // 小地图画在 UI 层（不被死亡/濒死晕影压暗），见 ui/minimap.js 的 _mmDraw。
        const drawMM = this._mmVisible();
        if (drawTip || drawMM) {
          const dpr = canvasPix(4);
          let rx = 0, ry = 0, rw = 0, rh = 0;
          if (drawTip) {
            // 悬浮框可能出现在任意位置 -> 这一帧才铺满视口
            rx = 0; ry = 0; rw = innerWidth; rh = innerHeight;
          } else {
            // 只有小地图：画布只覆盖小地图区域（16px 对齐，过渡动画期间几乎不触发重分配）
            const mm = this._mm;
            const pad = 6;
            rx = Math.max(0, Math.floor((mm.x - pad) / 16) * 16);
            ry = Math.max(0, Math.floor((mm.y - pad) / 16) * 16);
            const x2 = Math.min(innerWidth, Math.ceil((mm.x + mm.size + pad) / 16) * 16);
            const y2 = Math.min(innerHeight, Math.ceil((mm.y + mm.size + pad) / 16) * 16);
            rw = Math.max(1, x2 - rx); rh = Math.max(1, y2 - ry);
          }
          const key = rx + ',' + ry + ',' + rw + ',' + rh + ',' + dpr;
          if (key !== cv._ovKey) {
            cv._ovKey = key;
            cv.width = Math.max(1, Math.round(rw * dpr));
            cv.height = Math.max(1, Math.round(rh * dpr));
            cv.style.left = rx + 'px'; cv.style.top = ry + 'px';
            cv.style.width = rw + 'px'; cv.style.height = rh + 'px';
            cv._dpr = dpr;
          }
          if (cv.style.display === 'none') cv.style.display = '';
          ctx.setTransform(1, 0, 0, 1, 0, 0);
          ctx.clearRect(0, 0, cv.width, cv.height);
          // 绘制函数仍用整屏 CSS 坐标：平移 (-rx,-ry) 把画布局部原点对齐到屏幕 (rx,ry)
          ctx.setTransform(dpr, 0, 0, dpr, -rx * dpr, -ry * dpr);
          if (drawMM) this._mmDraw(ctx);
          if (drawTip) this._drawTip(ctx, this._tip, this._tipAlpha);
          this._overlayDirty = true;
        } else if (this._overlayDirty) {
          // 完全透明后只清一次，之后空帧不做任何绘制，并把画布移出合成
          ctx.setTransform(1, 0, 0, 1, 0, 0);
          ctx.clearRect(0, 0, cv.width, cv.height);
          this._overlayDirty = false;
          cv.style.display = 'none';
          cv._ovKey = '';
        }
        requestAnimationFrame(loop);
      };
      requestAnimationFrame(loop);
    },

});
