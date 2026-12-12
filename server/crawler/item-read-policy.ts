import { equipmentCaptureSummary, unidentifiedEquipmentLevel } from "./equipment-capture";
import {
  cleanDescription,
  equipmentNameUnresolved,
  isKunAxe,
  isNonRoleEquipment,
  isTrackedSocketGem,
} from "./compact";
import type { DetailItem, TabSnapshot } from "./types";

export function isChildSkillIcon(attrs: Record<string, string>) {
  return (
    attrs.data_equip_location === "child_skill_table" && attrs.data_tip_box === "RoleSkillTipsBox"
  );
}

/** Blank attributes alone prove neither a skill nor an empty slot. */
export function emptyChildSkillLabel(attrs: Record<string, string>, tooltip?: string) {
  if (
    !isChildSkillIcon(attrs) ||
    [
      attrs.data_skill_id,
      attrs.data_equip_type,
      attrs.data_equip_level,
      attrs.data_equip_desc,
    ].some((value) => value?.trim())
  )
    return;
  const labels = [attrs.data_equip_name, attrs.alt, attrs.title, attrs["aria-label"], tooltip]
    .map((label) => label?.trim())
    .filter((label): label is string => !!label);
  if (labels.length && labels.every((label) => /^(?:空技能(?:槽|格|位)|技能槽为空)$/.test(label)))
    return labels[0];
}

export function childSkillFromTooltip(attrs: Record<string, string>, tooltip: string) {
  const [name, ...lines] = cleanDescription(tooltip)
    .split("\n")
    .map((line) => line.trim());
  const description = lines.join("\n").trim();
  if (
    !isChildSkillIcon(attrs) ||
    !/^[\p{Script=Han}·]{2,16}$/u.test(name) ||
    /^(?:技能|孩子技能|未知.*|暂无.*|空技能.*|加载中|技能槽为空)$/.test(name) ||
    !description ||
    (attrs.data_equip_name && attrs.data_equip_name !== name) ||
    (attrs.alt && attrs.alt !== name) ||
    (attrs.data_equip_desc && cleanDescription(attrs.data_equip_desc) !== description)
  )
    return;
  return { name, description };
}

export function tooltipSkillLevel(text: string): string | undefined {
  const levels = [
    ...new Set(
      [...text.matchAll(/(?:^|\n)\s*等级\s*[：:]?\s*(\d{1,3})(?=\s*(?:\n|$))/g)].map(
        (match) => match[1],
      ),
    ),
  ];
  return levels.length === 1 ? levels[0] : undefined;
}

