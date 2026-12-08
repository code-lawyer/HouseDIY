import { EditorSession } from "/editor-session.js";
const $ = (id) => document.getElementById(id);
const make = (tag, className, text) => {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text !== undefined) el.textContent = text;
  return el;
};
let current = null,
  settings = null,
  workspacePromise = null,
  workspaceLocked = false,
  controller = null,
  selectedImage = null,
  imageSelection = 0,
  selectedFurniture = null,
  editorLoadTimer,
  pending = null,
  requestSequence = 0;
const requests = new Map();
async function api(path, body) {
  if (
    body !== undefined &&
    current &&
    path.startsWith(`/api/projects/${current.project.id}/`)
  )
    body = { lifecycle: current.project.lifecycle ?? 0, ...body };
  const r = await fetch(
    path,
    body === undefined
      ? {}
      : {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        },
  );
  const data = await r.json();
  if (!r.ok) {
    const e = new Error(data.error || "请求失败");
    e.status = r.status;
    throw e;
  }
  return data;
}
function toast(text) {
  $("toast").textContent = text;
  $("toast").hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => ($("toast").hidden = true), 5500);
}
function fitComposer() {
  const input = $("chat-input");
  input.style.height = "auto";
  input.style.height = Math.min(140, input.scrollHeight) + "px";
}
$("chat-input").addEventListener("input", fitComposer);
function rpc(action, payload, session = current) {
  if (!session || session !== current || !session.active || !session.ready)
    return Promise.reject(new Error("设计器正在加载，请稍候"));
  if (action === "checks")
    payload = { preferences: session.project.designPreferences };
  const requestId = ++requestSequence;
  const timeout = action === "restoreModel" ? 90000 : 20000;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      requests.delete(requestId);
      reject(new Error("设计器没有及时响应，请保存后重新打开项目"));
    }, timeout);
    requests.set(requestId, { resolve, reject, timer });
    $("designer").contentWindow.postMessage(
      { source: "housediy-shell", requestId, action, payload },
      location.origin,
    );
  });
}
function saveLabel(text, dirty = false) {
  $("save-status").textContent = text;
  $("save-status").classList.toggle("dirty", dirty);
}
const saveNow = (description, session = current) => session?.save(description);
function scheduleSave() {
  current?.schedule((e) => toast(e.message));
}
function lockWorkspace(locked, label) {
  workspaceLocked = locked;
  const unavailable = locked || (!!current && !current.ready);
  $("designer").inert = unavailable;
  for (const id of [
    "project-toolbar",
    "chat-form",
    "chat-tools",
    "pending-proposal",
    "selection-details",
    "design-scope",
    "layout-feedback",
    "model-feedback",
    "image-recovery",
  ])
    $(id).inert = unavailable;
  $("home-button").disabled = locked;
  $("toggle-chat").disabled = locked;
  $("editor-view").setAttribute("aria-busy", String(unavailable));
  if (locked && current) {
    $("editor-loading").replaceChildren(
      make("span", "spinner"),
      make("p", "", label),
    );
    $("editor-loading").hidden = false;
  } else if (current?.ready) $("editor-loading").hidden = true;
}
async function inWorkspace(task, label = "正在保存当前方案…") {
  if (workspacePromise) throw new Error("正在处理当前方案，请稍候");
  const session = current;
  lockWorkspace(true, label);
  workspacePromise = Promise.resolve().then(() => task(session));
  try {
    return await workspacePromise;
  } finally {
    workspacePromise = null;
    lockWorkspace(false);
  }
}
function requireSession(session) {
  if (!session || current !== session || !session.active || !session.ready)
    throw new Error("已切换方案，请在当前方案重新操作");
}
function showEditorError(session, message) {
  if (current !== session) return;
  clearTimeout(editorLoadTimer);
  session.ready = false;
  lockWorkspace(false);
  const retry = make("button", "secondary", "重新打开方案");
  retry.onclick = () =>
    loadProject(session.project.id, session.variant.id).catch((e) =>
      toast(e.message),
    );
  $("editor-loading").replaceChildren(make("p", "", message), retry);
  $("editor-loading").hidden = false;
  toast(message);
}
function replaceEditorFrame(src) {
  const previous = $("designer");
  const frame = previous.cloneNode(false);
  frame.src = src;
  previous.replaceWith(frame);
}
window.addEventListener("message", async (event) => {
  if (
    event.origin !== location.origin ||
    event.source !== $("designer").contentWindow ||
    event.data?.source !== "housediy-editor" ||
    !current
  )
    return;
  const data = event.data;
  if (
    data.projectId !== current.project.id ||
    data.variantId !== current.variant.id
  )
    return;
  if (data.type === "reply") {
    const r = requests.get(data.requestId);
    if (r) {
      clearTimeout(r.timer);
      requests.delete(data.requestId);
      data.error ? r.reject(new Error(data.error)) : r.resolve(data.result);
    }
    return;
  }
  if (data.type === "ready") {
    clearTimeout(editorLoadTimer);
    current.ready = true;
    lockWorkspace(workspaceLocked, "正在保存当前方案…");
    showModelWarnings(current, data.missingModels, data.modelWarnings);
    if (data.viewWarning) toast(data.viewWarning);
    saveNow("打开并整理模型").catch((e) => toast(e.message));
  }
  if (data.type === "three-ready") showLayoutFeedback(data.issues);
  if (data.type === "pending-openings") showPendingOpenings(data.items);
  if (data.type === "repair-marker")
    beginOpeningRepair(data.id).catch((e) => toast(e.message));
  if (data.type === "split-panel") {
    if (data.open && innerWidth <= 1200 && !$("chat-panel").hidden) {
      current.restoreChat = true;
      setChatVisible(false);
    } else if (!data.open && current.restoreChat) {
      current.restoreChat = false;
      setChatVisible(true);
    }
  }
  if (data.type === "changed") scheduleSave();
  if (data.type === "selection") {
    if (
      data.selection.kind === "wall" &&
      !$("repair-form").hidden &&
      repairWalls.some((w) => w.id === data.selection.id) &&
      $("repair-wall").value !== data.selection.id
    ) {
      $("repair-wall").value = data.selection.id;
      updateRepairPosition();
    }
    const previousSelection = selectedFurniture;
    $("selection-chip").hidden = !data.label;
    $("selection-chip").textContent = data.label
      ? "已选中 · " + data.label
      : "";
    selectedFurniture =
      data.selection.kind === "furn" ? data.selection.id : null;
    $("selection-details").hidden = !selectedFurniture;
    $("selection-name").textContent = "已选中 · " + (data.label || "家具");
    for (const button of document.querySelectorAll("[data-color]"))
      button.setAttribute(
        "aria-pressed",
        String(button.dataset.color === data.color?.toLowerCase()),
      );
    if (selectedFurniture && selectedFurniture !== previousSelection)
      $("selection-details").scrollIntoView({ block: "nearest" });
  }
  if (data.type === "error") showEditorError(current, data.message);
});
function clearPending() {
  pending = null;
  $("pending-proposal").hidden = true;
  $("pending-proposal").replaceChildren();
}
for (const button of document.querySelectorAll("[data-color]")) {
  button.onclick = async () => {
    const session = current;
    const id = selectedFurniture;
    if (!id || workspaceLocked) return;
    try {
      requireSession(session);
      const { changed } = await rpc(
        "color",
        { id, color: button.dataset.color },
        session,
      );
      requireSession(session);
      if (!changed) {
        toast("已经是" + button.dataset.colorName + "色，未作修改。");
        return;
      }
      await saveNow("配色：" + button.dataset.colorName, session);
      await recordAction(
        session,
        "已调整家具颜色为" + button.dataset.colorName + "色。可以用撤销回退。",
      );
    } catch (error) {
      toast(error.message);
    }
  };
}
function showModelWarnings(session, missing = [], warnings = []) {
  const panel = $("model-feedback");
  panel.replaceChildren();
  panel.hidden = !(missing.length || warnings.length);
  for (const text of warnings) panel.append(make("p", "", text));
  if (!missing.length) return;
  panel.append(
    make(
      "p",
      "",
      "模型文件缺失或损坏。选择原始 GLB 可恢复模型并保留它在图中的位置和尺寸。",
    ),
  );
  for (const model of missing) {
    const button = make("button", "secondary", "补回模型 · " + model.name);
    const input = make("input");
    input.type = "file";
    input.accept = ".glb";
    input.hidden = true;
    button.onclick = () => input.click();
    input.onchange = async () => {
      const file = input.files[0];
      if (!file) return;
      try {
        await inWorkspace(async () => {
          requireSession(session);
          await saveNow(undefined, session);
          await rpc("restoreModel", { id: model.id, file }, session);
          await openProject(session.project.id, session.variant.id);
        }, "正在恢复模型…");
      } catch (error) {
        toast(error.message);
      }
      input.value = "";
    };
    panel.append(button, input);
  }
  toast("有模型文件需要补回，可在「一起设计」中选择原始 GLB。");
}
function showLayoutFeedback(issues = []) {
  const count = issues.filter((i) => i.level === "error").length;
  if (!count && $("layout-feedback").contains(document.activeElement))
    $("check-plan").focus();
  $("layout-feedback").hidden = !count;
  $("layout-feedback-text").textContent =
    `检查发现 ${count} 处需要处理的设计问题`;
}
let repairId = null,
  repairWalls = [];
