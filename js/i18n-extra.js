// i18n-extra.js — 本项目自己新增文案的唯一落点。
// 官方语言包直接读 assets/i18n/<code>/*.txt 原文件（js/i18n-load.js），不要往里加键；
// 需要新文案时在这里 addPack 增量注册（en_US / zh_CN 必须成对）。
'use strict';

(function () {
  if (typeof I18N === 'undefined' || typeof I18N.addPack !== 'function') return;

  const EN = {
    // ---- F3 调试屏幕 ----
    'F3/Title': 'Debug screen (F3)',
    'F3/Frame': 'Frame',
    'F3/Player': 'Player',
    'F3/Engine': 'Engine',
    'F3/Petals': 'Petals',
    'F3/Fps': 'FPS',
    'F3/FrameMs': 'Frame',
    'F3/UpdateMs': 'Update',
    'F3/RenderMs': 'Render',
    'F3/X': 'X',
    'F3/Y': 'Y',
    'F3/Region': 'Checkpoint',
    'F3/Facing': 'Facing',
    'F3/Speed': 'Speed',
    'F3/MaxSpeed': 'Max',
    'F3/Mode': 'Mode',
    'F3/Hp': 'HP',
    'F3/Invuln': 'Invulnerable',
    'F3/Equipped': 'Equipped',
    'F3/Mobs': 'Mobs',
    'F3/Visible': 'On screen',
    'F3/Asleep': 'Sleeping',
    'F3/Drops': 'Drops',
    'F3/Cards': 'Ground cards',
    'F3/Particles': 'Particles',
    'F3/Texts': 'Damage texts',
    'F3/Tick': 'Snapshots',
    'F3/SnapAge': 'Snapshot age',
    'F3/PredErr': 'Prediction error',
    'F3/RotSpeed': 'Spin',
    'F3/Reload': 'Reload',
    'F3/Steps': 'Sim steps',
    'F3/Dead': 'dead',
    'F3/Heap': 'JS heap',
    'F3/None': 'none',
    'F3/Hint': 'F3: toggle this screen    C: collision boxes',

    // ---- 移动端触控 ----
    'Touch/Reach': 'Reach',
    'Touch/Detect': 'Detect',
    'Touch/Stick': 'Move',

    // ---- /summon 参数 ----
    'Chat/Command/summon/BadParam':
      'Invalid parameter. Segmented mobs accept [type=normal] or [type=long], e.g. /summon 3 common[type=long] 1',

    // ---- /reload <done|redo|pause> ----
    'Chat/Command/reload/Args': '<done|redo|pause>',
    'Chat/Command/reload/Description': 'Reset, restart or pause the reload timer of your petals',
    'Chat/Command/reload/Usage': 'Usage: /reload <done|redo|pause>',
    'Chat/Command/reload/None': 'No petals with a reload timer are equipped.',
    'Chat/Command/reload/Done': 'Reload finished for {0} petal slot(s).',
    'Chat/Command/reload/Redo': 'Reload restarted for {0} petal slot(s).',
    'Chat/Command/reload/Paused': 'Reload paused for {0} petal slot(s).',
    'Chat/Command/reload/Resumed': 'Reload resumed for {0} petal slot(s).',

    // ---- 花瓣名称：registry 的英文名是 Moon Rock（slug = moon_rock）----
    // 卡面用短名（与 Egg 同一口径：Name = 卡面，FullName = 悬浮框全称）
    'Petals/moon_rock/Name': 'Moon',
    'Petals/moon_rock/FullName': 'Moon Rock',
    'Petals/moon_rock/Description':
      'This thing is so big your petals orbit it instead.',

    // ---- 花瓣属性：装备加成（标签色与 Max Mob Rarity 一致）----
    'UI/Petal/RotSpeedLabel': 'Rotation Speed:',
    'UI/Petal/AttackRangeLabel': 'Attack Range:',
    'UI/Petal/SightLabel': 'Vision:',
    'UI/Petal/MaxDamageLabel': 'Max Damage:',
    // ---- 花瓣属性：环境幸运值 / 伤害间隔（数值色同 Max Mob Rarity）----
    'UI/Petal/LuckLabel': 'Luck:',
    'UI/Petal/IntervalLabel': 'Interval:',
    // 回血增幅（Basil）：标签色与 Heal 属性同一支（治疗粉）
    'UI/Petal/HealingBonusLabel': 'Healing Bonus:',
    'UI/Mob/MissileHealth': 'Missile Health:',
    'UI/Mob/MissileDamage': 'Missile Damage:',
    // ---- 花瓣属性：场地型（Web）----
    'UI/Petal/RadiusLabel': 'Radius:',
    'UI/Petal/DurationLabel': 'Duration:',

    // ---- 状态效果（卡槽上方的小圆图标）----
    'Status/Web/Name': 'Web Slow',
    'Status/Web/Short': 'W',
    'Status/Poison/Name': 'Poison',
    'Status/Poison/Short': '☠',
    'Status/HealDown/Name': 'Healing Reduction',
    'Status/HealDown/Short': '−',
    // 蒲公英花瓣与（尚未实装的）生物词条补齐，缺了会回落英文键
    'Petals/dandelion/Description': 'A puffy petal. Its hits weaken the healing of whatever it touches.',
    'Mobs/rock/Description': 'A rock. It doesn\'t do much.',

    // ---- 全服击杀公告 ----
    'Chat/Sys/BossDestroyed': '{0} {1} {2} was destroyed by {3}',

    // ---- 全服生成公告（super / eternal 才播）----
    // 默认模板：A <rarity> <mobname> has been spawned!
    // {0}=A/An  {1}=稀有度名  {2}=生物名
    'Chat/Sys/Spawn/Default': '{0} {1} {2} has been spawned!',
    // 专属台词：登记了台词的生物不再用默认模板（整句替换，颜色仍按稀有度）
    'Chat/Sys/Spawn/ladybug': 'A red-and-black figure rises above the horizon.',
    'Chat/Sys/Spawn/bee': 'A deep buzzing drifts in from somewhere far away.',
    'Chat/Sys/Spawn/centipede': 'Is that a giant train in the distance?',

    // ---- 新实装物种：蚁后（官方词条键是 ant_queen，slug 是 queen_ant）----
    'Mobs/queen_ant/Name': 'Queen Ant',
    'Mobs/queen_ant/Description': 'You must have done something really bad if she is chasing you.',
    // ---- Bumble Bee 产出的 Pollen：它是【生物实体】（走 Mob 管线），不是花瓣卡，
    //      所以不能借 Petals/pollen 的词条，这里单独登记。----
    'Mobs/pollen_shot/Name': 'Pollen',
    'Mobs/pollen_shot/Description': 'A drifting puff of pollen. It stings a little if you bump into it.',
    // ---- Soil（泥土）：花朵生命上限 / 额外半径 ----
    'UI/Petal/FlowerHealthLabel': 'Flower Health:',
    'UI/Petal/ExtraRadiusLabel': 'Extra Radius:',
    // ---- 合成窗口 ----
    'UI/Craft/Title': 'Craft',
    'UI/Craft/Button': 'Craft',
    'UI/Craft/Consume': 'Consume 5 identical petals to craft once.',
    'UI/Craft/FailNote': 'On failure 1~4 petals are lost.',
    'UI/Craft/Chance': 'Success rate: {0}%',
    'UI/Craft/ShiftNote': 'Shift + click: load all leftovers at once (press Craft to start).',
    // ---- 准备页（Loading 之后、入服之前） ----
    'UI/Connect/Connecting': 'Connecting',
    'UI/Connect/Ready': 'Ready',
    // ---- 设置窗口：图像 ----
    'UI/Settings/ShowMobHpBar': 'Show mob health bars',
    'UI/Settings/ShowFeedback': 'Show feedback numbers',
    'UI/Settings/ApplyNow': 'Changes apply immediately.',
    // ---- 左上角玩家状态框 ----
    'UI/Level/Up': 'Level up! You are now level {0}.',
    'UI/Level/Short': 'Lv. {0}',
    'UI/Level/Level': 'Level {0}',
    'UI/Hud/Hp': 'Health',
    'UI/Hud/Xp': 'XP'
  };

  const ZH = {
    'F3/Title': '调试屏幕（F3）',
    'F3/Frame': '帧',
    'F3/Player': '玩家',
    'F3/Engine': '引擎',
    'F3/Petals': '花瓣',
    'F3/Fps': '帧率',
    'F3/FrameMs': '帧耗时',
    'F3/UpdateMs': '逻辑',
    'F3/RenderMs': '渲染',
    'F3/X': 'X 坐标',
    'F3/Y': 'Y 坐标',
    'F3/Region': '复活区',
    'F3/Facing': '朝向',
    'F3/Speed': '当前移速',
    'F3/MaxSpeed': '最大移速',
    'F3/Mode': '模式',
    'F3/Hp': '血量',
    'F3/Invuln': '无敌剩余',
    'F3/Equipped': '装备槽',
    'F3/Mobs': '生物总数',
    'F3/Visible': '屏幕内',
    'F3/Asleep': '休眠',
    'F3/Drops': '掉落卡',
    'F3/Cards': '地面卡',
    'F3/Particles': '粒子',
    'F3/Texts': '飘字',
    'F3/Tick': '快照数',
    'F3/SnapAge': '快照延迟',
    'F3/PredErr': '预测偏差',
    'F3/RotSpeed': '转速',
    'F3/Reload': '装填',
    'F3/Steps': '模拟步/秒',
    'F3/Dead': '已碎',
    'F3/Heap': 'JS 堆',
    'F3/None': '无',
    'F3/Hint': 'F3：开关本屏幕    C：碰撞箱',

    'Touch/Reach': '远距',
    'Touch/Detect': '侦测',
    'Touch/Stick': '移动',

    'Chat/Command/summon/BadParam':
      '参数无效。多节生物支持 [type=normal] 或 [type=long]，例如 /summon 3 common[type=long] 1',

    // ---- /reload <done|redo|pause> ----
    'Chat/Command/reload/Args': '<done|redo|pause>',
    'Chat/Command/reload/Description': '重置、重算或暂停自己花瓣的装填计时',
    'Chat/Command/reload/Usage': '用法：/reload <done|redo|pause>',
    'Chat/Command/reload/None': '没有装备任何带装填属性的花瓣。',
    'Chat/Command/reload/Done': '已将 {0} 个花瓣槽的剩余装填时间归零。',
    'Chat/Command/reload/Redo': '已重新计算 {0} 个花瓣槽的装填时间。',
    'Chat/Command/reload/Paused': '已暂停 {0} 个花瓣槽的装填计时。',
    'Chat/Command/reload/Resumed': '已继续 {0} 个花瓣槽的装填计时。',

    // ---- 花瓣名称：registry 的英文名是 Moon Rock（slug = moon_rock）----
    // 中文没有简化名：卡面与悬浮框都用"月石"
    'Petals/moon_rock/Name': '月石',
    'Petals/moon_rock/FullName': '月石',
    'Petals/moon_rock/Description':
      '这个东西大到能让你的其他花瓣围着它转。不过，你是在哪里找到它的？',

    // ---- 花瓣属性：装备加成（标签色与 Max Mob Rarity 一致）----
    'UI/Petal/RotSpeedLabel': '旋转速度：',
    'UI/Petal/AttackRangeLabel': '攻击距离：',
    'UI/Petal/SightLabel': '视野：',
    'UI/Petal/MaxDamageLabel': '最大伤害：',
    // ---- 花瓣属性：环境幸运值 / 伤害间隔（数值色同 Max Mob Rarity）----
    'UI/Petal/LuckLabel': '幸运：',
    'UI/Petal/IntervalLabel': '间隔：',
    // 回血增幅（Basil）：标签色与 Heal 属性同一支（治疗粉）
    'UI/Petal/HealingBonusLabel': '回血加成：',
    'UI/Mob/MissileHealth': '导弹生命值：',
    'UI/Mob/MissileDamage': '导弹伤害：',
    // ---- 花瓣属性：场地型（Web）----
    'UI/Petal/RadiusLabel': '半径：',
    'UI/Petal/DurationLabel': '持续时间：',

    // ---- 状态效果（卡槽上方的小圆图标）----
    'Status/Web/Name': '蛛网减速',
    'Status/Web/Short': '网',
    'Status/Poison/Name': '中毒',
    'Status/Poison/Short': '☠',
    'Status/HealDown/Name': '减疗',
    'Status/HealDown/Short': '−',
    'Petals/dandelion/Description': '蓬松的花瓣。它击中什么，什么受到的疗程就会变得更差。',
    'Mobs/rock/Description': '一块石头。它做不了什么。',

    'Chat/Sys/BossDestroyed': '{3} 摧毁了 {1} {2}',

    // ---- 全服生成公告（super / eternal 才播）----
    // 中文没有冠词，{0}（A/An）不参与拼接；默认：一只<稀有度><生物名>已在某处生成！
    'Chat/Sys/Spawn/Default': '一只{1}{2}已在某处生成！',
    'Chat/Sys/Spawn/ladybug': '一个红黑相间的身影浮现于地平线之上。',
    'Chat/Sys/Spawn/bee': '巨大的嗡嗡声从远处隐约传来。',
    'Chat/Sys/Spawn/centipede': '远方是一列巨型火车吗？',

    'Mobs/queen_ant/Name': '蚁后',
    'Mobs/queen_ant/Description': '如果你被她追着跑，那你一定干了什么坏事。',
    // Bumble Bee 产出的 Pollen（生物实体，不是花瓣卡）
    'Mobs/pollen_shot/Name': '花粉',
    'Mobs/pollen_shot/Description': '一团飘散的花粉，撞上去会有点疼。',
    // Soil（泥土）：花朵生命上限 / 额外半径
    'UI/Petal/FlowerHealthLabel': '花朵生命值：',
    'UI/Petal/ExtraRadiusLabel': '额外半径：',
    // 合成窗口
    'UI/Craft/Title': '合成',
    'UI/Craft/Button': '合成',
    'UI/Craft/Consume': '消耗5个相同的花瓣来进行一次合成',
    'UI/Craft/FailNote': '失败会损失1~4个花瓣',
    'UI/Craft/Chance': '成功率: {0}%',
    'UI/Craft/ShiftNote': 'Shift + 点击：一次性装入全部剩余卡片（仍需点 Craft 合成）',
    // ---- 准备页（Loading 之后、入服之前） ----
    'UI/Connect/Connecting': 'Connecting',
    'UI/Connect/Ready': 'Ready',
    // ---- 设置窗口：图像 ----
    'UI/Settings/ShowMobHpBar': '显示生物血量条',
    'UI/Settings/ShowFeedback': '显示反馈数值',
    'UI/Settings/ApplyNow': '改动立即生效。',
    // ---- 左上角玩家状态框 ----
    'UI/Level/Up': '升级！现在是 {0} 级。',
    'UI/Level/Short': '{0}级',
    'UI/Level/Level': '等级 {0}',
    'UI/Hud/Hp': '生命',
    'UI/Hud/Xp': '经验'
  };

  I18N.addPack('en_US', EN);
  I18N.addPack('zh_CN', ZH);

  // ---- 原先生成包 assets/i18n/<code>/<code>.js 里独有的【项目自建文案】 ----
  // 语言包改为直接读官方 .txt 之后，这些官方 txt 里没有的键必须落在这里（唯一落点）。
  // 由脚本从旧生成包一次性迁移而来；之后新增文案请直接写在上面的 EN / ZH 里。
  const EN_MOVED = {
    "Chat/Command/Give/Success": "Gave {0}× {1} ({2}) to {3}'s backpack.",
    "Chat/Command/Give/Usage": "Usage: /give <player> <petal_id> <rarity> [count]",
    "Chat/Command/HelpList": "Commands:",
    "Chat/Command/NoReply": "No one to reply to.",
    "Chat/Command/NotBlocked": "{0} is not blocked.",
    "Chat/Command/PrintPlayers": "Players near you: {0}",
    "Chat/Command/RotSpeed/Set": "Petal rotation speed set to {0}.",
    "Chat/Command/RotSpeed/Usage": "Usage: /rot-speed <0.0 - 1.0>",
    "Chat/Command/Unavailable": "This command is temporarily unavailable.",
    "Chat/Command/Unblocked": "Unblocked {0}.",
    "Chat/Command/UnblockedAll": "Unblocked everyone.",
    "Chat/Command/Unknown": "Unknown command.",
    "Chat/Command/WhisperUsage": "Usage: /whisper <player> [message]",
    "Chat/Command/init/Args": "<map>",
    "Chat/Command/init/BadMap": "Invalid map. Current map: {0}",
    "Chat/Command/init/Description": "Initialize the map: pre-spawn mobs from the map's spawn table",
    "Chat/Command/init/Done": "Initialized {0}: spawned {1} mob(s) (target {2}).",
    "Chat/Command/init/NoMap": "No map is loaded.",
    "Chat/Command/kill-mob/Args": "<mob_id> <rarity|all> <near|all> [count]",
    "Chat/Command/kill-mob/BadCount": "Count is required (>0) when using 'near'.",
    "Chat/Command/kill-mob/BadMobId": "Invalid mob id.",
    "Chat/Command/kill-mob/BadRarity": "Invalid rarity (use a rarity or 'all').",
    "Chat/Command/kill-mob/BadScope": "Scope must be 'near' or 'all'.",
    "Chat/Command/kill-mob/Description": "Kill mobs by id and rarity (near/all)",
    "Chat/Command/kill-mob/Done": "Killed {0} mob(s).",
    "Chat/Command/kill/Args": "<player>",
    "Chat/Command/kill/Description": "Kill the specified player",
    "Chat/Command/kill/Done": "Killed {0}.",
    "Chat/Command/resphere/Args": "",
    "Chat/Command/resphere/Description": "Respawn in place (only when dead)",
    "Chat/Command/resphere/Done": "Respawned in place.",
    "Chat/Command/speed/Args": "<multiplier>",
    "Chat/Command/speed/Description": "Set the flower's max movement speed (x default)",
    "Chat/Command/speed/Set": "Movement speed set to {0}x default.",
    "Chat/Command/speed/Usage": "Usage: /speed <multiplier> (0.1 - 10)",
    "Chat/Command/summon/Args": "<mob_id> <rarity> <count>",
    "Chat/Command/summon/BadCount": "Invalid count.",
    "Chat/Command/summon/BadMobId": "Invalid mob id.",
    "Chat/Command/summon/BadRarity": "Invalid rarity.",
    "Chat/Command/summon/Description": "Summon a mob by id and rarity at your position",
    "Chat/Command/summon/Done": "Mobs summoned.",
    "Chat/Command/sure/Args": "",
    "Chat/Command/sure/Description": "Confirm a multi-step command",
    "Chat/Command/sure/Nothing": "Nothing to confirm.",
    "Chat/Command/tp/Args": "<x> <y>",
    "Chat/Command/tp/Blocked": "Walk there if you can.",
    "Chat/Command/tp/Description": "Mark a point on the map to teleport to (confirm with /sure)",
    "Chat/Command/tp/Done": "Teleported to ({0}, {1}).",
    "Chat/Command/tp/Pending": "Teleport to ({0}, {1})? Type /sure to confirm.",
    "Chat/Command/tp/Usage": "Usage: /tp <x> <y>",
    "Chat/CommandError/GiveInvalidCount": "Count must be a positive integer (1-999).",
    "Chat/CommandError/GiveInvalidPetal": "Unknown petal id: {0}",
    "Chat/CommandError/GiveInvalidRarity": "Unknown rarity: {0}. Valid: {1}",
    "Chat/CommandError/GivePlayerNotFound": "Player \"{0}\" not found.",
    "UI/Close": "Close",
    "UI/MobGallery/Count": "Mobs: {0}/{1}",
    "UI/MobGallery/XPReward": "XP Reward",
    "UI/Petal/MaxMobRarityLabel": "Max Mob Rarity:",
    "UI/Settings/CreditsBy": "Powered by VP_xudon",
    "UI/Settings/CreditsGithub": "Github",
    "UI/Settings/Debug": "Debug mode",
    "UI/Settings/GraphicsNote": "More options coming soon.",
    "UI/Settings/KeyboardMove": "Keyboard movement",
    "UI/Settings/MouseNote": "Unchecked: the flower follows the mouse cursor.",
    "UI/Settings/Restart": "Restart the game to apply.",
    "UI/Settings/Tab/Controls": "Controls",
    "UI/Settings/Tab/Credits": "Credits",
    "UI/Settings/Tab/Game": "Game",
    "UI/Settings/Tab/Graphics": "Graphics"
  };
  const ZH_MOVED = {
    "Chat/Command/Give/Success": "已给予 {3} {0}× {1}（{2}）。",
    "Chat/Command/Give/Usage": "用法：/give <玩家> <花瓣ID> <稀有度> [数量]",
    "Chat/Command/HelpList": "指令列表：",
    "Chat/Command/NoReply": "没有可回复的对象。",
    "Chat/Command/NotBlocked": "{0} 不在屏蔽列表中。",
    "Chat/Command/PrintPlayers": "你附近的玩家：{0}",
    "Chat/Command/RotSpeed/Set": "花瓣转速已设为 {0}。",
    "Chat/Command/RotSpeed/Usage": "用法：/rot-speed <0.0 - 1.0>",
    "Chat/Command/Unavailable": "该指令暂不可用。",
    "Chat/Command/Unblocked": "已取消屏蔽 {0}。",
    "Chat/Command/UnblockedAll": "已取消屏蔽所有人。",
    "Chat/Command/Unknown": "未知指令。",
    "Chat/Command/WhisperUsage": "用法：/whisper <玩家> [消息]",
    "Chat/Command/init/Args": "<地图名>",
    "Chat/Command/init/BadMap": "地图无效。当前地图：{0}",
    "Chat/Command/init/Description": "初始化地图：按地图生成表预先生成生物",
    "Chat/Command/init/Done": "已初始化 {0}：生成 {1} 只生物（目标 {2}）。",
    "Chat/Command/init/NoMap": "尚未加载地图。",
    "Chat/Command/kill-mob/Args": "<生物id> <稀有度|all> <near|all> [数量]",
    "Chat/Command/kill-mob/BadCount": "使用 near 时数量必填且 >0。",
    "Chat/Command/kill-mob/BadMobId": "无效生物ID。",
    "Chat/Command/kill-mob/BadRarity": "无效稀有度（填稀有度或 all）。",
    "Chat/Command/kill-mob/BadScope": "范围必须为 near 或 all。",
    "Chat/Command/kill-mob/Description": "按id与稀有度击杀生物（near/all）",
    "Chat/Command/kill-mob/Done": "已击杀 {0} 只生物。",
    "Chat/Command/kill/Done": "已杀死 {0}。",
    "Chat/Command/resphere/Args": "",
    "Chat/Command/resphere/Description": "原地复活（仅死亡时有效）",
    "Chat/Command/resphere/Done": "已原地复活。",
    "Chat/Command/speed/Args": "<倍数>",
    "Chat/Command/speed/Description": "设置主人物最高移动速度（默认速度的倍数）",
    "Chat/Command/speed/Set": "移动速度已设为默认的 {0} 倍。",
    "Chat/Command/speed/Usage": "用法：/speed <倍数>（0.1 - 10）",
    "Chat/Command/summon/Args": "<生物id> <稀有度> <数量>",
    "Chat/Command/summon/BadCount": "无效数量。",
    "Chat/Command/summon/BadMobId": "无效生物ID。",
    "Chat/Command/summon/BadRarity": "无效稀有度。",
    "Chat/Command/summon/Description": "在当前位置召唤指定id与稀有度的生物",
    "Chat/Command/summon/Done": "已召唤生物。",
    "Chat/Command/sure/Args": "",
    "Chat/Command/sure/Description": "确认一些多步骤指令",
    "Chat/Command/sure/Nothing": "当前没有待确认的指令。",
    "Chat/Command/tp/Args": "<x> <y>",
    "Chat/Command/tp/Blocked": "你要是能去你自己走着去吧。",
    "Chat/Command/tp/Description": "在地图上标记传送目标点（用 /sure 确认）",
    "Chat/Command/tp/Done": "已传送到（{0}, {1}）。",
    "Chat/Command/tp/Pending": "传送到（{0}, {1}）？输入 /sure 确认。",
    "Chat/Command/tp/Usage": "用法：/tp <x> <y>",
    "Chat/CommandError/GiveInvalidCount": "数量必须为正整数（1-999）。",
    "Chat/CommandError/GiveInvalidPetal": "未知的花瓣ID：{0}",
    "Chat/CommandError/GiveInvalidRarity": "未知的稀有度：{0}。可用值：{1}",
    "Chat/CommandError/GivePlayerNotFound": "未找到玩家“{0}”。",
    "UI/Close": "关闭",
    "UI/MobGallery/Count": "生物：{0}/{1}",
    "UI/MobGallery/XPReward": "经验奖励",
    "UI/Petal/MaxMobRarityLabel": "最高生物稀有度：",
    "UI/Settings/CreditsBy": "Powered by VP_xudon",
    "UI/Settings/CreditsGithub": "Github",
    "UI/Settings/Debug": "调试模式",
    "UI/Settings/GraphicsNote": "更多选项即将推出。",
    "UI/Settings/KeyboardMove": "键盘移动",
    "UI/Settings/MouseNote": "不勾选：花朵跟随鼠标指针移动。",
    "UI/Settings/Restart": "重启游戏后生效。",
    "UI/Settings/Tab/Controls": "操作",
    "UI/Settings/Tab/Credits": "鸣谢",
    "UI/Settings/Tab/Game": "游戏",
    "UI/Settings/Tab/Graphics": "画面"
  };
  I18N.addPack('en_US', EN_MOVED);
  I18N.addPack('zh_CN', ZH_MOVED);
})();
