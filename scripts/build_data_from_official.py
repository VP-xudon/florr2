#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""从官方 client.wasm 导出（docs/api-offical-data/official/catalog.json）生成
assets/data/petals.json / mobs.json 的数值与类型表。

- 数值（生命/伤害/护甲/经验/装填/属性）一律以官方 catalog 为准；
- 本地保留项：orange 的数值（本地设计：低伤高血 + maxDamage）、moon_rock 的 radius、
  starowo（本地二创）、行为 traits、生成组、掉落表、别名等；
- 新增：伤害/体质类型（types）写入每个稀有度数值表；战斗倍率表与配色写进 rarities.json。
"""
import json, re, os, sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DATA = os.path.join(ROOT, 'assets', 'data')
OFF = os.path.join(ROOT, 'docs', 'api-offical-data', 'official')
RAR9 = ['common', 'unusual', 'rare', 'epic', 'legendary', 'mythic', 'ultra', 'super', 'eternal']
DMG_TYPES = {'normal', 'poison', 'lightning', 'blunt', 'pierce', 'soft'}
BODY_TYPES = {'normal', 'armored', 'tough', 'soft'}
TYPE_NAMES = DMG_TYPES | BODY_TYPES

# 官方 sid -> 本地运行时 slug（兼容历史名字）
PETAL_SID_ALIAS = {'moon': 'moon_rock', 'orb': 'mana_orb'}
MOB_SID_ALIAS = {'ant_baby': 'baby_ant', 'ant_worker': 'worker_ant',
                 'ant_soldier': 'soldier_ant', 'ant_queen': 'queen_ant'}

ATTR_MAP = {
    'health': 'hp', 'damage': 'dmg', 'heal': 'heal', 'heal_per_second': 'heal',
    'duration': 'duration', 'radius': 'radius', 'interval': 'interval', 'luck': 'luck',
    'extra_drop_chance': 'extraDrop', 'heal_bonus': 'healBonus', 'rotation_speed': 'rotSpeed',
    'extra_vision': 'sight', 'attack_range': 'attackRange', 'flower_health': 'flowerHp',
    'flower_radius': 'extraRadius', 'max_mob_rarity': 'maxMobRarity',
    'mob_health': 'mobHp', 'mob_damage': 'mobDmg', 'contents_no_rarity': 'contentsNoRarity',
    'missile_health': 'missileHp', 'missile_damage': 'missileDmg',
    'dandelion_health': 'dandelionHp', 'dandelion_damage': 'dandelionDmg',
    'poison': 'poison', 'poison_per_second': 'poisonPerSecond',
    'health_range': 'hpRange', 'armor': 'armor',
}


def camel(snake):
    parts = snake.split('_')
    return parts[0] + ''.join(p[:1].upper() + p[1:] for p in parts[1:])


def field_of(attr_snake):
    if attr_snake in ATTR_MAP:
        return ATTR_MAP[attr_snake]
    return camel(attr_snake)


def snake_of_camel(name):
    s = re.sub(r'(?<!^)(?=[A-Z])', '_', name).lower()
    return s


def round4(v):
    if isinstance(v, bool) or v is None:
        return v
    if isinstance(v, (int, float)):
        return round(float(v), 4)
    return v


def parse_tooltip(raw, derived):
    """返回 (stats, types)。stats 用本地 camelCase 键；types 只记录非 normal 的类型。"""
    stats = {}
    types = {}
    attrs = derived.get('attributes') or {}
    # 1) derived.attributes（已按 tooltip 解析）转成本地键
    for k, v in attrs.items():
        if k == 'health_range':
            if isinstance(v, list) and len(v) == 2:
                stats['hp'] = round4((v[0] + v[1]) / 2)
                stats['hpMin'] = round4(v[0])
                stats['hpMax'] = round4(v[1])
            continue
        if k == 'max_mob_rarity':
            if isinstance(v, list) and v:
                stats['maxMobRarity'] = v[-1]
            continue
        f = field_of(k)
        if k == 'extra_drop_chance' and isinstance(v, (int, float)):
            stats[f] = round4(v * 100)          # 本地口径：百分比（1 = 1%）
        else:
            stats[f] = round4(v)
    # 2) 再扫一遍原始 tooltip：补齐 derived 丢掉的第二参数（Poison 的每秒量）与类型标注
    for row in (raw.get('tooltip') or []):
        if not isinstance(row, list) or not row:
            continue
        key = str(row[0])
        attr = key.split('/')[-1]
        snake = snake_of_camel(attr)
        f = field_of(snake)
        args = row[1:]
        typ = None
        if args and isinstance(args[-1], str) and args[-1] in TYPE_NAMES:
            typ = args[-1]
            args = args[:-1]
        # ---- 特殊 tooltip 行：多参数/组合语义 ----
        if attr == 'DamagePlusPerPetal' and len(args) >= 2 and isinstance(args[0], (int, float)):
            # ["...", 基础伤害, 每个额外同稀有度副本的加成, [卡引用...]]
            stats['dmg'] = round4(args[0])
            stats['damagePlusPerPetal'] = round4(args[0])
            stats['damagePerTriangle'] = round4(args[1])
        if attr == 'DamageRange' and len(args) >= 2 and isinstance(args[0], (int, float)):
            # ["...", 基础伤害, 成长到最大时的伤害]
            stats['damageRange'] = round4(args[0])
            stats['damageRangeMax'] = round4(args[1])
            stats.setdefault('dmg', round4(args[0]))
        if typ and typ != 'normal':
            if f in ('hp',):
                types['hp'] = typ
            elif f in ('dmg', 'damageRange', 'damagePlusPerPetal'):
                types['dmg'] = typ
            else:
                types[f] = typ
        if snake == 'poison' and len(args) >= 2 and isinstance(args[1], (int, float)):
            stats['poison'] = round4(args[0])
            stats['poisonRate'] = round4(args[1])
        if snake == 'health_range' and len(args) >= 2:
            stats['hp'] = round4((args[0] + args[1]) / 2)
            stats['hpMin'] = round4(args[0])
            stats['hpMax'] = round4(args[1])
        if snake == 'contents_no_rarity' and len(args) >= 2 and isinstance(args[1], list) and len(args[1]) >= 2:
            stats['contentsMob'] = MOB_SID_ALIAS.get(args[1][1], args[1][1])
    # 3) derived.body 给出主属性的类型（比 tooltip 末尾更稳）
    body = derived.get('body') or {}
    if body.get('body_type') and body['body_type'] in BODY_TYPES and body['body_type'] != 'normal':
        types['hp'] = body['body_type']
    if body.get('damage_type') and body['damage_type'] in DMG_TYPES and body['damage_type'] != 'normal':
        types['dmg'] = body['damage_type']
    return stats, types


def build_petal_rarities(p, old_override):
    out = {}
    prev = {}
    prev_types = {}
    prev_reload = None
    prev_activation = None
    for r in p['rarities'][:9]:
        rk = r['rarityKey']
        raw = r.get('raw') or {}
        der = r.get('derived') or {}
        has_tip = 'tooltip' in raw
        if has_tip:
            st, ty = parse_tooltip(raw, der)
        else:
            st, ty = dict(prev), dict(prev_types)
        # reloadTime：逐档显式给就更新，否则沿用上一档（accessories 全程没有）
        if 'reloadTime' in raw and isinstance(raw['reloadTime'], (int, float)):
            prev_reload = int((raw['reloadTime'] / 40.0) + 0.5)
        if 'activationTime' in raw and isinstance(raw['activationTime'], (int, float)):
            prev_activation = int((raw['activationTime'] / 40.0) + 0.5)
        if prev_reload is not None:
            st['reloadTicks'] = prev_reload
        if prev_activation is not None:
            st['activationTicks'] = prev_activation
        if ty:
            st['types'] = ty
        out[rk] = st
        prev, prev_types = st, ty
    # 本地保留：orange 全档数值覆盖（dmg/hp/maxDamage + 本地冷却 38 tick）
    if old_override:
        for rk, ov in old_override.items():
            if rk not in out:
                continue
            cur = out[rk]
            for k, v in ov.items():
                cur[k] = round4(v)
            if p['sid'] == 'orange':
                cur['reloadTicks'] = 38
    return out


def build_petal_subcounts(p):
    """官方 numCopies 是稀疏写法：没写的档沿用上一档。返回 None 表示全程都是 1。"""
    cur = 1
    out = {}
    changed = False
    for r in p['rarities'][:9]:
        raw = r.get('raw') or {}
        if 'numCopies' in raw and isinstance(raw['numCopies'], (int, float)):
            cur = int(raw['numCopies'])
        out[r['rarityKey']] = cur
        if cur != 1:
            changed = True
    return out if changed else None


def build_petals():
    catalog = json.load(open(os.path.join(OFF, 'catalog.json'), encoding='utf8'))
    old = json.load(open(os.path.join(DATA, 'petals.json'), encoding='utf8'))
    old_by_slug = {e['slug']: e for e in (old.get('list') or [])}
    # 本地保留字段（官方导出没有的机制参数 / 本地特例）：从现有表里原样带回，保证脚本可重复运行
    LOCAL_PETAL_EXTRAS = {
        'orange': ['dmg', 'hp', 'maxDamage', 'reloadTicks'],   # 本地 orange 数值（用户指定不跟官方）
        'moon_rock': ['radius'],                              # 落位半径（官方不导出）
        'heavy': ['rotSpeed'],                                # 隐藏旋转减速 -0.4 rad/s（官方 tooltip 不写）
    }
    traits = dict(old.get('traits') or {})
    # 旧 traits 里的 reloadTicks 是 wiki 口径；除 orange / 无官方装填的花瓣外，统一由官方 reloadTime 给出
    official_reload_sids = set()
    for p in catalog['petals']:
        if any('reloadTime' in (r.get('raw') or {}) for r in p['rarities'][:9]):
            official_reload_sids.add(p['sid'])
    for sid in list(official_reload_sids):
        slug = PETAL_SID_ALIAS.get(sid, sid)
        if sid == 'orange':
            continue
        if slug in traits and 'reloadTicks' in traits[slug]:
            del traits[slug]['reloadTicks']

    sub_counts = {}
    honey_max = {}
    lst = []
    for p in catalog['petals']:
        sid = p['sid']
        slug = PETAL_SID_ALIAS.get(sid, sid)
        rar = build_petal_rarities(p, None)
        # 本地保留字段：从现有 petals.json 的同一花瓣同一档原样带回
        ex = old_by_slug.get(slug)
        if ex and slug in LOCAL_PETAL_EXTRAS:
            keys = LOCAL_PETAL_EXTRAS[slug]
            for rk in RAR9:
                src = (ex.get('rarities') or {}).get(rk) or {}
                for k in keys:
                    if k in src:
                        rar.setdefault(rk, {})[k] = src[k]
        sc = build_petal_subcounts(p)
        if sc:
            sub_counts[slug] = sc
        if sid == 'honey':
            for rk, st in rar.items():
                if st.get('maxMobRarity'):
                    honey_max[rk] = st['maxMobRarity']
        entry = {
            'id': p['id'], 'sid': sid, 'slug': slug,
            'name': p.get('name') or sid,
            'description': p.get('description') or '',
        }
        for k in ('premiumPrice', 'isStackable', 'magicVersion', 'isPassive', 'magicPetal'):
            if k in p:
                entry[k] = p[k]
        entry['rarities'] = rar
        lst.append(entry)

    # 本地二创 starowo（id 200）：数值全 0，仅饰品
    star = {
        'id': 200, 'sid': 'starowo', 'slug': 'starowo', 'name': 'Starowo',
        'description': 'Who would not want a third persona? This little one is tiny and adorable.',
        'art': 'assets/petals/starowo.png', 'raster': True, 'local': True,
        'rarities': {rk: {'hp': 0, 'dmg': 0, 'reloadTicks': 0} for rk in RAR9},
    }
    lst.append(star)

    # honey 的 maxMobRarity（旧 traits 缺 common；以官方逐档为准）
    if 'honey' in traits:
        traits['honey'] = dict(traits['honey'])
        traits['honey']['maxMobRarity'] = honey_max

    out = {
        '_note': '花瓣数据表（唯一数据源）。数值与伤害/体质类型来自官方 client.wasm 导出（docs/api-offical-data/official/catalog.json）；'
                 'orange 数值、moon_rock 半径、starowo 保留本地口径；traits 是本地行为声明。',
        'source': {'build': catalog.get('clientBuild'), 'catalog': 'docs/api-offical-data/official/catalog.json'},
        'enabled': old['enabled'],
        'reachImmune': old['reachImmune'],
        'subCount': sub_counts,
        'formation': old['formation'],
        'statDisplay': old['statDisplay'],
        'starter': old['starter'],
        'traits': traits,
        'list': lst,
    }
    return out


def old_hostility(type_str, hostility_map):
    return hostility_map.get(type_str) or 'neutral'


def default_ai_for_type(type_str):
    if type_str == 'Obstacle':
        return {'aggro': False, 'chase': False, 'flee': False, 'retaliate': False, 'summoned': False}
    if type_str == 'Passive':
        return {'aggro': False, 'chase': False, 'flee': True, 'retaliate': False, 'summoned': False}
    if type_str == 'Hostile':
        return {'aggro': True, 'chase': True, 'flee': False, 'retaliate': False, 'summoned': False}
    if type_str == 'Neutral':
        return {'aggro': False, 'chase': False, 'flee': False, 'retaliate': True, 'summoned': False}
    if type_str == 'Summon':
        return {'aggro': False, 'chase': False, 'flee': False, 'retaliate': False, 'summoned': True}
    return {'aggro': False, 'chase': False, 'flee': False, 'retaliate': False, 'summoned': False}


# 官方新生物（id 85..92）：官方导出不含移动/仇恨等模拟参数，这里给默认值（未实装/不可生成，不影响现有玩法）
NEW_MOB_META = {
    'scarab': ('Hostile', 60, 17),
    'scarab_golden': ('Hostile', 60, 17),
    'hermit_crab': ('Hostile', 35, 17),
    'squid': ('Hostile', 45, 17),
    'treasure_chest': ('Obstacle', 0, 17),
    'kraken': ('Hostile', 35, 22),
    'cannon': ('Obstacle', 0, 17),
    'pistol_shrimp': ('Hostile', 45, 17),
}


def build_mob_rarities(m, old_ov, old_rarities):
    out = {}
    prev = {}
    prev_types = {}
    prev_exp = None
    for r in m['rarities'][:9]:
        rk = r['rarityKey']
        raw = r.get('raw') or {}
        der = r.get('derived') or {}
        has_tip = 'tooltip' in raw
        if has_tip:
            st, ty = parse_tooltip(raw, der)
        else:
            st, ty = dict(prev), dict(prev_types)
        # exp：官方稀疏（缺档 = 沿用上一档）
        e = der.get('exp')
        if isinstance(e, (int, float)):
            prev_exp = round4(e)
        if prev_exp is not None:
            st['exp'] = prev_exp
        else:
            st.setdefault('exp', 0)
        if ty:
            st['types'] = ty
        out[rk] = st
        prev, prev_types = st, ty
    return out


def build_mobs():
    catalog = json.load(open(os.path.join(OFF, 'catalog.json'), encoding='utf8'))
    old = json.load(open(os.path.join(DATA, 'mobs.json'), encoding='utf8'))
    old_by_id = {e['id']: e for e in (old.get('list') or [])}
    old_traits = dict(old.get('traits') or {})
    hostility_map = old.get('hostility') or {}

    drop_items = {k: list(v) for k, v in (old.get('dropItems') or {}).items()}
    lst = []
    for m in catalog['mobs']:
        sid = m['sid']
        slug = MOB_SID_ALIAS.get(sid, sid)
        rr = old_by_id.get(m['id'])
        if rr:
            typ = rr.get('type') or 'Neutral'
            speed = rr.get('speed')
            size = rr.get('size')
            tier = rr.get('tier', 1)
            boss = bool(rr.get('boss'))
            color = rr.get('color') or '#bbbbbb'
            biome = rr.get('biome') or ''
            ai = rr.get('ai') or default_ai_for_type(typ)
        else:
            typ, speed, size = NEW_MOB_META.get(sid, ('Neutral', 45, 17))
            tier, boss, color, biome = 1, False, '#bbbbbb', ''
            ai = default_ai_for_type(typ)
        # 官方掉落：typeSid 映射到本地花瓣 slug
        drops = []
        for d in (m.get('drops') or []):
            psid = d.get('typeSid')
            pslug = PETAL_SID_ALIAS.get(psid, psid)
            drops.append({
                'type': d.get('type'), 'typeSid': psid, 'slug': pslug,
                'baseChance': round4(d.get('baseChance', 0)), 'count': d.get('count', 1),
            })
        # dropItems：官方顺序在前，本地额外（魔法变种等隐藏项）追加在后
        off_slugs = []
        for d in drops:
            if d['slug'] not in off_slugs:
                off_slugs.append(d['slug'])
        prev = drop_items.get(slug) or []
        merged = list(off_slugs)
        for s in prev:
            if s not in merged:
                merged.append(s)
        if merged:
            drop_items[slug] = merged

        rar = build_mob_rarities(m, None, None)
        # 本地保留字段：从现有 mobs.json 的同一生物同一档原样带回（如 hornet 的 missileDur）
        if rr:
            for rk in RAR9:
                src = (rr.get('rarities') or {}).get(rk) or {}
                for k in ('missileDur',):
                    if k in src:
                        rar.setdefault(rk, {})[k] = src[k]
        # 逐档仇恨（瓢虫/蜜蜂/蜈蚣：低档被动、高档中立）：沿用现有表的 hostilityByRarity
        hb = (rr or {}).get('hostilityByRarity') or {}
        default_h = old_hostility(typ, hostility_map)
        entry = {
            'id': m['id'], 'sid': sid, 'slug': slug,
            'name': m.get('name') or sid,
            'description': m.get('description') or '',
            'type': typ, 'speed': speed, 'size': size, 'tier': tier,
            'boss': boss, 'color': color, 'biome': biome, 'ai': ai,
            'drops': drops,
            'rarities': rar,
        }
        if hb:
            entry['hostilityByRarity'] = hb
        lst.append(entry)

    # 新生物的 traits 键补空对象（显式登记，避免"没有这个键"）
    for sid in NEW_MOB_META:
        old_traits.setdefault(sid, {})

    out = {
        '_note': '生物数据表（唯一数据源）。数值与伤害/体质类型来自官方 client.wasm 导出；'
                 'speed/type/ai/traits/生成组/掉落分布表等为本地玩法数据；新生物(85..92)为默认占位元数据。',
        'source': {'build': catalog.get('clientBuild'), 'catalog': 'docs/api-offical-data/official/catalog.json'},
        'hostility': old['hostility'],
        'traits': old_traits,
        'spawnLines': old['spawnLines'],
        'i18nAliases': old['i18nAliases'],
        'spawnAliases': old['spawnAliases'],
        'spawnable': old['spawnable'],
        'defaultSpawn': old['defaultSpawn'],
        'groups': old['groups'],
        'spawnRockWeight': old['spawnRockWeight'],
        'spawnGlobalBonus': old['spawnGlobalBonus'],
        'spawnWeightScale': old['spawnWeightScale'],
        'spawnAliveCap': old['spawnAliveCap'],
        'dropTable': old['dropTable'],
        'dropItems': drop_items,
        'dropTableItem': old['dropTableItem'],
        'dropTableMob': old['dropTableMob'],
        'dropMagician': old['dropMagician'],
        'dropHidden': old['dropHidden'],
        'chainLongDrops': old['chainLongDrops'],
        'list': lst,
    }
    return out


def add_combat_types():
    p = os.path.join(DATA, 'rarities.json')
    r = json.load(open(p, encoding='utf8'))
    r['combatTypes'] = {
        '_note': '伤害类型 × 体质类型 的倍率表（官方 wiki: Damage and health attributes）；'
                 'nonPhysical = 无视护甲的非物理伤害；colors 来自官方 static/i18n/base.txt。',
        'damageTypes': ['normal', 'poison', 'lightning', 'blunt', 'pierce', 'soft'],
        'bodyTypes': ['normal', 'armored', 'tough', 'soft'],
        'nonPhysical': ['poison', 'lightning'],
        'colors': {
            'normal': '#ffffff', 'poison': '#ce76db', 'lightning': '#36ffe7',
            'blunt': '#c08552', 'pierce': '#b8c7d9', 'soft': '#ffd9b8',
            'armored': '#9aa7b5', 'tough': '#c9a05c',
        },
        'multipliers': {
            'normal': {'normal': 1, 'armored': 1, 'tough': 1, 'soft': 1},
            'poison': {'normal': 1, 'armored': 0.7, 'tough': 0.7, 'soft': 1.3},
            'lightning': {'normal': 1, 'armored': 1, 'tough': 1, 'soft': 1.3},
            'blunt': {'normal': 1, 'armored': 1.3, 'tough': 0.7, 'soft': 1},
            'pierce': {'normal': 1, 'armored': 1, 'tough': 1.3, 'soft': 0.7},
            'soft': {'normal': 1, 'armored': 0.5, 'tough': 0.7, 'soft': 1.3},
        },
    }
    with open(p, 'w', encoding='utf8', newline='') as f:
        json.dump(r, f, ensure_ascii=False, indent=2)
        f.write('\n')


def main():
    petals = build_petals()
    with open(os.path.join(DATA, 'petals.json'), 'w', encoding='utf8', newline='') as f:
        json.dump(petals, f, ensure_ascii=False, indent=2)
        f.write('\n')
    mobs = build_mobs()
    with open(os.path.join(DATA, 'mobs.json'), 'w', encoding='utf8', newline='') as f:
        json.dump(mobs, f, ensure_ascii=False, indent=2)
        f.write('\n')
    add_combat_types()
    print('petals list', len(petals['list']), 'subCount keys', len(petals['subCount']))
    print('mobs list', len(mobs['list']), 'dropItems keys', len(mobs['dropItems']), 'traits keys', len(mobs['traits']))
    # 打印启用花瓣的常见数值做抽查
    for e in petals['list']:
        if e['slug'] in ('basic', 'orange', 'moon_rock', 'heavy', 'leaf', 'pollen', 'peas', 'stinger'):
            print(' ', e['slug'], json.dumps(e['rarities']['common'], ensure_ascii=False),
                  '| eternal', json.dumps(e['rarities']['eternal'], ensure_ascii=False)[:160])


if __name__ == '__main__':
    main()
