import { expect, it } from "vite-plus/test";
import { itemFromAttributes } from "./compact";
import { itemNeedsTooltip, officialRoleIconDescription } from "./item-read-policy";
import type { TabSnapshot } from "./types";
const tab = {
  name: "道具/法宝",
  text: "道具和法宝",
  fields: [],
  tables: [],
  elements: [],
  tooltips: [],
  items: [],
} as TabSnapshot;
it("recognizes the full jewelry description embedded on a current role icon", () => {
  const attrs = {
    data_equip_name: "逸云佩",
    data_equip_type: "27302",
    data_equip_type_desc: "飘逸如云。#r【类型】佩饰#r【装备条件】等级80",
    data_equip_desc:
      "等级 80#r速度 +14#r耐久度 170#r精炼等级 2#r#G防御 +18#r#W制造者：样例强化打造#",
  };
  expect(officialRoleIconDescription(attrs)).toBe(
    attrs.data_equip_type_desc + "#r" + attrs.data_equip_desc,
  );
  expect(
    officialRoleIconDescription({ ...attrs, data_equip_desc: "等级 80#r速度 +14" }),
  ).toBeUndefined();
  expect(
    officialRoleIconDescription({
      ...attrs,
      data_equip_type_desc: attrs.data_equip_type_desc.replace("80", "100"),
    }),
  ).toBeUndefined();
});
it("accepts a static artifact description only when the role page explicitly rules out level progression", () => {
  const attrs = {
    data_equip_name: "纷争方略",
    data_equip_type: "6145",
    data_equip_location: "RoleStoreFabao",
    data_equip_desc: "",
    data_equip_type_desc: "该装备无法通过消耗经验提升境界。#r【法宝类型】辅助",
  };
  expect(officialRoleIconDescription(attrs)).toBe(attrs.data_equip_type_desc);
  expect(
    officialRoleIconDescription({ ...attrs, data_equip_type_desc: "【法宝类型】辅助" }),
  ).toBeUndefined();
  expect(
    officialRoleIconDescription({
      ...attrs,
      data_equip_desc: "灵气：50",
      data_equip_type_desc: "【法宝类型】辅助",
    }),
  ).toBeUndefined();
});
it("reads worn equipment directly when the official slot agrees with the icon level", () => {
  const attrs = {
    data_equip_name: "冷月",
    data_equip_type: "1150",
    data_equip_location: "role_using_equip_6",
    data_equip_type_desc: "【装备角色】剑侠客，巨魔王",
    data_equip_desc: "#r等级 100 五行 土#r伤害 +341 命中 +430#r耐久度 389#r锻炼等级 2",
  };
  expect(officialRoleIconDescription(attrs, "100")).toContain("伤害 +341");
  expect(officialRoleIconDescription(attrs, "90")).toBeUndefined();
  expect(officialRoleIconDescription(attrs)).toBeUndefined();
});
it("reads the separate 坤 axe from the official icon without requiring it in AllEquip", () => {
  const attrs = {
    data_equip_name: "烬世野火（坤）",
    data_equip_type: "31560",
    data_equip_location: "role_using_equip_2",
    data_equip_type_desc: "简介#r【装备角色】影精灵",
    data_equip_desc:
      "#r等级 140 五行 土#r伤害 +509 命中 +606#r耐久度 333#r锻炼等级 2 镶嵌宝石 红玛瑙#r制造者：强化打造#r铸斧原始造型：秋水澄流（巨剑）",
  };
  const description = officialRoleIconDescription(attrs);
  expect(description).toContain("伤害 +509 命中 +606");
  expect(itemFromAttributes({ ...attrs, data_equip_desc: description! }, 0)).toMatchObject({
    category: "人物装备 · 武器",
    categorySource: "description",
  });
  expect(officialRoleIconDescription(attrs, "150")).toBeUndefined();
  expect(
    officialRoleIconDescription({
      ...attrs,
      data_equip_name: "九州海沸（坤）",
      data_equip_type: "31561",
      data_equip_desc: attrs.data_equip_desc.replace("锻炼等级 2 镶嵌宝石 红玛瑙", "特效：珍宝"),
    }),
  ).toContain("特效：珍宝");
  expect(
    officialRoleIconDescription({
      ...attrs,
      data_equip_desc: attrs.data_equip_desc.replace("命中 +606", ""),
    }),
  ).toBeUndefined();
});
it("reads the dedicated-player equipment description already attached to a stored icon", () => {
  const attrs = {
    data_equip_name: "兽王腰带",
    data_equip_type: "2912",
    data_equip_location: "store_equip_tips1",
    data_equip_type_desc: "【装备条件】等级70",
    data_equip_desc: "#r等级 70  #r气血 +226 防御 +49#r耐久度 449#Y#r玩家123456专用  ",
  };
  expect(officialRoleIconDescription(attrs)).toContain("气血 +226 防御 +49");
  expect(
    officialRoleIconDescription({
      ...attrs,
      data_equip_desc: attrs.data_equip_desc.replace("耐久度 449", ""),
    }),
  ).toBeUndefined();
  expect(officialRoleIconDescription({ ...attrs, data_equip_location: "" })).toBeUndefined();
});
it("reads explicitly unidentified stored equipment without asking for unrevealed stats", () => {
  const attrs = {
    data_equip_name: "引魂杖",
    data_equip_type: "2208",
    data_equip_location: "store_equip_tips1",
    data_equip_desc: "#W等级 70#W#r#Y未鉴定物品#Y",
    data_equip_type_desc: "【装备条件】等级70#r【装备角色】巫蛮儿",
  };
  expect(officialRoleIconDescription(attrs)).toContain("未鉴定物品");
  expect(officialRoleIconDescription({ ...attrs, data_equip_desc: "#W等级 70#W" })).toBeUndefined();
  expect(
    officialRoleIconDescription({ ...attrs, data_equip_type_desc: "【装备条件】等级80" }),
  ).toBeUndefined();
});
it("reads the official gift token from its usage description without equipment stats", () => {
  const attrs = {
    data_equip_name: "神鹿煌煌礼币",
    data_equip_type: "64451",
    data_equip_location: "official-inventory-entry",
    data_trace_text: "official-inventory-entry",
    data_equip_desc: "  ",
    data_equip_type_desc:
      "打开可以自选获得一只神鹿煌煌祥瑞。#r#Y【用途】礼盒内的祥瑞可进行自定义染色。",
  };
  const description = officialRoleIconDescription(attrs);
  expect(description).toContain("礼盒内的祥瑞可进行自定义染色");
  expect(itemFromAttributes({ ...attrs, data_equip_desc: description! }, 0)).toMatchObject({
    category: "道具",
  });
  expect(officialRoleIconDescription({ ...attrs, data_trace_text: "different" })).toBeUndefined();
});
it("reads a tracked gem only when the official item includes level, slot and effect", () => {
  const attrs = {
    data_equip_name: "翡翠石",
    data_equip_type: "4249",
    data_equip_location: "official-gem-entry",
    data_trace_text: "official-gem-entry",
    data_equip_desc: "等级 6  ",
    data_equip_type_desc: "介绍#r【镶嵌装备】铠甲#r【镶嵌效果】增加12点法术防御力",
  };
  const description = officialRoleIconDescription(attrs);
  expect(description).toContain("增加12点法术防御力");
  expect(itemFromAttributes({ ...attrs, data_equip_desc: description! }, 0)).toMatchObject({
    category: "材料 · 宝石",
    categorySource: "description",
  });
  expect(officialRoleIconDescription({ ...attrs, data_equip_desc: "" })).toBeUndefined();
  expect(
    officialRoleIconDescription({ ...attrs, data_equip_type_desc: "【镶嵌装备】铠甲" }),
  ).toBeUndefined();
  const relic = {
    ...attrs,
    data_equip_name: "舍利子",
    data_equip_type: "4012",
    data_equip_desc: "等级 8 ",
    data_equip_type_desc: "佛的舍利子，亦是合成装备的宝石材料#r【镶嵌装备】铠甲、项链#r增加6点灵力",
  };
  const relicDescription = officialRoleIconDescription(relic);
  expect(relicDescription).toContain("增加6点灵力");
  expect(itemFromAttributes({ ...relic, data_equip_desc: relicDescription! }, 0)).toMatchObject({
    category: "材料 · 宝石",
    categorySource: "description",
  });
});
it("reads complete official descriptions for basic stored gear and dyed pet accessories", () => {
  const shoes = {
    data_equip_name: "追星踏月",
    data_equip_type: "2707",
    data_equip_location: "store_equip_tips4",
    data_equip_type_desc: "【装备条件】等级60",
    data_equip_desc: "#r等级 60  #r防御 +24 敏捷 +27#r耐久度 391#Y  ",
  };
  expect(officialRoleIconDescription(shoes)).toContain("防御 +24 敏捷 +27");
  expect(
    officialRoleIconDescription({ ...shoes, data_equip_type_desc: "【装备条件】等级50" }),
  ).toBeUndefined();
  const weapon = {
    ...shoes,
    data_equip_name: "青藤玉树",
    data_equip_type: "1861",
    data_equip_type_desc: "【装备角色】玄彩娥，骨精灵，影精灵",
    data_equip_desc: "#r等级 120  五行 火#r伤害 +404 命中 +451#r耐久度 59  修理失败 3次",
  };
  expect(officialRoleIconDescription(weapon)).toContain("修理失败 3次");
  const split = { ...weapon, data_equip_location: "official-split-entry" };
  expect(officialRoleIconDescription(split)).toBeUndefined();
  expect(officialRoleIconDescription(split, undefined, true)).toContain("修理失败 3次");
  const pet = {
    data_equip_name: "吸血鬼饰品",
    data_equip_type: "27430",
    data_equip_location: "RolePetShipin",
    data_equip_desc: " #Y#r玄天灵力 185 （已染色）",
  };
  expect(officialRoleIconDescription(pet)).toBe(pet.data_equip_desc);
  const petGear = {
    data_equip_name: "嵌宝金腕",
    data_equip_type: "9310",
    data_equip_location: "RolePetEquips",
    data_equip_type_desc: "【装备对象】召唤兽#r【装备条件】等级95",
    data_equip_desc: " #r等级 95  #r命中率 +14% 伤害 +42#r耐久度 284",
  };
  expect(officialRoleIconDescription(petGear)).toContain("命中率 +14% 伤害 +42");
});
it("reads a rendered jade description from the official inventory without a model ID", () => {
  const attrs = {
    data_equip_name: "上古玉魄·阳",
    data_equip_location: "RoleYuHun",
    data_equip_desc: "#r法术伤害结果 +6#r#Y耐久度 209#r#G狂暴等级 +3#r奇袭特技: [空]#r",
  };
  expect(officialRoleIconDescription(attrs)).toBe(attrs.data_equip_desc);
  expect(
    officialRoleIconDescription({ ...attrs, data_equip_desc: '{"minghun":{}}' }),
  ).toBeUndefined();
});
it("reads complete jewelry attributes even when the official icon omits refinement", () => {
  const attrs = {
    data_equip_name: "翠叶环",
    data_equip_type: "27101",
    data_equip_location: "store_equip_tips3",
    data_equip_type_desc: "【类型】耳饰#r【装备条件】等级60",
    data_equip_desc:
      "等级 60#r法术防御 +16#r耐久度 294#r封印命中等级 +6#r治疗能力 +6#r治疗能力 +6#r制造者：某玩家强化打造#",
  };
  expect(officialRoleIconDescription(attrs)).toContain("治疗能力 +6");
  expect(
    officialRoleIconDescription({ ...attrs, data_equip_desc: attrs.data_equip_desc + "#r星辉石" }),
  ).toBeUndefined();
});
it("preserves the official pet adornment effect and its optional repair details", () => {
  const attrs = {
    data_equip_name: "吸血鬼饰品",
    data_equip_type: "3561",
    data_equip_location: "RolePetShipin",
    data_equip_desc: " #r修理失败 1次#Y#r玄天灵力 647",
  };
  expect(officialRoleIconDescription(attrs)).toBe(attrs.data_equip_desc);
  expect(
    officialRoleIconDescription({ ...attrs, data_equip_desc: "修理失败 1次" }),
  ).toBeUndefined();
});
it("keeps an advanced mount skill's observed effect and checks both effect and level before skipping the tooltip", () => {
  const mount = { ...tab, name: "坐骑" };
  const attrs = {
    data_equip_name: "延年益寿",
    data_equip_location: "jinjie_skill_grid",
    data_tip_box: "RoleSkillTipsBox",
    data_equip_desc: "统驭的召唤兽食用长寿面、桂花丸和豆斋果时额外再增加寿命5%",
  };
  const skill = itemFromAttributes(attrs, 0);
  expect(skill).toMatchObject({
    kind: "skill",
    category: "坐骑技能",
    description: attrs.data_equip_desc,
  });
  expect(skill.level).toBeUndefined();
  expect(itemNeedsTooltip(skill, attrs, mount)).toBe(true);
  const complete = { ...attrs, data_equip_level: "3" };
  expect(itemNeedsTooltip(itemFromAttributes(complete, 0), complete, mount)).toBe(false);
  const incomplete = { ...complete, data_equip_desc: "" };
  expect(itemNeedsTooltip(itemFromAttributes(incomplete, 0), incomplete, mount)).toBe(true);
});
it("reads a child skill's observed name and effect from the skill table", () => {
  const attrs = {
    data_equip_name: "反击",
    data_equip_location: "child_skill_table",
    data_tip_box: "RoleSkillTipsBox",
    data_equip_desc: "#G受普通攻击后：30%几率用物理攻击反击；#r#R但反击造成的伤害降低50%。",
  };
  const child = { ...tab, name: "召唤兽/孩子 / 孩子1" };
  const skill = itemFromAttributes(attrs, 0);
  expect(skill).toMatchObject({ kind: "skill", category: "孩子技能" });
  expect(skill.description).toContain("几率用物理攻击反击");
  expect(itemNeedsTooltip(skill, attrs, child)).toBe(false);
  const missingEffect = { ...attrs, data_equip_desc: "" };
  expect(itemNeedsTooltip(itemFromAttributes(missingEffect, 0), missingEffect, child)).toBe(true);
});
it.each([
  ["等级：100#r伤害：420", true],
  ["等级：100", true],
  ["伤害：420", true],
  ["", true],
])(
  "does not infer full tooltip coverage from existing equipment stats: %s",
  (description, wanted) => {
    const attrs = {
      data_equip_name: "完整武器",
      data_equip_category: "武器",
      data_equip_desc: description,
    };
    expect(itemNeedsTooltip(itemFromAttributes(attrs, 0), attrs, tab)).toBe(wanted);
  },
);
it("keeps pet equipment stats separate from the role inventory and preserves skill evidence", () => {
  const pet = { data_equip_name: "宝宝项圈", data_equip_desc: "等级：80" };
  expect(
    itemNeedsTooltip(itemFromAttributes(pet, 0), pet, { ...tab, name: "召唤兽 1" }, true),
  ).toBe(true);
  const complete = { ...pet, data_equip_desc: "等级：80#r速度：20" };
  expect(
    itemNeedsTooltip(itemFromAttributes(complete, 0), complete, { ...tab, name: "召唤兽 1" }, true),
  ).toBe(true);
  const skill = { data_equip_name: "高级必杀", data_skill_type: "cifu" };
  expect(itemNeedsTooltip(itemFromAttributes(skill, 0), skill, tab, true)).toBe(false);
});
