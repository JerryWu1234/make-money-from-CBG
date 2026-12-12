import { MAIN_TABS } from "../crawler/detail-tabs";
import {
  CAPTURE_VERSION,
  equipmentNameUnresolved,
  itemFromAttributes,
  mergeWornEquipmentLevel,
} from "../crawler/compact";
import { equipmentCaptureSummary } from "../crawler/equipment-capture";
import { petCaptureSummary } from "../crawler/pet-capture-summary";
import {
  advancedMountSkillLevelCount,
  mountSkillLevelsMatch,
  normalizeValuationSource,
} from "../crawler/valuation-source";
import { completeSchoolSkillsFromText } from "../crawler/school-skills";
import { captureIssues, IncompleteCaptureError } from "../crawler/capture-readiness";
import type { Listing, PetSnapshot, RoleDetail, TabSnapshot } from "../crawler/types";
import type { ActionPlan, PageObserver, PageSnapshot, SemanticTarget } from "./contracts";
import { LocalDetailReadError, UnsupportedAdapterOperation } from "./contracts";
import {
  childSkillFromTooltip,
  emptyChildSkillLabel,
  isChildSkillIcon,
  itemNeedsTooltip,
  officialRoleIconDescription,
  tooltipSkillLevel,
} from "../crawler/item-read-policy";
import { fieldEvidence } from "../crawler/field-evidence";