function needsRecognitionCopy(session) {
  return (
    session.project.imageImport?.edited ||
    session.project.variants.length > 1 ||
    session.variant.messages.length > 0
  );
}
function showImageRecovery(session) {
  const {
    imageImport: source,
    image,
    underlay,
    missingImages = [],
  } = session.project;
  const original = $("download-original");
  original.hidden = !image?.originalAvailable;
  if (!original.hidden)
    original.href = `/api/projects/${session.project.id}/source`;
  const availability = $("image-availability");
  const notice = missingImages.includes("underlay")
    ? "底图附件无法读取，方案仍可编辑。可在设计区「空间」中导入新底图，或从备份恢复附件后重开。"
    : missingImages.includes("preview")
      ? "识图参考图无法读取。如需重新识图，请从备份恢复附件，或重新导入原图。"
      : "";
  if (availability.textContent !== notice) availability.textContent = notice;
  $("drawing-actions").hidden = !underlay;
  $("show-underlay").hidden = !underlay;
  $("trace-source").hidden = !source;
  $("retry-source").hidden = !image?.dataUrl;
  if (source) {
    $("source-reason").textContent = source.reason
      ? `自动识别未完成。${source.reason}`
      : underlay
        ? "可校准已知长度，沿墙线描图，也可以使用 AI 识别原图。"
        : "可手动绘制墙体或重新导入底图。";
    $("retry-source").textContent = needsRecognitionCopy(session)
      ? "用原图另建识别项目"
      : "重新识别原图";
  }
  $("image-recovery").hidden = !source && $("pending-openings").hidden;
}
function showPendingOpenings(items) {
  if (!current) return;
  const group = $("pending-openings");
  group.hidden = !items.length;
  const unit = items.every((o) => /window|bay/i.test(o.type))
    ? "扇窗"
    : items.every((o) =>
          [
            "door",
            "double",
            "unequal",
            "sliding",
            "folding",
            "pocket",
            "garage",
          ].includes(o.type),
        )
      ? "扇门"
      : "处门窗";
  $("pending-count").textContent = `草稿已保存，${items.length} ${unit}待定位`;
  const buttons = items.map((o) => {
    const b = make("button", "quiet", `标记 ${o.ordinal} · 指定所属墙`);
    b.type = "button";
    b.dataset.openingId = o.id;
    b.onclick = () => beginOpeningRepair(o.id).catch((e) => toast(e.message));
    return b;
  });
  $("pending-list").replaceChildren(...buttons);
  if (!items.some((o) => o.id === repairId)) {
    repairId = null;
    $("repair-form").hidden = true;
  }
  showImageRecovery(current);
}
async function beginOpeningRepair(id) {
  const session = current;
  const { item, labels, walls } = await rpc("prepareOpening", { id }, session);
  requireSession(session);
  setChatVisible(true);
  repairId = id;
  repairWalls = walls;
  $("repair-title").textContent = `原图门窗 ${item.ordinal}`;
  $("repair-reason").textContent =
    item.reason +
    "。" +
    (item.pixel
      ? "请对照编号标记，选择所属墙。"
      : "原图缺少位置标记，请对照底图选择墙和距离。");
  $("repair-type").replaceChildren(
    ...Object.entries(labels).map(([value, label]) => new Option(label, value)),
  );
  $("repair-type").value = item.type;
  $("repair-wall").replaceChildren(
    new Option("请选择图中的墙", ""),
    ...walls.map((w) => new Option(w.label, w.id)),
  );
  $("repair-pos").value = "";
  for (const k of ["width", "sill", "head"]) $("repair-" + k).value = item[k];
  $("repair-error").textContent = walls.length
    ? ""
    : "请先描出这扇门窗所在的墙。";
  $("repair-form").hidden = false;
  $("repair-wall").focus();
}
function updateRepairPosition() {
  const wall = repairWalls.find((w) => w.id === $("repair-wall").value);
  $("repair-pos").value = wall?.pos ?? "";
}
$("repair-wall").onchange = () => {
  updateRepairPosition();
  if ($("repair-wall").value)
    rpc("select", { kind: "wall", id: $("repair-wall").value }).catch((e) =>
      toast(e.message),
    );
};
$("cancel-repair").onclick = () => {
  $("repair-form").hidden = true;
  [...$("pending-list").children]
    .find((b) => b.dataset.openingId === repairId)
    ?.focus();
  repairId = null;
};
$("repair-form").onsubmit = async (e) => {
  e.preventDefault();
  const session = current;
  try {
    await inWorkspace(async () => {
      requireSession(session);
      const input = {
        id: repairId,
        wall: $("repair-wall").value,
        type: $("repair-type").value,
      };
      for (const k of ["pos", "width", "sill", "head"])
        input[k] = $("repair-" + k).valueAsNumber;
      await rpc("attachOpening", input, session);
      await saveNow("手动指定门窗所属墙", session);
      showLayoutFeedback((await rpc("checks", undefined, session)).issues);
    });
    ($("pending-list").firstElementChild ?? $("check-plan")).focus();
    toast("门窗已放置并保存。");
  } catch (error) {
    $("repair-error").textContent = error.message;
    toast(error.message);
  }
};
for (const [id, tool] of [
  ["trace-wall", "wall"],
  ["calibrate-source", "calibrate"],
])
  $(id).onclick = () => rpc("sourceTool", tool).catch((e) => toast(e.message));
