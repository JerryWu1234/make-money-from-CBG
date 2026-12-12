(() => {
  if (globalThis.__cbgIsolatedObserver) return;
  const pageId = crypto.randomUUID();
  const contentBuild = chrome.runtime.getManifest?.().version_name;
  let generation = 1,
    globals = {},
    hasMainRender = false,
    business = [],
    revision = 0,
    lastUrl = location.href,
    lastPath = location.pathname,
    lastFingerprint = "";
  const nodes = new Map();
  const childSkillImages = new WeakMap();
  let webRoleIdentities = new WeakMap();
  let stopped = true,
    observing = false,
    lifecycle = 0,
    observerToken = null,
    timer = null,
    delayed = null,
    lastSentAt = 0,
    pending = false,
    actionContext = null,
    ownedDetailObservation = false,
    bindingContext = null,
    listCommitSequence = 0,
    lastListCommit = null,
    marketAction = null;
  const marketRequests = new Map();
  const trustedClick = (event) => {
    if (
      !event.isTrusted ||
      !marketAction ||
      marketAction.actionId !== actionContext?.actionId ||
      !event.composedPath().includes(marketAction.node)
    )
      return;
    marketAction.activationTime = event.timeStamp;
    marketAction.activatedAt = new Date().toISOString();
    marketAction.requestId = null;
    marketAction.responseEventId = null;
  };
  const visible = (el) =>
    el instanceof HTMLElement &&
    el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
  const text = (el) => (el?.innerText || el?.textContent || "").trim();
  const allowed = () =>
    location.origin === "https://xyq.cbg.163.com" &&
    !/login|pay|order|purchase|account/i.test(location.pathname);
  const MAIN_TABS = [
    "人物/修炼",
    "技能",
    "道具/法宝",
    "召唤兽/孩子",
    "坐骑",
    "锦衣/外观",
    "玩家之家",
  ];
  function rootNode() {
    if (location.pathname.startsWith("/web/equip/")) {
      const root = document.querySelector("#role_info_box");
      return visible(root) ? root.closest(".role-detail-info") || root : null;
    }
    const first = [...document.querySelectorAll("a,li,span,button")].find(
      (el) => visible(el) && text(el) === MAIN_TABS[0],
    );
    if (!first) return null;
    let root = first.parentElement;
    while (root?.parentElement && text(root).length < 160) root = root.parentElement;
    return root;
  }
  function contentText(root) {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    const values = [];
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (!visible(node.parentElement) || !node.textContent?.trim()) continue;
      let excluded = false;
      for (let el = node.parentElement; el && el !== root; el = el.parentElement) {
        if (
          el.matches(
            'nav,header,script,style,textarea,[role="tooltip"],[id$="TipsBox"],[data-cbg-hover-tip]',
          ) ||
          new Set(
            [...el.querySelectorAll("a,button,li")]
              .map(text)
              .filter((value) => MAIN_TABS.includes(value)),
          ).size >= 4
        ) {
          excluded = true;
          break;
        }
      }
      const value = node.textContent.trim();
      if (!excluded && !MAIN_TABS.includes(value)) values.push(value);
    }
    return values.join("\n");
  }
  function attrs(el) {
    const result = {};
    const ancestors = [];
    for (let node = el, depth = 0; node && depth < 3; node = node.parentElement, depth++)
      ancestors.unshift(node);
    for (const node of ancestors)
      for (const attr of node.attributes)
        if (/^(data[-_]|alt$|title$)/.test(attr.name))
          result[attr.name.replace(/^data-/, "data_")] = attr.value;
    const container = el.closest("[data-equip-location], [data_equip_location], [id]");
    if (container)
      result.data_equip_location ||=
        container.getAttribute("data-equip-location") ||
        container.getAttribute("data_equip_location") ||
        container.id;
    if (result.data_equip_location === "child_skill_table" && el.hasAttribute("aria-label"))
      result["aria-label"] = el.getAttribute("aria-label");
    const skillRow = el.parentElement;
    if (
      !result.data_equip_level &&
      ["school_skill", "life_skill_lists", "juqing_skill_lists"].includes(result.data_skill_type) &&
      skillRow?.matches("#role_info_box :is(li, td)") &&
      visible(skillRow)
    ) {
      const children = [...skillRow.children].filter(visible);
      const [icon, level, name] = children;
      const levelText = text(level);
      if (
        children.length === 3 &&
        icon === el &&
        level.matches("p") &&
        name.matches("h5") &&
        text(name) === result.data_equip_name &&
        /^\d{1,3}$/.test(levelText)
      )
        result.data_visible_level = levelText;
    }
    return result;
  }
  function trainingAttrs(anchor) {
    const row = anchor.closest("tr"),
      table = row?.closest("table");
    if (!row || !table) return {};
    // A row shared by multiple product links cannot prove whose values these are.
    const products = [...row.querySelectorAll("a.soldImg[href]")].filter(
      (node) => node.closest("tr") === row && node.closest("table") === table,
    );
    if (products.length !== 1 || products[0] !== anchor) return {};
    const fields = ["攻修", "防修", "法修", "抗法"],
      rows = [...table.rows].filter((node) => node.closest("table") === table),
      target = rows.indexOf(row),
      label = (cell) => cell.innerText.replace(/\s/g, ""),
      customHeaders = new Set(
        rows.filter(
          (node) =>
            !node.querySelector("a.soldImg[href]") &&
            fields.every((field) => [...node.cells].some((cell) => label(cell) === field)),
        ),
      ),
      isHeader = (cell) =>
        cell.tagName === "TH" ||
        cell.parentElement?.id === "order_menu" ||
        (!!cell.parentElement && customHeaders.has(cell.parentElement));
    let header = -1;
    for (let index = 0; index < target; index++)
      if (
        !rows[index].querySelector("a.soldImg[href]") &&
        [...rows[index].cells].some((cell) => isHeader(cell) && fields.includes(label(cell)))
      )
        header = index;
    if (header < 0 || target < 0 || target > 2000) return {};
    const grid = [];
    for (let index = 0; index <= target; index++) {
      const columns = (grid[index] ??= []);
      let column = 0;
      for (const cell of rows[index].cells) {
        while (columns[column]) column++;
        const width = cell.colSpan,
          height = cell.rowSpan || rows.length - index;
        if (column + width > 256) return {};
        for (let y = index; y <= Math.min(target, index + height - 1); y++) {
          const slots = (grid[y] ??= []);
          for (let x = column; x < column + width; x++) {
            if (slots[x]) return {};
            slots[x] = cell;
          }
        }
        column += width;
      }
    }
    if (
      grid[header].length !== grid[target].length ||
      Array.from(grid[header]).some((cell) => !cell) ||
      Array.from(grid[target]).some((cell) => !cell)
    )
      return {};
    const result = {};
    for (const field of fields) {
      const headers = [...new Set(grid[header])].filter(
        (cell) => isHeader(cell) && label(cell) === field,
      );
      if (headers.length !== 1 || headers[0].colSpan !== 1) continue;
      const cell = grid[target][grid[header].indexOf(headers[0])];
      // A rowspan from another product is not this product's evidence.
      if (
        cell?.parentElement !== row ||
        cell.colSpan !== 1 ||
        cell.querySelector("table, a.soldImg[href]")
      )
        continue;
      const value = cell.innerText.trim();
      if (value) result[field] = value;
    }
    return result;
  }
  const WEB_SERVER_AGES = ["3", "2", "1"];
  const WEB_SERVER_AGE_LABELS = {
    3: "3年以上",
    2: "1到3年",
    1: "1年内",
  };
  const isWebAppPath = () => /^\/(?:$|web(?:\/|$))/.test(location.pathname);
  const isWebLoginRedirect = () => {
    if (!/^\/web\/?$/.test(location.pathname)) return false;
    const paths = new URLSearchParams(location.search).getAll("owurl");
    return paths.length === 1 && /^\/cgi-bin\/(?:show_login|login)\.py\??$/.test(paths[0]);
  };
  const isWebRoleSearch = () =>
    location.pathname === "/web/advance/search" &&
    new URLSearchParams(location.search).get("search_type") === "overall_search_role";
  const normalizeWebAgeLabel = (value) =>
    value
      .replace(/\s/g, "")
      .replace("1年以内服", "1年内")
      .replace("1年内服", "1年内")
      .replace("1年以内", "1年内")
      .replace("1到3年服", "1到3年")
      .replace("3年以上服", "3年以上");
  const isWebOptionSelected = (el) =>
    el.classList.contains("cbg-ui-multi-select-item-on") ||
    el.classList.contains("on") ||
    [...el.classList].some((name) => name.startsWith("on_"));
  const findWebServerAgeButtons = (requireVisible, age) => {
    const expected = WEB_SERVER_AGE_LABELS[age];
    if (!expected) return [];
    return [
      ...document.querySelectorAll(
        ".cbg-ui-multi-select-item, #server_type li, #server_type_panel li",
      ),
    ].filter(
      (el) => (!requireVisible || visible(el)) && normalizeWebAgeLabel(text(el)) === expected,
    );
  };
  const readWebServerAges = () => {
    const options = WEB_SERVER_AGES.map((age) => findWebServerAgeButtons(true, age));
    if (options.some((nodes) => nodes.length !== 1)) return undefined;
    return WEB_SERVER_AGES.filter((_, index) => isWebOptionSelected(options[index][0])).sort();
  };
  const findWebNavButtons = (requireVisible) =>
    [...document.querySelectorAll('[stat*="cid:nav_overall"] a, [class*="nav-main_"] a')].filter(
      (el) => (!requireVisible || visible(el)) && text(el) === "全服搜索",
    );
  const findWebSubmitButtons = (requireVisible) =>
    [...document.querySelectorAll('[stat*="cid:overall_btn_search"]')].filter(
      (el) => (!requireVisible || visible(el)) && /全服搜索|搜索/.test(text(el) || el.value || ""),
    );
  const entries = (root, section) =>
    !root
      ? []
      : [
          ...root.querySelectorAll(
            section === "pet"
              ? '#RolePets img[data_idx], img[data_idx][src*="/pets/small/"]:not(#RoleSplitPets img), img[data-idx][src*="/pets/small/"]:not(#RoleSplitPets img), [data-pet-id], #pet_list li, #summon_list li, .pet_list li'
              : section === "mount"
                ? "#RoleRiders img[data_idx]"
                : "#RoleChilds img[data_idx], [data-child-id], .child_list li",
          ),
        ].filter(visible);
  function entryPortrait(node, target) {
    if (
      target.kind !== "detail-entry" ||
      !(node instanceof HTMLImageElement) ||
      node.getAttribute("data_idx") !== String(target.index)
    )
      return;
    const pet =
      target.section === "pet" &&
      /^https:\/\/cbg-xyq\.res\.netease\.com\/images\/pets\/small\/\d+\.gif$/.test(node.src);
    const mount =
      target.section === "mount" &&
      node.closest("#RoleRiders") &&
      /^https:\/\/cbg-xyq\.res\.netease\.com\/images\/riders\/\d+\.gif$/.test(node.src);
    if (pet || mount) return { src: node.src, index: target.index };
  }
  function equipmentIcon(node, target) {
    if (
      target.kind !== "inspect-item" ||
      !(node instanceof HTMLImageElement) ||
      !/^\d+$/.test(target.modelId)
    )
      return;
    const paths = [`equip/small/${target.modelId}.gif`, `fabao_new2/${target.modelId}.png`];
    if (!paths.some((path) => node.src === `https://cbg-xyq.res.netease.com/images/${path}`))
      return;
    const name = attrs(node).data_equip_name;
    if (name !== target.name) return;
    const { x, y, width, height } = node.getBoundingClientRect();
    return { src: node.src, modelId: target.modelId, name, rect: { x, y, width, height } };
  }
  const formatFenToYuan = (value) => {
    const numeric = Number(value);
    return Number.isFinite(numeric) &&
      numeric > 0 &&
      (typeof value === "number" || (typeof value === "string" && /^\d+$/.test(value)))
      ? String(Math.round(numeric) / 100)
      : "";
  };
  const webListingRows = (rawList) => {
    const table = [...document.querySelectorAll("table.cbg-dynamic-table")].find(
      (candidate) =>
        visible(candidate) &&
        ![...candidate.classList].some((name) => name.includes("dynamic-table-loading")),
    );
    if (!table) return [];
    const trainingFields = ["攻修", "防修", "法修", "抗法"];
    const headRow = [...table.querySelectorAll("thead tr")].at(-1);
    const columnIndices = {};
    if (headRow) {
      let col = 0;
      for (const th of headRow.cells) {
        const title = text(th).replace(/\s/g, "");
        const span = Math.max(1, th.colSpan || 1);
        if (span === 1 && [...trainingFields, "门派", "等级", "价格", "服务器"].includes(title))
          columnIndices[title] = col;
        col += span;
      }
    }
    const rawItems = Array.isArray(rawList) ? rawList : [];
    const rows = [...table.querySelectorAll("tbody tr")].filter(
      (row) =>
        visible(row) &&
        row.querySelector("td") &&
        !row.querySelector(".cbg-dynamic-table-empty, .cbg-empty-icon") &&
        !/没有符合条件|暂无/.test(text(row)),
    );
    const entries = [];
    const used = new Set();
    for (const row of rows) {
      const identity = webRoleIdentities.get(row);
      const cell = (label) => text(row.cells[columnIndices[label]]);
      const displayedPrice = cell("价格")
        .replaceAll(",", "")
        .match(/^[¥￥]\s*(\d+(?:\.\d{1,2})?)$/);
      const rawMatches = rawItems.filter((item) => {
        if (
          identity &&
          (String(item.serverid ?? item.server_id ?? "") !== identity.serverId ||
            item.game_ordersn !== identity.ordersn)
        )
          return false;
        // The current SPA renders a clickable thumbnail without a product link.
        // A row index cannot identify an item when the site inserts or filters rows.
        return (
          displayedPrice &&
          Number(displayedPrice[1]) === Number(formatFenToYuan(item.price)) &&
          cell("等级") === String(item.equip_level ?? "") &&
          cell("门派") === item.equip_type_name &&
          cell("服务器")
            .split(/\s*\n\s*/)
            .includes(item.server_name)
        );
      });
      if (rawMatches.length !== 1 || used.has(rawMatches[0])) return [];
      const [raw] = rawMatches;
      used.add(raw);
      const serverId = String(raw.serverid ?? raw.server_id ?? "");
      const ordersn = String(raw.game_ordersn ?? "");
      const eid = typeof raw.eid === "string" ? raw.eid : "";
      if (!/^\d+$/.test(serverId) || !/^[\w-]+$/.test(eid) || !ordersn) return [];
      const rowAttrs = {
        data_serverid: serverId,
        data_ordersn: ordersn,
        data_eid: eid,
        data_equip_name: String(raw.equip_type_name || raw.equip_name || ""),
        data_server_name: String(raw.server_name || ""),
        data_price: formatFenToYuan(raw.price),
        data_selling_time: raw.selling_time !== undefined ? String(raw.selling_time) : "",
        data_create_time: raw.create_time !== undefined ? String(raw.create_time) : "",
      };
      const exptKeys = [
        ["攻修", "expt_gongji", "max_expt_gongji"],
        ["防修", "expt_fangyu", "max_expt_fangyu"],
        ["法修", "expt_fashu", "max_expt_fashu"],
        ["抗法", "expt_kangfa", "max_expt_kangfa"],
      ];
      for (const [label, key, maxKey] of exptKeys) {
        if (raw[key] !== undefined && raw[key] !== null) {
          rowAttrs[label] =
            raw[maxKey] !== undefined && raw[maxKey] !== null
              ? `${raw[key]}/${raw[maxKey]}`
              : String(raw[key]);
        } else if (columnIndices[label] !== undefined && row.cells[columnIndices[label]]) {
          const val = text(row.cells[columnIndices[label]]);
          if (/^\d+(?:\s*\/\s*\d+)?$/.test(val)) rowAttrs[label] = val;
        }
      }
      const thumbs = [...row.querySelectorAll(".product-item-thumb")].filter(visible);
      const rowHints = [
        raw.server_name,
        raw.equip_type_name || raw.equip_name,
        raw.equip_level !== undefined ? String(raw.equip_level) : "",
      ]
        .map((v) => String(v || "").trim())
        .filter((v, idx, arr) => v.length > 0 && arr.indexOf(v) === idx);
      entries.push({
        row,
        thumb: thumbs.length === 1 ? thumbs[0] : null,
        rowHints,
        serverId,
        eid,
        ordersn,
        attrs: rowAttrs,
        summary: null,
        raw,
      });
    }
    return entries;
  };
  const webSortHeaderOrders = () => {
    const candidates = [
      ...document.querySelectorAll(
        'table.cbg-dynamic-table thead [stat*="cid:list_order"], table.cbg-dynamic-table thead th > div',
      ),
    ].filter(visible);
    const headers = candidates.filter(
      (node, index) =>
        candidates.indexOf(node) === index &&
        !candidates.some((other) => other !== node && other.contains(node)),
    );
    const mapOrder = (label) => {
      const normalized = label.replace(/\s/g, "");
      if (/^(?:综合排序|推荐排序)$/.test(normalized)) return "recommd";
      if (/^等级$/.test(normalized)) return "equip_level DESC";
      if (/^攻修$/.test(normalized)) return "expt_gongji DESC";
      if (/^防修$/.test(normalized)) return "expt_fangyu DESC";
      if (/^法修$/.test(normalized)) return "expt_fashu DESC";
      if (/^抗法$/.test(normalized)) return "expt_kangfa DESC";
      if (/^价格$/.test(normalized)) return "price ASC";
      if (/^(?:出售)?剩余时间$/.test(normalized)) return "expire_time DESC";
      if (/^收藏$/.test(normalized)) return "collect_num DESC";
      return "";
    };
    return headers
      .map((node) => ({ node, order: mapOrder(text(node)) }))
      .filter((entry) => !!entry.order);
  };
  const selected = (values) => {
    const found = values.findIndex(
      (el) =>
        el.getAttribute("aria-selected") === "true" ||
        /(?:^|\s)(?:active|selected|on|current)(?:\s|$)/.test(el.className || "") ||
        /(?:^|\s)(?:active|selected|on|current)(?:\s|$)/.test(el.parentElement?.className || ""),
    );
    return found < 0 ? null : found;
  };
  // The site can omit both name and model ID. An index alone cannot bind a hover
  // across a rerender or a change of the selected child.
  function childSkillImage(node, attributes, children) {
    if (
      attributes.data_equip_location !== "child_skill_table" ||
      attributes.data_tip_box !== "RoleSkillTipsBox" ||
      !(node instanceof HTMLImageElement) ||
      !node.closest("#child_skill_table") ||
      !location.pathname.startsWith("/web/equip/")
    )
      return;
    const childIndex = selected(children);
    if (childIndex === null || selected(children.filter((_, i) => i !== childIndex)) !== null)
      return;
    const portrait = children[childIndex];
    const src = node.currentSrc || node.src;
    let existing = childSkillImages.get(node);
    if (!existing || existing.portrait !== portrait || existing.src !== src) {
      existing = { portrait, src, token: crypto.randomUUID() };
      childSkillImages.set(node, existing);
    }
    return { childIndex, token: existing.token };
  }
  function childSkillTooltip(associated, icons, controls) {
    const target = associated?.proof.semantic;
    if (target?.kind !== "inspect-item" || !target.childSkill) return;
    const binding = controls.items[target.index]?.childSkill;
    if (
      !binding ||
      binding.token !== target.childSkill.token ||
      binding.childIndex !== target.childSkill.childIndex ||
      icons[target.index] !== associated.node ||
      !associated.node.matches(":hover")
    )
      return;
    const tips = [...document.querySelectorAll('[role="tooltip"], [id$="TipsBox"]')].filter(
      visible,
    );
    if (tips.length === 1 && tips[0].id === "RoleSkillTipsBox") return text(tips[0]);
  }
  const itemNodes = (root) =>
    root
      ? [...root.querySelectorAll("img, [data_equip_name], [data-equip-name]")].filter(
          (el) =>
            visible(el) &&
            (el.tagName === "IMG" || !el.querySelector("img")) &&
            !el.closest('[role="tooltip"], [id$="TipsBox"]') &&
            !/\/pets\/(?:big|small)\//.test(el.getAttribute("src") || "") &&
            !/time_lock_/.test(el.getAttribute("src") || ""),
        )
      : [];
  function capture(force = false) {
    if (!observing || stopped || !allowed()) return;
    if (location.href !== lastUrl) {
      const sameWebSearchRoute =
        isWebAppPath() &&
        location.pathname.startsWith("/web/advance/search") &&
        lastPath === location.pathname;
      lastUrl = location.href;
      lastPath = location.pathname;
      lastFingerprint = "";
      if (!sameWebSearchRoute) {
        generation++;
        nodes.clear();
        globals = {};
        hasMainRender = false;
        business = [];
        marketAction = null;
        marketRequests.clear();
      }
    }
    const body = document.body?.innerText || "";
    const pager = text(document.querySelector("#pager_bar"));
    const page = Number(pager.match(/第\s*(\d+)\s*页/)?.[1] || globals.QueryArgs?.page || 1);
    const items = [...document.querySelectorAll("#soldList a.soldImg[href]")].map((a, index) => ({
      href: a.href,
      attrs: { ...attrs(a), ...trainingAttrs(a) },
      summary: a.querySelector("textarea")?.value || null,
      raw:
        globals.QueryResult?.find((item) => String(item.game_ordersn) === attrs(a).data_ordersn) ||
        globals.QueryResult?.[index] ||
        {},
    }));
    const raw = {};
    const marketSnapshot = globalThis.__CBGMarketRules?.snapshot(
      globals,
      business,
      marketAction?.actionId === actionContext?.actionId ? marketAction : null,
    );
    for (const name of [
      "EquipInfo",
      "RoleInfo",
      "RoleData",
      "role_info",
      "role_data",
      "equip_info",
    ])
      if (globals[name]) raw[name] = globals[name];
    const identities = [globals.EquipInfo, globals.equip_info].filter(
      (value) => value && typeof value === "object" && !Array.isArray(value),
    );
    const identityConflict =
      identities.length > 1 &&
      identities.some(
        (value) =>
          String(value.server_id || value.serverid || "") !==
            String(identities[0].server_id || identities[0].serverid || "") ||
          String(value.eid || "") !== String(identities[0].eid || ""),
      );
    const identity = identityConflict ? null : identities[0];
    const root = rootNode();
    const mainNodes = root
      ? [...root.querySelectorAll("a,li,span,button")].filter(
          (el) =>
            visible(el) &&
            MAIN_TABS.includes(text(el)) &&
            ![...el.children].some((child) => text(child) === text(el)),
        )
      : [];
    const childNodes = root
      ? [...root.querySelectorAll('[role="tab"], [data-tab], .tab a, .tabs a')].filter(
          (el) =>
            visible(el) &&
            !MAIN_TABS.includes(text(el)) &&
            text(el).length < 30 &&
            !/^https?:|^\//.test(el.getAttribute("href") || ""),
        )
      : [];
    const tabNodes = [...new Set([...mainNodes, ...childNodes])];
    const activeNodes = tabNodes.filter(
      (el) =>
        el.getAttribute("aria-selected") === "true" ||
        /(?:^|\s)(?:active|selected|on|current)(?:\s|$)/.test(el.className || "") ||
        /(?:^|\s)(?:active|selected|on|current)(?:\s|$)/.test(el.parentElement?.className || ""),
    );
    const active = activeNodes.find((el) => MAIN_TABS.includes(text(el)));
    const subactive = activeNodes.find((el) => !MAIN_TABS.includes(text(el)));
    const tabName = text(active) + (subactive ? " / " + text(subactive) : "");
    const fields = root
      ? [...root.querySelectorAll("tr")].filter(visible).flatMap((tr) => {
          const cells = [...tr.querySelectorAll("th,td")].map(text);
          return cells.length === 2 ? [{ name: cells[0], value: cells[1] }] : [];
        })
      : [];
    const icons = itemNodes(root),
      elements = icons.slice(0, 300).map((el, index) => {
        const a = attrs(el);
        a.data_cbg_observed_index = String(index);
        if (globals.modelMetadata?.[a.data_equip_type])
          a.data_official_model_metadata = globals.modelMetadata[a.data_equip_type];
        return a;
      });
    const equipmentContainers = [
      "RoleUsingEquips",
      "RoleStoreEquips",
      "RoleSplitEquips",
      "RoleYuHun",
    ].map((id) => {
      const node = root?.querySelector("#" + id);
      return {
        id,
        present: !!node,
        visible: visible(node),
        icons: (node
          ? [...node.querySelectorAll("img, [data_equip_name], [data-equip-name]")].filter(
              (el) =>
                (el.tagName === "IMG" || !el.querySelector("img")) &&
                !/time_lock_/.test(el.getAttribute("src") || ""),
            )
          : []
        ).map((el) => {
          const a = attrs(el);
          return { name: a.data_equip_name || "", modelId: a.data_equip_type || "" };
        }),
      };
    });
    const petEntries = entries(root, "pet"),
      mountEntries = entries(root, "mount"),
      childEntries = entries(root, "child");
    const petCount = text(root).match(/召唤兽\s*[（(]\s*(\d+)\s*\/\s*\d+\s*[）)]/);
    const controls = {
      tabs: [...new Set(tabNodes.map(text).filter((name) => MAIN_TABS.includes(name)))],
      subtabs: [...new Set(tabNodes.map(text).filter((name) => name && !MAIN_TABS.includes(name)))],
      pets: petEntries.map((node, index) => ({
        index,
        name: node.getAttribute("alt") || text(node) || `召唤兽${index + 1}`,
      })),
      mounts: mountEntries.map((node, index) => ({
        index,
        name: node.getAttribute("alt") || text(node) || `坐骑${index + 1}`,
      })),
      children: childEntries.map((node, index) => ({
        index,
        name: text(node) || `孩子${index + 1}`,
      })),
      petCount: petCount ? Number(petCount[1]) : null,
      selectedPet: selected(petEntries),
      selectedMount: selected(mountEntries),
      selectedChild: selected(childEntries),
      items: elements.map((a, index) => ({
        index,
        name: a.data_equip_name || a.alt || "",
        modelId: a.data_equip_type || "",
        location: a.data_equip_location || "",
        childSkill: childSkillImage(icons[index], a, childEntries),
      })),
    };
    let petProof;
    if (root && text(active) === "召唤兽/孩子") {
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT),
        nodes = [];
      while (walker.nextNode())
        if (visible(walker.currentNode.parentElement)) nodes.push(walker.currentNode);
      let markerIndex = -1;
      nodes.forEach((node, index) => {
        if (/详细信息/.test(node.textContent || "")) markerIndex = index;
      });
      if (markerIndex >= 0) {
        const range = document.createRange(),
          marker = nodes[markerIndex];
        range.setStart(marker, (marker.textContent || "").lastIndexOf("详细信息") + 4);
        const end = nodes
          .slice(markerIndex + 1)
          .find((node) =>
            /^(?:孩子|特殊宠物|召唤兽心得技能)(?:\s*[（(][^）)]*[）)])?\s*$/.test(
              node.textContent?.trim() || "",
            ),
          );
        if (end) range.setEndBefore(end);
        else range.setEnd(root, root.childNodes.length);
        const selectedNodes = nodes
          .slice(markerIndex + 1)
          .filter((node) => range.intersectsNode(node));
        const body = selectedNodes
          .map((node) => node.textContent?.trim() || "")
          .filter(Boolean)
          .join("\n");
        const petElements = icons
          .filter((node) => range.intersectsNode(node))
          .map((node) => {
            const a = attrs(node);
            a.data_cbg_observed_index = String(icons.indexOf(node));
            const section = selectedNodes
              .filter(
                (textNode) =>
                  (textNode.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0,
              )
              .map((textNode) => textNode.textContent?.trim() || "")
              .filter((label) =>
                /^(?:赐福技能|(?:召唤兽)?技能|内丹)(?:\s*[（(]\d+[）)])?$/.test(label),
              )
              .at(-1)
              ?.replace(/\s*[（(]\d+[）)]$/, "");
            if (section) a.data_cbg_skill_section = section;
            if (globals.modelMetadata?.[a.data_equip_type])
              a.data_official_model_metadata = globals.modelMetadata[a.data_equip_type];
            return a;
          });
        const counts = { skills: 0, equipment: 0, innerSkills: 0 };
        for (const a of petElements) {
          if (a.data_skill_type === "neidan") counts.innerSkills++;
          else if (a.data_skill_type) counts.skills++;
          else if (a.data_equip_name || a.data_tip_box || a.data_equip_desc) counts.equipment++;
        }
        const has = (name) =>
          new RegExp(`(?:^|\\n)\\s*(?:召唤兽|宝宝)?${name}(?:\\s*[（(:：]|\\s*$)`, "m").test(
            body,
          ) || new RegExp(`(?:无|没有|暂无)(?:宝宝)?${name}`).test(body);
        const declared = (name) => {
          const match = body.match(new RegExp(`(?:^|\\n)\\s*${name}\\s*[（(]\\s*(\\d+)\\s*[）)]`));
          return match ? Number(match[1]) : null;
        };
        petProof = {
          text: body,
          elements: petElements,
          counts,
          sections: {
            skills: counts.skills > 0 || has("技能"),
            equipment: counts.equipment > 0 || has("装备"),
            innerSkills: counts.innerSkills > 0 || has("内丹"),
          },
          declared: {
            skills: declared("技能"),
            equipment: declared("装备"),
            innerSkills: declared("内丹"),
          },
          loading: /正在(?:加载|读取)|加载中|展开全部(?:技能|装备|内丹)/.test(body),
        };
      }
    }
    const formValues = {};
    const roleQueryControls = {};
    const roleQueryDimensions = {};
    const roleServerControls = [
      ...document.querySelectorAll(
        'form input[name="serverid"],form select[name="serverid"],input#serverid,select#serverid',
      ),
    ].filter(visible);
    if (roleServerControls.length === 1) roleQueryDimensions.serverid = roleServerControls[0].value;
    else if (roleServerControls.length > 1) roleQueryDimensions.serverid = "unsupported";
    const roleAgeLabels = ["1年以内服", "1到3年服", "3年以上服"];
    const roleAgeOptions = ["#server_type", "#server_type_panel"]
      .map((selector) => [...document.querySelectorAll(`${selector} li`)].filter(visible))
      .filter((options) => options.length > 0);
    if (roleAgeOptions.length === 1)
      roleQueryDimensions.server_type = roleAgeOptions[0]
        .filter((node) => node.classList.contains("on"))
        .map((node) =>
          String(
            roleAgeLabels.indexOf(text(node).replace(/\s/g, "").replace("1年内服", "1年以内服")) +
              1,
          ),
        )
        .sort()
        .join(",");
    else if (roleAgeOptions.length > 1) roleQueryDimensions.server_type = "unsupported";
    for (const field of ["price_min", "price_max", "level_min", "level_max"]) {
      const controls = [
        ...document.querySelectorAll(`form input[name="${field}"],input#${field}`),
      ].filter(
        (node) =>
          visible(node) &&
          ["text", "number", "search"].includes(node.type) &&
          !node.disabled &&
          !node.readOnly &&
          !node.closest('[inert],[aria-disabled="true"]'),
      );
      if (controls.length === 1) {
        const node = controls[0];
        roleQueryControls[field] = {
          value: node.value,
          min: node.min,
          max: node.max,
          step: node.step || (node.type === "number" ? "1" : "any"),
        };
      }
    }
    for (const field of [
      "price_min",
      "price_max",
      "level_min",
      "level_max",
      ...(globalThis.__CBGMarketRules?.fieldIds || []),
      ...(globalThis.__CBGMarketRules?.crossServerFields || []),
    ]) {
      const input =
        document.getElementById(field) || document.querySelector(`form input[name="${field}"]`);
      if (input)
        formValues[field] =
          input.type === "checkbox" || input.type === "radio" ? String(input.checked) : input.value;
    }
    for (const id of ["level_slider", "equip_level_slider"]) {
      const slider = document.getElementById(id);
      if (slider) {
        formValues.level_min =
          text(slider.querySelector(".startPoint .num")).match(/\d+/)?.[0] || "";
        formValues.level_max = text(slider.querySelector(".endPoint .num")).match(/\d+/)?.[0] || "";
      }
    }
    const valuationSource = globals.valuationSource
      ? {
          ...globals.valuationSource,
          collectedAt: new Date().toISOString(),
          askingPrice:
            text(root)
              .match(/价格[：:]\s*[￥¥]\s*([\d,.]+)/)?.[1]
              ?.replaceAll(",", "") ||
            (isWebAppPath() ? formatFenToYuan(globals.EquipInfo?.price) || undefined : undefined),
        }
      : undefined;
    let marketProduct;
    try {
      const pet = globals.parsedPet ? globalThis.__CBGPetProductObservation?.(globals) : undefined;
      marketProduct = pet
        ? { kind: "pet", observation: pet }
        : globalThis.__CBGMarketRules?.product(globals);
    } catch {
      /* Missing principal-product evidence stays unavailable to the validator. */
    }
    if (identityConflict) marketProduct = undefined;
    const infoPanels = [
      ...document.querySelectorAll("#info_panel, #equip_info, .equipInfo"),
    ].filter(
      (node) =>
        visible(node) && !node.closest("#recommend,.recommend,#bottomRecommands,#search_result"),
    );
    const states = infoPanels.flatMap((node) =>
      [...text(node).matchAll(/(?:是否上架|(?:^|\n)\s*状态)\s*[：:]?\s*(\S+)/g)].map(
        (match) => match[1],
      ),
    );
    const webEquipStatus =
      states.length === 0 && isWebAppPath() && globals.EquipInfo
        ? Number(globals.EquipInfo.status ?? globals.EquipInfo.equip_status)
        : NaN;
    const productState =
      states.length === 1
        ? ["已上架", "上架中"].includes(states[0])
          ? "selling"
          : /已下架|已售出|已删除|不存在/.test(states[0])
            ? "unavailable"
            : "unknown"
        : Number.isInteger(webEquipStatus)
          ? webEquipStatus === 2
            ? "selling"
            : [0, 1, 3, 4, 5, 6, 7, 102, 701].includes(webEquipStatus)
              ? "unavailable"
              : "unknown"
          : "unknown";
    const associated = nodes.get(actionContext?.actionId),
      targetRect = associated?.node?.isConnected ? associated.node.getBoundingClientRect() : null;
    const isWebApp = isWebAppPath();
    const hasLegacyLogout = [...document.querySelectorAll("a[href]")].some((node) => {
      if (!visible(node)) return false;
      let destination = node.getAttribute("href")?.trim() || "";
      if (/^javascript:/i.test(destination)) {
        // Observe the site's literal logout(URL) control without executing its JavaScript.
        const literal = /^\s*logout\(\s*(['"])(https:\/\/[^'"\\\s]+)\1\s*\)\s*;?\s*$/.exec(
          destination.slice(11),
        );
        if (!literal) return false;
        destination = literal[2];
      }
      try {
        const url = new URL(destination, location.href);
        return (
          url.origin === "https://xyq.cbg.163.com" &&
          !url.username &&
          !url.password &&
          ["/cgi-bin/logout.py", "/cgi-bin/login.py"].includes(url.pathname) &&
          url.searchParams.getAll("act").length === 1 &&
          url.searchParams.get("act") === "logout"
        );
      } catch {
        return false;
      }
    });
    const webUserTitles = isWebApp
      ? [...document.querySelectorAll('[class*="menuTitle_"]')].filter(visible)
      : [];
    const hasWebLogout =
      isWebApp &&
      [...document.querySelectorAll('[stat*="cid:head_user_1"]')].some(
        (node) => visible(node) && /^退出$/.test(text(node)),
      );
    const hasWebUser =
      isWebApp &&
      (hasWebLogout ||
        webUserTitles.some((title) => {
          const container = title.closest('[class*="caption_"], [class*="typeUserInfo_"]');
          if (!container || ![...container.querySelectorAll('i[class*="arrow_"]')].some(visible))
            return false;
          return [...title.querySelectorAll('[class*="name_"]')].some((node) => {
            const label = text(node);
            return visible(node) && !!label && !/^(?:您好，)?游客$|^请?登录$/.test(label);
          });
        }));
    const hasLogout = hasLegacyLogout || hasWebLogout;
    const hasWebLogin =
      isWebApp &&
      (isWebLoginRedirect() ||
        [...document.querySelectorAll('a[stat*="cid:header_login"]')].some(visible) ||
        [...document.querySelectorAll('a[href*="/show_login"], a[href*="/web/login"]')].some(
          (node) => visible(node) && /^(?:请)?登录$/.test(text(node)),
        ) ||
        webUserTitles.some(
          (title) =>
            [...title.querySelectorAll('[class*="name_"]')].some(
              (node) => visible(node) && /^(?:您好，)?游客$/.test(text(node)),
            ) ||
            [...title.querySelectorAll("a, button")].some(
              (node) => visible(node) && /^(?:请)?登录$/.test(text(node)),
            ),
        ));
    const hasLogin =
      [...document.querySelectorAll('#loginContainer,#qrcode,input[type="password"]')].some(
        visible,
      ) || hasWebLogin;
    const logoutCandidates = [...document.querySelectorAll('a[href*="logout" i]')];
    const authenticated =
      globals.authState === false || hasLogin
        ? false
        : (globals.authState === true && hasLogout) || (hasWebUser && globals.authState !== false)
          ? true
          : undefined;
    const hasWebSearchPage = isWebRoleSearch();
    const webNavMatches = isWebApp ? findWebNavButtons(true) : [];
    const webSubmitMatches = hasWebSearchPage ? findWebSubmitButtons(true) : [];
    const webTables = hasWebSearchPage
      ? [...document.querySelectorAll("table.cbg-dynamic-table")].filter(
          (table) =>
            visible(table) &&
            ![...table.classList].some((name) => name.includes("dynamic-table-loading")),
        )
      : [];
    const webLoading =
      hasWebSearchPage &&
      [...document.querySelectorAll("table.cbg-dynamic-table")].some(
        (table) =>
          visible(table) &&
          [...table.classList].some((name) => name.includes("dynamic-table-loading")),
      );
    const webEmpty =
      hasWebSearchPage &&
      webTables.some(
        (table) =>
          /没有符合条件|暂无/.test(text(table)) ||
          !!table.querySelector(".cbg-dynamic-table-empty"),
      );
    const webPagerEl = hasWebSearchPage ? document.querySelector('[class*="pager_"]') : null;
    const webPagerMatch = text(webPagerEl).match(/(\d+)\s*\/\s*(\d+)\s*页/);
    const webPage = Number(
      webPagerMatch?.[1] || globals.webPager?.cur_page || globals.QueryArgs?.page || 1,
    );
    const webTotalPages = Number(webPagerMatch?.[2] || globals.webPager?.total_pages || webPage);
    const webRows = webTables.flatMap((table) =>
      [...table.querySelectorAll("tbody tr")].filter(
        (row) =>
          visible(row) &&
          row.querySelector("td") &&
          !row.querySelector(".cbg-dynamic-table-empty, .cbg-empty-icon") &&
          !/没有符合条件|暂无/.test(text(row)),
      ),
    );
    const webServerAges = hasWebSearchPage ? readWebServerAges() : undefined;
    const webSortOrders = hasWebSearchPage
      ? webSortHeaderOrders().map((entry) => entry.order)
      : undefined;
    const webSearch = isWebApp
      ? {
          stage:
            hasWebSearchPage && (webRows.length > 0 || webEmpty)
              ? "results"
              : webSubmitMatches.length === 1
                ? "form"
                : "home",
          hasNavButton: webNavMatches.length === 1,
          hasSubmitButton: webSubmitMatches.length === 1,
          resultCount: webRows.length,
          ...(webServerAges ? { serverAges: webServerAges } : {}),
          ...(webSortOrders?.length ? { sortOrders: webSortOrders } : {}),
        }
      : undefined;
    const webListingEntries =
      hasMainRender && hasWebSearchPage && !marketSnapshot && Array.isArray(globals.QueryResult)
        ? webListingRows(globals.QueryResult)
        : [];
    const webOrder = String(
      globals.QueryArgs?.order_by ||
        new URLSearchParams(location.search).get("order_by") ||
        "recommd",
    );
    const effectiveQueryArgs =
      hasWebSearchPage && globals.QueryArgs
        ? {
            ...globals.QueryArgs,
            page: Number(globals.QueryArgs.page || webPage),
            order_by: webOrder,
          }
        : globals.QueryArgs || {};
    const webSubmittedAges = String(effectiveQueryArgs.server_type ?? "")
      .split(",")
      .sort()
      .join(",");
    const webAllAges = "1,2,3";
    const snapshot = {
      observerVersion: "1.1.1",
      authenticationEvidence: {
        mainRender: hasMainRender,
        serverAuth: globals.authState ?? null,
        logoutControl: hasLogout,
        webUserControl: hasWebUser,
        loginSurface: hasLogin,
        logoutCandidates: logoutCandidates.length,
        visibleLogoutCandidates: logoutCandidates.filter(visible).length,
      },
      pageId,
      pageGeneration: generation,
      observedAt: new Date().toISOString(),
      url: location.href.split("#")[0],
      title: document.title,
      revision: `${pageId}:${generation}:${revision}`,
      visible: document.visibilityState === "visible",
      viewport: { width: innerWidth, height: innerHeight, scrollX, scrollY, dpr: devicePixelRatio },
      loading:
        !hasMainRender ||
        document.readyState !== "complete" ||
        webLoading ||
        [
          ...document.querySelectorAll(
            ".loading, #loading, #LoadingCover, #LoadingImg, #loading_img",
          ),
        ].some(visible),
      access: [
        ...document.querySelectorAll(
          ".yidun_popup,.geetest_panel,#captcha_container,#ajax_guard_ne_captcha",
        ),
      ].some(visible)
        ? "verification"
        : globals.authState === false || hasLogin
          ? "login"
          : /系统繁忙|访问过于频繁|请求过于频繁/.test(body)
            ? "busy"
            : hasMainRender
              ? "normal"
              : "unknown",
      listing:
        hasMainRender && document.querySelector("#soldList") && !marketSnapshot
          ? {
              page,
              totalPages: Number(pager.match(/共\s*(\d+)\s*页/)?.[1] || page),
              order: String(globals.QueryArgs?.order_by || ""),
              serverType: String(globals.QueryArgs?.server_type || ""),
              items,
            }
          : hasMainRender &&
              hasWebSearchPage &&
              !marketSnapshot &&
              webServerAges?.join(",") === webAllAges &&
              webSubmittedAges === webAllAges &&
              Array.isArray(globals.QueryResult) &&
              (webListingEntries.length > 0 || webEmpty)
            ? {
                page: webPage,
                totalPages: webTotalPages,
                order: webOrder,
                serverType: webSubmittedAges,
                items: webListingEntries.map(
                  ({ attrs: rowAttrs, summary: rowSummary, raw: rowRaw }) => ({
                    attrs: rowAttrs,
                    summary: rowSummary,
                    raw: rowRaw,
                  }),
                ),
              }
            : undefined,
      productIdentity: identity
        ? {
            serverId: String(identity.server_id || identity.serverid || ""),
            eid: String(identity.eid || ""),
          }
        : undefined,
      detail: root
        ? {
            url: location.href,
            collectedAt: new Date().toISOString(),
            tabs: [
              {
                name: tabName || "未知标签",
                text: text(root),
                contentText: contentText(root),
                fields: [
                  ...fields,
                  ...text(root)
                    .split(/\n|\t/)
                    .flatMap((line) => {
                      const match = line.trim().match(/^([^：:]{1,40})[：:]\s*(.+)$/);
                      return match ? [{ name: match[1].trim(), value: match[2].trim() }] : [];
                    }),
                ],
                equipmentContainers,
                tables: [...root.querySelectorAll("table")].map((table) =>
                  [...table.rows].map((row) => [...row.cells].map(text)),
                ),
                elements,
                tooltips: [...document.querySelectorAll('[role="tooltip"], [id$="TipsBox"]')]
                  .filter(visible)
                  .map(text),
              },
            ],
            raw,
            productText: text(root),
          }
        : undefined,
      controls,
      formValues,
      roleQueryControls,
      roleQueryDimensions,
      webSearch,
      ...(globals.webDetailEvidence ? { webDetailEvidence: globals.webDetailEvidence } : {}),
      valuationSource,
      wornEquipment: globals.wornEquipment,
      petProof,
      actionContext,
      bindingContext,
      productRevision: globals.productRevision,
      market: marketSnapshot,
      marketProduct,
      productState,
      authenticated: hasMainRender ? authenticated : undefined,
      targetObservation: targetRect
        ? {
            actionId: actionContext.actionId,
            childSkillTooltip: childSkillTooltip(associated, icons, controls),
            rect: {
              x: targetRect.x,
              y: targetRect.y,
              width: targetRect.width,
              height: targetRect.height,
            },
          }
        : undefined,
      empty: /没有符合条件/.test(text(document.querySelector("#query_result"))) || webEmpty,
      business: business.slice(-12),
      queryArgs: effectiveQueryArgs,
      listingCommit: lastListCommit,
    };
    const listedCount = snapshot.listing ? snapshot.listing.items.length : items.length;
    snapshot.listingCommitted =
      !!snapshot.listing &&
      !snapshot.loading &&
      Number(effectiveQueryArgs?.page || snapshot.listing.page) === snapshot.listing.page &&
      Array.isArray(globals.QueryResult) &&
      globals.QueryResult.length === listedCount &&
      (listedCount > 0 || snapshot.empty);
    const fingerprint = JSON.stringify(snapshot, (name, value) =>
      ["observedAt", "receivedAt", "collectedAt", "revision"].includes(name) ? undefined : value,
    );
    const now = Date.now(),
      changed = fingerprint !== lastFingerprint;
    if (changed) {
      lastFingerprint = fingerprint;
      revision++;
      snapshot.revision = `${pageId}:${generation}:${revision}`;
    }
    if (!changed && !force && now - lastSentAt < 4000) return;
    lastSentAt = now;
    chrome.runtime.sendMessage({ kind: "snapshot", payload: snapshot }).catch(() => {});
    clearTimeout(timer);
    const epoch = lifecycle;
    timer = setTimeout(() => {
      timer = null;
      if (observing && !stopped && epoch === lifecycle) {
        mainControl("capture");
        capture(true);
      }
    }, 4000);
  }

  const changed = (records) => {
    if (!observing || stopped) return;
    if (
      Array.isArray(records) &&
      records.some((record) => {
        const element =
          record.target instanceof Element ? record.target : record.target.parentElement;
        const sold = element?.closest("#soldList, table.cbg-dynamic-table");
        const rootReplaced =
          record.type === "childList" &&
          [...record.addedNodes].some(
            (node) =>
              node instanceof Element &&
              (node.id === "soldList" ||
                node.classList?.contains("cbg-dynamic-table") ||
                node.querySelector("#soldList, table.cbg-dynamic-table")),
          );
        return (
          rootReplaced ||
          (sold &&
            (record.type === "childList" ||
              (record.type === "attributes" &&
                /^(href|data[-_])/.test(record.attributeName || ""))))
        );
      })
    )
      lastListCommit = {
        actionId: actionContext?.actionId || null,
        sequence: ++listCommitSequence,
      };
    if (!pending) {
      pending = true;
      const epoch = lifecycle;
      delayed = setTimeout(() => {
        delayed = null;
        pending = false;
        if (observing && !stopped && epoch === lifecycle) {
          mainControl("capture");
          capture();
        }
      }, 100);
    }
  };
  const observer = new MutationObserver(changed);
  const mainControl = (command, force = false) =>
    window.postMessage(
      { channel: "cbg-observer-control-v1", command, token: observerToken, force },
      location.origin,
    );
  const observeRoleIdentity = (event) => {
    if (
      !observing ||
      stopped ||
      !isWebRoleSearch() ||
      !(event.target instanceof HTMLTableRowElement) ||
      !event.target.closest("table.cbg-dynamic-table tbody") ||
      typeof event.detail !== "string" ||
      event.detail.length > 400
    )
      return;
    try {
      const { token, serverId, ordersn } = JSON.parse(event.detail);
      if (
        token === observerToken &&
        typeof serverId === "string" &&
        /^\d+$/.test(serverId) &&
        typeof ordersn === "string" &&
        /^[\w-]{1,100}$/.test(ordersn)
      )
        webRoleIdentities.set(event.target, { serverId, ordersn });
    } catch {
      /* The observer accepts only the projected row identity. */
    }
  };
  const passiveMessage = (event) => {
    if (
      event.source !== window ||
      event.origin !== location.origin ||
      event.data?.channel !== "cbg-passive-v1" ||
      !observing ||
      stopped ||
      event.data.observerToken !== observerToken
    )
      return;
    try {
      if (JSON.stringify(event.data).length > 220000) return;
      const value = event.data.value;
      if (value?.kind === "render") {
        globals = value.globals || {};
        hasMainRender = true;
        capture();
      } else if (
        ["fetch", "xhr", "jsonp"].includes(value?.kind) &&
        [
          "/cgi-bin/recommend.py",
          "/cgi-bin/query.py",
          "/cgi-bin/equipquery.py",
          "/cgi-bin/xyq_overall_search.py",
          "/cgi-bin/role_search.py",
        ].includes(value.endpoint)
      ) {
        if (value.phase === "request") {
          if (
            !marketAction?.requestId &&
            marketAction?.activationTime === value.activationTime &&
            Number.isFinite(value.activationTime) &&
            typeof value.requestId === "string" &&
            value.requestId.length <= 150 &&
            Date.parse(value.startedAt) >= Date.parse(marketAction.activatedAt)
          ) {
            marketRequests.set(value.requestId, {
              actionId: marketAction.actionId,
              queryId: marketAction.queryId,
              startedAt: value.startedAt,
              activationTime: value.activationTime,
            });
            marketAction.requestId = value.requestId;
            if (marketRequests.size > 32) marketRequests.delete(marketRequests.keys().next().value);
          }
          capture();
          return;
        }
        const request = marketRequests.get(value.requestId);
        marketRequests.delete(value.requestId);
        const owned =
          !!request &&
          request.actionId === marketAction?.actionId &&
          request.queryId === marketAction?.queryId &&
          request.startedAt === value.startedAt &&
          request.activationTime === value.activationTime;
        const observed = {
          kind: value.kind,
          endpoint: value.endpoint,
          denial: value.denial,
          act: value.act,
          searchType: value.searchType,
          status: Number(value.status),
          success: value.success === true,
          count: value.count,
          page: value.page,
          orderBy: value.orderBy,
          observedAt: value.observedAt,
          eventId: value.eventId,
          conditions: value.conditions,
          requestId: value.requestId,
          startedAt: value.startedAt,
          resultRows: value.resultRows,
          ...(owned ? { actionId: request.actionId, queryId: request.queryId } : {}),
        };
        business.push(observed);
        if (owned && value.phase === "response" && typeof value.eventId === "string") {
          marketAction.responseEventId = value.eventId;
          marketAction.requestId = value.requestId;
          marketAction.startedAt = request.startedAt;
          marketAction.completedAt = value.observedAt;
        }
        if (business.length > 12) business.shift();
        capture();
      }
    } catch {
      /* MAIN evidence is untrusted and cannot authorize control. */
    }
  };
  const mainReady = (event) => {
    if (
      observing &&
      !stopped &&
      event.source === window &&
      event.origin === location.origin &&
      event.data?.channel === "cbg-observer-control-v1" &&
      event.data.command === "ready"
    )
      mainControl("bind");
  };
  window.addEventListener("message", mainReady);
  function suspend() {
    const token = observerToken;
    observing = false;
    stopped = true;
    lifecycle++;
    clearTimeout(timer);
    timer = null;
    clearTimeout(delayed);
    delayed = null;
    pending = false;
    observer.disconnect();
    for (const name of ["input", "change", "scroll"])
      document.removeEventListener(name, changed, true);
    document.removeEventListener("click", trustedClick, true);
    document.removeEventListener("cbg-role-row-identity-v1", observeRoleIdentity, true);
    window.removeEventListener("message", passiveMessage);
    nodes.clear();
    marketAction = null;
    marketRequests.clear();
    webRoleIdentities = new WeakMap();
    actionContext = null;
    ownedDetailObservation = false;
    if (token) mainControl("stop");
  }
  function start() {
    suspend();
    observerToken = crypto.randomUUID();
    observing = true;
    stopped = false;
    lifecycle++;
    globals = {};
    hasMainRender = false;
    business = [];
    lastListCommit = null;
    lastFingerprint = "";
    lastSentAt = 0;
    for (const name of ["input", "change", "scroll"])
      document.addEventListener(name, changed, { capture: true, passive: true });
    document.addEventListener("click", trustedClick, true);
    document.addEventListener("cbg-role-row-identity-v1", observeRoleIdentity, true);
    window.addEventListener("message", passiveMessage);
    observer.observe(document, {
      childList: true,
      subtree: true,
      attributes: true,
      characterData: true,
    });
    mainControl("bind");
  }
  function detailPointerRest() {
    if (!location.pathname.startsWith("/web/equip/") || !document.querySelector("#role_info_box"))
      return;
    for (const x of [40, innerWidth - 40, 80, innerWidth - 80]) {
      const y = innerHeight / 2;
      const node = document.elementFromPoint(x, y);
      if (
        node?.matches("html, body, div, main, section") &&
        !node.closest(
          'a,button,[role="button"],[role="dialog"],[role="tooltip"],[id$="TipsBox"],[data_equip_name],.yidun_popup,.geetest_panel',
        )
      )
        return { node, rect: { x: x - 3, y: y - 3, width: 6, height: 6 } };
    }
  }
  function scrollContainer(node) {
    for (
      let element = node;
      element && element !== document.scrollingElement;
      element = element.parentElement
    ) {
      if (
        /^(auto|scroll|overlay)$/.test(getComputedStyle(element).overflowY) &&
        element.scrollHeight > element.clientHeight + 1
      )
        return element;
    }
    return document.scrollingElement;
  }
  function select(plan) {
    const target = plan.target;
    const one = (values) => {
      const matches = values.filter(visible);
      if (matches.length !== 1) throw new Error("unsupported:target-not-unique");
      return matches[0];
    };
    if (target.kind === "dismiss-detail-tooltip") {
      const rest = detailPointerRest();
      if (!rest) throw new Error("unsupported:detail-pointer-rest");
      return rest.node;
    }
    if (target.kind === "scroll") {
      if (
        !target.toward ||
        target.toward.kind === "scroll" ||
        !Number.isFinite(target.deltaY) ||
        Math.abs(target.deltaY) > Math.min(innerHeight * 2.7, 2800) ||
        Math.abs(target.deltaY) < 1
      )
        throw new Error("unsupported:unbounded-scroll");
      return select({ ...plan, target: target.toward });
    }
    if (target.kind === "return-to-list" || target.kind === "refresh-list") {
      const url = new URL(target.url);
      if (
        url.origin !== location.origin ||
        ![
          "/cgi-bin/equipquery.py",
          "/cgi-bin/xyq_overall_search.py",
          "/web/advance/search",
          "/web/equip/list",
        ].includes(url.pathname)
      )
        throw new Error("unsupported:return-url");
      if (target.kind === "refresh-list" && location.pathname.startsWith("/web/advance/search"))
        return one(findWebSubmitButtons(false));
      if (target.kind === "return-to-list" && location.pathname.startsWith("/web/equip/")) {
        const rest = detailPointerRest();
        if (!rest) throw new Error("unsupported:return-source");
        return rest.node;
      }
      const root =
        rootNode() ||
        document.querySelector(
          target.kind === "refresh-list"
            ? "#soldList, table.cbg-dynamic-table"
            : "#info_panel, .role-detail-info, main",
        );
      if (!root) throw new Error("unsupported:return-source");
      const node = [...root.querySelectorAll("a,button,li")].find(visible);
      if (!node) throw new Error("unsupported:return-proof");
      return node;
    }
    if (
      target.kind.startsWith("market-") ||
      (target.kind === "sort" && target.value.startsWith("初"))
    )
      return globalThis.__CBGMarketRules.select(target, globals);
    if (target.kind === "listing-detail") {
      if (isWebAppPath() && location.pathname.startsWith("/web/advance/search"))
        return one(
          webListingRows(globals.QueryResult)
            .filter((entry) => entry.serverId === target.serverId && entry.eid === target.eid)
            .flatMap((entry) => (entry.thumb ? [entry.thumb] : [])),
        );
      return one(
        [
          ...document.querySelectorAll("#soldList a.soldImg[href], #search_result a.soldImg[href]"),
        ].filter((a) => {
          const u = new URL(a.href);
          return (
            u.origin === location.origin &&
            u.pathname === "/equip" &&
            u.searchParams.get("s") === target.serverId &&
            u.searchParams.get("eid") === target.eid
          );
        }),
      );
    }
    if (target.kind === "next-page") {
      if (isWebAppPath() && location.pathname.startsWith("/web/advance/search")) {
        const pagerMatch = text(document.querySelector('[class*="pager_"]')).match(
          /(\d+)\s*\/\s*(\d+)\s*页/,
        );
        const current = Number(
          pagerMatch?.[1] || globals.webPager?.cur_page || globals.QueryArgs?.page,
        );
        if (current !== target.currentPage) throw new Error("stale:page");
        return one(
          [...document.querySelectorAll('[class*="pager_"] li')].filter((el) =>
            /^下一页$/.test(text(el)),
          ),
        );
      }
      const current = Number(
        text(document.querySelector("#pager_bar")).match(/第\s*(\d+)\s*页/)?.[1] ||
          globals.QueryArgs?.page,
      );
      if (current !== target.currentPage) throw new Error("stale:page");
      return one(
        [...document.querySelectorAll("#pager_bar a")].filter((a) => /^下一页$/.test(text(a))),
      );
    }
    if (target.kind === "jump-page") {
      if (isWebAppPath() && location.pathname.startsWith("/web/advance/search"))
        return one(
          [...document.querySelectorAll('[class*="pager_"] li')].filter(
            (node) => visible(node) && text(node) === String(target.page),
          ),
        );
      const links = [...document.querySelectorAll("#pager_bar a")].filter(
        (node) => visible(node) && text(node) === String(target.page),
      );
      if (links.length === 1) return links[0];
      return one([
        ...document.querySelectorAll(
          '#pager_bar input[type="text"], #pager_bar input[type="number"]',
        ),
      ]);
    }
    if (target.kind === "detail-tab") {
      if (!MAIN_TABS.includes(target.name)) throw new Error("unsupported:tab");
      return one(
        [...document.querySelectorAll("a,li,span,button")].filter(
          (el) =>
            text(el) === target.name &&
            ![...el.children].some((child) => text(child) === target.name) &&
            !/^https?:|^\//.test(el.getAttribute("href") || ""),
        ),
      );
    }
    if (target.kind === "detail-subtab") {
      if (
        !MAIN_TABS.includes(target.parent) ||
        !target.name ||
        target.name.length > 30 ||
        /购买|支付|删除|还价|收藏/.test(target.name)
      )
        throw new Error("unsupported:subtab");
      const root = rootNode();
      if (!root) throw new Error("unsupported:detail-root");
      return one(
        [...root.querySelectorAll('[role="tab"], [data-tab], .tab a, .tabs a')].filter(
          (el) => text(el) === target.name && !/^https?:|^\//.test(el.getAttribute("href") || ""),
        ),
      );
    }
    if (target.kind === "detail-entry") {
      if (
        !["pet", "mount", "child"].includes(target.section) ||
        !Number.isInteger(target.index) ||
        target.index < 0 ||
        target.index >= 100
      )
        throw new Error("unsupported:entry");
      const values = entries(rootNode(), target.section);
      const node = values[target.index];
      if (
        !node ||
        (node.getAttribute("alt") ||
          text(node) ||
          `${target.section === "pet" ? "召唤兽" : target.section === "mount" ? "坐骑" : "孩子"}${target.index + 1}`) !==
          target.name
      )
        throw new Error("stale:entry");
      return node;
    }
    if (target.kind === "inspect-item") {
      const values = itemNodes(rootNode()),
        node = values[target.index];
      if (!node) throw new Error("stale:item");
      const a = attrs(node);
      if (target.childSkill) {
        const binding = childSkillImage(node, a, entries(rootNode(), "child"));
        if (
          !binding ||
          binding.token !== target.childSkill.token ||
          binding.childIndex !== target.childSkill.childIndex ||
          [...document.querySelectorAll("#RoleSkillTipsBox")].some(visible)
        )
          throw new Error("stale:child-skill");
      }
      if (
        !target.name &&
        !target.childSkill &&
        !(
          target.location === "RolePetShipin" &&
          /^\d+$/.test(target.modelId) &&
          node instanceof HTMLImageElement &&
          node.closest("#RolePetShipin")
        )
      )
        throw new Error("stale:item-identity");
      if (
        (a.data_equip_name || a.alt || "") !== target.name ||
        (a.data_equip_type || "") !== target.modelId ||
        (a.data_equip_location || "") !== target.location
      )
        throw new Error("stale:item-identity");
      return node;
    }
    if (target.kind === "query") {
      if (target.stage === "web-nav") return one(findWebNavButtons(false));
      if (target.stage === "web-server-age") {
        if (!isWebRoleSearch()) throw new Error("stale:web-search-page");
        return one(findWebServerAgeButtons(false, target.age));
      }
      if (target.stage === "web-submit") {
        if (!isWebRoleSearch()) throw new Error("stale:web-search-page");
        if (readWebServerAges()?.length !== WEB_SERVER_AGES.length)
          throw new Error("stale:web-server-ages");
        return one(findWebSubmitButtons(false));
      }
      if (isWebAppPath()) {
        if (location.pathname.startsWith("/web/advance/search")) {
          if (findWebSubmitButtons(false).length) return one(findWebSubmitButtons(false));
        }
        return one(findWebNavButtons(false));
      }
      return one(
        [
          ...document.querySelectorAll(
            '#searchForm button[type="submit"], #searchForm input[type="submit"], #query_form button[type="submit"], #btn_search',
          ),
        ].filter((el) => /搜|查/.test(text(el) || el.value || "")),
      );
    }
    if (target.kind === "query-field") {
      if (
        !["price_min", "price_max", "level_min", "level_max"].includes(target.field) ||
        !(target.field.startsWith("price_") ? /^\d{0,8}(?:\.\d{1,2})?$/ : /^\d{0,8}$/).test(
          target.value,
        )
      )
        throw new Error("unsupported:field");
      return one(
        [
          ...document.querySelectorAll(`form input[name="${target.field}"],input#${target.field}`),
        ].filter(
          (node) =>
            ["text", "number", "search"].includes(node.type) &&
            !node.disabled &&
            !node.readOnly &&
            !node.closest('[inert],[aria-disabled="true"]'),
        ),
      );
    }
    if (target.kind === "sort") {
      if (isWebAppPath() && location.pathname.startsWith("/web/advance/search")) {
        const expected =
          target.value === "recommd"
            ? "recommd"
            : target.value === "expire_time DESC"
              ? "expire_time DESC"
              : target.value === "equip_level DESC"
                ? "equip_level DESC"
                : target.value === "collect_num DESC"
                  ? "collect_num DESC"
                  : target.value.startsWith("price ")
                    ? "price ASC"
                    : "";
        if (!expected) throw new Error("unsupported:sort");
        return one(
          webSortHeaderOrders()
            .filter((entry) => entry.order === expected)
            .map((entry) => entry.node),
        );
      }
      if (
        !["selling_time DESC", "expire_time DESC", "price ASC", "price DESC"].includes(target.value)
      )
        throw new Error("unsupported:sort");
      const field = target.value.split(" ")[0];
      const links = [...document.querySelectorAll("#order_menu a[data_attr_name]")].filter(
        (node) => node.getAttribute("data_attr_name") === field,
      );
      return links.length
        ? one(links)
        : one([...document.querySelectorAll('select[name="order_by"]')]);
    }
    throw new Error("unsupported:target");
  }
  chrome.runtime.onMessage.addListener((message, sender, reply) => {
    if (sender.id !== chrome.runtime.id) return;
    if (message.kind === "detail-document") {
      reply({
        sameDocument:
          observing &&
          !stopped &&
          message.observerToken === observerToken &&
          message.pageId === pageId &&
          message.pageGeneration === generation,
      });
      return;
    }
    if (message.kind === "search-document") {
      reply({
        sameDocument:
          observing &&
          !stopped &&
          isWebRoleSearch() &&
          message.observerToken === observerToken &&
          message.pageId === pageId &&
          message.pageGeneration === generation &&
          message.actionId === actionContext?.actionId,
      });
      return;
    }
    if (["stop", "unbind"].includes(message.kind)) {
      if (message.observerToken !== undefined && message.observerToken !== observerToken) {
        reply({ ok: false, error: "stale-observer-token" });
        return;
      }
      suspend();
      reply({ ok: true });
      return;
    }
    if (message.kind === "capture") {
      if (message.observerToken !== undefined && message.observerToken !== observerToken) {
        reply({ ok: false, error: "stale-observer-token" });
        return;
      }
      if (observing && !stopped) {
        mainControl("capture", true);
        capture(true);
      }
      reply({ ok: true });
      return;
    }
    if (message.kind === "bind") {
      if (ownedDetailObservation && observing && !stopped && !message.context && !message.plan) {
        reply({ pageId, pageGeneration: generation, observerToken });
        return;
      }
      start();
      ownedDetailObservation = message.plan?.target?.kind === "listing-detail";
      if (message.context)
        bindingContext = {
          recoveryEpoch: message.context.recoveryEpoch,
          stopEpoch: message.context.stopEpoch,
          browserSessionEpoch: message.context.browserSessionEpoch,
        };
      if (message.plan)
        actionContext = {
          actionId: message.plan.actionId,
          runId: message.plan.runId,
          queryId: message.plan.queryId,
          stopEpoch: message.plan.stopEpoch,
          browserSessionEpoch: message.plan.browserSessionEpoch,
        };
      capture(true);
      reply({ pageId, pageGeneration: generation, observerToken });
      return;
    }
    if (message.kind === "setup") {
      reply({ pageId, contentBuild });
      return;
    }
    if (!["prepare", "revalidate", "locate"].includes(message.kind)) return;
    try {
      const plan = message.plan;
      if (message.kind !== "locate")
        actionContext = {
          actionId: plan.actionId,
          runId: plan.runId,
          queryId: plan.queryId,
          stopEpoch: plan.stopEpoch,
          browserSessionEpoch: plan.browserSessionEpoch,
        };
      if (
        stopped ||
        !allowed() ||
        !document.hasFocus() ||
        document.visibilityState !== "visible" ||
        plan.pageId !== pageId ||
        plan.pageGeneration !== generation
      )
        throw new Error("stale:page-or-focus");
      const node = select(plan),
        protectedSlider = globalThis.__CBGMarketRules?.sliderProof(plan.target, node, globals),
        fullRect =
          (["dismiss-detail-tooltip", "return-to-list"].includes(plan.target.kind)
            ? detailPointerRest()?.rect
            : undefined) ||
          protectedSlider?.rect ||
          node.getBoundingClientRect();
      let observedRect = fullRect;
      if (entryPortrait(node, plan.target)) {
        const top = Math.max(0, fullRect.y);
        const bottom = Math.min(innerHeight, fullRect.y + fullRect.height);
        const visibleHeight = bottom - top;
        if (visibleHeight >= Math.max(16, fullRect.height * 0.4)) {
          observedRect = { x: fullRect.x, y: top, width: fullRect.width, height: visibleHeight };
        }
      }
      if (message.kind === "locate") {
        if (
          observedRect.width <= 0 ||
          observedRect.height <= 0 ||
          observedRect.width > innerWidth ||
          observedRect.height > innerHeight ||
          observedRect.x < 0 ||
          observedRect.x + observedRect.width > innerWidth
        )
          throw new Error("unsupported:target-size-or-horizontal-position");
        const needsScroll =
          observedRect.y < 0 || observedRect.y + observedRect.height > innerHeight;
        const maxScrollStep = Math.min(innerHeight * 2.5, 2600);
        const deltaY = Math.max(
          -maxScrollStep,
          Math.min(maxScrollStep, observedRect.y + observedRect.height / 2 - innerHeight / 2),
        );
        reply({
          ok: true,
          location: {
            needsScroll,
            deltaY,
            targetRect: {
              x: observedRect.x,
              y: observedRect.y,
              width: observedRect.width,
              height: observedRect.height,
            },
          },
        });
        return;
      }
      let rect = observedRect,
        scrollTarget,
        scrollAnchors;
      if (plan.target.kind === "scroll") {
        const toward = plan.target.toward;
        const pageScroller = document.scrollingElement;
        const detailEntry =
          toward.kind === "listing-detail"
            ? webListingRows(globals.QueryResult).find(
                (entry) =>
                  entry.thumb === node &&
                  entry.serverId === toward.serverId &&
                  entry.eid === toward.eid,
              )
            : undefined;
        const listTable = detailEntry?.row.closest("table.cbg-dynamic-table");
        const listContainer = scrollContainer(node);
        const roleListViewport =
          isWebRoleSearch() &&
          listContainer &&
          (toward.kind === "refresh-list" ||
            (listTable && (listContainer === pageScroller || listContainer.contains(listTable))))
            ? listContainer === pageScroller
              ? { left: 0, right: innerWidth, top: 0, bottom: innerHeight }
              : listContainer.getBoundingClientRect()
            : undefined;
        const neutralAnchor = (at, allowLink = false) =>
          at &&
          !at.closest(
            '.yidun_popup,.geetest_panel,[role="dialog"],[role="tooltip"],[id$="TipsBox"],input,textarea,select,button,[role="button"]',
          ) &&
          (allowLink || !at.closest("a"));
        const listAnchor = roleListViewport
          ? [0.5, 0.28, 0.72]
              .flatMap((vertical) => {
                const left = Math.max(0, roleListViewport.left);
                const right = Math.min(innerWidth, roleListViewport.right);
                const top = Math.max(0, roleListViewport.top);
                const bottom = Math.min(innerHeight, roleListViewport.bottom);
                if (right - left < 16 || bottom - top < 16) return [];
                return [0.5, 0.34, 0.24, 0.66, 0.76].map((horizontal) => ({
                  x: Math.round(left + (right - left) * horizontal),
                  y: Math.round(top + (bottom - top) * vertical),
                }));
              })
              .find(({ x, y }) => {
                const at = document.elementFromPoint(x, y);
                return (
                  x >= 8 &&
                  x <= innerWidth - 8 &&
                  y >= 8 &&
                  y <= innerHeight - 8 &&
                  neutralAnchor(at, true) &&
                  scrollContainer(at) === listContainer
                );
              })
          : undefined;
        const rest = toward.kind === "inspect-item" ? detailPointerRest() : undefined;
        const center = rest
            ? { x: rest.rect.x + 3, y: rest.rect.y + 3 }
            : listAnchor || { x: innerWidth / 2, y: innerHeight / 2 },
          anchor = document.elementFromPoint(center.x, center.y);
        if (!anchor || anchor.closest('.yidun_popup,.geetest_panel,[role="dialog"]'))
          throw new Error("unsupported:scroll-overlay");
        rect = { x: center.x - 8, y: center.y - 8, width: 16, height: 16 };
        const container = scrollContainer(anchor);
        scrollAnchors = [0.34, 0.24, 0.66, 0.76].flatMap((offset) => {
          const x = Math.round(innerWidth * offset),
            y = center.y;
          const at = document.elementFromPoint(x, y);
          if (
            !container ||
            x === center.x ||
            !neutralAnchor(at) ||
            scrollContainer(at) !== container
          )
            return [];
          return [{ x: x - 8, y: y - 8, width: 16, height: 16 }];
        });
        const resolvedHref =
          !detailEntry && node instanceof HTMLAnchorElement ? node.href : undefined;
        const detailRowRect = detailEntry?.row?.getBoundingClientRect();
        scrollTarget = {
          semantic: toward,
          rect: {
            x: observedRect.x,
            y: observedRect.y,
            width: observedRect.width,
            height: observedRect.height,
          },
          label: node.getAttribute("aria-label") || node.getAttribute("alt") || text(node),
          controlId: node.id,
          href: resolvedHref,
          entryPortrait: entryPortrait(node, toward),
          equipmentIcon: equipmentIcon(node, toward),
          rootRoleList: !!listAnchor && container === listContainer,
          ...(detailEntry && detailRowRect
            ? {
                hasThumb: !!detailEntry.row.querySelector(".product-item-thumb"),
                rowRect: {
                  x: detailRowRect.x,
                  y: detailRowRect.y,
                  width: detailRowRect.width,
                  height: detailRowRect.height,
                },
                rowHints: detailEntry.rowHints,
              }
            : {}),
        };
      }
      if (message.kind === "revalidate" && nodes.get(plan.actionId)?.node !== node)
        throw new Error("stale:node");
      if (
        plan.target.kind === "inspect-item" &&
        !plan.target.childSkill &&
        node instanceof HTMLImageElement
      ) {
        const hoverPoint = [0.5, 0.08, 0.92]
          .flatMap((horizontal) =>
            [0.5, 0.08, 0.92].map((vertical) => ({
              x: fullRect.x + fullRect.width * horizontal,
              y: fullRect.y + fullRect.height * vertical,
            })),
          )
          .find((point) => document.elementFromPoint(point.x, point.y) === node);
        if (hoverPoint && rect.width >= 25 && rect.height >= 25)
          rect = { x: hoverPoint.x - 2, y: hoverPoint.y - 2, width: 4, height: 4 };
      }
      const x = rect.x + rect.width / 2,
        y = rect.y + rect.height / 2;
      const hit = document.elementFromPoint(x, y);
      if (
        !hit ||
        (plan.target.kind !== "scroll" && !(node === hit || node.contains(hit))) ||
        rect.width <= 0 ||
        rect.height <= 0 ||
        rect.x < 0 ||
        rect.y < 0 ||
        rect.x + rect.width > innerWidth ||
        rect.y + rect.height > innerHeight
      )
        throw new Error("occluded:target");
      const proof = {
        actionId: plan.actionId,
        pageId,
        pageGeneration: generation,
        targetVersion: `${["return-to-list", "detail-tab", "detail-subtab"].includes(plan.target.kind) ? generation : revision}:${text(node).slice(0, 80)}`,
        sampledAt: Date.now(),
        rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
        viewport: {
          width: innerWidth,
          height: innerHeight,
          dpr: devicePixelRatio,
          scrollX,
          scrollY,
          scale: visualViewport?.scale || 1,
        },
        semantic: plan.target,
        hit: true,
        url: location.href,
        title: document.title,
        scrollTarget,
        scrollAnchors,
        slider: protectedSlider?.slider,
        href:
          node instanceof HTMLAnchorElement &&
          !(plan.target.kind === "listing-detail" && isWebRoleSearch())
            ? node.href
            : undefined,
        entryPortrait: hit === node ? entryPortrait(node, plan.target) : undefined,
        equipmentIcon: hit === node ? equipmentIcon(node, plan.target) : undefined,
        ...(plan.target.kind === "listing-detail"
          ? (() => {
              const entry = webListingRows(globals.QueryResult).find(
                (item) =>
                  item.thumb === node &&
                  item.serverId === plan.target.serverId &&
                  item.eid === plan.target.eid,
              );
              const rowRect = entry?.row?.getBoundingClientRect();
              const listFrame = entry?.row
                .closest('[class^="mainContent_"], [class*=" mainContent_"]')
                ?.getBoundingClientRect();
              const left = Math.max(0, listFrame?.left ?? 0);
              const top = Math.max(0, listFrame?.top ?? 0);
              const right = Math.min(innerWidth, listFrame?.right ?? 0);
              const bottom = Math.min(innerHeight, listFrame?.bottom ?? 0);
              return entry && rowRect
                ? {
                    rowRect: {
                      x: rowRect.x,
                      y: rowRect.y,
                      width: rowRect.width,
                      height: rowRect.height,
                    },
                    rowHints: entry.rowHints,
                    ...(right > left && bottom > top
                      ? {
                          listFrame: { x: left, y: top, width: right - left, height: bottom - top },
                        }
                      : {}),
                  }
                : {};
            })()
          : {}),
        control: {
          id: node.id,
          tagName: node.tagName,
          type: node.type || "",
          label:
            node.getAttribute("aria-label") ||
            node.getAttribute("placeholder") ||
            node.getAttribute("alt") ||
            text(node.labels?.[0]) ||
            text(node),
          className: typeof node.className === "string" ? node.className : "",
          ...(plan.target.kind === "market-choice" && plan.target.panel === "super_sum_star"
            ? {
                starIndex: [...document.querySelectorAll("input.js_super_sum_star[value]")].indexOf(
                  node,
                ),
                starValues: [...document.querySelectorAll("input.js_super_sum_star[value]")].map(
                  (entry) => entry.value,
                ),
              }
            : {}),
          value: node.value || "",
          optionIndex:
            node instanceof HTMLSelectElement
              ? [...node.options].findIndex((option) => option.value === plan.target.value)
              : undefined,
          optionLabel:
            node instanceof HTMLSelectElement
              ? [...node.options]
                  .find((option) => option.value === plan.target.value)
                  ?.textContent?.trim()
              : undefined,
        },
      };
      nodes.set(plan.actionId, { node, proof });
      if (
        ["market-submit", "market-page", "sort"].includes(plan.target.kind) &&
        marketAction?.actionId !== plan.actionId
      )
        marketAction = {
          actionId: plan.actionId,
          queryId: plan.queryId,
          node,
          activationTime: null,
          activatedAt: null,
          responseEventId: null,
          requestId: null,
        };
      if (nodes.size > 10) nodes.delete(nodes.keys().next().value);
      reply({ ok: true, proof });
    } catch (error) {
      reply({ ok: false, error: String(error.message || error) });
    }
  });
  window.addEventListener("pagehide", suspend);
  globalThis.__cbgIsolatedObserver = true;
})();