/** Recognize complete descriptions the official role page already puts on the item icon. */
export function officialRoleIconDescription(
  attrs: Record<string, string>,
  matchingOfficialLevel?: string,
  splitInventory = false,
): string | undefined {
  const name = attrs.data_equip_name || "";
  if (equipmentNameUnresolved(name)) return;
  const description = cleanDescription(attrs.data_equip_desc || "");
  const type = cleanDescription(attrs.data_equip_type_desc || "");
  if (
    (attrs.data_equip_location === "RoleYuHun" ||
      /命魂之玉|命魂之灵|阳性灵气|阴性灵气/.test(type)) &&
    /^上古玉魄[·・](?:阴|阳)$/.test(name) &&
    /^耐久度\s+\d+/m.test(description) &&
    /^[\p{Script=Han}]+\s+[+＋-]\d+/mu.test(description) &&
    /^奇袭(?:特技|道具|法术)[：:]\s*\S+/m.test(description)
  )
    return [attrs.data_equip_type_desc, attrs.data_equip_desc].filter(Boolean).join("#r");
  if (!/^\d+$/.test(attrs.data_equip_type || "")) return;
  const giftToken =
    attrs.data_equip_type === "64451" &&
    name === "神鹿煌煌礼币" &&
    attrs.data_trace_text &&
    attrs.data_trace_text === attrs.data_equip_location &&
    /打开可以自选获得一只神鹿煌煌祥瑞/.test(type) &&
    /^【用途】\S/m.test(type);
  if (giftToken || isTrackedSocketGem(attrs))
    return [attrs.data_equip_type_desc, attrs.data_equip_desc].filter(Boolean).join("#r");
  const level = description.match(/^等级\s+(\d{1,3})(?:\s+五行\s+[金木水火土])?\s*$/m)?.[1];
  const requiredLevel = type.match(/^【装备条件】等级\s*(\d{1,3})$/m)?.[1];
  const baseStats = /^(?:命中(?:率)?|伤害|防御|气血|魔法|灵力|速度|敏捷)\s+[+＋-]\d+/m.test(
    description,
  );
  const durability = /^耐久度\s+\d+/m.test(description);
  // The official DOM carries the 坤 axe separately from AllEquip's 乾 slot.
  const kunAxe =
    matchingOfficialLevel === undefined &&
    isKunAxe(name, attrs.data_equip_location, description, type) &&
    /(?:^|\s)伤害\s+[+＋]\d+/m.test(description) &&
    /(?:^|\s)命中\s+[+＋]\d+/m.test(description) &&
    /^制造者[：:]\s*\S/m.test(description);
  const refinement = /^精炼等级\s+\d+$/m.test(description);
  const unrefinedJewelry =
    !/精炼|星辉石|镶嵌|\[\s*[+＋]\d/.test(description) &&
    [...description.matchAll(/^[\p{Script=Han}]+\s+[+＋-]\d+/gmu)].length >= 3;
  const jewelry =
    /^【类型】(?:戒指|耳饰|手镯|佩饰|配饰)$/m.test(type) &&
    !!level &&
    level === requiredLevel &&
    durability &&
    (refinement || unrefinedJewelry) &&
    /^[\p{Script=Han}]+\s+[+＋-]\d+/mu.test(description) &&
    /^制造者[：:].+强化打造#?$/m.test(description);
  const worn =
    /^role_using_equip_[1-6]$/.test(attrs.data_equip_location || "") &&
    !!level &&
    (matchingOfficialLevel === level || kunAxe) &&
    (!requiredLevel || requiredLevel === level) &&
    durability &&
    baseStats;
  const storeSlot = splitInventory || /^store_equip_tips\d+$/.test(attrs.data_equip_location || "");
  const unidentifiedLevel = storeSlot ? unidentifiedEquipmentLevel(description) : null;
  const unidentified =
    unidentifiedLevel !== null &&
    (String(unidentifiedLevel) === requiredLevel ||
      (!requiredLevel && /^【装备角色】\S/m.test(type)));
  const storedEquipment =
    !!level &&
    (level === requiredLevel || (storeSlot && !requiredLevel && /^【装备角色】\S/m.test(type))) &&
    durability &&
    baseStats &&
    (/^(?:锻炼等级\s+\d+|制造者[：:]\s*\S|特技[：:]\s*\S|开运孔数[：:]\s*\d|套装效果[：:]\s*\S)/m.test(
      description,
    ) ||
      (storeSlot && /^#r等级\s+\d{1,3}(?:\s|#r|$)/.test(attrs.data_equip_desc || "")));
  const petAdornmentEffect = description
    .split("\n")
    .filter((line) => !/^(?:修理失败\s+\d+\s*次|耐久度\s+\d+)$/.test(line))
    .join("\n");
  const petEquipment =
    (attrs.data_equip_location === "RolePetEquips" &&
      /^【装备对象】召唤兽$/m.test(type) &&
      !!level &&
      level === requiredLevel &&
      durability &&
      baseStats) ||
    (attrs.data_equip_location === "RolePetShipin" &&
      name.endsWith("饰品") &&
      /^玄天灵力\s+\d+(?:\s*（已染色）)?$/.test(petAdornmentEffect));
  const artifact =
    /Fabao/i.test(attrs.data_equip_location || "") &&
    /^【法宝类型】[^\n]+$/m.test(type) &&
    (description
      ? (/灵气[：:]\s*\d+/.test(description) &&
          /五行[：:]\s*[金木水火土]/.test(description) &&
          /修炼境界[：:]\s*第?\s*\d+/.test(description)) ||
        (/无法通过消耗经验提升境界/.test(type) &&
          /^【专用】修炼境界[：:]\s*第?\s*\d+层$/m.test(description))
      : /无法通过消耗经验提升境界/.test(type));
  if (jewelry || worn || storedEquipment || unidentified || petEquipment || artifact)
    return [attrs.data_equip_type_desc, attrs.data_equip_desc].filter(Boolean).join("#r");
}

/** Existing attributes replace a tooltip only when they prove this exact item's required fields. */
export function itemNeedsTooltip(
  item: DetailItem,
  attrs: Record<string, string>,
  tab: TabSnapshot,
  pet = false,
): boolean {
  if (equipmentNameUnresolved(item.name)) return true;
  if (item.category === "孩子技能" && attrs.data_equip_location === "child_skill_table")
    return !attrs.data_equip_desc?.trim();
  if (item.category === "坐骑技能" && attrs.data_equip_location === "jinjie_skill_grid")
    return !/^\d{1,3}$/.test(item.level || "") || !attrs.data_equip_desc?.trim();
  if (attrs.data_skill_type)
    return attrs.data_skill_type !== "cifu" && !/^\d{1,3}$/.test(item.level || "");
  // A level and one stat cannot prove that the existing description contains every
  // tooltip field. Keep role/pet equipment on the demand-read path until that is proven.
  if (item.kind === "equipment" && (pet || !isNonRoleEquipment(item))) return true;
  if (
    item.category === "上古玉魄" &&
    /^\s*\{\s*"minghun"\s*:\s*\{|<json>/i.test(attrs.data_equip_desc || "")
  )
    return true;
  return itemNeedsEquipmentStats(item, tab, pet) || !attrs.data_equip_desc?.trim();
}

export function itemNeedsEquipmentStats(item: DetailItem, tab: TabSnapshot, pet = false): boolean {
  if (item.kind === "equipment") {
    if (
      pet &&
      item.location !== "RolePetShipin" &&
      !/(?:命中(?:率)?|伤害|防御|气血|魔法|速度|敏捷|力量|体质|耐力|灵力|魔力|镶嵌)\s*[：:]?\s*[+＋−-]?\d/.test(
        (item.description || "") +
          "\n" +
          Object.entries(item.attributes || {})
            .map(([key, value]) => key + " " + value)
            .join("\n"),
      )
    )
      return true;
    if (
      !pet &&
      !isNonRoleEquipment(item) &&
      /^道具\/法宝(?:\s*\/|$)/.test(tab.name) &&
      !equipmentCaptureSummary([{ ...tab, items: [item] }], tab.collectedAt || "").complete
    )
      return true;
  }
  return false;
}