$("fix-layout").onclick = () => {
  $("chat-input").value =
    "请根据当前检查说明问题并提出修正。优先调整相关家具，保留原有墙体和门窗。";
  fitComposer();
  $("chat-input").focus();
};
function appendMessage(role, content, kind) {
  const msg = make("div", "message " + (kind || role));
  if (!kind)
    msg.append(
      make(
        "span",
        "message-label",
        role === "user" ? "你" : "HouseDIY · 设计助手",
      ),
    );
  msg.append(make("span", "message-content", content));
  $("messages").append(msg);
  msg.scrollIntoView({ block: "end" });
  return msg;
}
function renderMessages() {
  const list = $("messages");
  list.replaceChildren();
  const messages = current.variant.messages ?? [];
  if (!messages.length) {
    const welcome = make("div", "chat-welcome");
    welcome.append(
      make("h3", "", "家的样子，\n从你的想法开始。"),
      make(
        "p",
        "",
        "选一件家具，或者聊聊你期待的生活。我们一起，把想法慢慢落到实处。",
      ),
    );
    for (const text of [
      "查看当前布局，有哪些可以改善的地方？",
      "把沙发换成暖米色",
      "帮我找一张适合两个人的书桌",
    ]) {
      const b = make("button", "suggestion", text);
      b.type = "button";
      b.onclick = () => {
        $("chat-input").value = text;
        fitComposer();
        $("chat-input").focus();
      };
      welcome.append(b);
    }
    list.append(welcome);
  } else for (const m of messages) appendMessage(m.role, m.content, m.kind);
}
async function loadProject(projectId, variantId) {
  return inWorkspace(async (session) => {
    controller?.abort();
    await saveNow(undefined, session);
    await openProject(projectId, variantId);
  });
}
async function openProject(projectId, variantId) {
  clearPending();
  const project = await api("/api/projects/" + projectId),
    variant =
      project.variants.find((v) => v.id === variantId) ?? project.variants[0];
  clearTimeout(editorLoadTimer);
  current?.dispose();
  for (const r of requests.values()) {
    clearTimeout(r.timer);
    r.reject(new Error("已切换方案"));
  }
  requests.clear();
  const session = new EditorSession(project, variant, {
    readState: () => rpc("state", undefined, session),
    write: api,
    status: (text, dirty) => {
      if (current === session) {
        saveLabel(text, dirty);
        showImageRecovery(session);
      }
    },
  });
  current = session;
  $("home-view").hidden = true;
  document.body.classList.add("editing");
  $("editor-view").hidden = false;
  $("project-toolbar").hidden = false;
  $("toggle-chat").hidden = false;
  setChatVisible(true);
  $("project-name").textContent = project.name;
  $("variant-select").replaceChildren();
  for (const v of project.variants) {
    const op = make("option", "", v.name);
    op.value = v.id;
    $("variant-select").append(op);
  }
  $("variant-select").value = variant.id;
  $("assumption-list").replaceChildren(
    ...project.assumptions.map((text) => make("li", "", text)),
  );
  $("assumptions").hidden = !project.assumptions.length;
  (project.imageImport ? $("trace-source") : $("assumptions")).append(
    $("drawing-actions"),
  );
  $("layout-locked").checked =
    project.designPreferences?.layoutLocked !== false;
  $("freestanding-storage").checked =
    !!project.designPreferences?.allowFreestandingStorage;
  $("selection-chip").hidden = true;
  selectedFurniture = null;
  $("selection-details").hidden = true;
  $("layout-feedback").hidden = true;
  repairId = null;
  $("repair-form").hidden = true;
  showPendingOpenings(variant.plan.pendingOpenings ?? []);
  $("model-feedback").hidden = true;
  $("chat-input").value = "";
  fitComposer();
  renderMessages();
  saveLabel("正在打开…");
  $("editor-loading").replaceChildren(
    make("span", "spinner"),
    make("p", "", "正在打开你的设计…"),
  );
  $("editor-loading").hidden = false;
  // The previous frame has already saved. Closing it before a replacement
  // loads lets the browser retire the old document and its WebGL resources.
  replaceEditorFrame(`/editor/${project.id}/${variant.id}?load=${Date.now()}`);
  editorLoadTimer = setTimeout(() => {
    if (!session.ready)
      showEditorError(session, "设计器打开超时，请重新打开方案。");
  }, 45000);
}
async function goHome() {
  return inWorkspace(async (session) => {
    controller?.abort();
    await saveNow(undefined, session);
    leaveEditor();
    await renderProjects();
  });
}
function leaveEditor() {
  clearPending();
  clearTimeout(editorLoadTimer);
  current?.dispose();
  current = null;
  for (const request of requests.values()) {
    clearTimeout(request.timer);
    request.reject(new Error("项目已关闭"));
  }
  requests.clear();
  replaceEditorFrame("about:blank");
  $("editor-view").hidden = true;
  $("project-toolbar").hidden = true;
  $("toggle-chat").hidden = true;
  $("home-view").hidden = false;
  document.body.classList.remove("editing");
  selectedFurniture = null;
  $("selection-details").hidden = true;
}
for (const id of ["layout-locked", "freestanding-storage"])
  $(id).onchange = async () => {
    const session = current;
    if (!session || workspaceLocked) return;
    controller?.abort();
    clearPending();
    try {
      await inWorkspace(async () => {
        session.project.designPreferences = await api(
          `/api/projects/${session.project.id}/preferences`,
          {
            lifecycle: session.project.lifecycle ?? 0,
            layoutLocked: $("layout-locked").checked,
            allowFreestandingStorage: $("freestanding-storage").checked,
          },
        );
        showLayoutFeedback((await rpc("checks", undefined, session)).issues);
      }, "正在保存设计范围…");
    } catch (error) {
      $("layout-locked").checked =
        session.project.designPreferences?.layoutLocked !== false;
      $("freestanding-storage").checked =
        !!session.project.designPreferences?.allowFreestandingStorage;
      toast(error.message);
    }
  };
