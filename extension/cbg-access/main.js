(() => {
  const key = Symbol.for("cbg.passive-observer.v1");
  if (window[key]) return;
  const observationEpoch =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : String(Date.now());
  const own = new Set(),
    readers = new Set(),
    cache = new Map(),
    usedOptions = new WeakMap();
  let active = false,
    prebindingDetail = false,
    prebindTimer = null,
    generation = 0,
    readSequence = 0,
    eventSequence = 0,
    requestSequence = 0;
  let activation = null,
    usedActivations = new WeakSet(),
    timer = null,
    scheduled = null,
    scheduledForce = false;
  let ajaxInstalled = false,
    lastRender = "",
    lastRenderAt = 0,
    bindingToken = null,
    webList = null,
    webListRequest = 0,
    webEquip = null,
    webEquipDesc = "",
    webEquipDescIdentity = "",
    webEquipPath = "",
    webDetailEvidence = {};
  const safe = (fn) => {
    try {
      return fn();
    } catch {
      /* Observation cannot change website behavior. */
    }
  };
  const live = (epoch) => (active || prebindingDetail) && epoch === generation;
  const isWebDetail = () => /^\/web\/equip\/\d+\/[^/?#]+$/.test(location.pathname);
  const isDetailEndpoint = (path) =>
    path === "/cgi/api/get_equip_detail" || path === "/cgi/api/get_equip_desc";
  const plain = (value) =>
    JSON.parse(
      JSON.stringify(value, (name, item) =>
        /cookie|token|password|fingerprint|authorization|session|signature|^fp$|^sign$/i.test(name)
          ? undefined
          : item,
      ),
    );
  const emit = (value, epoch = generation) =>
    safe(() => {
      if (!live(epoch) || !bindingToken) return;
      if (["fetch", "xhr", "jsonp"].includes(value.kind) && !value.observedAt)
        value = { ...value, observedAt: new Date().toISOString() };
      if (["fetch", "xhr", "jsonp"].includes(value.kind) && !value.eventId)
        value = { ...value, eventId: `${observationEpoch}-${++eventSequence}` };
      const snapshot = plain(value),
        text = JSON.stringify(snapshot);
      if (text.length <= 200000 && live(epoch))
        window.postMessage(
          {
            channel: "cbg-passive-v1",
            lifecycle: epoch,
            observerToken: bindingToken,
            value: snapshot,
          },
          location.origin,
        );
    });
  const memo = (name, inputs, build, force = false, ttl = 1000) => {
    const previous = cache.get(name),
      now = Date.now();
    if (
      !force &&
      previous &&
      now >= previous.at &&
      now - previous.at < ttl &&
      inputs.length === previous.inputs.length &&
      inputs.every((value, index) => value === previous.inputs[index])
    )
      return previous.value;
    const value = build();
    cache.set(name, { inputs, value, at: now });
    return value;
  };
  // List consumers need row identity and listing timestamps, not detail descriptions.
  // Preserve every supported row; an unsupported result is absent, never a partial/empty proof.
  const MAX_NETWORK_BYTES = 2000000;
  const MAX_WEB_ROLE_LIST_BYTES = 8 * 1024 * 1024;
  const parseWebSearchParams = (urlString) => {
    try {
      const u = new URL(urlString, location.href);
      const args = {};
      for (const [k, v] of u.searchParams.entries()) {
        if (
          [
            "_",
            "callback",
            "page_session_id",
            "anonymous_query",
            "exter",
            "referer",
            "client_type",
          ].includes(k) ||
          /cookie|token|password|fingerprint|authorization|session|signature|^fp$|^sign$|^urs$/i.test(
            k,
          )
        )
          continue;
        args[k] = k === "page" && /^\d+$/.test(v) ? Number(v) : v;
      }
      return args;
    } catch {
      return undefined;
    }
  };
  const listingRows = (value) =>
    safe(() => {
      if (!Array.isArray(value) || value.length > 1000) return undefined;
      const result = [];
      let size = 2;
      for (let index = 0; index < value.length; index++) {
        const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
        const row = descriptor && "value" in descriptor ? descriptor.value : undefined;
        if (!row || typeof row !== "object" || Array.isArray(row)) return undefined;
        const projected = {};
        for (const name of [
          "game_ordersn",
          "eid",
          "server_id",
          "serverid",
          "serverId",
          "server_name",
          "area_name",
          "selling_time",
          "create_time",
          "expire_time",
          "price",
          "equip_type_name",
          "equip_name",
          "equip_level",
          "expt_gongji",
          "max_expt_gongji",
          "expt_fangyu",
          "max_expt_fangyu",
          "expt_fashu",
          "max_expt_fashu",
          "expt_kangfa",
          "max_expt_kangfa",
          "bb_expt_gongji",
          "bb_expt_fangyu",
          "bb_expt_fashu",
          "bb_expt_kangfa",
          "status",
          "equip_status",
        ]) {
          const field = Object.getOwnPropertyDescriptor(row, name);
          if (!field || !("value" in field)) continue;
          const item = field.value;
          if (typeof item === "string") {
            if (item.length > 100000) return undefined;
            projected[name] = item;
          } else if (typeof item === "number" && Number.isFinite(item)) projected[name] = item;
        }
        size += JSON.stringify(projected).length + 1;
        if (size > 100000) return undefined;
        result.push(projected);
      }
      return result;
    });
  const render = (globals, epoch, sequence, force, url) => {
    if (!live(epoch) || sequence !== readSequence || url !== location.href) return;
    const snapshot = plain(globals),
      fingerprint = JSON.stringify(snapshot),
      now = Date.now();
    if (!force && fingerprint === lastRender && now - lastRenderAt < 4000) return;
    lastRender = fingerprint;
    lastRenderAt = now;
    emit({ kind: "render", globals: snapshot }, epoch);
  };
  const endpoint = (value) => {
    if (typeof value !== "string") return null;
    try {
      const u = new URL(value, location.href);
      return u.origin === location.origin &&
        [
          "/cgi-bin/recommend.py",
          "/cgi-bin/query.py",
          "/cgi-bin/equipquery.py",
          "/cgi-bin/xyq_overall_search.py",
          "/cgi-bin/role_search.py",
          "/cgi/api/get_equip_detail",
          "/cgi/api/get_equip_desc",
        ].includes(u.pathname)
        ? u.pathname
        : null;
    } catch {
      return null;
    }
  };
  const beginWebRoleRequest = (path, rawUrl) => {
    if (path !== "/cgi-bin/recommend.py" || location.pathname !== "/web/advance/search") return;
    const args = parseWebSearchParams(rawUrl);
    if (args?.search_type !== "overall_search_role") return;
    webList = null;
    scheduleRead(true);
    return { id: ++webListRequest, args };
  };
  const detailRequest = (path, rawUrl) => {
    if (!isWebDetail() || !isDetailEndpoint(path)) return;
    const params = new URL(rawUrl, location.href).searchParams;
    const serverId = params.get("serverid"),
      eid = params.get("eid");
    const valid = serverId === location.pathname.split("/")[3] && /^[\w-]+$/.test(eid || "");
    webDetailEvidence[path] = { requested: true, valid };
    if (!valid) return;
    return { serverId, eid, key: `${serverId}:${eid}`, pathname: location.pathname };
  };
  const observeDetailResponse = async (path, request, response) => {
    if (request.pathname !== location.pathname) return;
    const evidence = webDetailEvidence[path];
    evidence.httpStatus = response.status;
    if (!response.ok || Number(response.headers.get("content-length") || 0) > MAX_NETWORK_BYTES)
      return;
    try {
      const reader = response.clone().body?.getReader();
      if (!reader) return;
      const decoder = new TextDecoder();
      let payload = "",
        total = 0;
      while (request.pathname === location.pathname) {
        const chunk = await reader.read();
        if (chunk.done) break;
        total += chunk.value.length;
        if (total > MAX_NETWORK_BYTES) {
          await reader.cancel();
          return;
        }
        payload += decoder.decode(chunk.value, { stream: true });
      }
      if (request.pathname !== location.pathname) {
        await reader.cancel();
        return;
      }
      evidence.bodyRead = true;
      const decoded = JSON.parse(payload + decoder.decode());
      recordWebPayload(path, decoded, undefined, request);
      scheduleRead(true);
    } catch {
      evidence.bodyUnavailable = true;
    }
  };
  const recordWebPayload = (path, data, roleRequest, productRequest) => {
    safe(() => {
      if (!data || typeof data !== "object") return;
      if (path === "/cgi-bin/recommend.py") {
        if (roleRequest?.id !== webListRequest || location.pathname !== "/web/advance/search")
          return;
        const list = Array.isArray(data.equip_list)
          ? data.equip_list
          : Array.isArray(data.result)
            ? data.result
            : null;
        if (!list || !(data.status === 0 || data.status === 1)) return;
        let rows = list;
        if (data.role_equip_desc && typeof window.parseRoleEquip === "function") {
          const parsed = safe(() =>
            window.parseRoleEquip(
              data.role_equip_desc,
              list.map((row) => ({ ...row })),
            ),
          );
          if (Array.isArray(parsed)) rows = parsed;
        }
        const projected = listingRows(rows);
        if (projected === undefined) return;
        const queryArgs = roleRequest.args;
        const curPage = Number(data.pager?.cur_page || queryArgs.page || 1);
        const rawTotal = Number(data.pager?.total_pages || curPage || 1);
        const totalPages = curPage <= 100 ? Math.min(rawTotal, 100) : rawTotal;
        queryArgs.page = Number(queryArgs.page || curPage || 1);
        queryArgs.order_by = String(queryArgs.order_by || "recommd");
        webList = {
          queryArgs,
          queryResult: projected,
          pager: { cur_page: curPage, total_pages: totalPages },
        };
        return;
      }
      if (!productRequest || productRequest.pathname !== location.pathname) return;
      const payload = data.equip || data.equip_desc ? data : data.data;
      webDetailEvidence[path] = {
        ...webDetailEvidence[path],
        response: true,
        equip: !!payload?.equip,
        description:
          typeof payload?.equip_desc === "string" || typeof payload?.equip?.equip_desc === "string",
        wrapped: payload === data.data && !!payload,
      };
      if (!payload || typeof payload !== "object") return;
      if (
        path === "/cgi/api/get_equip_detail" &&
        payload.equip &&
        typeof payload.equip === "object"
      ) {
        const eq = payload.equip;
        if (
          String(eq.eid ?? "") !== productRequest.eid ||
          String(eq.server_id ?? eq.serverid ?? "") !== productRequest.serverId
        )
          return;
        webDetailEvidence[path].identity = true;
        if (typeof eq.equip_desc === "string" && eq.equip_desc) {
          webEquipDesc = eq.equip_desc;
          webEquipDescIdentity = productRequest.key;
        }
        webEquip = {
          eid: String(eq.eid || ""),
          server_id: String(eq.server_id ?? eq.serverid ?? ""),
          serverid: String(eq.serverid ?? eq.server_id ?? ""),
          server_name: eq.server_name,
          area_name: eq.area_name,
          game_ordersn: String(eq.game_ordersn || ""),
          equip_level: eq.equip_level,
          equip_type: eq.equip_type,
          equip_name: eq.equip_name || eq.format_equip_name,
          price: eq.price,
          create_time: eq.create_time,
          selling_time: eq.selling_time,
          expire_time: eq.expire_time,
          status: eq.status,
          equip_status: eq.equip_status,
          pass_fair_show: eq.pass_fair_show,
          equip_desc_version: eq.equip_desc_version,
        };
        webEquipPath = location.pathname;
        return;
      }
      if (
        path === "/cgi/api/get_equip_desc" &&
        typeof payload.equip_desc === "string" &&
        payload.equip_desc
      ) {
        if (
          !webEquip?.equip_desc_version ||
          !payload.version ||
          payload.version === webEquip.equip_desc_version
        ) {
          webEquipDesc = payload.equip_desc;
          webEquipDescIdentity = productRequest.key;
          webEquipPath = location.pathname;
        }
      }
    });
  };
  const summary = (value) => {
    const ownValue = (object, name) => {
      if (!object || typeof object !== "object") return undefined;
      const descriptor = Object.getOwnPropertyDescriptor(object, name);
      return descriptor && "value" in descriptor ? descriptor.value : undefined;
    };
    const status = ownValue(value, "status"),
      equipList = ownValue(value, "equip_list"),
      result = ownValue(value, "result"),
      msg = ownValue(value, "msg"),
      message = Array.isArray(equipList) ? equipList : Array.isArray(result) ? result : msg;
    const count = Array.isArray(message) ? message.length : undefined;
    const ok = Array.isArray(message) && (status === 0 || (status === 1 && !Array.isArray(msg)));
    const field = (value) =>
      ["string", "number"].includes(typeof value) && /^[\w-]{1,200}$/.test(String(value))
        ? String(value)
        : undefined;
    return {
      denial:
        !ok && Number.isInteger(status) && typeof msg === "string"
          ? { status, msg: msg.slice(0, 200) }
          : undefined,
      success: ok,
      count,
      resultRows:
        Array.isArray(message) && count <= 1000
          ? Array.from({ length: count }, (_, index) => {
              const row = ownValue(message, String(index));
              return {
                eid: field(ownValue(row, "eid")),
                serverId: field(
                  ownValue(row, "server_id") ??
                    ownValue(row, "serverid") ??
                    ownValue(row, "serverId"),
                ),
                ordersn: field(ownValue(row, "game_ordersn")),
              };
            })
          : undefined,
    };
  };
  const clicked = (event) => {
    if (event.isTrusted) activation = event;
  };
  function wrap(object, property, make) {
    const descriptor = Object.getOwnPropertyDescriptor(object, property);
    if (
      !descriptor ||
      !("value" in descriptor) ||
      typeof descriptor.value !== "function" ||
      (!descriptor.configurable && !descriptor.writable)
    )
      return;
    const replacement = make(descriptor.value);
    Object.defineProperty(object, property, { ...descriptor, value: replacement });
    own.add(() => {
      const current = Object.getOwnPropertyDescriptor(object, property);
      if (current?.value === replacement) Object.defineProperty(object, property, descriptor);
    });
  }
  function installNetwork(epoch) {
    wrap(
      window,
      "fetch",
      (original) =>
        function (...args) {
          const result = Reflect.apply(original, this, args);
          if (!live(epoch)) return result;
          safe(() => {
            const rawUrl = typeof args[0] === "string" ? args[0] : args[0]?.url;
            const path = endpoint(rawUrl);
            if (!path || typeof result?.then !== "function") return;
            if (prebindingDetail && (!isWebDetail() || !isDetailEndpoint(path))) return;
            const roleRequest = beginWebRoleRequest(path, rawUrl);
            const productRequest = detailRequest(path, rawUrl);
            if (productRequest) {
              // The original document owns its preload even if binding changes
              // between fetch and response. Publish only after a live bind.
              result.then(
                (response) => observeDetailResponse(path, productRequest, response),
                () => {},
              );
              return;
            }
            const byteLimit = roleRequest ? MAX_WEB_ROLE_LIST_BYTES : MAX_NETWORK_BYTES;
            result.then(
              (response) =>
                safe(() => {
                  if (!live(epoch)) return;
                  emit({ kind: "fetch", endpoint: path, status: response.status }, epoch);
                  if (
                    Number(response.headers.get("content-length") || 0) > byteLimit ||
                    readers.size >= 16
                  )
                    return;
                  const reader = response.clone().body?.getReader();
                  if (!reader) return;
                  readers.add(reader);
                  void (async () => {
                    let size = 0;
                    const chunks = [];
                    try {
                      while (live(epoch)) {
                        const next = await reader.read();
                        if (!live(epoch)) return;
                        if (next.done) break;
                        size += next.value.length;
                        if (size > byteLimit) {
                          await reader.cancel();
                          return;
                        }
                        chunks.push(next.value);
                      }
                      if (!live(epoch)) return;
                      const bytes = new Uint8Array(size);
                      let at = 0;
                      for (const chunk of chunks) {
                        bytes.set(chunk, at);
                        at += chunk.length;
                      }
                      const parsed = JSON.parse(new TextDecoder().decode(bytes));
                      recordWebPayload(path, parsed, roleRequest, productRequest);
                      const reqParams =
                        path === "/cgi-bin/recommend.py" ? parseWebSearchParams(rawUrl) : undefined;
                      emit(
                        {
                          kind: "fetch",
                          endpoint: path,
                          status: response.status,
                          ...(reqParams
                            ? {
                                page: Number(reqParams.page || 1),
                                orderBy: String(reqParams.order_by || ""),
                              }
                            : {}),
                          ...summary(parsed),
                        },
                        epoch,
                      );
                      scheduleRead(true);
                    } catch {
                      /* Keep the original response untouched. */
                    } finally {
                      readers.delete(reader);
                    }
                  })();
                }),
              () => {},
            );
          });
          return result;
        },
    );
    const paths = new WeakMap();
    wrap(
      XMLHttpRequest.prototype,
      "open",
      (original) =>
        function (...args) {
          const result = Reflect.apply(original, this, args);
          if (live(epoch))
            safe(() => {
              const rawUrl = typeof args[1] === "string" ? args[1] : "";
              paths.set(this, { path: endpoint(rawUrl), rawUrl });
            });
          return result;
        },
    );
    wrap(
      XMLHttpRequest.prototype,
      "send",
      (original) =>
        function (...args) {
          let cleanup;
          if (live(epoch))
            safe(() => {
              const meta = paths.get(this);
              if (!meta?.path) return;
              const { path, rawUrl } = meta;
              if (prebindingDetail && (!isWebDetail() || !isDetailEndpoint(path))) return;
              const roleRequest = beginWebRoleRequest(path, rawUrl);
              const productRequest = detailRequest(path, rawUrl);
              const byteLimit = roleRequest ? MAX_WEB_ROLE_LIST_BYTES : MAX_NETWORK_BYTES;
              const done = () => {
                safe(() => {
                  if (!live(epoch)) return;
                  let data;
                  if (this.responseType === "json") data = this.response;
                  else if (
                    (!this.responseType || this.responseType === "text") &&
                    this.responseText.length <= byteLimit
                  )
                    safe(() => {
                      data = JSON.parse(this.responseText);
                    });
                  if (data !== undefined) recordWebPayload(path, data, roleRequest, productRequest);
                  const reqParams =
                    path === "/cgi-bin/recommend.py" ? parseWebSearchParams(rawUrl) : undefined;
                  emit(
                    {
                      kind: "xhr",
                      endpoint: path,
                      status: this.status,
                      ...(reqParams
                        ? {
                            page: Number(reqParams.page || 1),
                            orderBy: String(reqParams.order_by || ""),
                          }
                        : {}),
                      ...summary(data),
                    },
                    epoch,
                  );
                  scheduleRead(true);
                });
                cleanup();
              };
              cleanup = () => {
                this.removeEventListener("loadend", done);
                own.delete(cleanup);
              };
              this.addEventListener("loadend", done, { once: true });
              own.add(cleanup);
            });
          try {
            return Reflect.apply(original, this, args);
          } catch (error) {
            safe(() => cleanup?.());
            throw error;
          }
        },
    );
  }
  function installAjax() {
    if (ajaxInstalled) return;
    const descriptor = Object.getOwnPropertyDescriptor(window, "ajax_with_recommend");
    if (!descriptor || !("value" in descriptor) || typeof descriptor.value !== "function") return;
    const epoch = generation;
    wrap(
      window,
      "ajax_with_recommend",
      (original) =>
        function (...args) {
          const options = args[0];
          if (!live(epoch) || !options || typeof options !== "object")
            return Reflect.apply(original, this, args);
          let record,
            instrumented = false;
          safe(() => {
            const previous = usedOptions.get(options);
            if (previous) {
              previous.abandoned = true;
              previous.restore();
              return;
            }
            const descriptors = Object.getOwnPropertyDescriptors(options),
              dataDescriptor = descriptors.data;
            if (
              !dataDescriptor ||
              !("value" in dataDescriptor) ||
              !dataDescriptor.value ||
              typeof dataDescriptor.value !== "object"
            )
              return;
            const callbacks = ["onSuccess", "onFailure"].filter(
              (name) =>
                descriptors[name] &&
                "value" in descriptors[name] &&
                typeof descriptors[name].value === "function",
            );
            if (
              !callbacks.length ||
              callbacks.some(
                (name) => !descriptors[name].writable || !descriptors[name].configurable,
              )
            )
              return;
            if (
              ["onSuccess", "onFailure"].some(
                (name) => descriptors[name] && !("value" in descriptors[name]),
              )
            )
              return;
            const fields = Object.getOwnPropertyDescriptors(dataDescriptor.value);
            if (Object.values(fields).some((field) => !("value" in field))) return;
            const data = Object.fromEntries(
              Object.entries(fields).map(([name, field]) => [name, field.value]),
            );
            const request = {
              requestId: `${observationEpoch}-request-${++requestSequence}`,
              startedAt: new Date().toISOString(),
              activationTime:
                activation?.eventPhase > 0 && !usedActivations.has(activation)
                  ? activation.timeStamp
                  : null,
              page: Number(data.page || 1),
              act: typeof data.act === "string" ? data.act : "",
              searchType: typeof data.search_type === "string" ? data.search_type : "",
              orderBy: typeof data.order_by === "string" ? data.order_by : "",
              conditions: Object.fromEntries(
                Object.entries(data).filter(
                  ([name, value]) =>
                    !["act", "search_type", "page", "order_by", "callback", "_"].includes(name) &&
                    !/cookie|token|password|fingerprint|authorization|session|signature|^fp$|^sign$/i.test(
                      name,
                    ) &&
                    ["string", "number"].includes(typeof value),
                ),
              ),
            };
            record = {
              abandoned: false,
              completed: false,
              replacements: {},
              restore: () => {
                for (const name of callbacks)
                  if (
                    Object.getOwnPropertyDescriptor(options, name)?.value ===
                    record.replacements[name]
                  )
                    Object.defineProperty(options, name, descriptors[name]);
                own.delete(record.restore);
              },
            };
            usedOptions.set(options, record);
            own.add(record.restore);
            for (const name of callbacks) {
              const callback = descriptors[name].value;
              const replacement = function (...values) {
                let completed = false,
                  evidence = { success: false };
                if (live(epoch) && !record.abandoned && !record.completed && name === "onSuccess")
                  safe(() => {
                    evidence = summary(values[0]);
                  });
                try {
                  const result = Reflect.apply(callback, this, values);
                  completed = true;
                  return result;
                } finally {
                  safe(() => {
                    if (live(epoch) && !record.abandoned && !record.completed) {
                      record.completed = true;
                      emit(
                        {
                          kind: "jsonp",
                          endpoint: "/cgi-bin/recommend.py",
                          phase: "response",
                          ...request,
                          status: 200,
                          observedAt: new Date().toISOString(),
                          ...evidence,
                          success: completed && evidence.success,
                        },
                        epoch,
                      );
                      scheduleRead();
                    }
                  });
                  safe(record.restore);
                }
              };
              record.replacements[name] = replacement;
              Object.defineProperty(options, name, { ...descriptors[name], value: replacement });
            }
            if (request.activationTime !== null) usedActivations.add(activation);
            emit(
              { kind: "jsonp", endpoint: "/cgi-bin/recommend.py", phase: "request", ...request },
              epoch,
            );
            instrumented = true;
          });
          if (record && !instrumented) {
            record.abandoned = true;
            safe(record.restore);
          }
          try {
            return Reflect.apply(original, this, args);
          } catch (error) {
            if (record) {
              record.abandoned = true;
              safe(record.restore);
            }
            throw error;
          }
        },
    );
    ajaxInstalled =
      Object.getOwnPropertyDescriptor(window, "ajax_with_recommend")?.value !== descriptor.value;
  }
  function scheduleRead(force = false) {
    if (!active) return;
    scheduledForce ||= force;
    if (scheduled !== null) return;
    const epoch = generation;
    scheduled = setTimeout(() => {
      scheduled = null;
      const wanted = scheduledForce;
      scheduledForce = false;
      if (live(epoch)) read(wanted);
    }, 0);
  }
  function read(force = false) {
    if (!active) return;
    const epoch = generation,
      sequence = ++readSequence,
      url = location.href;
    safe(installAjax);
    safe(() => {
      const globals = {};
      const loginValues = [window.IsLogin, window.LoginInfo?.login];
      globals.authState = loginValues.some((value) => value === 0 || value === false)
        ? false
        : loginValues.some((value) => value === 1 || value === true)
          ? true
          : null;
      for (const name of ["CurSearchValue"])
        if (window[name] && typeof window[name] === "object") globals[name] = window[name];
      globals.marketSliders = {};
      for (const id of ["level_slider", "equip_level_slider"]) {
        const options = document.getElementById?.(id)?.slider?.options;
        if (
          options &&
          [
            options.grid,
            options.step,
            ...(Array.isArray(options.range) ? options.range : []),
          ].every((value) => typeof value === "number" && Number.isFinite(value))
        )
          globals.marketSliders[id] = {
            grid: options.grid,
            step: options.step,
            range: options.range,
          };
      }
      globals.marketConfig =
        typeof window.__CBGReadMarketConfig === "function"
          ? memo(
              "marketConfig",
              [window.__CBGReadMarketConfig, location.href],
              () => window.__CBGReadMarketConfig(),
              force,
              5000,
            )
          : undefined;
      globals.marketMenus = {};
      for (const id of [
        "kind_check_panel",
        "kind_panel",
        "server_type_panel",
        "fair_show_panel",
        "special_effect_panel",
        "special_skill_panel",
        "gem_panel",
        "added_attr_num_panel",
        "check_mode_panel",
        "equip_type_check_panel",
        "equip_attr_check_panel",
        "yupo_type_panel",
        "special_teji",
        "special_daoju",
        "pet_skill_wrap",
        "addon_skill_box",
        "position_box",
        "EquipPosBox",
        "xiangqian_stone_attr_panel",
        "texing_panel",
        "high_neidan_panel",
        "low_neidan_panel",
      ]) {
        const root = document.getElementById?.(id);
        if (!root) continue;
        globals.marketMenus[id] = [...root.querySelectorAll("li")]
          .filter((node) => !node.querySelector("li"))
          .map((node, index) => {
            const stored =
              node.getAttribute("data_value") ??
              node.getAttribute("data-value") ??
              node.retrieve?.("value");
            return {
              index,
              tag: node.tagName,
              id: node.id,
              label: node.textContent?.trim() || "",
              value: ["string", "number"].includes(typeof stored) ? String(stored) : "",
            };
          });
      }
      // Only product/query data. Never enumerate window, storage, cookies or login objects.
      for (const name of [
        "QueryArgs",
        "EquipInfo",
        "RoleInfo",
        "RoleData",
        "role_info",
        "role_data",
        "equip_info",
      ]) {
        const value = window[name];
        if (value && typeof value === "object") globals[name] = value;
      }
      const resultRows = safe(() => listingRows(window.QueryResult));
      if (resultRows !== undefined) globals.QueryResult = resultRows;
      if (typeof EquipInfo !== "undefined" && EquipInfo && typeof EquipInfo === "object")
        globals.EquipInfo = EquipInfo;
      if (typeof equip !== "undefined" && equip && typeof equip === "object")
        globals.equip_info = equip;
      if (location.pathname !== "/web/advance/search") webList = null;
      if (webEquipPath && webEquipPath !== location.pathname) {
        webEquip = null;
        webEquipDesc = "";
        webEquipDescIdentity = "";
        webEquipPath = "";
      }
      if (webList) {
        if (!globals.QueryArgs) globals.QueryArgs = webList.queryArgs;
        if (globals.QueryResult === undefined && webList.queryResult !== undefined)
          globals.QueryResult = webList.queryResult;
        if (webList.pager) globals.webPager = webList.pager;
        if (bindingToken)
          for (const row of [
            ...document.querySelectorAll("table.cbg-dynamic-table tbody tr"),
          ].slice(0, 1000)) {
            const metadata = Object.getOwnPropertyDescriptor(row, "--exposure-log-data--")?.value;
            if (typeof metadata !== "string" || metadata.length > 4096) continue;
            const value = safe(() => JSON.parse(metadata));
            const serverId = String(value?.equip_serverid ?? "");
            const ordersn = String(value?.game_ordersn ?? "");
            if (!/^\d+$/.test(serverId) || !/^[\w-]{1,100}$/.test(ordersn)) continue;
            row.dispatchEvent(
              new CustomEvent("cbg-role-row-identity-v1", {
                detail: JSON.stringify({ token: bindingToken, serverId, ordersn }),
              }),
            );
          }
      }
      if (location.pathname.startsWith("/web/equip/")) {
        const segs = location.pathname.split("/").filter(Boolean);
        const routeMatches =
          webEquip &&
          webEquipPath === location.pathname &&
          segs[0] === "web" &&
          segs[1] === "equip" &&
          String(webEquip.server_id || webEquip.serverid) === segs[2] &&
          (String(webEquip.game_ordersn) === segs[3] || String(webEquip.eid) === segs[3]);
        const detailStatus = Number(webEquip?.status ?? webEquip?.equip_status ?? 2);
        const roleBoxReady =
          typeof window.decode_desc === "function" &&
          typeof window.RoleInfoParser === "function" &&
          !!webEquipDesc &&
          webEquipDescIdentity === `${webEquip?.server_id}:${webEquip?.eid}` &&
          !!document.querySelector?.("#role_info_box");
        if (routeMatches && !globals.EquipInfo && (roleBoxReady || detailStatus !== 2))
          globals.EquipInfo = webEquip;
        globals.webDetailEvidence = {
          ...webDetailEvidence,
          routeMatches: !!routeMatches,
          roleBoxReady,
        };
      }
      const info = globals.EquipInfo || globals.equip_info;
      const models = {};
      let resolver;
      safe(() => {
        if (typeof RoleNameConf === "function") resolver = new RoleNameConf();
      });
      const ids = new Set(
        [...(document.querySelectorAll?.("[data_equip_type], [data-equip-type]") || [])].map(
          (node) => node.getAttribute("data_equip_type") || node.getAttribute("data-equip-type"),
        ),
      );
      if (info?.equip_type) ids.add(String(info.equip_type));
      for (const modelId of ids) {
        if (!/^[1-9]\d*$/.test(modelId || "") || models[modelId]) continue;
        const records = [];
        for (const value of [
          (typeof CBG_GAME_CONFIG !== "undefined" ? CBG_GAME_CONFIG : window.CBG_GAME_CONFIG)
            ?.equip_info?.[modelId],
          resolver?.get_equip_info?.(Number(modelId)),
        ]) {
          if (value && typeof value === "object")
            records.push({
              name: typeof value.name === "string" ? value.name : undefined,
              desc: typeof value.desc === "string" ? value.desc : undefined,
              category: typeof value.category === "string" ? value.category : undefined,
            });
        }
        if (records.length) models[modelId] = JSON.stringify({ modelId, records });
      }
      globals.modelMetadata = models;
      const encoded =
        document.querySelector("#equip_desc_value, #pet_desc")?.value ||
        (location.pathname.startsWith("/web/equip/") && webEquipPath === location.pathname
          ? webEquipDesc
          : "");
      safe(() => {
        if (!encoded) return;
        const decoded =
          typeof window.decode_desc === "function" ? window.decode_desc(encoded) : encoded;
        const pet =
          typeof decoded === "string" &&
          !decoded.trimStart().startsWith("{") &&
          !decoded.trimStart().startsWith("[") &&
          decoded.split(";").length >= 29 &&
          typeof window.get_pet_attrs_info === "function"
            ? window.get_pet_attrs_info(decoded, { only_basic_attr: true })
            : JSON.parse(decoded);
        if (
          pet &&
          Array.isArray(pet.all_skills) &&
          Array.isArray(pet.neidan) &&
          Array.isArray(pet.equip_list)
        )
          globals.parsedPet = pet;
        globals.StorageStype = { pet: window.StorageStype?.pet };
        const config = window.CBG_GAME_CONFIG || {};
        const payloads = [
          pet.evol_skill_list,
          pet.evol_skills,
          pet.other?.EvolSkill,
          pet.other?.evol_skills,
        ];
        const ids = new Set(
          [
            ...(pet.all_skills || []).map(String),
            String(pet.sp_skill_id || pet.sp_skill || "0"),
            ...payloads.flatMap((value) =>
              Array.isArray(value)
                ? value.map((row) => String(row && typeof row === "object" ? row.skill_type : row))
                : typeof value === "string"
                  ? value.split("|")
                  : [],
            ),
          ].filter((id) => /^[1-9]\d*$/.test(id)),
        );
        const mappings = {};
        const initialIds = Array.from(ids);
        for (const id of initialIds) {
          const mapping = config.pet_skill_high_to_other_level_mapping?.[id];
          if (mapping && typeof mapping === "object") {
            mappings[id] = {
              high_skill: mapping.high_skill,
              low_skill: mapping.low_skill,
              super_skill: mapping.super_skill,
              name: mapping.name,
            };
            for (const value of [mapping.high_skill, mapping.low_skill, mapping.super_skill])
              if (/^[1-9]\d*$/.test(String(value))) ids.add(String(value));
          }
        }
        const skills = {};
        for (const id of ids)
          if (typeof config.pet_skill_desc?.[id]?.name === "string")
            skills[id] = { name: config.pet_skill_desc[id].name };
        globals.petConfig = {
          CBG_GAME_CONFIG: {
            pet_skill_desc: skills,
            pet_skill_high_to_other_level_mapping: mappings,
            pet_info: { [String(pet.type_id)]: config.pet_info?.[String(pet.type_id)] },
          },
        };
      });
      if (
        info &&
        typeof window.decode_desc === "function" &&
        typeof window.RoleInfoParser === "function" &&
        encoded
      ) {
        const parser = memo(
          "roleParser",
          [
            encoded,
            window.RoleInfoParser,
            window.decode_desc,
            window.ResUrl,
            String(info.server_id || ""),
            String(info.eid || ""),
          ],
          () =>
            new window.RoleInfoParser(window.decode_desc(encoded), {
              resUrl: window.ResUrl,
              serverId: String(info.server_id || ""),
            }),
          force,
        );
        const raw = parser.raw_info,
          school = parser.conf?.skill?.school_skill;
        if (raw?.AllEquip && typeof raw.AllEquip === "object" && !Array.isArray(raw.AllEquip)) {
          const allEquip = {};
          for (const slot of ["1", "2", "3", "4", "5", "6"]) {
            const item = raw.AllEquip[slot];
            if (item && typeof item === "object" && !Array.isArray(item))
              allEquip[slot] = {
                iType: item.iType,
                cDesc: item.cDesc,
                ...(Object.hasOwn(item, "obj_level") ? { obj_level: item.obj_level } : {}),
              };
          }
          globals.wornEquipment = {
            serverId: String(info.server_id || ""),
            eid: String(info.eid || ""),
            allEquip,
          };
        }
        if (raw && typeof raw === "object")
          globals.valuationSource = {
            riders: raw.AllRider,
            advancedMount: raw.jinjie_rider_info,
            artifact: raw.shenqi ?? null,
            hasArtifact: parser.result?.shenqi !== false,
            idEffects: raw.idbid_desc ?? null,
            goldIdFlag: parser.result?.basic_info?.is_gold_id,
            assets: {
              iCash: raw.iCash,
              iSaving: raw.iSaving,
              iLearnCash: raw.iLearnCash,
              xianyu: raw.xianyu,
            },
            allSkills: raw.all_skills,
            holyLevel: raw.i3FlyLv,
            serverId: String(info.server_id || ""),
            eid: String(info.eid || ""),
            ...(school && raw.all_skills
              ? {
                  schoolSkills: Object.entries(raw.all_skills)
                    .filter(([id]) => Object.hasOwn(school, id))
                    .map(([id, level]) => ({
                      id,
                      level,
                      name: school[id]?.name,
                      slot: school[id]?.pos,
                    })),
                }
              : {}),
          };
      }
      if (encoded && info && globalThis.crypto?.subtle) {
        const seen = new WeakSet();
        const passive = (value) => {
          if (value === null || ["string", "number", "boolean"].includes(typeof value))
            return value;
          if (["undefined", "bigint", "symbol"].includes(typeof value))
            return { type: typeof value, value: String(value) };
          if (seen.has(value)) return { cycle: true };
          seen.add(value);
          return {
            definition:
              typeof value === "function" ? Function.prototype.toString.call(value) : null,
            properties: Object.entries(Object.getOwnPropertyDescriptors(value))
              .sort(([a], [b]) => a.localeCompare(b))
              .map(([name, descriptor]) => [
                name,
                "value" in descriptor
                  ? { value: passive(descriptor.value) }
                  : {
                      get:
                        typeof descriptor.get === "function"
                          ? Function.prototype.toString.call(descriptor.get)
                          : null,
                      set:
                        typeof descriptor.set === "function"
                          ? Function.prototype.toString.call(descriptor.set)
                          : null,
                    },
              ]),
          };
        };
        const version = JSON.stringify({
          serverId: info.server_id,
          eid: info.eid,
          encoded,
          parser: passive(window.RoleInfoParser),
          decode: passive(window.decode_desc),
          config: passive(
            typeof CBG_GAME_CONFIG === "undefined" ? window.CBG_GAME_CONFIG : CBG_GAME_CONFIG,
          ),
          names: passive(typeof RoleNameConf === "undefined" ? window.RoleNameConf : RoleNameConf),
        });
        const snapshot = plain(globals);
        crypto.subtle.digest("SHA-256", new TextEncoder().encode(version)).then(
          (digest) => {
            snapshot.productRevision = [...new Uint8Array(digest)]
              .map((byte) => byte.toString(16).padStart(2, "0"))
              .join("");
            render(snapshot, epoch, sequence, force, url);
          },
          () => render(snapshot, epoch, sequence, force, url),
        );
      } else render(globals, epoch, sequence, force, url);
    });
  }
  function stop() {
    active = false;
    prebindingDetail = false;
    clearTimeout(prebindTimer);
    prebindTimer = null;
    generation++;
    readSequence++;
    clearInterval(timer);
    timer = null;
    clearTimeout(scheduled);
    scheduled = null;
    scheduledForce = false;
    for (const reader of readers)
      safe(() => {
        void reader.cancel().catch(() => {});
      });
    readers.clear();
    for (const cleanup of [...own].reverse()) safe(cleanup);
    own.clear();
    cache.clear();
    activation = null;
    ajaxInstalled = false;
    lastRender = "";
    lastRenderAt = 0;
  }
  function start(token) {
    if (!prebindingDetail) stop();
    else {
      prebindingDetail = false;
      clearTimeout(prebindTimer);
      prebindTimer = null;
    }
    const hasNetworkObserver = own.size > 0;
    bindingToken = token;
    active = true;
    if (!hasNetworkObserver) generation++;
    usedActivations = new WeakSet();
    safe(() => {
      document.addEventListener("click", clicked, true);
      own.add(() => document.removeEventListener("click", clicked, true));
    });
    if (!hasNetworkObserver) safe(() => installNetwork(generation));
    timer = setInterval(() => read(), 1000);
    read(true);
  }
  const control = (event) => {
    if (
      event.source !== window ||
      event.origin !== location.origin ||
      event.data?.channel !== "cbg-observer-control-v1"
    )
      return;
    if (event.data.command === "bind" && typeof event.data.token === "string")
      start(event.data.token);
    else if (["stop", "unbind"].includes(event.data.command) && event.data.token === bindingToken)
      stop();
    else if (event.data.command === "capture" && event.data.token === bindingToken && active)
      scheduleRead(event.data.force === true);
  };
  window.addEventListener("message", control);
  window.addEventListener("pagehide", stop);
  window[key] = { stop };
  // A site-opened detail loads its seed responses before Chrome reports the
  // document as ready to bind. Keep only the projected detail data in memory.
  if (location.origin === "https://xyq.cbg.163.com" && isWebDetail()) {
    prebindingDetail = true;
    safe(() => installNetwork(++generation));
    prebindTimer = setTimeout(stop, 15000);
  }
  safe(() =>
    window.postMessage({ channel: "cbg-observer-control-v1", command: "ready" }, location.origin),
  );
})();
