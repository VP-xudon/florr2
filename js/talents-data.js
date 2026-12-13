// 天赋树数据（唯一来源）
//
// 【加天赋只需要改这个文件】：往 TALENTS 里加一条 + 在 LAYOUT 里给个坐标，
// UI（js/ui/talents-ui.js）、存档（server/db.js 的 sanitizeState）、
// 购买校验（js/net/talents.js）和效果（Player.recompute）都会自动认。
//
// 字段说明：
//   key     天赋标识（存档里用的就是这个）
//   name    显示名
//   x / y   天赋大图上的坐标（花心在 0,0）
//   wired   效果是否已接进引擎；false = 数据/UI 有，但只展示不生效
//   tiers[] 逐级：rarity(标志色) / cost(TP) / desc(悬浮说明) / req(前置) / effect(数值)
//     · req = { key, level }，level 是"需要把那个天赋买到第几级"
//     · effect 是该级的【绝对值或倍率】，不是增量
//
// 数据来源：https://official-florio.fandom.com/wiki/Talents（2026-12 抓取）
'use strict';

const TALENT_RARITIES = ['common', 'unusual', 'rare', 'epic', 'legendary', 'mythic', 'ultra', 'super', 'eternal'];

const TALENTS = [
 {
  "key": "petalHealth",
  "name": "Petal Health",
  "x": 244,
  "y": 56,
  "angle": 0.2243994752564138,
  "r0": 250,
  "wired": true,
  "tiers": [
   {
    "rarity": "common",
    "cost": 2,
    "desc": "Increases Petal Health from 100% to 115%.",
    "req": null,
    "effect": 1.15
   },
   {
    "rarity": "unusual",
    "cost": 4,
    "desc": "Increases Petal Health from 115% to 132.25%.",
    "req": {
     "key": "petalHealth",
     "level": 1
    },
    "effect": 1.3225
   },
   {
    "rarity": "rare",
    "cost": 6,
    "desc": "Increases Petal Health from 132.25% to 152.09%.",
    "req": {
     "key": "petalHealth",
     "level": 2
    },
    "effect": 1.5209
   },
   {
    "rarity": "epic",
    "cost": 8,
    "desc": "Increases Petal Health from 152.09% to 174.9%.",
    "req": {
     "key": "petalHealth",
     "level": 3
    },
    "effect": 1.749
   },
   {
    "rarity": "legendary",
    "cost": 10,
    "desc": "Increases Petal Health from 174.9% to 201.14%.",
    "req": {
     "key": "petalHealth",
     "level": 4
    },
    "effect": 2.0114
   },
   {
    "rarity": "mythic",
    "cost": 12,
    "desc": "Increases Petal Health from 201.14% to 231.31%.",
    "req": {
     "key": "petalHealth",
     "level": 5
    },
    "effect": 2.3131
   },
   {
    "rarity": "ultra",
    "cost": 14,
    "desc": "Increases Petal Health from 231.31% to 266%.",
    "req": {
     "key": "petalHealth",
     "level": 6
    },
    "effect": 2.66
   },
   {
    "rarity": "super",
    "cost": 16,
    "desc": "Increases Petal Health from 266% to 305.9%.",
    "req": {
     "key": "petalHealth",
     "level": 7
    },
    "effect": 3.059
   },
   {
    "rarity": "eternal",
    "cost": 18,
    "desc": "Increases Petal Health from 305.9% to 404.56%.",
    "req": {
     "key": "petalHealth",
     "level": 8
    },
    "effect": 4.0456
   }
  ]
 },
 {
  "key": "loadout",
  "name": "Loadout",
  "x": 0,
  "y": -250,
  "angle": -1.5707963267948966,
  "r0": 250,
  "wired": true,
  "tiers": [
   {
    "rarity": "common",
    "cost": 3,
    "desc": "Enables a 6th loadout slot to equip petals.",
    "req": null,
    "effect": 1
   },
   {
    "rarity": "unusual",
    "cost": 6,
    "desc": "Enables a 7th loadout slot to equip petals.",
    "req": {
     "key": "loadout",
     "level": 1
    },
    "effect": 2
   },
   {
    "rarity": "rare",
    "cost": 9,
    "desc": "Enables a 8th loadout slot to equip petals.",
    "req": {
     "key": "loadout",
     "level": 2
    },
    "effect": 3
   },
   {
    "rarity": "epic",
    "cost": 12,
    "desc": "Enables a 9th loadout slot to equip petals.",
    "req": {
     "key": "loadout",
     "level": 3
    },
    "effect": 4
   },
   {
    "rarity": "legendary",
    "cost": 15,
    "desc": "Enables a 10th loadout slot to equip petals.",
    "req": {
     "key": "loadout",
     "level": 4
    },
    "effect": 5
   }
  ]
 },
 {
  "key": "antennae",
  "name": "Antennae",
  "x": 102,
  "y": -331,
  "angle": -1.2715970264530114,
  "r0": 346,
  "wired": true,
  "tiers": [
   {
    "rarity": "rare",
    "cost": 1,
    "desc": "Increases vision range by 25%.",
    "req": {
     "key": "loadout",
     "level": 1
    },
    "effect": 0.25
   },
   {
    "rarity": "epic",
    "cost": 3,
    "desc": "Increases extra vision range from 25% to 50%.",
    "req": {
     "key": "antennae",
     "level": 1
    },
    "effect": 0.5
   },
   {
    "rarity": "legendary",
    "cost": 5,
    "desc": "Increases extra vision range from 50% to 100%.",
    "req": {
     "key": "antennae",
     "level": 2
    },
    "effect": 1
   }
  ]
 },
 {
  "key": "reach",
  "name": "Reach",
  "x": 195,
  "y": -286,
  "angle": -0.9723977261111264,
  "r0": 346,
  "wired": true,
  "tiers": [
   {
    "rarity": "rare",
    "cost": 3,
    "desc": "Increases petal Attack Range by 50.",
    "req": {
     "key": "loadout",
     "level": 2
    },
    "effect": 50
   },
   {
    "rarity": "mythic",
    "cost": 6,
    "desc": "Increases petal Attack Range by 50.",
    "req": {
     "key": "reach",
     "level": 1
    },
    "effect": 100
   },
   {
    "rarity": "super",
    "cost": 9,
    "desc": "Increases petal Attack Range by 50.",
    "req": {
     "key": "reach",
     "level": 2
    },
    "effect": 150
   }
  ]
 },
 {
  "key": "duplicator",
  "name": "Duplicator",
  "x": 271,
  "y": -216,
  "angle": -0.6731984257692414,
  "r0": 346,
  "wired": false,
  "tiers": [
   {
    "rarity": "legendary",
    "cost": 10,
    "desc": "Adds an extra copy for petals that have at least 2 copies.",
    "req": {
     "key": "loadout",
     "level": 4
    }
   },
   {
    "rarity": "ultra",
    "cost": 20,
    "desc": "Adds an extra copy for petals that have at least 2 copies.",
    "req": {
     "key": "duplicator",
     "level": 1
    }
   },
   {
    "rarity": "super",
    "cost": 30,
    "desc": "Adds an extra copy for the left-most petal in the loadout.",
    "req": {
     "key": "duplicator",
     "level": 2
    }
   },
   {
    "rarity": "eternal",
    "cost": 40,
    "desc": "Allows the previous talent to affect eternal and {{R|et}} petals.",
    "req": {
     "key": "duplicator",
     "level": 3
    }
   }
  ]
 },
 {
  "key": "magnetism",
  "name": "Magnetism",
  "x": 322,
  "y": -126,
  "angle": -0.37399912542735625,
  "r0": 346,
  "wired": true,
  "tiers": [
   {
    "rarity": "mythic",
    "cost": 15,
    "desc": "Increases petal pick up range by 1000 while alive.",
    "req": {
     "key": "loadout",
     "level": 5
    },
    "effect": 1000
   }
  ]
 },
 {
  "key": "reload",
  "name": "Reload",
  "x": -108,
  "y": 225,
  "angle": 2.019595277307724,
  "r0": 250,
  "wired": true,
  "tiers": [
   {
    "rarity": "common",
    "cost": 2,
    "desc": "Decreases reload time for petals by -10%.Decreases minimum reload time when swapping petals from 2.5s to 2.0s.",
    "req": null,
    "effect": 0.1
   },
   {
    "rarity": "unusual",
    "cost": 6,
    "desc": "Decreases reload time for petals from -10% to -19%.Decreases minimum reload time when swapping petals from 2.0s to 1.5s.",
    "req": {
     "key": "reload",
     "level": 1
    },
    "effect": 0.19
   },
   {
    "rarity": "rare",
    "cost": 10,
    "desc": "Decreases reload time for petals from -19% to -27.1%.Decreases minimum reload time when swapping petals from 1.5s to 1.0s.",
    "req": {
     "key": "reload",
     "level": 2
    },
    "effect": 0.271
   },
   {
    "rarity": "epic",
    "cost": 12,
    "desc": "Decreases reload time for petals from -27.1% to -34.39%.Decreases minimum reload time when swapping petals from 1.0s to 0.5s.",
    "req": {
     "key": "reload",
     "level": 3
    },
    "effect": 0.3439
   },
   {
    "rarity": "legendary",
    "cost": 16,
    "desc": "Decreases reload time for petals from -34.39% to -47.51%.Decreases minimum reload time when swapping petals from 0.5s to 0.0s.",
    "req": {
     "key": "reload",
     "level": 4
    },
    "effect": 0.4751
   },
   {
    "rarity": "mythic",
    "cost": 20,
    "desc": "Decreases reload time for petals from -47.51% to -58.01%.",
    "req": {
     "key": "reload",
     "level": 5
    },
    "effect": 0.5801
   },
   {
    "rarity": "ultra",
    "cost": 24,
    "desc": "Decreases reload time for petals from -58.01% to -66.41%.",
    "req": {
     "key": "reload",
     "level": 6
    },
    "effect": 0.6641
   },
   {
    "rarity": "super",
    "cost": 28,
    "desc": "Decreases reload time for petals from -66.41% to -73.13%.",
    "req": {
     "key": "reload",
     "level": 7
    },
    "effect": 0.7313
   },
   {
    "rarity": "eternal",
    "cost": 32,
    "desc": "Decreases reload time for petals from -73.13% to -81.19%.",
    "req": {
     "key": "reload",
     "level": 8
    },
    "effect": 0.8119
   }
  ]
 },
 {
  "key": "petalRotation",
  "name": "Petal Rotation",
  "x": -37,
  "y": 247,
  "angle": 1.7203959769658392,
  "r0": 250,
  "wired": true,
  "tiers": [
   {
    "rarity": "common",
    "cost": 1,
    "desc": "Increases petal Rotation Speed from 2.5 to 3.1 rad/s.",
    "req": null,
    "effect": 3.1
   },
   {
    "rarity": "unusual",
    "cost": 2,
    "desc": "Increases petal Rotation Speed from 3.1 to 3.7 rad/s.",
    "req": {
     "key": "petalRotation",
     "level": 1
    },
    "effect": 3.7
   },
   {
    "rarity": "rare",
    "cost": 3,
    "desc": "Increases petal Rotation Speed from 3.7 to 4.3 rad/s.",
    "req": {
     "key": "petalRotation",
     "level": 2
    },
    "effect": 4.3
   },
   {
    "rarity": "epic",
    "cost": 4,
    "desc": "Increases petal Rotation Speed from 4.3 to 4.9 rad/s.",
    "req": {
     "key": "petalRotation",
     "level": 3
    },
    "effect": 4.9
   },
   {
    "rarity": "legendary",
    "cost": 5,
    "desc": "Increases petal Rotation Speed from 4.9 to 5.5 rad/s.",
    "req": {
     "key": "petalRotation",
     "level": 4
    },
    "effect": 5.5
   }
  ]
 },
 {
  "key": "health",
  "name": "Health",
  "x": 249,
  "y": -19,
  "angle": -0.07479982508547112,
  "r0": 250,
  "wired": true,
  "tiers": [
   {
    "rarity": "common",
    "cost": 2,
    "desc": "Increases base Flower Health by 25%.",
    "req": null,
    "effect": 1.25
   },
   {
    "rarity": "unusual",
    "cost": 5,
    "desc": "Increases base Flower Health from 130% to 169%.",
    "req": {
     "key": "health",
     "level": 1
    },
    "effect": 1.69
   },
   {
    "rarity": "rare",
    "cost": 8,
    "desc": "Increases base Flower Health from 169% to 220%.",
    "req": {
     "key": "health",
     "level": 2
    },
    "effect": 2.2
   },
   {
    "rarity": "epic",
    "cost": 11,
    "desc": "Increases base Flower Health from 220% to 286%.",
    "req": {
     "key": "health",
     "level": 3
    },
    "effect": 2.86
   },
   {
    "rarity": "legendary",
    "cost": 14,
    "desc": "Increases base Flower Health from 286% to 371%.",
    "req": {
     "key": "health",
     "level": 4
    },
    "effect": 3.71
   },
   {
    "rarity": "mythic",
    "cost": 17,
    "desc": "Increases base Flower Health from 371% to 483%.",
    "req": {
     "key": "health",
     "level": 5
    },
    "effect": 4.83
   },
   {
    "rarity": "ultra",
    "cost": 20,
    "desc": "Increases base Flower Health from 483% to 627%.",
    "req": {
     "key": "health",
     "level": 6
    },
    "effect": 6.27
   },
   {
    "rarity": "super",
    "cost": 21,
    "desc": "Increases base Flower Health from 627% to 816%.",
    "req": {
     "key": "health",
     "level": 7
    },
    "effect": 8.16
   },
   {
    "rarity": "eternal",
    "cost": 24,
    "desc": "Increases base Flower Health from 816% to 1060%.",
    "req": {
     "key": "health",
     "level": 8
    },
    "effect": 10.6
   }
  ]
 },
 {
  "key": "secondChance",
  "name": "Second Chance",
  "x": 300,
  "y": 173,
  "angle": 0.5235987755982991,
  "r0": 346,
  "wired": false,
  "tiers": [
   {
    "rarity": "legendary",
    "cost": 10,
    "desc": "Prevents death for 0.3s upon taking fatal damage. Has a 60s cooldown.",
    "req": {
     "key": "health",
     "level": 3
    }
   },
   {
    "rarity": "mythic",
    "cost": 20,
    "desc": "Increases duration to 1.5s, decreases cooldown to 30s.",
    "req": {
     "key": "secondChance",
     "level": 1
    }
   }
  ]
 },
 {
  "key": "medic",
  "name": "Medic",
  "x": 170,
  "y": 183,
  "angle": 0.8227980759401841,
  "r0": 250,
  "wired": false,
  "tiers": [
   {
    "rarity": "common",
    "cost": 2,
    "desc": "Increases Healing from your petals from 100% to 115%.Affects allies healed by your petals.",
    "req": null
   },
   {
    "rarity": "unusual",
    "cost": 5,
    "desc": "Increases Healing from your petals from 115% to 132.25%.Affects allies healed by your petals.",
    "req": {
     "key": "medic",
     "level": 1
    }
   },
   {
    "rarity": "rare",
    "cost": 8,
    "desc": "Increases Healing from your petals from 132.25% to 152.09%.Affects allies healed by your petals.",
    "req": {
     "key": "medic",
     "level": 2
    }
   },
   {
    "rarity": "epic",
    "cost": 11,
    "desc": "Increases Healing from your petals from 152.09% to 174.9%.Affects allies healed by your petals.",
    "req": {
     "key": "medic",
     "level": 3
    }
   },
   {
    "rarity": "legendary",
    "cost": 14,
    "desc": "Increases Healing from your petals from 174.9% to 201.14%.Affects allies healed by your petals.",
    "req": {
     "key": "medic",
     "level": 4
    }
   },
   {
    "rarity": "mythic",
    "cost": 17,
    "desc": "Increases Healing from your petals from 201.14% to 231.31%.Affects allies healed by your petals.",
    "req": {
     "key": "medic",
     "level": 5
    }
   },
   {
    "rarity": "ultra",
    "cost": 20,
    "desc": "Increases Healing from your petals from 231.31% to 266%.Affects allies healed by your petals.",
    "req": {
     "key": "medic",
     "level": 6
    }
   },
   {
    "rarity": "super",
    "cost": 23,
    "desc": "Increases Healing from your petals from 266% to 305.9%.Affects allies healed by your petals.",
    "req": {
     "key": "medic",
     "level": 7
    }
   },
   {
    "rarity": "eternal",
    "cost": 26,
    "desc": "Increases Healing from your petals from 305.9% to 404.56%.Affects allies healed by your petals.",
    "req": {
     "key": "medic",
     "level": 8
    }
   }
  ]
 },
 {
  "key": "summoner",
  "name": "Summoner",
  "x": -74,
  "y": -239,
  "angle": 4.413189680042805,
  "r0": 250,
  "wired": false,
  "tiers": [
   {
    "rarity": "common",
    "cost": 2,
    "desc": "Increases Health of summoned mobs from 100% to 115%.",
    "req": null
   },
   {
    "rarity": "unusual",
    "cost": 5,
    "desc": "Increases Health of summoned mobs from 115% to 132.25%.",
    "req": {
     "key": "summoner",
     "level": 1
    }
   },
   {
    "rarity": "rare",
    "cost": 8,
    "desc": "Increases Health of summoned mobs from 132.25% to 152.09%.",
    "req": {
     "key": "summoner",
     "level": 2
    }
   },
   {
    "rarity": "epic",
    "cost": 11,
    "desc": "Increases Health of summoned mobs from 152.09% to 174.9%.",
    "req": {
     "key": "summoner",
     "level": 3
    }
   },
   {
    "rarity": "legendary",
    "cost": 14,
    "desc": "Increases Health of summoned mobs from 174.9% to 201.14%.",
    "req": {
     "key": "summoner",
     "level": 4
    }
   },
   {
    "rarity": "mythic",
    "cost": 17,
    "desc": "Increases Health of summoned mobs from 201.14% to 231.31%.",
    "req": {
     "key": "summoner",
     "level": 5
    }
   },
   {
    "rarity": "ultra",
    "cost": 20,
    "desc": "Increases Health of summoned mobs from 231.31% to 266%.",
    "req": {
     "key": "summoner",
     "level": 6
    }
   },
   {
    "rarity": "super",
    "cost": 23,
    "desc": "Increases Health of summoned mobs from 266% to 305.9%.",
    "req": {
     "key": "summoner",
     "level": 7
    }
   },
   {
    "rarity": "eternal",
    "cost": 26,
    "desc": "Increases Health of summoned mobs from 305.9% to 404.56%.",
    "req": {
     "key": "summoner",
     "level": 8
    }
   }
  ]
 },
 {
  "key": "sharpEdges",
  "name": "Sharp Edges",
  "x": 108,
  "y": 225,
  "angle": 1.121997376282069,
  "r0": 250,
  "wired": true,
  "tiers": [
   {
    "rarity": "common",
    "cost": 2,
    "desc": "Increases Body Damage by 38%.",
    "req": null,
    "effect": 1.38
   },
   {
    "rarity": "unusual",
    "cost": 3,
    "desc": "Increases Body Damage by 38%.",
    "req": {
     "key": "sharpEdges",
     "level": 1
    },
    "effect": 1.9044
   },
   {
    "rarity": "rare",
    "cost": 4,
    "desc": "Increases Body Damage by 38%.",
    "req": {
     "key": "sharpEdges",
     "level": 2
    },
    "effect": 2.6281
   },
   {
    "rarity": "epic",
    "cost": 5,
    "desc": "Increases Body Damage by 38%.",
    "req": {
     "key": "sharpEdges",
     "level": 3
    },
    "effect": 3.6267
   },
   {
    "rarity": "legendary",
    "cost": 6,
    "desc": "Increases Body Damage by 38%.",
    "req": {
     "key": "sharpEdges",
     "level": 4
    },
    "effect": 5.0049
   },
   {
    "rarity": "mythic",
    "cost": 7,
    "desc": "Increases Body Damage by 38%.",
    "req": {
     "key": "sharpEdges",
     "level": 5
    },
    "effect": 6.9067
   },
   {
    "rarity": "ultra",
    "cost": 8,
    "desc": "Increases Body Damage by 38%.",
    "req": {
     "key": "sharpEdges",
     "level": 6
    },
    "effect": 9.5313
   },
   {
    "rarity": "super",
    "cost": 9,
    "desc": "Increases Body Damage by 38%.",
    "req": {
     "key": "sharpEdges",
     "level": 7
    },
    "effect": 13.1532
   }
  ]
 },
 {
  "key": "bodyToxicity",
  "name": "Body Toxicity",
  "x": -345,
  "y": -26,
  "angle": 3.2163924786752647,
  "r0": 346,
  "wired": false,
  "tiers": [
   {
    "rarity": "ultra",
    "cost": 10,
    "desc": "When colliding with an enemy, deals additional damage equal to 0.6x Body Damage as Poison over 1 seconds.",
    "req": {
     "key": "sharpEdges",
     "level": 6
    }
   }
  ]
 },
 {
  "key": "luck",
  "name": "Luck",
  "x": -170,
  "y": 183,
  "angle": 2.3187945776496095,
  "r0": 250,
  "wired": true,
  "tiers": [
   {
    "rarity": "common",
    "cost": 2,
    "desc": "Increases Luck by 0.1.Luck is used by specific petals to change their stats. Luck also increases the rarity of mobs that spawn around you.",
    "req": null,
    "effect": 0.1
   },
   {
    "rarity": "unusual",
    "cost": 3,
    "desc": "Increases Luck by 0.15.Luck is used by specific petals to change their stats. Luck also increases the rarity of mobs that spawn around you.",
    "req": {
     "key": "luck",
     "level": 1
    },
    "effect": 0.15
   },
   {
    "rarity": "rare",
    "cost": 4,
    "desc": "Increases Luck by 0.2.Luck is used by specific petals to change their stats. Luck also increases the rarity of mobs that spawn around you.",
    "req": {
     "key": "luck",
     "level": 2
    },
    "effect": 0.2
   },
   {
    "rarity": "epic",
    "cost": 5,
    "desc": "Increases Luck by 0.25.Luck is used by specific petals to change their stats. Luck also increases the rarity of mobs that spawn around you.",
    "req": {
     "key": "luck",
     "level": 3
    },
    "effect": 0.25
   },
   {
    "rarity": "legendary",
    "cost": 6,
    "desc": "Increases Luck by 0.3.Luck is used by specific petals to change their stats. Luck also increases the rarity of mobs that spawn around you.",
    "req": {
     "key": "luck",
     "level": 4
    },
    "effect": 0.3
   },
   {
    "rarity": "mythic",
    "cost": 7,
    "desc": "Increases Luck by 0.35.Luck is used by specific petals to change their stats. Luck also increases the rarity of mobs that spawn around you.",
    "req": {
     "key": "luck",
     "level": 5
    },
    "effect": 0.35
   },
   {
    "rarity": "ultra",
    "cost": 8,
    "desc": "Increases Luck by 0.4.Luck is used by specific petals to change their stats. Luck also increases the rarity of mobs that spawn around you.",
    "req": {
     "key": "luck",
     "level": 6
    },
    "effect": 0.4
   },
   {
    "rarity": "super",
    "cost": 9,
    "desc": "Increases Luck by 0.45.Luck is used by specific petals to change their stats. Luck also increases the rarity of mobs that spawn around you.",
    "req": {
     "key": "luck",
     "level": 7
    },
    "effect": 0.45
   },
   {
    "rarity": "eternal",
    "cost": 10,
    "desc": "Increases Luck by 0.5.Luck is used by specific petals to change their stats. Luck also increases the rarity of mobs that spawn around you.",
    "req": {
     "key": "luck",
     "level": 8
    },
    "effect": 0.5
   }
  ]
 },
 {
  "key": "poison",
  "name": "Poison",
  "x": -217,
  "y": 125,
  "angle": 2.617993877991495,
  "r0": 250,
  "wired": false,
  "tiers": [
   {
    "rarity": "common",
    "cost": 1,
    "desc": "Increases all Poison damage by 6.25%.",
    "req": null
   },
   {
    "rarity": "unusual",
    "cost": 2,
    "desc": "Increases all Poison damage by 6.25%.",
    "req": {
     "key": "poison",
     "level": 1
    }
   },
   {
    "rarity": "rare",
    "cost": 3,
    "desc": "Increases all Poison damage by 6.25%.",
    "req": {
     "key": "poison",
     "level": 2
    }
   }
  ]
 },
 {
  "key": "concentratedPoison",
  "name": "Concentrated Poison",
  "x": -337,
  "y": 77,
  "angle": 2.9171931783333793,
  "r0": 346,
  "wired": false,
  "tiers": [
   {
    "rarity": "super",
    "cost": 15,
    "desc": "Increases Poison damage per second by 20%.Decreases Poison duration by 16.7%.",
    "req": {
     "key": "poison",
     "level": 3
    }
   }
  ]
 },
 {
  "key": "salvaging",
  "name": "Salvaging",
  "x": -141,
  "y": -207,
  "angle": 4.11399037970092,
  "r0": 250,
  "wired": false,
  "tiers": [
   {
    "rarity": "epic",
    "cost": 2,
    "desc": "Petals destroyed from crafting will now be absorbed for 1% of their XP.",
    "req": {
     "key": "crafting",
     "level": 1
    }
   },
   {
    "rarity": "legendary",
    "cost": 3,
    "desc": "Increases the absorbed XP from petals destroyed during crafting to 2%.",
    "req": {
     "key": "salvaging",
     "level": 1
    }
   },
   {
    "rarity": "mythic",
    "cost": 4,
    "desc": "Increases the absorbed XP from petals destroyed during crafting to 3%.",
    "req": {
     "key": "salvaging",
     "level": 2
    }
   },
   {
    "rarity": "ultra",
    "cost": 5,
    "desc": "Increases the absorbed XP from petals destroyed during crafting to 4%.",
    "req": {
     "key": "salvaging",
     "level": 3
    }
   },
   {
    "rarity": "super",
    "cost": 6,
    "desc": "Increases the absorbed XP from petals destroyed during crafting to 5%.",
    "req": {
     "key": "salvaging",
     "level": 4
    }
   }
  ]
 },
 {
  "key": "crafting",
  "name": "Crafting",
  "x": -233,
  "y": -91,
  "angle": 3.51559177901715,
  "r0": 250,
  "wired": false,
  "tiers": [
   {
    "rarity": "unusual",
    "cost": 1,
    "desc": "Unlocks the ability to craft unusual petals.",
    "req": null
   },
   {
    "rarity": "rare",
    "cost": 2,
    "desc": "Unlocks the ability to craft rare petals.",
    "req": {
     "key": "crafting",
     "level": 1
    }
   },
   {
    "rarity": "epic",
    "cost": 3,
    "desc": "Unlocks the ability to craft epic petals.",
    "req": {
     "key": "crafting",
     "level": 2
    }
   },
   {
    "rarity": "legendary",
    "cost": 4,
    "desc": "Unlocks the ability to craft legendary petals.",
    "req": {
     "key": "crafting",
     "level": 3
    }
   },
   {
    "rarity": "mythic",
    "cost": 5,
    "desc": "Unlocks the ability to craft mythic petals.",
    "req": {
     "key": "crafting",
     "level": 4
    }
   },
   {
    "rarity": "ultra",
    "cost": 6,
    "desc": "Unlocks the ability to craft ultra petals.",
    "req": {
     "key": "crafting",
     "level": 5
    }
   },
   {
    "rarity": "super",
    "cost": 7,
    "desc": "Unlocks the ability to craft super petals.",
    "req": {
     "key": "crafting",
     "level": 6
    }
   }
  ]
 },
 {
  "key": "talentedCrafting",
  "name": "Talented Crafting",
  "x": -271,
  "y": -216,
  "angle": 3.8147910793590345,
  "r0": 346,
  "wired": false,
  "tiers": [
   {
    "rarity": "legendary",
    "cost": 5,
    "desc": "Increases craft chance of all rarities to 1.1x of the base chance.",
    "req": {
     "key": "crafting",
     "level": 2
    }
   },
   {
    "rarity": "mythic",
    "cost": 10,
    "desc": "Increases craft chance of all rarities to 1.2x of the base chance.",
    "req": {
     "key": "talentedCrafting",
     "level": 1
    }
   }
  ]
 },
 {
  "key": "rigidBody",
  "name": "Rigid Body",
  "x": 52,
  "y": 342,
  "angle": 1.4211966766239543,
  "r0": 346,
  "wired": false,
  "tiers": [
   {
    "rarity": "ultra",
    "cost": 5,
    "desc": "Removes knockback from collisions between mobs.",
    "req": {
     "key": "sharpEdges",
     "level": 5
    }
   }
  ]
 }
];