let deletionTarget = null;
function askDelete(project) {
  deletionTarget = project;
  $("delete-description").textContent =
    `将“${project.name}”及其中 ${project.variantCount ?? project.variants.length} 套方案移入回收站？`;
  $("delete-error").textContent = "";
  $("delete-dialog").showModal();
  $("cancel-delete").focus();
}
$("delete-project").onclick = () => current && askDelete(current.project);
$("cancel-delete").onclick = () => $("delete-dialog").close();
$("confirm-delete").onclick = async () => {
  const target = deletionTarget;
  if (!target || workspaceLocked) return;
  $("confirm-delete").disabled = true;
  $("cancel-delete").disabled = true;
  try {
    await inWorkspace(async (session) => {
      if (session?.project.id === target.id) {
        controller?.abort();
        clearPending();
        await saveNow(undefined, session);
      }
      await api(`/api/projects/${target.id}/trash`, {
        lifecycle: target.lifecycle ?? 0,
      });
      if (current?.project.id === target.id) leaveEditor();
      await renderProjects();
    }, "正在移入回收站…");
    $("delete-dialog").close();
    toast("项目已移入回收站，可以恢复。");
  } catch (error) {
    $("delete-error").textContent = error.message;
  } finally {
    $("confirm-delete").disabled = false;
    $("cancel-delete").disabled = false;
  }
};
$("delete-dialog").addEventListener("cancel", (event) => {
  if ($("confirm-delete").disabled) event.preventDefault();
});
const purgeDialog = $("purge-dialog"),
  confirmPurge = $("confirm-purge"),
  cancelPurge = $("cancel-purge");
let trashRefresh = 0;
function askPurge(projects, clear = false) {
  $("purge-title").textContent = clear ? "清空回收站" : "永久删除项目";
  $("purge-description").textContent = clear
    ? `永久删除回收站里的 ${projects.length} 个项目？`
    : `永久删除“${projects[0].name}”？`;
  confirmPurge.textContent = clear ? "清空回收站" : "永久删除";
  confirmPurge.onclick = () => purgeProjects(projects);
  purgeDialog.showModal();
}
purgeDialog.addEventListener("cancel", (event) => {
  if (confirmPurge.disabled) event.preventDefault();
});

async function purgeProjects(projects) {
  confirmPurge.disabled = true;
  cancelPurge.disabled = true;
  purgeDialog.setAttribute("closedby", "none");
  confirmPurge.textContent = "正在永久删除…";

  let message;
  let failed = false;
  try {
    const { deletedCount, failedCount, cleanupDeferred, cleanupQueueError } =
      await api("/api/trash/purge", {
        projects: projects.map(({ id, lifecycle }) => ({ id, lifecycle })),
      });
    message = deletedCount ? `已永久删除 ${deletedCount} 个项目。` : "";
    if (failedCount) {
      failed = true;
      message += `${failedCount} 个项目未能删除，请重试。`;
    }
    if (cleanupDeferred)
      message += `${cleanupDeferred} 个附件将在下次启动时重新检查。`;
    if (cleanupQueueError)
      message += "无法更新附件清理记录，请检查工作区的写入权限。";
  } catch (error) {
    failed = true;
    message = error.message;
  }
  try {
    await renderTrash();
  } catch {
    failed = true;
    message += " 无法刷新回收站，请重新打开回收站。";
  } finally {
    confirmPurge.disabled = false;
    cancelPurge.disabled = false;
    purgeDialog.removeAttribute("closedby");
    purgeDialog.close();
  }
  const feedback = $("trash-feedback");
  feedback.classList.toggle("error", failed);
  feedback.textContent = message;
  if (!document.activeElement?.closest("#trash-dialog"))
    $("close-trash").focus();
}

