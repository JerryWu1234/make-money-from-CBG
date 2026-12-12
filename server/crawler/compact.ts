import type { DetailItem, Listing, RoleDetail, TabSnapshot } from "./types";
import { completeSchoolSkillsFromText } from "./school-skills";
import { officialModelFromAttributes } from "./official-model";
import { fieldEvidence } from "./field-evidence";

export const CAPTURE_VERSION = 10;
export function cleanDescription(value: string) {
  return value
    .replace(/#r/g, "\n")
    .replace(/<br\s*\/?\s*>/gi, "\n")
    .replace(/#[RGBYWKnbu]|#c[0-9a-f]{6}/gi, "")
    .trim();
}

export function equipmentNameUnresolved(name: string) {
  const text = name.trim();
  return (
    !text ||
    /^图标\s*\d+$/.test(text) ||
    /^五行\s*[：:]?\s*[金木水火土](?:\s|$)/.test(text) ||
    /^(?:等级|耐久度?|命中|伤害|防御|气血|魔法|魔力|灵力|速度|敏捷|力量|体质|耐力|法术伤害|法术防御|法术暴击|物理暴击|封印命中|抵抗封印|抗物理暴击|抗法术暴击|抗固伤|固伤暴击|穿刺|狂暴|治疗能力|格挡|抵抗|固定伤害|法术伤害结果|气血回复效果|回复|固伤|法伤结果|法伤|法防|封印|抗封|治疗|抗封印)(?:等级|值)?\s*[：:]?\s*[+＋−-]?\d/.test(
      text,
    )
  );
}

export function isKunAxe(
  name: string,
  location: string | undefined,
  description: string,
  restrictions: string,
) {
  return (
    location === "role_using_equip_2" &&
    /[（(]坤[）)]$/.test(name) &&
    /^【装备角色】影精灵$/m.test(restrictions) &&
    /^铸斧原始造型[：:]\s*\S+/m.test(description)
  );
}

export function isTrackedSocketGem(attrs: Record<string, string>) {
  const type = cleanDescription(attrs.data_equip_type_desc || "");
  return (
    !!attrs.data_trace_text &&
    attrs.data_trace_text === attrs.data_equip_location &&
    /^等级\s+\d{1,3}[ \t]*$/m.test(cleanDescription(attrs.data_equip_desc || "")) &&
    /^【镶嵌装备】\S/m.test(type) &&
    (/^【镶嵌效果】\S/m.test(type) || (/宝石材料/.test(type) && /^增加\s*\d+\s*点\S/m.test(type)))
  );
}

export interface WornEquipmentSource {
  serverId: string;
  eid: string;
  allEquip: Record<string, unknown>;
}

/** Only a matching worn slot may supply its explicitly stored level, including zero. */
export function mergeWornEquipmentLevel(
  attrs: Record<string, string>,
  listing: Pick<Listing, "serverId" | "eid">,
  source?: WornEquipmentSource | null,
): { attrs: Record<string, string>; rawLevel?: string; issue?: string } {
  const slot = attrs.data_equip_location?.match(/^role_using_equip_([1-6])$/)?.[1];
  if (!source || source.serverId !== listing.serverId || source.eid !== listing.eid || !slot)
    return { attrs };
  const value = Object.hasOwn(source.allEquip, slot) ? source.allEquip[slot] : undefined;
  if (!value || typeof value !== "object" || Array.isArray(value)) return { attrs };
  const raw = value as Record<string, unknown>;
  if (
    typeof raw.iType !== "number" ||
    raw.iType <= 0 ||
    !Number.isSafeInteger(raw.iType) ||
    String(raw.iType) !== attrs.data_equip_type?.trim() ||
    typeof raw.cDesc !== "string" ||
    !cleanDescription(raw.cDesc) ||
    cleanDescription(raw.cDesc) !== cleanDescription(attrs.data_equip_desc || "") ||
    !Object.hasOwn(raw, "obj_level") ||
    typeof raw.obj_level !== "number" ||
    !Number.isSafeInteger(raw.obj_level) ||
    raw.obj_level < 0 ||
    raw.obj_level > 999
  )
    return { attrs };
  const rawLevel = String(raw.obj_level);
  const levels = [
    ...(attrs.data_equip_level ? [attrs.data_equip_level] : []),
    ...cleanDescription(attrs.data_equip_desc || "").matchAll(
      /(?:^|\n)\s*等级\s*[：:]?\s*(\d{1,3})(?=\s|$)/g,
    ),
  ].map((level) => (typeof level === "string" ? level : level[1]));
  if (levels.some((level) => !/^\d{1,3}$/.test(level) || Number(level) !== raw.obj_level))
    return { attrs, issue: "原始穿戴装备等级与页面等级不一致" };
  return { attrs: { ...attrs, data_equip_level: rawLevel }, rawLevel };
}

/** Only these role slots have been observed with an unambiguous category on the official page. */
export function observedEquipmentCategory(category = "", location = "", modelId = "") {
  // Official GAME_CONFIG.equip_info and parse_role use these exact model numbers.
  if ([61717, 61718].includes(Number(modelId)) || location === "RoleYuHun") return "上古玉魄";
  // Each observed yuanshen_equip_types entry also has an equip_info name ending in ·元身.
  if (
    [
      4221, 4222, 4223, 4224, 4225, 4226, 4227, 4228, 4229, 4230, 4231, 4232, 4233, 4234, 4235,
      4236, 4237, 4238, 4239, 4240, 4241, 4242, 4246, 4247, 4248, 63232,
    ].includes(Number(modelId))
  )
    return "元身";
  // Official equip_info identifies these as summon-equipment embedding materials.
  if ([4036, 4037, 4038].includes(Number(modelId))) return "材料 · 精魄灵石";
  // Model identifiers observed on the official role inventory in live capture.
  if (modelId === "50344") return "材料 · 钟灵石";
  if (modelId === "4001") return "材料 · 百炼精铁";
  if (modelId === "4002") return "材料 · 太阳石";
  if (modelId === "4003") return "材料 · 月亮石";
  if (modelId === "4004") return "材料 · 光芒石";
  if (modelId === "4010") return "材料 · 黑宝石";
  if (modelId === "4243") return "材料 · 元灵晶石";
  if (modelId === "18126") return "材料 · 灵饰指南书";
  if (modelId === "3995") return "材料 · 附魔宝珠";
  if (modelId === "56973") return "道具 · 坐骑玄灵珠";
  if (modelId === "61719") return "材料 · 五色灵尘";
  if (modelId === "64451") return "道具";
  if (modelId === "612") return "材料 · 制造指南书";
  if (modelId === "4034") return "材料 · 点化石";
  if (modelId === "17320") return "消耗品";
  if ([611, 18521, 56870].includes(Number(modelId))) return "道具 · 召唤兽技能书";
  if (modelId === "906") return "道具 · 儿童物品";
  if (modelId === "4103") return "道具 · 召唤兽内丹";
  if (category.trim() && !/^(?:\d+|人物装备|装备|武器|灵饰)$/.test(category.trim()))
    return category;
  const label: Record<string, string> = {
    role_using_equip_1: "头盔",
    role_using_equip_2: "衣服",
    role_using_equip_3: "鞋子",
    role_using_equip_4: "饰品",
    role_using_equip_5: "腰带",
    role_using_equip_6: "武器",
    role_using_equip_187: "戒指",
    role_using_equip_188: "耳饰",
    role_using_equip_189: "手镯",
    role_using_equip_190: "佩饰",
  };
  return label[location]
    ? "人物装备 · " + label[location]
    : /^\d+$/.test(category.trim())
      ? ""
      : category;
}

/** Shared by reading, equipment validation and inventory coverage. Unknown items remain blocking. */
export function isNonRoleEquipment(item: DetailItem): boolean {
  const category = observedEquipmentCategory(item.category, item.location, item.modelId) || "";
  return (
    /^(?:法宝|灵宝|神器|道具|材料|消耗品|召唤兽装备)(?:$|\s*·)/.test(category) ||
    item.attributes?.装备对象 === "召唤兽" ||
    /装备对象[：:]?\s*召唤兽/.test(item.description || "")
  );
}

function hasNonRoleInventoryEvidence(item: DetailItem) {
  if (!isNonRoleEquipment(item)) return false;
  return (
    item.categorySource === "element" ||
    item.categorySource === "official-slot" ||
    (item.categorySource === "official-model" &&
      item.officialModel?.modelId === item.modelId &&
      item.officialModel?.category === item.category) ||
    !!observedEquipmentCategory("", "", item.modelId) ||
    item.attributes?.装备对象 === "召唤兽" ||
    /装备对象[：:]?\s*召唤兽/.test(item.description || "")
  );
}

/** Cash and artifacts alone do not establish that the role equipment inventory is empty. */
export function equipmentEmptyProof(tabs: TabSnapshot[]) {
  if (!tabs.length) return undefined;
  const explicit = (tab: TabSnapshot) =>
    /(?:^|\n)\s*(?:暂无道具|没有装备|无装备)\s*(?:$|\n)/.test(tab.text);
  const containersWithoutRoleEquipment = (tab: TabSnapshot) => {
    const containers = tab.equipmentContainers;
    if (
      !containers ||
      !["RoleUsingEquips", "RoleStoreEquips"].every((id) =>
        containers.some(
          (container) => container.id === id && container.present && container.visible,
        ),
      )
    )
      return false;
    const unread = [...(tab.items || [])];
    return containers
      .filter((container) => container.present)
      .every(
        (container) =>
          container.visible &&
          container.icons.every((icon) => {
            if (icon.modelId === "17320" && icon.name === "三界密令") return true;
            if (!icon.modelId) return false;
            const match = unread.findIndex(
              (item) =>
                item.kind === "equipment" &&
                (equipmentNameUnresolved(icon.name) || item.name === icon.name) &&
                item.modelId === icon.modelId &&
                !equipmentNameUnresolved(item.name) &&
                hasNonRoleInventoryEvidence(item) &&
                // A model classification alone does not establish a fully read item.
                (item.attributes?.装备对象 === "召唤兽" || !!item.description?.trim()) &&
                (!item.category ||
                  item.category ===
                    observedEquipmentCategory(item.category, item.location, item.modelId)),
            );
            if (match < 0) return false;
            unread.splice(match, 1);
            return true;
          }),
      );
  };
  if (
    !tabs.every(
      (tab) =>
        tab.equipmentEmptyProof === "official-containers" ||
        explicit(tab) ||
        containersWithoutRoleEquipment(tab),
    )
  )
    return undefined;
  return tabs.some(
    (tab) =>
      tab.equipmentEmptyProof === "official-containers" || containersWithoutRoleEquipment(tab),
  )
    ? ("official-containers" as const)
    : ("explicit-text" as const);
}

export function hasUnconfirmedEmptyEquipment(detail: RoleDetail | null) {
  if (!detail) return false;
  const tabs = detail.tabs.filter((tab) => /^道具\/法宝(?:\s*\/|$)/.test(tab.name));
  if (
    !tabs.length ||
    equipmentEmptyProof(tabs) ||
    ["official-containers", "explicit-text"].includes(detail.equipmentCapture?.emptyProof || "")
  )
    return false;
  const roleEquipment = tabs.some((tab) =>
    (tab.items || []).some((item) => {
      if (item.kind === "skill" || item.kind === "innerSkill") return false;
      if (isNonRoleEquipment(item)) return false;
      const category = observedEquipmentCategory(item.category, item.location, item.modelId) || "";
      const description = [
        item.description,
        item.tooltip,
        ...Object.entries(item.attributes || {}).map(([key, value]) => key + "：" + value),
      ]
        .filter(Boolean)
        .join("\n");
      const observed =
        item.kind === "equipment" ||
        /人物装备|灵饰|武器|头盔|衣服|项链|腰带|鞋|戒指|耳饰|手镯|佩饰|上古玉魄/.test(category) ||
        (/等级\s*[：:]?\s*\d/.test(description) &&
          /伤害|防御|灵力|敏捷|速度|气血|封印|治疗/.test(description));
      return observed && !/【?携带/.test(description);
    }),
  );
  return !roleEquipment;
}

const jewelryAttributePattern =
  /^(固定伤害|法术伤害结果|法术伤害|法术防御(?:等级)?|法术暴击(?:等级)?|物理暴击(?:等级)?|抗物理暴击(?:等级)?|抗法术暴击(?:等级)?|抵抗封印(?:等级)?|抗封印等级|封印命中(?:等级)?|狂暴(?:等级)?|穿刺(?:等级)?|治疗能力|格挡值|气血回复效果|回复|气血|防御|速度|伤害|固伤|法伤结果|法伤|法防|封印|抗封|治疗|格挡)[：:\s]*[+＋]?\d+(?:\s*\[[+＋]?\d+\])?$/;

/** Preserve the distinction the official LingshiDescParser makes before removing color codes. */
function markJewelryAddedAttributes(value: string, knownJewelry = false) {
  if (!value.includes("#r") || (!knownJewelry && !/精炼等级/.test(value))) return value;
  const lines = value
    .split("#r")
    .map((line) => line.trim())
    .filter(Boolean);
  const indexes = lines.flatMap((line, index) =>
    index > 1 && line.startsWith("#G") ? [index] : [],
  );
  if (
    ![2, 3].includes(indexes.length) ||
    indexes.some((index) => !jewelryAttributePattern.test(cleanDescription(lines[index])))
  )
    return value;
  lines.splice(indexes[0], 0, "附加属性：");
  return lines.join("#r");
}

/** Missing color/section evidence is not enough to distinguish a repeated primary stat. */
export function jewelryDescriptionSections(value: string, knownJewelry = false) {
  const lines = cleanDescription(markJewelryAddedAttributes(value, knownJewelry))
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  const marker = lines.findIndex((line) => /^附加属性[：:]?$/.test(line));
  if (marker < 0 || lines.filter((line) => /^附加属性[：:]?$/.test(line)).length !== 1) return null;
  const added: string[] = [];
  for (const line of lines.slice(marker + 1)) {
    if (jewelryAttributePattern.test(line)) added.push(line);
    else {
      if (
        /^[^：:]*[+＋]?\d/.test(line) &&
        !/^(?:等级|耐久|精炼|修理失败|锻炼|开运|特效|套装|点化|装备)/.test(line)
      )
        return null;
      break;
    }
  }
  if (![2, 3].includes(added.length)) return null;
  return { main: lines.slice(0, marker).join("\n"), added };
}
/** Restore only an observed raw section that occurs uniquely in the visible tooltip. */
export function preserveJewelryTooltipSections(
  tooltip: string,
  observed: string,
  knownJewelry = false,
) {
  if (jewelryDescriptionSections(tooltip)) return tooltip;
  const section = jewelryDescriptionSections(observed, knownJewelry);
  if (!section) return tooltip;
  const compact = (line: string) => line.replace(/\s+/g, "");
  const lines = cleanDescription(tooltip)
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  const positions = lines.flatMap((_, index) =>
    section.added.every((line, offset) => compact(line) === compact(lines[index + offset] || ""))
      ? [index]
      : [],
  );
  if (positions.length !== 1) return tooltip;
  lines.splice(positions[0], 0, "附加属性：");
  return lines.join("\n");
}
// 只保留可用于比较价格的数值、名称及装备限制，不保存故事和通用功效。
export function coreEquipmentDescription(value: string, knownJewelry = false) {
  return cleanDescription(markJewelryAddedAttributes(value, knownJewelry))
    .split(/\n/)
    .map((line) => line.trim())
    .filter(
      (line) =>
        (jewelryAttributePattern.test(line) ||
          /^(?:等级|五行|命中|伤害|防御|气血|魔法|魔力|灵力|速度|敏捷|力量|体质|耐力|法术|物理|封印|抗封|治疗|格挡|抵抗|耐久|修理失败|锻炼|镶嵌(?=宝石|效果|等级|孔数|[：:\s]|$)|宝石|特技|特效|套装|附加|熔炼|开运|符石|星位|星相|精炼|灵性|成长|修炼|境界|灵气|经验|携带|装备条件|使用条件|门派条件|部位条件|专用|玩家\s*\d+\s*专用|不可交易|不能交易|绑定|未鉴定物品$|[+−-]\d)/.test(
            line,
          )) &&
        !/^(?:物理攻击时|物理攻击有|法术攻击时|使用后|效果|功效|功能|简介)/.test(line),
    )
    .join("\n");
}
export function itemFromAttributes(attrs: Record<string, string>, index: number): DetailItem {
  const officialModel = officialModelFromAttributes(attrs);
  const isAdvancedMountSkill =
    attrs.data_equip_location === "jinjie_skill_grid" && attrs.data_tip_box === "RoleSkillTipsBox";
  const isChildSkill =
    attrs.data_equip_location === "child_skill_table" && attrs.data_tip_box === "RoleSkillTipsBox";
  const skillType =
    attrs.data_skill_type ||
    attrs["data-skill-type"] ||
    (isAdvancedMountSkill ? "riderSkill" : isChildSkill ? "childSkill" : "");
  const skill = !!skillType;
  const elementName = [
    attrs.data_equip_name,
    attrs["data-equip-name"],
    attrs.data_store_name,
    attrs.alt,
  ].find((value): value is string => typeof value === "string" && !equipmentNameUnresolved(value));
  const modelName = officialModel?.name || attrs.data_official_model_name?.trim();
  const name =
    elementName ||
    (modelName && !equipmentNameUnresolved(modelName) ? modelName : `图标 ${index + 1}`);
  const level = attrs.data_equip_level || attrs.data_visible_level;
  const skillDescription =
    isAdvancedMountSkill || isChildSkill ? cleanDescription(attrs.data_equip_desc || "") : "";
  if (skill)
    return {
      index,
      name,
      kind: skillType === "neidan" ? "innerSkill" : "skill",
      category:
        (
          {
            riderSkill: "坐骑技能",
            school_skill: "师门技能",
            life_skill: "生活技能",
            assist_skill: "辅助技能",
            cifu: "召唤兽技能",
            childSkill: "孩子技能",
            neidan: "内丹",
          } as Record<string, string>
        )[skillType] || "技能",
      ...(level ? { level } : {}),
      ...(isAdvancedMountSkill || isChildSkill ? { location: attrs.data_equip_location } : {}),
      ...(skillDescription ? { description: skillDescription } : {}),
      ...(skillType === "cifu"
        ? {
            skillObservation: {
              rawName: name,
              type: skillType,
              ...(/^\d{1,8}$/.test(attrs.data_skill_id || "") ? { id: attrs.data_skill_id } : {}),
              ...(attrs.data_cbg_skill_section ? { section: attrs.data_cbg_skill_section } : {}),
              state: /[（(]进化后获得[）)]/.test(name)
                ? "future"
                : /赐福/.test(attrs.data_cbg_skill_section || "")
                  ? "conditional"
                  : /^(?:召唤兽)?技能$/.test(attrs.data_cbg_skill_section || "")
                    ? "current"
                    : "unknown",
            },
          }
        : {}),
    };
  const attributes: Record<string, string> = {};
  const labels: Record<string, string> = {
    data_equip_level: "等级",
    data_damage: "伤害",
    data_defense: "防御",
    data_speed: "速度",
    data_hp: "气血",
    data_gem_level: "宝石等级",
  };
  for (const [key, label] of Object.entries(labels)) if (attrs[key]) attributes[label] = attrs[key];
  const restrictions = cleanDescription(attrs.data_equip_type_desc || "");
  for (const match of restrictions.matchAll(/【(装备角色|装备对象|装备条件)】([^\n]+)/g))
    attributes[match[1]] = match[2].trim();
  const rawDescription = attrs.data_equip_desc || attrs["data-equip-desc"] || attrs.title || "";
  const location =
    attrs.data_equip_location || attrs.data_equip_position || attrs.data_item_position;
  const rawModel = attrs.data_equip_type || attrs["data-equip-type"] || "";
  const modelId = /^\d+$/.test(rawModel.trim()) ? rawModel.trim() : undefined;
  const declaredCategory = [
    attrs.data_equip_category,
    attrs.data_equip_type_name,
    attrs.data_item_type_name,
    attrs.data_equip_type,
  ].find((value) => value?.trim() && !/^\d+$/.test(value.trim()));
  const wornRoleSlot = /^role_using_equip_(?:[1-6]|18[7-9]|190)$/.test(location || "");
  const modelCategory = !wornRoleSlot && !declaredCategory ? officialModel?.category : undefined;
  const kunAxe = isKunAxe(name, location, cleanDescription(rawDescription), restrictions);
  const socketGem = isTrackedSocketGem(attrs);
  const descriptionCategory = kunAxe ? "人物装备 · 武器" : socketGem ? "材料 · 宝石" : undefined;
  const observedCategory = observedEquipmentCategory(
    declaredCategory || modelCategory || descriptionCategory,
    location,
    modelId,
  );
  // 官方图标明确给出的分类 ID；不从名字、data_type 或 data_equip_type 推算。
  const kindId = attrs.data_kindid || attrs["data-kindid"];
  // 玉魄的奇袭/效形/到期描述和技能书内容不能按普通装备字段精简。
  const description =
    /上古玉魄|法宝|灵宝|神器|道具|材料|消耗品|召唤兽装备/.test(observedCategory || "") ||
    location === "RolePetShipin"
      ? cleanDescription([rawDescription, officialModel?.description].filter(Boolean).join("\n"))
      : coreEquipmentDescription(
          rawDescription,
          /灵饰|戒指|耳饰|手镯|佩饰|配饰/.test(observedCategory || "") ||
            ["61", "62", "63", "64"].includes(kindId || ""),
        );
  // model/type 不作 kindid；仅明确核对过的模型和官网容器参与分类。
  const storage = [attrs.data_storage_type, location].filter(Boolean).join(" ");
  const category = /lingbao|灵宝/i.test(storage)
    ? "灵宝"
    : /shenqi|神器/i.test(storage)
      ? "神器"
      : /(?:^|\n)\s*(?:灵气|修炼境界)[：:\s]/.test(description) || /fabao|法宝/i.test(storage)
        ? "法宝"
        : observedCategory;
  const categorySource =
    category !== observedCategory
      ? /lingbao|灵宝|shenqi|神器|fabao|法宝/i.test(storage)
        ? ("official-slot" as const)
        : ("description" as const)
      : modelCategory || observedEquipmentCategory("", "", modelId)
        ? ("official-model" as const)
        : declaredCategory
          ? ("element" as const)
          : descriptionCategory
            ? ("description" as const)
            : ("official-slot" as const);
  return {
    index,
    name,
    kind: "equipment",
    ...(!equipmentNameUnresolved(name)
      ? { nameSource: elementName ? ("element" as const) : ("official-model" as const) }
      : {}),
    ...(category ? { category, categorySource } : {}),
    ...(kindId ? { kindId } : {}),
    ...(modelId ? { modelId } : {}),
    ...(officialModel ? { officialModel } : {}),
    ...(location ? { location } : {}),
    ...(description ? { description } : {}),
    ...(Object.keys(attributes).length ? { attributes } : {}),
  };
}
export function compactListing(listing: Listing): Listing {
  let highlights = listing.highlights || [];
  if (!highlights.length && listing.attrs.data_highlights) {
    try {
      const values: unknown = JSON.parse(listing.attrs.data_highlights);
      if (Array.isArray(values))
        highlights = values.flatMap((value) =>
          Array.isArray(value) && typeof value[0] === "string" ? [value[0]] : [],
        );
    } catch {
      /* 缺少亮点时仍保留原有核心摘要。 */
    }
  }
  const attrs = Object.fromEntries(
    Object.entries(listing.attrs).filter(
      ([key, value]) =>
        value &&
        !/(?:reco|recommd|mouse_over|highlights|dynamic_tags|equip_img)/.test(key) &&
        ![
          "data_serverid",
          "data_ordersn",
          "data_game_ordersn",
          "data_equipid",
          "data_equip_name",
          "data_price",
          "data_selling_time",
          "data_create_time",
        ].includes(key),
    ),
  );
  return { ...listing, attrs, highlights };
}
export function compactDetail(detail: RoleDetail): RoleDetail {
  if (detail.formatVersion === 3) {
    const tabs = detail.tabs.map(completeSchoolSkillsFromText);
    return tabs.some((tab, index) => tab !== detail.tabs[index])
      ? {
          ...detail,
          tabs,
          ...(detail.sourceEvidence
            ? {
                sourceEvidence: {
                  ...detail.sourceEvidence,
                  fields: fieldEvidence(tabs, detail.valuation),
                },
              }
            : {}),
        }
      : detail;
  }
  const result: RoleDetail = {
    ...detail,
    formatVersion: 3,
    raw: {},
    tabs: detail.tabs.map((tab) => {
      const header = tab.text.lastIndexOf("玩家之家\n");
      const items =
        tab.items ||
        tab.elements
          .filter((el) => el.tag !== "TEXTAREA")
          .map(itemFromAttributes)
          .filter((item) => item.description || item.attributes || !item.name.startsWith("图标 "));
      return completeSchoolSkillsFromText({
        ...tab,
        text: (header >= 0 ? tab.text.slice(header + "玩家之家\n".length) : tab.text)
          .replace(/\n{3,}/g, "\n\n")
          .trim(),
        elements: [],
        items,
        tooltips: [...new Set(tab.tooltips)],
      });
    }),
  };
  if (result.sourceEvidence)
    result.sourceEvidence = {
      ...result.sourceEvidence,
      fields: fieldEvidence(result.tabs, result.valuation),
    };
  return result;
}
