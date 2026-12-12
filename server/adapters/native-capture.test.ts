import { describe, expect, it } from "vite-plus/test";
import { collectNativeDetail, type NativeCaptureIO } from "./native-capture";
import { MAIN_TABS } from "../crawler/detail-tabs";
import { captureIssues, IncompleteCaptureError } from "../crawler/capture-readiness";
import { analysisRecord } from "../../tests/fixtures/analysis";
import type { PageSnapshot } from "./contracts";
import { LocalDetailReadError } from "./contracts";
import { createHash } from "node:crypto";

function fixture() {
  const listing = analysisRecord("a").listing;
  let selected = "人物/修炼";
  const names = [
    "师门一式",
    "师门二式",
    "师门三式",
    "师门四式",
    "师门五式",
    "师门六式",
    "师门七式",
  ];
  const source = {
    serverId: listing.serverId,
    eid: listing.eid,
    holyLevel: 0,
    riders: {},
    advancedMount: { isJinJie: 0 },
    hasArtifact: false,
    idEffects: [],
    allSkills: Object.fromEntries(names.map((_, index) => [String(index + 1), 1])),
    assets: { iCash: 0, iSaving: 0, iLearnCash: 0, xianyu: 0 },
  };
  let revision = createHash("sha256")
    .update(JSON.stringify({ source, version: 1 }))
    .digest("hex");
  const assetContent: Record<string, string> = {
    坐骑: "无坐骑",
    "锦衣/外观": "无锦衣\n无祥瑞",
    玩家之家: "无房屋\n无庭院",
  };
  const snapshot = (): PageSnapshot => ({
    context: {
      schemaVersion: 1,
      runId: "run",
      queryId: "query",
      actionId: "action",
      pageId: "page",
      pageGeneration: 1,
      browserSessionEpoch: "session",
      stopEpoch: 0,
      observedAt: new Date().toISOString(),
      receivedAt: new Date().toISOString(),
      sourceKind: "extension-native",
    },
    url: listing.url,
    title: "synthetic public role",
    revision: "snapshot-" + selected,
    visible: true,
    loading: false,
    access: "normal",
    empty: false,
    productIdentity: { serverId: listing.serverId, eid: listing.eid },
    productRevision: revision,
    controls: {
      tabs: [...MAIN_TABS],
      subtabs: [],
      pets: [],
      mounts: [],
      children: [],
      petCount: 0,
      selectedPet: null,
      selectedMount: null,
      selectedChild: null,
      items: [],
    },
    valuationSource: source,
    detail: {
      url: listing.url,
      collectedAt: new Date().toISOString(),
      tabs: [
        {
          name: selected,
          contentText: assetContent[selected] ?? selected,
          text:
            selected === "技能"
              ? "师门技能\n" + names.map((name) => "1\n" + name).join("\n") + "\n生活技能"
              : selected === "道具/法宝"
                ? "无装备"
                : selected === "召唤兽/孩子"
                  ? "召唤兽（0/20）\n暂无召唤兽"
                  : selected,
          fields: [],
          tables: [],
          elements:
            selected === "技能"
              ? names.map((name) => ({
                  data_skill_type: "school_skill",
                  data_equip_name: name,
                  data_equip_level: "1",
                }))
              : [],
          tooltips: [],
        },
      ],
      raw: { EquipInfo: { server_id: listing.serverId, eid: listing.eid } },
    },
  });
  const io: NativeCaptureIO = {
    observer: {
      mode: "extension-native",
      snapshot: async () => snapshot(),
      waitFor: async () => snapshot(),
      evidence: async () => {
        const value = snapshot();
        return { context: value.context, revision: value.revision, snapshot: value };
      },
      close: async () => {},
    },
    query: async (target) => {
      if (target.kind === "detail-tab") selected = target.name;
      return snapshot();
    },
  };
  return {
    listing,
    io,
    snapshot,
    setRevision: (value: string) => {
      revision = createHash("sha256")
        .update(JSON.stringify({ source, version: value }))
        .digest("hex");
    },
  };
}
describe("native plain-data complete capture contract", () => {
  it("reads all seven main tabs after a safe local failure and saves the item as incomplete", async () => {
    const f = fixture();
    const query = f.io.query.bind(f.io);
    const visited: string[] = [];
    f.io.query = async (...args) => {
      const target = args[0];
      if (target.kind === "detail-tab") visited.push(target.name);
      const snapshot = await query(...args);
      if (snapshot.detail?.tabs[0].name === "道具/法宝") {
        snapshot.detail.tabs[0].elements = [
          { data_equip_name: "角色装备", data_equip_type: "123" },
        ];
        snapshot.controls!.items = [{ index: 0, name: "角色装备", modelId: "123", location: "" }];
      }
      if (target.kind === "inspect-item") throw new LocalDetailReadError("图标滚动核验失败");
      return snapshot;
    };
    const error = await collectNativeDetail(f.io, f.listing, new AbortController().signal).catch(
      (failure: unknown) => failure,
    );
    expect(error).toBeInstanceOf(IncompleteCaptureError);
    const detail = (error as IncompleteCaptureError).detail;
    expect(visited).toEqual(MAIN_TABS);
    expect(detail.tabs.map((tab) => tab.name)).toEqual(MAIN_TABS);
    expect(detail.raw.nativeTabReadIssues).toEqual(["「道具/法宝」图标滚动核验失败"]);
    expect(detail.equipmentCapture?.complete).toBe(false);
  });

  it("ends detail reading when its binding changes after a local rejection", async () => {
    const f = fixture();
    const query = f.io.query.bind(f.io);
    const snapshot = f.io.observer.snapshot.bind(f.io.observer);
    const visited: string[] = [];
    let changed = false;
    f.io.observer.snapshot = async () => {
      const value = await snapshot();
      if (changed) value.context.pageGeneration++;
      return value;
    };
    f.io.query = async (...args) => {
      if (args[0].kind === "detail-tab") {
        visited.push(args[0].name);
        if (args[0].name === "技能") {
          changed = true;
          throw new LocalDetailReadError("当前控件未通过校验");
        }
      }
      return query(...args);
    };
    const error = await collectNativeDetail(f.io, f.listing, new AbortController().signal).catch(
      (failure: unknown) => failure,
    );
    expect(error).toBeInstanceOf(IncompleteCaptureError);
    expect((error as Error).message).toContain("绑定已变化");
    expect(visited).toEqual(["人物/修炼", "技能"]);
  });
  it("visits the same seven main tabs and passes the existing identity/skill/asset validators", async () => {
    const f = fixture();
    const result = await collectNativeDetail(f.io, f.listing, new AbortController().signal);
    expect(result.tabs.map((tab) => tab.name)).toEqual(MAIN_TABS);
    expect(captureIssues(result, true, true, f.listing)).toEqual([]);
    expect(result.equipmentCapture?.emptyProof).toBe("explicit-text");
    expect(result.petCapture?.complete).toBe(true);
  });
  it.each([
    "rerender",
    "hover-refresh",
    "tooltip",
    "empty-label",
    "empty-tooltip",
    "no-tooltip",
    "old-action",
    "different-image",
    "wrong-child",
    "unbound",
    "lost-slot",
  ])("reads the child panel before deciding a blank fifth skill (%s)", async (mode) => {
    const f = fixture();
    const query = f.io.query.bind(f.io);
    const visited: string[] = [];
    const web = (value: PageSnapshot): PageSnapshot => ({
      ...value,
      url: "https://xyq.cbg.163.com/web/equip/1/child-fixture",
      webRoleDetailReady: true,
    });
    const names = ["偷袭", "金仙秘术", "龙卷雨击", "龙腾", ""];
    const requests: string[] = [];
    let latest = web(f.snapshot());
    f.io.observer.snapshot = async () => latest;
    f.io.query = async (...args) => {
      const target = args[0];
      if (target.kind === "detail-tab") visited.push(target.name);
      const value = (latest = web(await query(...args)));
      const tab = value.detail!.tabs[0];
      if (tab.name !== "召唤兽/孩子") return value;
      if (target.kind === "detail-entry") {
        expect(target.section).toBe("child");
        requests.push("select");
      }
      const controls = value.controls!;
      controls.children = [{ index: 0, name: "孩子1" }];
      controls.selectedChild = 0;
      tab.elements = [
        { data_idx: "0", data_equip_location: "RoleChilds", data_cbg_observed_index: "0" },
      ];
      controls.items = [{ index: 0, name: "", location: "RoleChilds", modelId: "" }];
      for (const [i, original] of names.entries()) {
        const index = i + 1;
        if (mode === "lost-slot" && !original && requests.length) continue;
        const name = !original && mode === "rerender" && requests.length ? "治疗" : original;
        tab.elements.push({
          data_cbg_observed_index: String(index),
          data_equip_location: "child_skill_table",
          data_equip_name: name,
          data_equip_desc: name ? "技能说明" : "",
          data_tip_box: "RoleSkillTipsBox",
          ...(!name && mode === "empty-label" ? { "aria-label": "空技能格" } : {}),
        });
        controls.items.push({
          index,
          name,
          location: "child_skill_table",
          modelId: "",
          childSkill: mode === "unbound" ? undefined : { childIndex: 0, token: "skill-" + index },
        });
      }
      if (target.kind === "inspect-item") {
        requests.push("hover");
        expect(target).toMatchObject({
          index: 5,
          location: "child_skill_table",
          name: "",
          childSkill: { childIndex: 0, token: "skill-5" },
        });
        if (mode === "different-image") controls.items[5].childSkill!.token = "different";
        if (mode === "wrong-child") controls.selectedChild = 1;
        const tip = mode === "empty-tooltip" ? "空技能槽" : "治疗\n恢复气血";
        if (mode === "hover-refresh") {
          tab.elements[5].data_equip_name = "治疗";
          tab.elements[5].data_equip_desc = "技能说明";
        }
        tab.tooltips = [tip];
        value.targetObservation = {
          actionId: mode === "old-action" ? "previous" : value.context.actionId!,
          rect: { x: 50, y: 60, width: 30, height: 30 },
          childSkillTooltip: mode === "no-tooltip" || mode === "hover-refresh" ? undefined : tip,
        };
      }
      return value;
    };
    const result = await collectNativeDetail(f.io, f.listing, new AbortController().signal).catch(
      (error: unknown) => {
        if (!(error instanceof IncompleteCaptureError)) throw error;
        return error;
      },
    );
    expect(visited).toEqual(MAIN_TABS);
    expect(requests).toEqual(
      ["rerender", "empty-label", "unbound", "lost-slot"].includes(mode)
        ? ["select"]
        : ["select", "hover"],
    );
    const success = [
      "rerender",
      "hover-refresh",
      "tooltip",
      "empty-label",
      "empty-tooltip",
    ].includes(mode);
    expect(result instanceof IncompleteCaptureError).toBe(!success);
    const detail = result instanceof IncompleteCaptureError ? result.detail : result;
    const panel = detail.tabs.find((t) => t.name === "召唤兽/孩子 / 孩子1");
    expect(detail.nativeTabCapture?.attempts).toHaveLength(7);
    if (!success) {
      expect(detail.nativeTabCapture?.attempts[3].issue).toContain(
        mode === "lost-slot" ? "概览" : "第5个技能",
      );
      expect(detail.petCapture?.complete).toBe(false);
      return;
    }
    expect(captureIssues(detail, true, true, f.listing)).toEqual([]);
    expect(panel!.items!.slice(0, 4).map((item) => item.name)).toEqual(names.slice(0, 4));
    if (mode.startsWith("empty")) {
      expect(panel!.items).toHaveLength(4);
      expect(panel?.emptyChildSkillSlots).toMatchObject([{ index: 5 }]);
      expect(detail.sourceEvidence?.fields).toContainEqual({
        path: "tabs.召唤兽/孩子 / 孩子1.emptyChildSkillSlots[0].label",
        source: mode === "empty-label" ? "element-attributes" : "tooltip",
        state: "explicit-empty",
      });
    } else {
      expect(panel!.items![4]).toMatchObject({
        name: "治疗",
        description: mode === "tooltip" ? "恢复气血" : "技能说明",
      });
      if (mode === "tooltip") expect(panel!.items![4].nameSource).toBe("tooltip");
    }
  });
  it.each(["direct", "tooltip", "unrelated"])(
    "reads a pet accessory (%s) through the verified selection without reading its duplicate",
    async (source) => {
      const f = fixture();
      const query = f.io.query.bind(f.io);
      const url = "https://xyq.cbg.163.com/web/equip/1/official-child";
      const accessory = {
        data_cbg_observed_index: "0",
        data_equip_name: "",
        data_equip_type: "99901",
        data_equip_location: "RolePetShipin",
        data_equip_desc: "玄天灵力 0 （已染色）",
      };
      const ready = (value: PageSnapshot) => ({
        ...value,
        url,
        webRoleDetailReady: true,
      });
      f.io.observer.snapshot = async () => ready(f.snapshot());
      let selectedPet = false;
      let selectedChild = false;
      let hovered = false;
      const mirroredSkill = {
        data_cbg_observed_index: "1",
        data_equip_name: "",
        data_skill_type: "cifu",
        data_equip_location: "RolePetSkill",
      };
      const childSkill = {
        data_cbg_observed_index: "2",
        data_equip_name: "治疗",
        data_skill_type: "childSkill",
        data_equip_location: "child_skill_table",
        data_tip_box: "RoleSkillTipsBox",
        data_equip_desc: "恢复战斗中的气血",
      };
      f.io.query = async (...args) => {
        const target = args[0];
        const value = ready(await query(...args));
        if (value.detail?.tabs[0].name !== "召唤兽/孩子") return value;
        value.controls!.petCount = 1;
        value.controls!.pets = [{ index: 0, name: "召唤兽1" }];
        value.controls!.items = [
          { index: 0, name: "", modelId: "99901", location: "RolePetShipin" },
        ];
        selectedPet ||= target.kind === "detail-entry" && target.section === "pet";
        selectedChild ||= target.kind === "detail-entry" && target.section === "child";
        if (source === "direct") value.controls!.children = [{ index: 0, name: "孩子1" }];
        if (selectedChild) value.controls!.selectedChild = 0;
        value.detail.tabs[0].elements = selectedChild
          ? [accessory, mirroredSkill, childSkill]
          : [accessory];
        if (target.kind === "inspect-item") {
          expect(selectedPet).toBe(true);
          expect(target).toMatchObject({ name: "", modelId: "99901", location: "RolePetShipin" });
          hovered = true;
          value.detail.tabs[0].tooltips = [
            source === "tooltip" ? "样例饰品\n玄天灵力 0 （已染色）" : "其他物品\n伤害 +2",
          ];
        }
        value.petProof = {
          text: "类型：雷龙\n等级：120\n成长：1.1\n攻击资质：1000\n防御资质：1000\n体力资质：1000\n法力资质：1000\n速度资质：1000\n躲闪资质：1000",
          elements: [
            selectedPet && source === "direct"
              ? { ...accessory, data_equip_name: "样例饰品" }
              : accessory,
            ...(selectedChild ? [mirroredSkill] : []),
          ],
          counts: { skills: 0, equipment: 1, innerSkills: 0 },
          sections: { skills: true, equipment: true, innerSkills: true },
          declared: { skills: 0, equipment: 1, innerSkills: 0 },
          loading: false,
        };
        return value;
      };
      const capture = collectNativeDetail(f.io, f.listing, new AbortController().signal);
      if (source === "unrelated") {
        const result = await capture.catch((error: unknown) => error);
        expect(result).toBeInstanceOf(IncompleteCaptureError);
        expect((result as Error).message).toContain("召唤兽饰品提示框未提供名称");
        expect((result as IncompleteCaptureError).detail.nativeTabCapture?.attempts).toHaveLength(
          7,
        );
        return;
      }
      const result = await capture;
      expect(selectedPet).toBe(true);
      expect(hovered).toBe(source === "tooltip");
      expect(result.petCapture?.complete).toBe(true);
      const tab = result.tabs.find((entry) => entry.name === "召唤兽/孩子")!;
      expect(tab.elements).toEqual([accessory]);
      expect(tab.pets?.[0].equipment).toMatchObject([{ name: "样例饰品", modelId: "99901" }]);
      if (source === "tooltip") expect(tab.pets?.[0].equipment[0].nameSource).toBe("tooltip");
      if (source === "direct") {
        const child = result.tabs.find((entry) => entry.name === "召唤兽/孩子 / 孩子1")!;
        expect(child.elements).toContainEqual(mirroredSkill);
        expect(child.items).toMatchObject([{ name: "治疗", category: "孩子技能" }]);
      }
    },
  );
  it.each(["unnamed", "reordered", "rebound"])(
    "keeps an unnamed pet slot partial and reads the second pet only on a stable roster (%s)",
    async (mode) => {
      const f = fixture();
      const query = f.io.query.bind(f.io);
      const url = "https://xyq.cbg.163.com/web/equip/1/official-pets";
      const entries = [0, 1].map((index) => ({ index, name: `召唤兽${index + 1}` }));
      const slot = {
        data_cbg_observed_index: "0",
        data_equip_location: "RolePetShipin",
        data_equip_type: "27506",
        data_equip_name: "",
        data_equip_desc: " #Y#r玄天灵力 741 （已染色）",
      };
      const read: number[] = [];
      let selected = 0;
      let hovered = false;
      const panel = (value: PageSnapshot) => {
        value.url = url;
        value.webRoleDetailReady = true;
        if (value.detail?.tabs[0].name !== "召唤兽/孩子") return value;
        if (hovered && mode === "rebound") value.context.pageGeneration++;
        const equipped = selected === 0;
        value.controls!.petCount = 2;
        value.controls!.pets = hovered && mode === "reordered" ? [...entries].reverse() : entries;
        value.controls!.selectedPet = selected;
        value.controls!.items = equipped
          ? [{ index: 0, name: "", location: "RolePetShipin", modelId: "27506" }]
          : [];
        value.detail.tabs[0].text = "召唤兽（2/11）";
        value.detail.tabs[0].elements = equipped ? [slot] : [];
        value.detail.tabs[0].tooltips = hovered ? ["玄天灵力 741 （已染色）"] : [];
        value.petProof = {
          text: `类型：${equipped ? "金翼" : "雷龙"}\n等级：119\n成长：1.1\n攻击资质：1000\n防御资质：1000\n体力资质：1000\n法力资质：1000\n速度资质：1000\n躲闪资质：1000`,
          elements: equipped ? [slot] : [],
          counts: { skills: 0, equipment: Number(equipped), innerSkills: 0 },
          sections: { skills: true, equipment: true, innerSkills: true },
          declared: { skills: 0, equipment: Number(equipped), innerSkills: 0 },
          loading: false,
        };
        return value;
      };
      f.io.observer.snapshot = async () => panel(f.snapshot());
      f.io.query = async (...args) => {
        const target = args[0];
        if (target.kind === "detail-entry") {
          selected = target.index;
          read.push(selected);
        }
        hovered = target.kind === "inspect-item";
        return panel(await query(...args));
      };
      const result = await collectNativeDetail(f.io, f.listing, new AbortController().signal).catch(
        (failure: unknown) => failure,
      );
      expect(result).toBeInstanceOf(IncompleteCaptureError);
      const detail = (result as IncompleteCaptureError).detail;
      expect(read).toEqual(mode === "unnamed" ? [0, 1] : [0]);
      expect(detail.petCapture?.complete).toBe(false);
      const attempts = detail.nativeTabCapture!.attempts;
      if (mode === "rebound") {
        expect(attempts.at(-1)?.name).toBe("召唤兽/孩子");
        expect((result as Error).message).toContain("绑定已变化");
        return;
      }
      expect(attempts.map(({ name }) => name)).toEqual(MAIN_TABS);
      expect(attempts[3].issue).toContain("召唤兽饰品提示框未提供名称");
      if (mode === "reordered") {
        expect(attempts[3].issue).toContain("召唤兽入口已变化");
        return;
      }
      const pets = detail.tabs.find((tab) => tab.name === "召唤兽/孩子")!.pets!;
      expect(pets.map((pet) => pet.name)).toEqual(["金翼", "雷龙"]);
      expect(pets[0].equipment[0]).toMatchObject({
        modelId: "27506",
        description: "玄天灵力 741 （已染色）",
      });
      expect(pets[0].equipment[0].nameSource).toBeUndefined();
    },
  );
  it("pins the modern detail revision only after the official role panel is ready", async () => {
    const f = fixture();
    const url = "https://xyq.cbg.163.com/web/equip/1/official-child";
    const query = f.io.query.bind(f.io);
    let hydrated = false;
    const snapshot = (value: PageSnapshot): PageSnapshot => ({
      ...value,
      url,
      webRoleDetailReady: hydrated,
    });
    f.io.observer.snapshot = async () => snapshot(f.snapshot());
    f.io.observer.waitFor = async (predicate) => {
      expect(predicate(snapshot(f.snapshot()))).toBe(false);
      hydrated = true;
      f.setRevision("hydrated");
      const value = snapshot(f.snapshot());
      expect(predicate(value)).toBe(true);
      return value;
    };
    f.io.query = async (...args) => {
      expect(hydrated).toBe(true);
      return snapshot(await query(...args));
    };
    const result = await collectNativeDetail(f.io, f.listing, new AbortController().signal);
    expect(result.sourceEvidence).toMatchObject({
      stable: true,
      initialRevision: f.snapshot().productRevision,
      finalRevision: f.snapshot().productRevision,
    });
    expect(result.nativeTabCapture?.attempts.map((entry) => entry.name)).toEqual(MAIN_TABS);
  });
  it("reuses identity/model/description-checked AllEquip levels for nonempty worn equipment", async () => {
    const f = fixture(),
      query = f.io.query.bind(f.io);
    const source = {
      serverId: f.listing.serverId,
      eid: f.listing.eid,
      allEquip: { "1": { iType: 123, cDesc: "防御 +100", obj_level: 120 } },
    };
    f.io.query = async (...args) => {
      const value = await query(...args);
      value.wornEquipment = source;
      if (value.detail?.tabs[0].name === "道具/法宝") {
        value.detail.tabs[0].text = "现金：0";
        value.detail.tabs[0].elements = [
          {
            data_equip_name: "测试头盔",
            data_equip_type: "123",
            data_equip_location: "role_using_equip_1",
            data_equip_desc: "防御 +100",
          },
        ];
        value.controls!.items = [
          { index: 0, name: "测试头盔", modelId: "123", location: "role_using_equip_1" },
        ];
        if (args[0].kind === "inspect-item") {
          expect(args[0]).toEqual({ kind: "inspect-item", ...value.controls!.items[0] });
          value.detail.tabs[0].tooltips = ["测试头盔\n防御 +100"];
        }
      }
      return value;
    };
    const result = await collectNativeDetail(f.io, f.listing, new AbortController().signal);
    expect(result.tabs.find((tab) => tab.name === "道具/法宝")?.items?.[0].attributes?.等级).toBe(
      "120",
    );
    expect(result.equipmentCapture?.complete).toBe(true);
    expect(result.raw.wornEquipment).toEqual(source);
    source.eid = "another-product";
    await expect(
      collectNativeDetail(f.io, f.listing, new AbortController().signal),
    ).rejects.toBeInstanceOf(IncompleteCaptureError);
  });
  it.each([true, false])(
    "checks a model-less official YuHun icon against its exact captured item (matching=%s)",
    async (matching) => {
      const f = fixture();
      const official = (value: PageSnapshot): PageSnapshot => ({
        ...value,
        url: "https://xyq.cbg.163.com/web/equip/1/official-role",
        webRoleDetailReady: true,
      });
      const query = f.io.query.bind(f.io);
      f.io.observer.snapshot = async () => official(f.snapshot());
      f.io.query = async (...args) => {
        const value = official(await query(...args));
        const tab = value.detail!.tabs[0];
        if (tab.name === "道具/法宝") {
          tab.text = "道具和法宝";
          tab.equipmentContainers = [
            {
              id: "RoleYuHun",
              present: true,
              visible: true,
              icons: [{ name: "上古玉魄·阳", modelId: "" }],
            },
          ];
          tab.elements = [
            {
              data_equip_location: "RoleYuHun",
              data_equip_name: matching ? "上古玉魄·阳" : "上古玉魄·阴",
              data_equip_desc: "速度 +11#r耐久度 295#r奇袭特技: [空]",
            },
          ];
        }
        expect(args[0].kind).not.toBe("inspect-item");
        return value;
      };
      const capture = collectNativeDetail(f.io, f.listing, new AbortController().signal);
      if (matching)
        await expect(capture).resolves.toMatchObject({ equipmentCapture: { complete: true } });
      else await expect(capture).rejects.toThrow("RoleYuHun存在尚未逐项读取的图标");
    },
  );
  it("keeps a life skill without an observed level partial instead of skipping its missing fields", async () => {
    const f = fixture();
    const query = f.io.query.bind(f.io);
    f.io.query = async (...args) => {
      const value = await query(...args);
      if (value.detail?.tabs[0].name === "技能")
        value.detail.tabs[0].elements.push({
          data_skill_type: "life_skill",
          data_equip_name: "烹饪技巧",
        });
      return value;
    };
    const result = await collectNativeDetail(f.io, f.listing, new AbortController().signal).catch(
      (error: unknown) => error,
    );
    expect(result).toBeInstanceOf(IncompleteCaptureError);
    expect(
      (result as IncompleteCaptureError).detail.tabs
        .find((tab) => tab.name === "技能")
        ?.items?.filter((item) => item.category === "师门技能"),
    ).toHaveLength(7);
  });
  it("collects a missing advanced mount skill level from its matching tooltip", async () => {
    const f = fixture();
    const query = f.io.query.bind(f.io);
    const control = { index: 0, name: "正身清心", modelId: "", location: "jinjie_skill_grid" };
    f.io.query = async (...args) => {
      const value = await query(...args);
      const tab = value.detail!.tabs[0];
      if (tab.name === "坐骑") {
        tab.elements = [
          {
            data_equip_name: control.name,
            data_equip_location: control.location,
            data_tip_box: "RoleSkillTipsBox",
            data_equip_desc: "统驭的召唤兽每天前3次使用长寿面不会中毒",
          },
        ];
        value.controls!.items = [control];
        if (args[0].kind === "inspect-item") {
          expect(args[0]).toEqual({ kind: "inspect-item", ...control });
          tab.tooltips = ["正身清心\n等级：3\n统驭的召唤兽每天前3次使用长寿面不会中毒"];
        }
      }
      return value;
    };
    const result = await collectNativeDetail(f.io, f.listing, new AbortController().signal);
    expect(result.tabs.find((tab) => tab.name === "坐骑")?.items?.[0]).toMatchObject({
      kind: "skill",
      name: control.name,
      level: "3",
      readSources: { level: "tooltip" },
    });
  });
  it("preserves the complete official mount skill table with the displayed skill text", async () => {
    const f = fixture();
    const mpSkill = Array.from({ length: 6 }, (_, index) => ({
      type: index + 1,
      skills: [{ skill_id: 611 + index, level: index === 0 ? 1 : 0 }],
    }));
    const official = (value: PageSnapshot): PageSnapshot => ({
      ...value,
      url: "https://xyq.cbg.163.com/web/equip/1/official-role",
      webRoleDetailReady: true,
      valuationSource: {
        ...value.valuationSource,
        advancedMount: {
          isJinJie: 1,
          iGrow: 220,
          iExGrow: 100,
          aAttrSchemes: [{ cMainAttr: "iRd_Str", mpRatio: { iRd_Str: 50 } }],
          mpSkill,
        },
      },
    });
    f.io.observer.snapshot = async () => official(f.snapshot());
    const query = f.io.query.bind(f.io);
    f.io.query = async (...args) => {
      expect(args[0].kind).not.toBe("inspect-item");
      const value = official(await query(...args));
      const tab = value.detail!.tabs[0];
      if (tab.name === "坐骑") {
        tab.contentText = "进阶坐骑\n成长：2.2100";
        tab.elements = [
          {
            data_equip_name: "正身清心",
            data_equip_location: "jinjie_skill_grid",
            data_tip_box: "RoleSkillTipsBox",
            data_equip_desc: "统驭的召唤兽每天第1次使用长寿面不会中毒",
          },
        ];
      }
      return value;
    };
    const result = await collectNativeDetail(f.io, f.listing, new AbortController().signal);
    expect(result.valuation?.source.advancedMount).toMatchObject({ mpSkill });
    expect(result.tabs.find((tab) => tab.name === "坐骑")?.items?.[0]).toMatchObject({
      name: "正身清心",
      description: "统驭的召唤兽每天第1次使用长寿面不会中毒",
    });
    expect(result.tabs.find((tab) => tab.name === "坐骑")?.items?.[0].level).toBeUndefined();
  });
  it("retains an unnamed regular mount skill's ID and level in the official table", async () => {
    const f = fixture();
    const riders = {
      one: { iGrow: 230, exgrow: 0, mattrib: "力量", all_skills: { 600: 3, 608: 3 } },
    };
    const official = (value: PageSnapshot): PageSnapshot => ({
      ...value,
      url: "https://xyq.cbg.163.com/web/equip/1/official-role",
      webRoleDetailReady: true,
      valuationSource: { ...value.valuationSource, riders },
    });
    f.io.observer.snapshot = async () => official(f.snapshot());
    const query = f.io.query.bind(f.io);
    f.io.query = async (...args) => {
      const target = args[0];
      expect(target.kind).not.toBe("inspect-item");
      const value = official(await query(...args));
      const tab = value.detail!.tabs[0];
      if (tab.name !== "坐骑") return value;
      tab.contentText = "坐骑\n成长：2.30";
      value.controls!.mounts = [{ index: 0, name: "坐骑1" }];
      if (target.kind === "detail-entry") value.controls!.selectedMount = 0;
      const slot = {
        data_equip_location: "RoleRiderSkill",
        data_tip_box: "RoleSkillTipsBox",
        data_skill_type: "riderSkill",
        data_equip_level: "3",
      };
      tab.elements = [
        { ...slot, data_equip_name: "开天辟地", data_equip_desc: "力量点数×15%" },
        { ...slot, data_equip_name: "", data_equip_desc: "" },
      ];
      return value;
    };
    const result = await collectNativeDetail(f.io, f.listing, new AbortController().signal);
    expect(result.valuation?.source.riders).toEqual(riders);
    expect(result.tabs.find((tab) => tab.name === "坐骑")?.items).toEqual([]);
    expect(result.tabs.find((tab) => tab.name === "坐骑 / 第1只")?.items).toMatchObject([
      { name: "开天辟地", level: "3" },
    ]);
  });
  it("reads each distinct warehouse icon when names, models and locations are identical", async () => {
    const f = fixture();
    const query = f.io.query.bind(f.io);
    const inspected: number[] = [];
    const elements = [100, 200].map((defense) => ({
      data_equip_name: "同名仓库头盔",
      data_equip_type: "900199",
      data_equip_location: "RoleStoreEquips",
      data_equip_category: "头盔",
      data_equip_desc: `等级：120#r防御：${defense}`,
    }));
    f.io.query = async (...args) => {
      const value = await query(...args);
      if (value.detail?.tabs[0].name === "道具/法宝") {
        value.detail.tabs[0].text = "道具和法宝";
        value.detail.tabs[0].elements = elements;
        value.controls!.items = elements.map((attrs, index) => ({
          index,
          name: attrs.data_equip_name,
          modelId: attrs.data_equip_type,
          location: attrs.data_equip_location,
        }));
        const target = args[0];
        if (target.kind === "inspect-item") {
          inspected.push(target.index);
          value.detail.tabs[0].tooltips = [
            `同名仓库头盔\n等级：120\n防御：${target.index === 0 ? 100 : 200}`,
          ];
        }
      }
      return value;
    };
    const result = await collectNativeDetail(f.io, f.listing, new AbortController().signal);
    expect(inspected).toEqual([0, 1]);
    expect(
      result.tabs.find((tab) => tab.name === "道具/法宝")?.items?.map((item) => item.description),
    ).toEqual(["等级：120\n防御：100", "等级：120\n防御：200"]);
    expect(captureIssues(result, true, true, f.listing)).toEqual([]);
  });
  it("keeps partial snapshots when the source version changes mid-read", async () => {
    const f = fixture();
    const query = f.io.query.bind(f.io);
    f.io.query = async (...args) => {
      if (args[0].kind === "detail-tab" && args[0].name === "技能") f.setRevision("changed");
      return query(...args);
    };
    const error = await collectNativeDetail(f.io, f.listing, new AbortController().signal).catch(
      (error: unknown) => error,
    );
    expect(error).toBeInstanceOf(IncompleteCaptureError);
    expect((error as IncompleteCaptureError).detail.tabs).toHaveLength(1);
    expect((error as IncompleteCaptureError).detail.valuation?.issues.join(" ")).toContain(
      "版本变化",
    );
  });
  it("does not relabel another selected tab as the requested main tab", async () => {
    const f = fixture();
    f.io.query = async () => f.snapshot();
    const error = await collectNativeDetail(f.io, f.listing, new AbortController().signal).catch(
      (error: unknown) => error,
    );
    expect(error).toBeInstanceOf(IncompleteCaptureError);
    expect((error as IncompleteCaptureError).detail.tabs).toHaveLength(1);
  });
});