async function renderTrash() {
  const refresh = ++trashRefresh;
  let catalog;
  try {
    catalog = await api("/api/trash?diagnostics=1");
  } catch (error) {
    if (refresh === trashRefresh) throw error;
    return false;
  }
  if (refresh !== trashRefresh) return false;
  const { projects, unreadable } = catalog;
  showUnreadable($("trash-diagnostics"), unreadable);
  const clear = $("empty-trash");
  clear.disabled = !projects.length;
  clear.onclick = () => askPurge(projects, true);
  $("trash-list").replaceChildren();
  if (!projects.length)
    $("trash-list").append(
      make(
        "p",
        "empty-projects",
        unreadable.length ? "没有可确认在回收站的项目。" : "回收站是空的。",
      ),
    );
  for (const p of projects) {
    const row = make("div", "trash-row"),
      info = make("div", "trash-row-info"),
      actions = make("div", "trash-row-actions"),
      purge = make("button", "secondary trash-danger trash-purge", "永久删除");
    row.dataset.projectId = p.id;
    const summary = p.damaged ? "项目文件损坏" : `${p.variantCount} 套方案`;
    info.append(
      make("strong", "", p.name),
      make(
        "p",
        "hint",
        `${summary} · ${new Date(p.deletedAt).toLocaleDateString("zh-CN")}`,
      ),
    );
    purge.setAttribute("aria-label", `永久删除 ${p.name}`);
    purge.onclick = () => askPurge([p]);
    if (!p.damaged) {
      const restore = make("button", "secondary trash-restore", "恢复项目");
      restore.setAttribute("aria-label", `恢复项目 ${p.name}`);
      restore.onclick = async () => {
        restore.disabled = true;
        try {
          await api(`/api/projects/${p.id}/restore`, {
            lifecycle: p.lifecycle,
          });
          await renderTrash();
          await renderProjects();
          toast(`已恢复“${p.name}”`);
        } catch (error) {
          restore.disabled = false;
          toast(error.message);
        }
      };
      actions.append(restore);
    }
    actions.append(purge);
    row.append(info, actions);
    $("trash-list").append(row);
  }
  return true;
}
$("open-trash").onclick = async () => {
  try {
    $("trash-feedback").textContent = "";
    if (await renderTrash()) $("trash-dialog").showModal();
  } catch (error) {
    toast(error.message);
  }
};
function drawPreview(canvas, plan) {
  const ctx = canvas.getContext("2d");
  canvas.width = 660;
  canvas.height = 332;
  ctx.fillStyle = "#eeeadf";
  ctx.fillRect(0, 0, 660, 332);
  if (!plan.nodes.length) return;
  const xs = plan.nodes.map((n) => n.x),
    ys = plan.nodes.map((n) => n.y),
    minX = Math.min(...xs),
    minY = Math.min(...ys),
    width = Math.max(...xs) - minX,
    height = Math.max(...ys) - minY,
    scale = Math.min(530 / Math.max(1, width), 240 / Math.max(1, height)),
    ox = (660 - width * scale) / 2 - minX * scale,
    oy = (332 - height * scale) / 2 - minY * scale;
  const nodes = new Map(plan.nodes.map((n) => [n.id, n]));
  ctx.lineCap = "butt";
  for (const f of plan.furniture) {
    ctx.save();
    ctx.translate(ox + f.x * scale, oy + f.y * scale);
    ctx.rotate((f.rot * Math.PI) / 180);
    ctx.fillStyle = f.color || "#c1ccda";
    ctx.globalAlpha = 0.8;
    ctx.fillRect(
      (-f.w * scale) / 2,
      (-f.d * scale) / 2,
      f.w * scale,
      f.d * scale,
    );
    ctx.restore();
  }
  for (const wall of plan.walls) {
    if (["removed", "demolish"].includes(wall.status)) continue;
    const a = nodes.get(wall.a),
      b = nodes.get(wall.b);
    if (!a || !b) continue;
    ctx.strokeStyle = wall.bearing ? "#68715e" : "#a4aa96";
    ctx.lineWidth = Math.max(2, wall.t * scale);
    ctx.beginPath();
    ctx.moveTo(ox + a.x * scale, oy + a.y * scale);
    ctx.lineTo(ox + b.x * scale, oy + b.y * scale);
    ctx.stroke();
  }
}
function showUnreadable(element, records) {
  element.hidden = !records.length;
  element.replaceChildren();
  if (!records.length) return;
  element.append(make("summary", "", records.length + " 个项目文件无法读取"));
  element.append(
    make(
      "p",
      "",
      "原文件保存在工作区的 projects 文件夹。请先复制文件留存，再尝试从备份恢复。",
    ),
  );
  const list = make("ul");
  for (const { file, reason } of records)
    list.append(make("li", "", file + " · " + reason));
  element.append(list);
}
async function renderProjects() {
  const { projects, unreadable } = await api("/api/projects?diagnostics=1");
  showUnreadable($("project-diagnostics"), unreadable);
  $("project-count").textContent = projects.length + " 个本地项目";
  $("project-list").replaceChildren();
  if (!projects.length)
    $("project-list").append(
      make(
        "p",
        "empty-projects",
        "还没有项目。可以导入户型或方案，也可以从回收站恢复。",
      ),
    );
  for (const p of projects) {
    const card = make("button", "project-card"),
      preview = make("div", "project-preview"),
      canvas = make("canvas"),
      body = make("div", "project-card-body");
    preview.append(canvas);
    const line = make("p");
    line.append(
      make(
        "span",
        "",
        p.hasImage && !p.preview.walls.length
          ? "原图草稿 · 可继续描墙"
          : p.variantCount + " 套设计方案",
      ),
      make("span", "", new Date(p.updatedAt).toLocaleDateString("zh-CN")),
    );
    body.append(make("h3", "", p.name), line);
    card.append(preview, make("span", "arrow", "↗"), body);
    card.onclick = () => loadProject(p.id).catch((e) => toast(e.message));
    const entry = make("div", "project-entry"),
      remove = make("button", "quiet project-delete", "删除项目");
    entry.dataset.projectId = p.id;
    remove.setAttribute("aria-label", `删除项目 ${p.name}`);
    remove.onclick = () => askDelete(p);
    entry.append(card, remove);
    $("project-list").append(entry);
    drawPreview(canvas, p.preview);
  }
}
async function readStream(path, body, signal, onEvent) {
  const response = await fetch(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal,
  });
  if (!response.ok) {
    const error = await response.json();
    throw new Error(error.error || "请求失败");
  }
  let buffer = "",
    result;
  const decoder = new TextDecoder();
  for await (const chunk of response.body) {
    buffer += decoder.decode(chunk, { stream: true });
    let end;
    while ((end = buffer.indexOf("\n\n")) >= 0) {
      const record = buffer.slice(0, end);
      buffer = buffer.slice(end + 2);
      const data = record
        .split("\n")
        .filter((l) => l.startsWith("data:"))
        .map((l) => l.slice(5).trim())
        .join("\n");
      if (!data) continue;
      const event = JSON.parse(data);
      if (event.type === "error") throw new Error(event.message);
      if (event.type === "result") result = event;
      onEvent?.(event);
    }
  }
  if (!result) throw new Error("连接已结束，但没有收到完整结果");
  return result;
}
function setChatBusy(busy) {
  $("send-chat").hidden = busy;
  $("stop-chat").hidden = !busy;
  $("chat-progress").hidden = !busy;
  $("chat-input").disabled = busy;
}
async function recordAction(session, text) {
  if (current === session) appendMessage("assistant", text, "action");
  session.variant.messages.push({
    role: "assistant",
    content: text,
    kind: "action",
  });
  try {
    await api(session.endpoint("note"), { content: text });
  } catch {}
}
async function applyProposal(session, proposal, expected, baseRevision) {
  requireSession(session);
  if (session.revision !== baseRevision)
    throw new Error("方案已更新，请重新提出这条需求");
  await api(session.endpoint("review"), {
    plan: proposal.plan,
    revision: baseRevision,
    lifecycle: session.project.lifecycle ?? 0,
  });
  requireSession(session);
  const state = await rpc(
    "apply",
    {
      plan: proposal.plan,
      expected,
      preferences: session.project.designPreferences,
    },
    session,
  );
  await saveNow("AI：" + proposal.summary.join("；"), session);
  showLayoutFeedback(state.issues);
  await recordAction(
    session,
    "已应用：" + proposal.summary.join("；") + "。可以用撤销回退。",
  );
  clearPending();
  const errors = state.issues.filter((i) => i.level === "error");
  if (errors.length)
    appendMessage(
      "assistant",
      "设计器检查提示：\n" +
        errors
          .slice(0, 5)
          .map((i) => "· " + i.msg)
          .join("\n") +
        "\n可继续告诉我需要怎样调整。",
    );
}
function showProposal(session, proposal, expected, baseRevision) {
  pending = { session, proposal, expected, baseRevision };
  const box = $("pending-proposal");
  box.replaceChildren(
    make("strong", "", "墙体与门窗调整"),
    make("p", "", proposal.warnings.join(" ")),
  );
  const ul = make("ul");
  for (const text of proposal.summary) ul.append(make("li", "", text));
  const apply = make("button", "primary", "应用到方案"),
    reject = make("button", "secondary", "暂不修改");
  apply.onclick = async () => {
    apply.disabled = true;
    try {
      await inWorkspace(
        () => applyProposal(session, proposal, expected, baseRevision),
        "正在应用并保存修改…",
      );
    } catch (error) {
      toast(error.message);
      apply.disabled = false;
    }
  };
  reject.onclick = () => {
    clearPending();
    recordAction(session, "这组墙体或门窗调整未应用。");
  };
  box.append(ul, apply, reject);
  box.hidden = false;
  reject.scrollIntoView({ block: "nearest" });
}
$("chat-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  if (controller || workspaceLocked || !current?.ready) return;
  const draft = $("chat-input").value;
  const message = draft.trim();
  if (!message) return;
  if (message.length > 6000) {
    toast("单次需求请控制在 6000 字以内");
    return;
  }
  if (settings?.provider === "api" && !settings.model) {
    openSettings();
    toast("先配置聊天模型，就可以在这里直接调整方案。");
    return;
  }
  if (pending) {
    toast("请先应用或取消上一组墙体修改");
    return;
  }
  const session = current;
  let pendingMessage, assistant;
  const abort = new AbortController();
  controller = abort;
  setChatBusy(true);
  try {
    await saveNow(undefined, session);
    abort.signal.throwIfAborted();
    requireSession(session);
    const state = await rpc("state", undefined, session);
    abort.signal.throwIfAborted();
    if (state.gesture) throw new Error("请先结束当前拖动");
    const expected = JSON.stringify(state.plan),
      baseRevision = session.revision;
    $("messages").querySelector(".chat-welcome")?.remove();
    pendingMessage = appendMessage("user", message);
    $("chat-input").value = "";
    fitComposer();
    $("chat-progress").textContent = "正在准备当前方案…";
    let streamed = "";
    const checks = await rpc("checks", undefined, session);
    abort.signal.throwIfAborted();
    const result = await readStream(
      session.endpoint("chat"),
      {
        message,
        revision: baseRevision,
        lifecycle: session.project.lifecycle ?? 0,
        selection: state.selection,
        checks: checks.issues,
      },
      abort.signal,
      (event) => {
        if (current !== session) return;
        if (event.type === "status")
          $("chat-progress").textContent = event.text;
        if (event.type === "delta") {
          streamed += event.text;
          if (!assistant) assistant = appendMessage("assistant", "");
          assistant.querySelector(".message-content").textContent = streamed;
          assistant.scrollIntoView({ block: "end" });
        }
      },
    );
    abort.signal.throwIfAborted();
    if (current !== session) return;
    if (assistant)
      assistant.querySelector(".message-content").textContent = result.reply;
    else appendMessage("assistant", result.reply);
    session.variant.messages.push(
      { role: "user", content: message },
      { role: "assistant", content: result.reply },
    );
    pendingMessage = null;
    if (result.proposal) {
      if (result.proposal.structural)
        showProposal(session, result.proposal, expected, baseRevision);
      else
        await inWorkspace(
          () => applyProposal(session, result.proposal, expected, baseRevision),
          "正在应用并保存修改…",
        );
    }
  } catch (error) {
    if (current === session) {
      if (pendingMessage) {
        pendingMessage.remove();
        assistant?.remove();
        if (!$("messages").childElementCount) renderMessages();
        $("chat-input").value = draft;
        fitComposer();
      }
      if (error.name === "AbortError")
        appendMessage(
          "assistant",
          "已停止，尚未应用的修改不会写入方案。",
          "action",
        );
      else appendMessage("assistant", error.message, "error");
    }
  } finally {
    if (controller === abort) {
      controller = null;
      setChatBusy(false);
      if (current === session && !workspaceLocked) $("chat-input").focus();
    }
  }
});
$("chat-input").addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    $("chat-form").requestSubmit();
  }
});
$("stop-chat").onclick = () => controller?.abort();
$("undo-ai").onclick = async () => {
  try {
    await inWorkspace(async (session) => {
      requireSession(session);
      await saveNow(undefined, session);
      const r = await rpc("undo", undefined, session);
      if (r.changed) {
        await saveNow("撤销", session);
        await recordAction(session, "已撤销上一步修改。");
        clearPending();
        showLayoutFeedback((await rpc("checks", undefined, session)).issues);
      } else toast("已经是当前会话的最早版本");
    });
  } catch (e) {
    toast(e.message);
  }
};
async function showPlanChecks() {
  try {
    const session = current,
      { issues } = await rpc("checks", undefined, session);
    requireSession(session);
    showLayoutFeedback(issues);
    if (!issues.length) {
      appendMessage(
        "assistant",
        "当前设计器检查没有发现问题。尺寸和施工条件仍以现场核实为准。",
      );
      return;
    }
    const message = appendMessage(
      "assistant",
      `当前检查共 ${issues.length} 项`,
    );
    for (const [level, label] of [
      ["error", "需要处理"],
      ["warn", "建议核对"],
      ["other", "其他提示"],
    ]) {
      const group = issues.filter((i) =>
        level === "other"
          ? !["error", "warn"].includes(i.level)
          : i.level === level,
      );
      if (!group.length) continue;
      const section = make("details", "check-group");
      section.open = level === "error" || !message.querySelector("details");
      section.append(make("summary", "", label + " · " + group.length));
      const list = make("ul");
      for (const issue of group) {
        const row = make("li", "", issue.msg);
        const target = issue.targets?.[0];
        if (target) {
          const locate = make("button", "quiet", "在图中定位");
          locate.onclick = async () => {
            try {
              requireSession(session);
              await rpc("view", "2d", session);
              await rpc("select", target, session);
            } catch (error) {
              toast(error.message);
            }
          };
          row.append(locate);
        }
        list.append(row);
      }
      section.append(list);
      message.append(section);
    }
  } catch (e) {
    toast(e.message);
  }
}
$("check-plan").onclick = showPlanChecks;
$("locate-layout-issues").onclick = showPlanChecks;
$("show-underlay").onclick = async () => {
  try {
    await rpc("view", "2d");
    const r = await rpc("underlay");
    toast(
      r.visible ? "已显示原始户型图，可在原编辑器中调整比例" : "已隐藏原图",
    );
  } catch (e) {
    toast(e.message);
  }
};
$("export-plan").onclick = async () => {
  try {
    const { name, text } = await inWorkspace(async (session) => {
      requireSession(session);
      await saveNow(undefined, session);
      const file = await api(session.endpoint("export"));
      return {
        name: (file.plan ?? file).name,
        text: file.models
          ? JSON.stringify(file)
          : JSON.stringify(file, null, 2),
      };
    });
    if (window.desktop) {
      if (await desktop.exportPlan({ name, text })) toast("方案已导出");
    } else {
      const a = make("a");
      a.href = URL.createObjectURL(
        new Blob([text], { type: "application/json" }),
      );
      a.download = name + ".json";
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 5000);
    }
  } catch (e) {
    toast(e.message);
  }
};
$("home-button").onclick = () => goHome().catch((e) => toast(e.message));
window.desktop?.onHome(() => goHome().catch((e) => toast(e.message)));
$("save-status").onclick = () =>
  saveNow()
    .then(() => toast("已保存"))
    .catch((e) => toast(e.message));