export interface NativeCaptureIO {
  observer: PageObserver;
  query(
    target: SemanticTarget,
    expected: ActionPlan["expected"],
    signal?: AbortSignal,
  ): Promise<PageSnapshot>;
}
/** Visits observed controls only. The final complete/partial decision is shared with Playwright. */
export async function collectNativeDetail(
  io: NativeCaptureIO,
  listing: Listing,
  signal: AbortSignal,
): Promise<RoleDetail> {
  const tabs: TabSnapshot[] = [],
    pets: PetSnapshot[] = [],
    issues: string[] = [],
    tabReadIssues: string[] = [];
  let nativeTabCapture: RoleDetail["nativeTabCapture"];
  let current = await io.observer.snapshot(),
    initialRevision: string | undefined,
    detailUrl = "",
    step = "详情入口";
  let petCount: number | null = null;
  const identity = (value: PageSnapshot) =>
    value.productIdentity?.serverId === listing.serverId &&
    value.productIdentity.eid === listing.eid;
  const assemble = (): RoleDetail => {
    const now = new Date().toISOString();
    const valuation = current.valuationSource
      ? normalizeValuationSource(current.valuationSource)
      : { version: 1 as const, fields: [], source: {}, issues: ["网页没有可核验的角色解析数据"] };
    if (!initialRevision || !current.productRevision || initialRevision !== current.productRevision)
      valuation.issues.push("详情读取期间商品原文或解析器版本变化或未核验");
    const tabOrder = (name: string) => MAIN_TABS.findIndex((tab) => tab === name.split(" / ")[0]);
    const capturedTabs = tabs
      .map(completeSchoolSkillsFromText)
      .sort((a, b) => tabOrder(a.name) - tabOrder(b.name));
    return {
      captureMode: "all",
      captureVersion: CAPTURE_VERSION,
      ...(nativeTabCapture ? { nativeTabCapture } : {}),
      sourceEvidence: {
        version: 1,
        serverId: listing.serverId,
        eid: listing.eid,
        initialRevision: initialRevision ?? null,
        finalRevision: current.productRevision ?? null,
        stable: !!initialRevision && initialRevision === current.productRevision,
        fields: fieldEvidence(capturedTabs, valuation),
      },
      url: detailUrl,
      collectedAt: now,
      tabs: capturedTabs,
      raw: {
        ...current.detail?.raw,
        ...(current.wornEquipment ? { wornEquipment: current.wornEquipment } : {}),
        ...(tabReadIssues.length ? { nativeTabReadIssues: [...tabReadIssues] } : {}),
      },
      valuation,
      equipmentCapture: equipmentCaptureSummary(
        tabs,
        now,
        issues.filter((issue) => issue.startsWith("装备")),
      ),
      petCapture: petCaptureSummary(
        petCount,
        pets,
        now,
        issues.filter((issue) => issue.startsWith("召唤兽")),
      ),
    };
  };
  const inspect = async (
    snapshot: TabSnapshot,
    elements = snapshot.elements,
    pet = false,
    childIndex?: number,
  ) => {
    snapshot.items = [];
    let childSlot = 0;
    const mountIcons =
      snapshot.name.split(" / ")[0] === "坐骑"
        ? elements.filter((entry) => entry.data_equip_location === "jinjie_skill_grid")
        : [];
    const source = current.valuationSource;
    const officialRole =
      detailUrl.startsWith("https://xyq.cbg.163.com/web/equip/") &&
      source?.serverId === listing.serverId &&
      source?.eid === listing.eid;
    const officialMountLevels =
      mountIcons.length > 0 &&
      officialRole &&
      advancedMountSkillLevelCount(source) >= mountIcons.length;
    const selectedMount = current.controls?.selectedMount;
    const ordinaryMountIcons = snapshot.name.startsWith("坐骑 / 第")
      ? elements.filter(
          (attrs) =>
            attrs.data_equip_location === "RoleRiderSkill" &&
            attrs.data_skill_type === "riderSkill" &&
            attrs.data_tip_box === "RoleSkillTipsBox",
        )
      : [];
    const officialOrdinaryMountLevels =
      officialRole &&
      source &&
      selectedMount != null &&
      mountSkillLevelsMatch(
        source,
        selectedMount,
        current.controls?.mounts.length || 0,
        ordinaryMountIcons.map((attrs) => attrs.data_equip_level || ""),
      );
    const splitInventory = snapshot.equipmentContainers?.find(
      (container) => container.id === "RoleSplitEquips" && container.present && container.visible,
    );
    for (const [index, attributes] of elements.entries()) {
      signal.throwIfAborted();
      const childSkill = childIndex !== undefined && !pet && isChildSkillIcon(attributes);
      if (childSkill) {
        childSlot++;
        const label = emptyChildSkillLabel(attributes);
        if (label) {
          (snapshot.emptyChildSkillSlots ??= []).push({
            index: childSlot,
            label,
            source: "element-attributes",
          });
          continue;
        }
      }
      if (
        officialOrdinaryMountLevels &&
        ordinaryMountIcons.includes(attributes) &&
        !attributes.data_equip_name?.trim() &&
        !attributes.alt?.trim() &&
        !attributes.data_equip_desc?.trim()
      )
        continue; // The official skill table retains this unnamed skill's original ID and level.
      const merged = snapshot.name.startsWith("道具/法宝")
        ? mergeWornEquipmentLevel(attributes, listing, current.wornEquipment)
        : { attrs: attributes, issue: undefined };
      if (merged.issue) issues.push("装备：" + merged.issue);
      const iconDescription =
        (snapshot.name.startsWith("道具/法宝") || snapshot.name.startsWith("召唤兽/孩子")) &&
        detailUrl.startsWith("https://xyq.cbg.163.com/web/equip/")
          ? officialRoleIconDescription(
              merged.attrs,
              "rawLevel" in merged ? merged.rawLevel : undefined,
              splitInventory?.icons.some(
                (icon) =>
                  icon.name === attributes.data_equip_name &&
                  icon.modelId === attributes.data_equip_type,
              ),
            )
          : undefined;
      const observedAttrs = iconDescription
        ? { ...merged.attrs, data_equip_desc: iconDescription }
        : merged.attrs;
      if (
        observedAttrs.data_idx !== undefined &&
        !observedAttrs.data_equip_name &&
        !observedAttrs.data_tip_box &&
        !observedAttrs.data_equip_desc
      )
        continue; // Entry portrait, not an asset.

      let item = itemFromAttributes(observedAttrs, index);
      if (!item) continue;
      if ("rawLevel" in merged && merged.rawLevel !== undefined)
        item.readSources = {
          level: "official-role-parser",
          "attributes.等级": "official-role-parser",
        };
      const needTooltip =
        !iconDescription &&
        !(
          officialMountLevels &&
          item.location === "jinjie_skill_grid" &&
          item.description &&
          !equipmentNameUnresolved(item.name)
        ) &&
        itemNeedsTooltip(item, observedAttrs, snapshot, pet);
      if (needTooltip) {
        const observedIndex = /^\d+$/.test(attributes.data_cbg_observed_index || "")
          ? Number(attributes.data_cbg_observed_index)
          : elements === snapshot.elements
            ? index
            : undefined;
        const candidates =
          current.controls?.items.filter(
            (entry) =>
              (observedIndex === undefined || entry.index === observedIndex) &&
              entry.modelId === (attributes.data_equip_type || "") &&
              entry.name === (attributes.data_equip_name || attributes.alt || "") &&
              entry.location === (attributes.data_equip_location || ""),
          ) || [];
        const control = candidates.length === 1 ? candidates[0] : undefined;
        if (childSkill) {
          const binding = control?.childSkill;
          const missing = () =>
            new LocalDetailReadError(
              `孩子${childIndex + 1}的第${childSlot}个技能未能核实名称、描述或空槽标记`,
            );
          if (
            !control ||
            !binding?.token ||
            binding.childIndex !== childIndex ||
            !initialRevision ||
            current.productRevision !== initialRevision ||
            current.url !== detailUrl ||
            !identity(current) ||
            current.controls?.selectedChild !== childIndex
          )
            throw missing();
          const before = current;
          current = await io.query(
            { kind: "inspect-item", ...control },
            { kind: "changed" },
            signal,
          );
          const observed = current.targetObservation;
          const tip = observed?.childSkillTooltip;
          if (
            !identity(current) ||
            current.url !== detailUrl ||
            current.context.pageId !== before.context.pageId ||
            current.context.pageGeneration !== before.context.pageGeneration ||
            current.context.browserSessionEpoch !== before.context.browserSessionEpoch ||
            current.context.stopEpoch !== before.context.stopEpoch ||
            current.productRevision !== initialRevision ||
            current.access !== "normal" ||
            !current.visible ||
            current.loading ||
            current.authenticated === false ||
            current.controls?.selectedChild !== childIndex ||
            current.controls.items[control.index]?.childSkill?.token !== binding.token ||
            current.detail?.tabs[0]?.name !== "召唤兽/孩子" ||
            !observed?.actionId ||
            observed.actionId !== current.context.actionId
          )
            throw missing();
          const updated = current.detail.tabs[0].elements[control.index];
          if (
            updated &&
            isChildSkillIcon(updated) &&
            updated.data_equip_name?.trim() &&
            updated.data_equip_desc?.trim() &&
            !equipmentNameUnresolved(updated.data_equip_name) &&
            (!control.name || control.name === updated.data_equip_name) &&
            (!attributes.data_equip_desc || attributes.data_equip_desc === updated.data_equip_desc)
          ) {
            Object.assign(attributes, updated);
            snapshot.items.push(itemFromAttributes(updated, index));
            continue;
          }
          if (
            !tip ||
            current.detail.tabs[0].tooltips.length !== 1 ||
            current.detail.tabs[0].tooltips[0] !== tip
          )
            throw missing();
          const empty = emptyChildSkillLabel(attributes, tip);
          if (empty) {
            (snapshot.emptyChildSkillSlots ??= []).push({
              index: childSlot,
              label: empty,
              source: "tooltip",
            });
            continue;
          }
          const skill = childSkillFromTooltip(attributes, tip);
          if (!skill) throw missing();
          snapshot.items.push({
            ...itemFromAttributes(
              { ...attributes, data_equip_name: skill.name, data_equip_desc: skill.description },
              index,
            ),
            tooltip: tip,
            nameSource: control.name ? "element" : "tooltip",
            readSources: {
              name: control.name ? "element-attributes" : "tooltip",
              description: "tooltip",
            },
          });
          continue;
        }
        const unnamedPetAccessory =
          pet &&
          control?.location === "RolePetShipin" &&
          !control.name &&
          /^\d+$/.test(control.modelId);
        if (!control || (!control.name && !unnamedPetAccessory))
          throw new LocalDetailReadError("图标缺少独立名称证明");
        current = await io.query({ kind: "inspect-item", ...control }, { kind: "changed" }, signal);
        const visibleTooltips = current.detail?.tabs.flatMap((tab) => tab.tooltips) || [];
        const tooltip = unnamedPetAccessory
          ? visibleTooltips.length === 1
            ? visibleTooltips[0]
            : undefined
          : visibleTooltips.find((value) => value.includes(control.name));
        if (!tooltip) throw new LocalDetailReadError("没有与物品身份关联的官网提示框");
        const accessoryName = unnamedPetAccessory ? tooltip.split("\n")[0].trim() : "";
        if (
          unnamedPetAccessory &&
          (equipmentNameUnresolved(accessoryName) ||
            !accessoryName.endsWith("饰品") ||
            !/玄天灵力\s*\d+|装备对象[：:]\s*\S/.test(tooltip))
        ) {
          // Keep the observed model and description as partial evidence. An unrelated
          // tooltip must never supply a name or overwrite the official slot data.
          snapshot.items.push(item);
          throw new LocalDetailReadError("召唤兽饰品提示框未提供名称");
        }
        const skillLevel =
          (item.kind === "skill" || item.kind === "innerSkill") && !item.level
            ? tooltipSkillLevel(tooltip)
            : undefined;
        const parsed = itemFromAttributes(
          {
            ...observedAttrs,
            ...(accessoryName ? { data_equip_name: accessoryName } : {}),
            data_equip_desc: tooltip,
            ...(skillLevel !== undefined ? { data_equip_level: skillLevel } : {}),
          },
          index,
        );
        if (parsed)
          item = {
            ...parsed,
            tooltip,
            ...(accessoryName ? { nameSource: "tooltip" as const } : {}),
            readSources: {
              ...item.readSources,
              ...(accessoryName ? { name: "tooltip" as const } : {}),
              ...(skillLevel !== undefined ? { level: "tooltip" as const } : {}),
              description: "tooltip",
            },
          };
      }
      snapshot.items.push(item);
    }
    if (snapshot.name.startsWith("道具/法宝")) {
      const unread = [...snapshot.items];
      for (const container of snapshot.equipmentContainers || [])
        for (const icon of container.icons) {
          if (icon.modelId === "17320" && icon.name === "三界密令") continue;
          const match = unread.findIndex((item) => {
            if (icon.modelId)
              return (
                item.modelId === icon.modelId &&
                (!icon.name || equipmentNameUnresolved(icon.name) || item.name === icon.name)
              );
            // The official YuHun icon may omit its model ID even when it provides the item text.
            return (
              container.id === "RoleYuHun" &&
              item.location === container.id &&
              item.category === "上古玉魄" &&
              /^上古玉魄[·・](?:阴|阳)$/.test(icon.name) &&
              item.name === icon.name
            );
          });
          if (match < 0) issues.push(`装备：${container.id}存在尚未逐项读取的图标`);
          else unread.splice(match, 1);
        }
    }
    snapshot.itemsCollectedAt = new Date().toISOString();
  };
  const capture = async (name: string, childIndex?: number) => {
    if (!identity(current) || !current.detail || current.loading || current.access !== "normal")
      throw new UnsupportedAdapterOperation("当前商品身份和详情快照读取");
    if (initialRevision && current.productRevision !== initialRevision) {
      const message = "商品原文或解析器在读取期间变化，已保留待重试";
      throw new IncompleteCaptureError(message, assemble(), new Error(message));
    }
    const snapshot = structuredClone(current.detail.tabs[0]);
    if (!snapshot || !snapshot.name || snapshot.name === "未知标签")
      throw new UnsupportedAdapterOperation("缺少官网选中标签证明的详情读取");
    if (snapshot.name !== name && snapshot.name !== name.split(" / ")[0])
      throw new UnsupportedAdapterOperation("实际选中详情标签与采集计划不一致");
    snapshot.name = name;
    if (name === "坐骑" && current.controls?.mounts.length) {
      // Regular mount skills belong to the individual, verified mount selection below.
      snapshot.elements = snapshot.elements.filter(
        (entry) => entry.data_equip_location !== "RoleRiderSkill",
      );
    }
    snapshot.collectedAt = new Date().toISOString();
    tabs.push(snapshot);
    let elements = snapshot.elements;
    if (name === "召唤兽/孩子" && current.controls?.children.length) {
      // With no pets the website initially shows the first child in the overview.
      // Read those skills only once, on the verified child panel below.
      elements = elements.filter((entry) => !isChildSkillIcon(entry));
    }
    if (
      (name === "召唤兽/孩子" || childIndex !== undefined) &&
      current.controls?.pets.length &&
      current.petProof
    ) {
      // The selected pet's panel can stay visible while a child's own panel is open.
      const petIcons = new Set(
        current.petProof.elements
          .filter(
            (entry) =>
              childIndex === undefined ||
              /^RolePet(?:Skill|Equips|Shipin|Neidan)/i.test(entry.data_equip_location || ""),
          )
          .map((entry) => entry.data_cbg_observed_index)
          .filter(Boolean),
      );
      elements = elements.filter((entry) => !petIcons.has(entry.data_cbg_observed_index));
    }
    await inspect(snapshot, elements, false, childIndex);
    return snapshot;
  };
  try {
    if (!identity(current))
      current = await io.query(
        { kind: "listing-detail", serverId: listing.serverId, eid: listing.eid },
        { kind: "detail", serverId: listing.serverId, eid: listing.eid },
        signal,
      );
    if (!identity(current)) throw new UnsupportedAdapterOperation("官网详情商品身份核验");
    detailUrl = current.url;
    const detailPage = current.context;
    const webDetail = detailUrl.startsWith("https://xyq.cbg.163.com/web/equip/");
    const samePage = (value: PageSnapshot) =>
      identity(value) &&
      value.url === detailUrl &&
      value.context.pageId === detailPage.pageId &&
      value.context.pageGeneration === detailPage.pageGeneration &&
      value.context.browserSessionEpoch === detailPage.browserSessionEpoch &&
      value.context.stopEpoch === detailPage.stopEpoch;
    const ready = (value: PageSnapshot) =>
      samePage(value) &&
      value.access === "normal" &&
      !value.loading &&
      (!webDetail ||
        (value.webRoleDetailReady === true && !!value.productRevision && !!value.detail)) &&
      MAIN_TABS.every((name) => value.controls?.tabs.includes(name));
    if (!ready(current)) {
      try {
        current = await io.observer.waitFor(ready, {
          pageId: current.context.pageId,
          after: current.revision,
          timeoutMs: 5000,
          signal,
        });
      } catch (error) {
        signal.throwIfAborted();
        current = await io.observer.snapshot(detailPage.pageId);
        if (!samePage(current) || current.access !== "normal" || current.loading) throw error;
        if (!ready(current))
          throw new IncompleteCaptureError("官网角色详情尚未就绪，已保留待重试", assemble(), error);
      }
    }
    initialRevision = current.productRevision;
    if (webDetail)
      nativeTabCapture = {
        pageId: current.context.pageId,
        pageGeneration: current.context.pageGeneration,
        attempts: [],
      };
    for (const name of MAIN_TABS) {
      step = name;
      signal.throwIfAborted();
      const attempt = {
        name,
        actionId: null as string | null,
        read: false,
        issue: undefined as string | undefined,
      };
      nativeTabCapture?.attempts.push(attempt);
      const recordLocalIssue = async (error: unknown, petIndex?: number) => {
        if (!(error instanceof LocalDetailReadError)) throw error;
        signal.throwIfAborted();
        const live = await io.observer.snapshot(detailPage.pageId);
        if (
          !samePage(live) ||
          !live.visible ||
          live.loading ||
          live.access !== "normal" ||
          live.authenticated === false ||
          live.productRevision !== initialRevision
        )
          throw new Error("官网详情身份、访问状态或绑定已变化，停止本件读取", { cause: error });
        current = live;
        const subject = petIndex === undefined ? "" : `第${petIndex + 1}只召唤兽：`;
        const issue = `「${name}」${subject}${error.message}`;
        attempt.read = tabs.some((tab) => tab.name === name);
        attempt.issue = attempt.issue ? `${attempt.issue}；${issue}` : issue;
        tabReadIssues.push(issue);
        if (name === "道具/法宝") issues.push("装备：" + issue);
        if (name === "召唤兽/孩子") issues.push("召唤兽：" + issue);
      };
      try {
        if (!current.controls?.tabs.includes(name))
          throw new LocalDetailReadError("官网未显示标签入口");
        current = await io.query({ kind: "detail-tab", name }, { kind: "changed" }, signal);
        attempt.actionId = current.context.actionId;
        if (name === "召唤兽/孩子") petCount = current.controls?.petCount ?? null;
        const children = name === "召唤兽/孩子" ? (current.controls?.children ?? []) : [];
        const previewChild = current.controls?.selectedChild;
        const snapshot = await capture(name);
        attempt.read = true;
        if (name === "召唤兽/孩子") {
          const entries = current.controls?.pets || [];
          snapshot.pets = pets;
          snapshot.petCount = petCount ?? undefined;
          if (petCount === null || petCount !== entries.length)
            throw new LocalDetailReadError("召唤兽总数与可核验入口数量不一致");
          for (const entry of entries) {
            signal.throwIfAborted();
            let proof: PageSnapshot["petProof"];
            let petTab: TabSnapshot | undefined;
            try {
              current = await io.query(
                { kind: "detail-entry", section: "pet", ...entry },
                { kind: "changed" },
                signal,
              );
              proof = current.petProof;
              if (!proof || proof.loading)
                throw new LocalDetailReadError("召唤兽详细信息区域未完整读取");
              petTab = structuredClone(current.detail!.tabs[0]);
              await inspect(petTab, proof.elements, true);
            } catch (error) {
              await recordLocalIssue(error, entry.index);
              // No stale entry indices after a failed portrait or accessory read.
              const liveEntries = current.controls?.pets;
              if (
                current.detail?.tabs[0]?.name !== name ||
                current.controls?.petCount !== petCount ||
                liveEntries?.length !== entries.length ||
                entries.some(
                  (pet, i) =>
                    pet.index !== liveEntries[i]?.index || pet.name !== liveEntries[i]?.name,
                )
              )
                throw new LocalDetailReadError("召唤兽入口已变化，停止本标签读取");
              if (!proof || !petTab) continue;
            }
            const stats = proof.text
              .split(/(?:^|\n)技能(?:\s*[（(]\s*\d+\s*[）)])?(?:\n|$)/)[0]
              .replace(/[ \t]+(?=[^\s：:]{1,20}[：:])/g, "\n");
            const fields = [
              ...stats.matchAll(/(?:^|[\n\t；])([^：:\n\t；]{1,30})[：:]\s*([^\n\t；]+)/g),
            ].map((match) => ({ name: match[1].trim(), value: match[2].trim() }));
            const items = petTab.items || [];
            const pet: PetSnapshot = {
              index: entry.index + 1,
              name:
                fields.find((field) => /^(名称|名字|宝宝)$/.test(field.name))?.value ||
                fields.find((field) => field.name === "类型")?.value ||
                entry.name,
              fields,
              skills: items.filter((item) => item.kind === "skill"),
              equipment: items.filter((item) => item.kind === "equipment"),
              innerSkills: items.filter((item) => item.kind === "innerSkill"),
            };
            for (const [key, label] of [
              ["skills", "技能"],
              ["equipment", "装备"],
              ["innerSkills", "内丹"],
            ] as const)
              if (
                !proof.sections[key] ||
                proof.counts[key] !== pet[key].length ||
                (proof.declared[key] !== null && proof.declared[key] !== pet[key].length)
              )
                issues.push(`召唤兽第${entry.index + 1}只${label}数量或空列表证据不足`);
            pets.push(pet);
          }
          snapshot.pets = [...pets];
          snapshot.fields = [];
          snapshot.tables = [];
        }
        const subtabs = [...(current.controls?.subtabs || [])];
        for (const child of subtabs) {
          signal.throwIfAborted();
          current = await io.query(
            { kind: "detail-subtab", parent: name, name: child },
            { kind: "changed" },
            signal,
          );
          await capture(`${name} / ${child}`);
        }
        if (name === "坐骑")
          for (const entry of current.controls?.mounts || []) {
            current = await io.query(
              { kind: "detail-entry", section: "mount", ...entry },
              { kind: "changed" },
              signal,
            );
            await capture(`${name} / 第${entry.index + 1}只`);
          }
        const rosterMatches = () =>
          current.detail?.tabs[0]?.name === name &&
          current.controls?.children.length === children.length &&
          children.every(
            (child, i) =>
              child.index === current.controls?.children[i].index &&
              child.name === current.controls?.children[i].name,
          );
        for (const entry of children) {
          signal.throwIfAborted();
          if (!rosterMatches()) throw new LocalDetailReadError("孩子入口已变化，停止本标签读取");
          try {
            current = await io.query(
              { kind: "detail-entry", section: "child", ...entry },
              { kind: "changed" },
              signal,
            );
            if (!rosterMatches() || current.controls?.selectedChild !== entry.index)
              throw new LocalDetailReadError(`${entry.name}的选中状态未确认`);
            if (previewChild === entry.index) {
              const preview = snapshot.elements.filter(isChildSkillIcon);
              const slots = current.detail?.tabs[0]?.elements.filter(isChildSkillIcon) || [];
              if (
                slots.length < preview.length ||
                preview.some(
                  (slot, i) =>
                    slot.data_equip_name && slot.data_equip_name !== slots[i]?.data_equip_name,
                )
              )
                throw new LocalDetailReadError(`${entry.name}的技能栏与概览不一致`);
            }
            await capture(`${name} / ${entry.name}`, entry.index);
          } catch (error) {
            await recordLocalIssue(error);
          }
        }
      } catch (error) {
        await recordLocalIssue(error);
      }
    }
    const detail = assemble(),
      failures = [...tabReadIssues, ...captureIssues(detail, true, true, listing)];
    if (nativeTabCapture?.attempts.some((attempt) => !attempt.actionId || !attempt.read))
      failures.push("七个主标签的原生点击或读取回执仍有缺项");
    if (failures.length)
      throw new IncompleteCaptureError(
        "角色资料未完整读取：" + failures.join("；"),
        detail,
        new Error(failures.join("；")),
      );
    return detail;
  } catch (error) {
    if (error instanceof IncompleteCaptureError) throw error;
    if (!tabs.length) throw error;
    throw new IncompleteCaptureError(
      `原生详情读取中断（${step}），已保留资料：${error instanceof Error ? error.message : String(error)}`,
      assemble(),
      error,
    );
  }
}