// ---- 统一查询入口（所有消费方只走这几个函数，别自己去翻数组）----
const Talents = {
  list: TALENTS,
  // 同一天赋相邻等级的纵向间距（UI 渲染每个等级的圆时用同一个数，
  // 改这里 = 整棵树的行距一起变，不用去改 CSS）
  LEVEL_GAP: 84,
  byKey(key) {
    for (let i = 0; i < TALENTS.length; i++) if (TALENTS[i].key === key) return TALENTS[i];
    return null;
  },
  // 这个天赋最多能买到第几级（= tiers 长度）
  maxLevel(key) {
    const t = this.byKey(key);
    return t ? t.tiers.length : 0;
  },
  // 第 level 级（1-based）的配置；越界返回 null
  tier(key, level) {
    const t = this.byKey(key);
    if (!t || level < 1 || level > t.tiers.length) return null;
    return t.tiers[level - 1];
  },
  // 从 fromLevel 买到 toLevel 的总花费（wiki 的"一次买多级"口径：逐级累加）
  costBetween(key, fromLevel, toLevel) {
    const t = this.byKey(key);
    if (!t) return 0;
    let sum = 0;
    for (let l = Math.max(1, fromLevel + 1); l <= Math.min(toLevel, t.tiers.length); l++) {
      sum += (t.tiers[l - 1].cost || 0);
    }
    return sum;
  },
  // 前置是否满足：req.level 表示"那个天赋至少要买到第几级"
  reqMet(key, level, levels) {
    const t = this.tier(key, level);
    if (!t) return false;
    if (!t.req) return true;
    return ((levels && levels[t.req.key]) | 0) >= t.req.level;
  },
  // 全树总花费（重置时用来校验 / 展示）
  totalCost() {
    let sum = 0;
    for (const t of TALENTS) for (const x of t.tiers) sum += (x.cost || 0);
    return sum;
  },
};