$("variant-select").onchange = () => {
  const id = $("variant-select").value;
  loadProject(current.project.id, id).catch((e) => {
    if (current) $("variant-select").value = current.variant.id;
    toast(e.message);
  });
};
$("copy-variant").onclick = async () => {
  try {
    await inWorkspace(async (session) => {
      requireSession(session);
      controller?.abort();
      await saveNow(undefined, session);
      const next = await api(session.endpoint("copy"), {});
      await openProject(session.project.id, next.id);
    });
  } catch (e) {
    toast(e.message);
  }
};
function setChatVisible(visible) {
  $("chat-panel").hidden = !visible;
  $("toggle-chat").setAttribute("aria-expanded", String(visible));
}
$("toggle-chat").onclick = () => {
  if (current) current.restoreChat = false;
  setChatVisible($("chat-panel").hidden);
};
$("close-chat").onclick = () => {
  setChatVisible(false);
  $("toggle-chat").focus();
};
const agentHints = {
  codex: "安装官方 Codex CLI，先在终端运行 codex login。",
  claude: "安装官方 Claude Code CLI，先在终端运行 claude auth login。",
  gemini:
    "在终端用符合条件的组织 Code Assist 账号登录 Gemini CLI。个人 Google 登录已迁往 Antigravity。",
};
const agentChecks = new Map();
const checkKey = (kind, path) => kind + ":" + (path || "").trim();
let agentDrafts = {},
  displayedAgent,
  detection = 0,
  settingsSaving = false;
function updateModelIndicator() {
  const isApi = settings?.provider === "api";
  const status =
    !isApi &&
    agentChecks.get(
      checkKey(settings?.agent, settings?.agents?.[settings?.agent]?.path),
    );
  const apiError =
    settings?.settingsError ||
    settings?.apiAddressError ||
    settings?.credentialError;
  const ready = isApi
    ? !!settings.model && !apiError
    : status?.loggedIn === true;
  $("model-dot").classList.toggle("ready", ready);
  $("model-dot").classList.toggle(
    "detected",
    !!status?.available && status.loggedIn === null,
  );
  const description = isApi
    ? apiError || (ready ? "已配置 API 模型" : "尚未配置 API 模型")
    : status?.message || "等待检测本机 CLI";
  $("settings-button").title = description;
  $("settings-button").setAttribute("aria-label", "模型设置，" + description);
}
async function loadSettings() {
  settings = await api("/api/settings");
  updateModelIndicator();
}
function settingsResult(message = "", error = false) {
  $("settings-result").textContent = message;
  $("settings-result").classList.toggle("error", error);
}
function providerFields() {
  const isApi = $("model-provider").value === "api";
  $("api-settings").disabled = $("api-settings").hidden = !isApi;
  $("agent-settings").disabled = $("agent-settings").hidden = isApi;
  $("base-url").required = $("chat-model").required = isApi;
  $("test-model").hidden = !isApi;
  const warning =
    settings?.settingsError ||
    (isApi && (settings?.apiAddressError || settings?.credentialError)) ||
    "";
  settingsResult(warning, !!warning);
}
function cliFields() {
  return {
    path: $("agent-path").value,
    model: $("agent-model").value,
    effort: $("agent-effort").value,
  };
}
function showAgent(kind) {
  displayedAgent = kind;
  const profile = agentDrafts[kind] || {};
  $("agent-path").value = profile.path || "";
  $("agent-model").value = profile.model || "";
  $("agent-effort").value = profile.effort || "medium";
  $("agent-effort-field").hidden = $("agent-effort").disabled =
    kind !== "codex";
  $("agent-install-hint").textContent = agentHints[kind];
  showAgentStatus();
}
function showAgentStatus() {
  detection++;
  const status = agentChecks.get(
    checkKey(displayedAgent, $("agent-path").value),
  );
  $("agent-status").textContent = status
    ? [status.version, status.message].filter(Boolean).join(" · ")
    : "等待检测本机 CLI";
  $("agent-detect").disabled = false;
}
function openSettings() {
  $("model-provider").value = settings?.provider || "agent";
  $("agent-kind").value = settings?.agent || "codex";
  agentDrafts = { ...settings?.agents };
  showAgent($("agent-kind").value);
  $("base-url").value = settings?.baseUrl || "https://api.openai.com/v1";
  $("chat-model").value = settings?.model || "";
  $("vision-model").value = settings?.visionModel || "";
  $("max-tokens").value = settings?.maxTokens || 6000;
  $("api-key").value = "";
  $("api-key").placeholder = settings?.hasKey
    ? "已有加密密钥；留空保留，输入可替换"
    : "输入 API 密钥；无密钥服务可留空";
  providerFields();
  $("settings-dialog").showModal();
}
$("settings-button").onclick = openSettings;
$("model-provider").onchange = providerFields;
$("agent-path").addEventListener("input", showAgentStatus);
$("agent-kind").onchange = () => {
  agentDrafts[displayedAgent] = cliFields();
  showAgent($("agent-kind").value);
};
$("agent-detect").onclick = async () => {
  const sequence = ++detection,
    kind = displayedAgent,
    config = cliFields();
  $("agent-detect").disabled = true;
  $("agent-status").textContent = "正在检测本机 CLI…";
  try {
    const status = await api("/api/agent/status", { agent: kind, config });
    if (sequence !== detection) return;
    agentChecks.set(checkKey(kind, config.path), status);
  } catch (error) {
    if (sequence !== detection) return;
    agentChecks.set(checkKey(kind, config.path), { message: error.message });
  } finally {
    if (sequence === detection) {
      showAgentStatus();
      updateModelIndicator();
    }
  }
};
$("settings-dialog").addEventListener("close", () => {
  detection++;
});
$("base-url").addEventListener("input", () => {
  if ($("base-url").value.replace(/\/$/, "") !== settings?.baseUrl) {
    $("api-key").value = "";
    $("api-key").placeholder = "服务地址已改变，请重新填写该服务的密钥";
  }
});
function settingsBody() {
  if ($("model-provider").value === "agent")
    return {
      provider: "agent",
      agent: displayedAgent,
      agentConfig: cliFields(),
    };
  return {
    provider: "api",
    baseUrl: $("base-url").value,
    apiKey: $("api-key").value,
    model: $("chat-model").value,
    visionModel: $("vision-model").value,
    maxTokens: Number($("max-tokens").value),
  };
}
async function saveSettings(test = false) {
  if (settingsSaving) return;
  settingsSaving = true;
  const payload = settingsBody();
  $("save-settings").disabled = $("test-model").disabled = true;
  settingsResult(test ? "正在连接模型…" : "");
  try {
    if (test) {
      await api("/api/settings/test", { save: payload });
      settingsResult("连接成功。聊天模型已响应。");
    } else {
      settings = await api("/api/settings", payload);
      $("settings-dialog").close();
      toast("模型设置已保存");
    }
  } catch (error) {
    settingsResult(error.message, true);
  } finally {
    if (test) await loadSettings().catch(() => {});
    else updateModelIndicator();
    $("api-key").value = "";
    $("save-settings").disabled = $("test-model").disabled = false;
    settingsSaving = false;
  }
}
$("settings-form").addEventListener("submit", (event) => {
  event.preventDefault();
  void saveSettings();
});
$("test-model").onclick = () => {
  if ($("settings-form").reportValidity()) void saveSettings(true);
};
for (const button of document.querySelectorAll("[data-close]"))
  button.onclick = () => {
    if (button.dataset.close === "import-dialog" && controller) {
      controller.abort();
    }
    $(button.dataset.close).close();
  };
$("new-project").onclick = () => {
  imageSelection++;
  selectedImage = null;
  $("floorplan-file").value = "";
  $("image-preview").hidden = true;
  $("image-preview").removeAttribute("src");
  $("drop-placeholder").hidden = false;
  $("import-result").textContent = "";
  $("import-dialog").showModal();
};
$("import-dialog").addEventListener("cancel", () => controller?.abort());
async function acceptImage(file) {
  if (!file) return;
  const selection = ++imageSelection;
  selectedImage = null;
  $("image-preview").hidden = true;
  $("drop-placeholder").hidden = false;
  if (!["image/png", "image/jpeg", "image/webp"].includes(file.type))
    throw new Error("请选择 PNG、JPG 或 WebP 图片");
  if (file.size > 30_000_000) throw new Error("图片超过 30 MB，请先缩小");
  const bitmap = await createImageBitmap(file),
    ratio = Math.min(1, 1800 / Math.max(bitmap.width, bitmap.height)),
    canvas = make("canvas");
  canvas.width = Math.max(1, Math.round(bitmap.width * ratio));
  canvas.height = Math.max(1, Math.round(bitmap.height * ratio));
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close();
  const originalDataUrl = await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(new Error("无法读取户型图原文件"));
    reader.readAsDataURL(file);
  });
  if (selection !== imageSelection) return;
  selectedImage = {
    name: file.name.replace(/\.[^.]+$/, "").slice(0, 180),
    dataUrl: canvas.toDataURL("image/jpeg", 0.92),
    width: canvas.width,
    height: canvas.height,
    originalDataUrl,
    originalName: file.name,
  };
  $("image-preview").src = selectedImage.dataUrl;
  $("image-preview").hidden = false;
  $("drop-placeholder").hidden = true;
  $("import-result").textContent = "";
}
$("drop-zone").addEventListener("keydown", (event) => {
  if (event.key === "Enter" || event.key === " ") {
    event.preventDefault();
    $("floorplan-file").click();
  }
});
$("floorplan-file").onchange = () =>
  acceptImage($("floorplan-file").files[0]).catch((e) => toast(e.message));
for (const event of ["dragenter", "dragover"])
  $("drop-zone").addEventListener(event, (e) => {
    e.preventDefault();
    $("drop-zone").classList.add("dragover");
  });
for (const event of ["dragleave", "drop"])
  $("drop-zone").addEventListener(event, (e) => {
    e.preventDefault();
    $("drop-zone").classList.remove("dragover");
    if (event === "drop")
      acceptImage(e.dataTransfer.files[0]).catch((error) =>
        toast(error.message),
      );
  });
async function generateImage(input, retry = false) {
  const dialog = $(retry ? "retry-dialog" : "import-dialog");
  const progress = $(retry ? "retry-progress" : "import-result");
  let projectId = input.copySource ? null : input.projectId;
  const abort = new AbortController();
  controller = abort;
  $("generate-button").disabled = true;
  $("manual-import").disabled = true;
  $("cancel-generate").hidden = true;
  progress.classList.remove("error");
  progress.textContent = retry ? "正在读取已保存的底图…" : "正在保存原图草稿…";
  if (retry) dialog.showModal();
  try {
    const result = await readStream(
      "/api/generate",
      input,
      abort.signal,
      (event) => {
        if (event.type === "source") {
          projectId = event.projectId;
          if (!retry && !input.manualOnly) $("cancel-generate").hidden = false;
        }
        if (event.text) progress.textContent = event.text;
      },
    );
    controller = null;
    if (dialog.open) dialog.close();
    await loadProject(result.projectId);
    if (result.draftStatus === "underlay") {
      toast("已打开原图草稿，可校准尺寸并描墙。");
    } else if (result.draftStatus === "partial") {
      $("assumptions").open = true;
      toast("已打开可编辑草稿。保留情况见「识图与尺寸待确认」。");
    } else if (result.draftStatus === "review") {
      toast("已打开可编辑草稿。可查看并定位需要调整的地方。");
    } else {
      toast("设计方案已生成。先查看 3D，再核对尺寸与原图。");
    }
  } catch (error) {
    if (controller === abort) controller = null;
    if (projectId && dialog.open) {
      dialog.close();
      try {
        await loadProject(projectId);
        toast(
          error.name === "AbortError"
            ? "已停止识别并打开保存的草稿。"
            : error.message,
        );
      } catch (openError) {
        toast(openError.message);
      }
    } else {
      progress.textContent =
        error.name === "AbortError" ? "已停止识别。" : error.message;
      progress.classList.add("error");
      if (!dialog.open && !current) await renderProjects();
    }
  } finally {
    if (controller === abort) controller = null;
    $("generate-button").disabled = false;
    $("manual-import").disabled = false;
    $("cancel-generate").hidden = true;
  }
}
$("import-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  if (controller) return;
  if (!selectedImage) return toast("请先选择户型图");
  const { name, ...image } = selectedImage;
  await generateImage({
    image,
    name,
    manualOnly: e.submitter?.id === "manual-import",
    brief: $("design-brief").value,
    height: Math.round(Number($("ceiling-height").value) * 1000),
    widthMeters: $("known-width").value
      ? Number($("known-width").value)
      : undefined,
    schemeCount: Number($("scheme-count").value),
  });
});
$("retry-source").onclick = async () => {
  if (controller || workspaceLocked) return;
  const session = current,
    copyShown = $("retry-source").textContent.includes("另建");
  try {
    await inWorkspace(() => saveNow(undefined, session));
    requireSession(session);
    const copySource = !!needsRecognitionCopy(session);
    if (copySource && !copyShown) {
      showImageRecovery(session);
      toast("已保存手动编辑。点击「用原图另建识别项目」可保留这份描图。");
      return;
    }
    await generateImage(
      {
        projectId: session.project.id,
        lifecycle: session.project.lifecycle,
        copySource,
      },
      true,
    );
  } catch (error) {
    toast(error.message);
  }
};
$("retry-dialog").addEventListener("cancel", () => controller?.abort());
$("stop-retry").onclick = () => controller?.abort();
$("cancel-generate").onclick = () => controller?.abort();
$("import-plan").onclick = () => $("plan-file").click();
$("plan-file").onchange = async () => {
  try {
    const f = $("plan-file").files[0];
    if (!f) return;
    if (f.size > 96_000_000) throw new Error("方案文件超过 96 MB");
    const plan = JSON.parse(await f.text());
    const p = await api("/api/import", { plan });
    await loadProject(p.id);
  } catch (e) {
    toast(e.message);
  } finally {
    $("plan-file").value = "";
  }
};
window.desktop?.onClose(async () => {
  controller?.abort();
  try {
    if (workspacePromise) await workspacePromise;
    await inWorkspace(async (session) => {
      await saveNow(undefined, session);
      desktop.closeReady();
    });
  } catch (e) {
    if (
      confirm(
        "保存未完成：" + e.message + "\n仍然退出吗？未保存的编辑可能丢失。",
      )
    )
      desktop.closeReady();
  }
});
await loadSettings().catch((e) => toast(e.message));
await renderProjects().catch((e) => toast(e.message));
