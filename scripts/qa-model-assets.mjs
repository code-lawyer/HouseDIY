import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { startServer } from "../src/server.mjs";
import {
  captureQaFailure,
  launchQaBrowser,
  navigateQaPage,
  waitForEditor,
} from "./qa-browser.mjs";

const root = resolve(process.env.HOUSEDIY_MODEL_QA_DIR || ".qa/model-assets");
mkdirSync(root, { recursive: true });
const fixture = resolve("tests/fixtures/blue-tetrahedron.glb");
const dataDir = mkdtempSync(join(root, "model-workspace-"));
let app = await startServer({ dataDir });
let browser, page, failure;
const checks = [],
  errors = [];
let phase = "open the workspace";
try {
  async function openWorkspace() {
    // A restarted workspace must reopen its GLB files without a live browser
    // cache. Retire the renderer and GPU process from the previous workspace.
    await browser?.close();
    browser = await launchQaBrowser(1366, 768);
    const [initialPage] = await browser.pages();
    page = initialPage ?? (await browser.newPage());
    page.on("pageerror", (error) => errors.push(error.message));
    await navigateQaPage(page, app.url);
    await page.waitForSelector(".project-card", { timeout: 60000 });
  }
  const appData = () => app.store.get(app.store.list()[0].id);
  async function repairedFrame(previousSource) {
    await page.waitForFunction(
      (source) =>
        document.querySelector("#designer").src !== source &&
        document.querySelector("#editor-view").getAttribute("aria-busy") ===
          "false" &&
        document.querySelector("#model-feedback").hidden &&
        document.querySelector("#editor-loading").hidden,
      { polling: 200, timeout: 90000 },
      previousSource,
    );
    return waitForEditor(page);
  }
  async function openProject(projectId) {
    await openWorkspace();
    const card = '[data-project-id="' + projectId + '"] .project-card';
    await page.waitForSelector(card);
    await page.click(card);
    return waitForEditor(page, { projectId });
  }
  async function verifyRendered(editor, id) {
    await editor.waitForFunction(
      (id) => {
        const d = window.__designer;
        if (
          !d?.S3.ready ||
          !d.CAT["model:" + id] ||
          !d.app.plan.furniture.some((f) => f.modelId === id)
        )
          return false;
        let blue = false;
        d.S3.sceneRefs().scene.traverse((o) => {
          const c = o.material?.color;
          if (
            o.isMesh &&
            c &&
            Math.abs(c.r - 0.06) < 0.001 &&
            Math.abs(c.b - 0.85) < 0.001
          )
            blue = true;
        });
        return blue;
      },
      { polling: 200, timeout: 60000 },
      id,
    );
  }
  const pass = (name) => {
    checks.push(name);
    console.log("PASS " + name);
  };
  const project = appData();
  const underlay = {
    src: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aUEkAAAAASUVORK5CYII=",
    imgW: 1,
    imgH: 1,
    mmPerPx: 15,
    x: 140,
    y: 210,
    opacity: 0.4,
    visible: false,
    locked: true,
  };
  const first = project.variants[0];
  app.store.commit(
    project.id,
    first.id,
    first.revision,
    first.plan,
    "测试底图",
    underlay,
    0,
  );
  let editor = await openProject(project.id);
  await editor.click('.atelier-nav[data-panel="furn"]');
  await (await editor.waitForSelector("#glbFile")).uploadFile(fixture);
  await editor.waitForFunction(() =>
    Object.keys(window.__designer.CAT).some((key) => key.startsWith("model:")),
  );
  const id = await editor.evaluate(() =>
    Object.keys(window.__designer.CAT)
      .find((key) => key.startsWith("model:"))
      .slice(6),
  );
  // Picking a catalog item calls the same placement action as a library click.
  await editor.type("#libQ", "blue-tetrahedron");
  await editor.waitForSelector(".lib-list .item", { visible: true });
  const saved = page.waitForResponse(
    (r) => r.url().endsWith("/save") && r.request().postData()?.includes(id),
  );
  await editor.click(".lib-list .item");
  assert.equal((await saved).status(), 200);
  await verifyRendered(editor, id);
  pass("import, place, render and save the original blue mesh");
  const unrelatedShape = {
    id: "excluded-shape",
    name: "不属于当前设计的合成造型",
    model: JSON.stringify({ parts: [] }),
    w: 100,
    d: 100,
    h: 100,
    color: "#eeeeee",
  };
  assert.ok(
    await editor.evaluate(
      (shape) => window.houseShapes.save([shape]),
      unrelatedShape,
    ),
  );
  const oldOrigin = app.origin;
  await app.close();
  app = await startServer({ dataDir });
  assert.notEqual(app.origin, oldOrigin);
  editor = await openProject(project.id);
  await verifyRendered(editor, id);
  await page.screenshot({ path: join(root, "model-reopened.png") });
  pass("fresh origin reopens the same mesh and instance");
  assert.deepEqual(await editor.evaluate(() => window.houseShapes.items()), [
    unrelatedShape,
  ]);
  pass(
    "the reusable shape library survives a different workspace server origin",
  );

  const downloads = mkdtempSync(join(root, "export-"));
  await (
    await page.createCDPSession()
  ).send("Page.setDownloadBehavior", {
    behavior: "allow",
    downloadPath: downloads,
  });
  await page.click("#export-plan");
  const planPath = join(downloads, appData().variants[0].plan.name + ".json");
  await page.waitForFunction(
    () =>
      !document.querySelector("#editor-view").getAttribute("aria-busy") ||
      document.querySelector("#editor-view").getAttribute("aria-busy") ===
        "false",
  );
  for (let i = 0; i < 120 && !existsSync(planPath); i++)
    await new Promise((resolve) => setTimeout(resolve, 100));
  const exported = JSON.parse(readFileSync(planPath, "utf8"));
  assert.equal(exported.models.length, 1);
  assert.deepEqual(
    Buffer.from(exported.models[0].b64, "base64"),
    readFileSync(fixture),
  );
  const placed = exported.plan.furniture.find((f) => f.modelId === id);
  pass("exported JSON contains the original GLB bytes");
  phase = "export the standalone share file";
  const activate = async (target, selector) => {
    const button = await target.waitForSelector(selector, { visible: true });
    await button.evaluate((element) => element.click());
    await button.dispose();
  };
  await activate(editor, "[aria-controls=atelier-advanced]");
  await activate(editor, "#exportMenu > button");
  await activate(editor, 'button[data-exp="share"]');
  await editor.waitForSelector(".modal [data-ok]");
  const packageContents = await editor.$eval(".modal", (el) => el.textContent);
  assert.match(packageContents, /描图底图/);
  assert.match(packageContents, /blue-tetrahedron/);
  assert.doesNotMatch(packageContents, /不属于当前设计的合成造型/);
  await activate(editor, ".modal [data-ok]");
  let sharedName;
  for (let i = 0; i < 120 && !sharedName; i++) {
    sharedName = readdirSync(downloads).find((name) => name.endsWith(".html"));
    if (!sharedName) await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.ok(sharedName, "The export menu produced a standalone HTML file");
  const sharedFile = join(downloads, sharedName);
  const exportedHtml = readFileSync(sharedFile, "utf8");
  assert.match(exportedHtml, /Copyright .*ZWD11/i);
  assert.match(exportedHtml, /Permission is hereby granted/);
  assert.ok(!exportedHtml.includes(unrelatedShape.name));
  // Release the sender's WebGL scene before the offline recipient starts its
  // own scene. The recipient still runs in a clean browser context.
  phase = "open the standalone file as an offline recipient";
  await navigateQaPage(page, "about:blank");
  const recipient = await browser.createBrowserContext();
  try {
    const offline = await recipient.newPage();
    await offline.bringToFront();
    const requests = [];
    offline.on("pageerror", (error) => errors.push(error.message));
    await offline.setRequestInterception(true);
    offline.on("request", (request) => {
      if (
        request.resourceType() !== "document" &&
        /^(?:https?|file):/.test(request.url())
      ) {
        requests.push(request.url());
        return request.abort("internetdisconnected");
      }
      return request.continue();
    });
    await navigateQaPage(offline, pathToFileURL(sharedFile).href);
    await offline.waitForFunction(
      (modelId) =>
        window.__designer?.app.plan.furniture.some(
          (item) => item.modelId === modelId,
        ),
      { polling: 100, timeout: 60000 },
      id,
    );
    await activate(offline, "#sbX");
    phase = "render the embedded model in the offline recipient";
    await activate(offline, '#viewSeg [data-view="3d"]');
    await verifyRendered(offline, id);
    const shared = await offline.evaluate(() => ({
      underlay: window.__designer.app.underlay,
      desktopElements: document.querySelectorAll(
        "[data-housediy-desktop],#__preset,script[nonce]",
      ).length,
      mesh: window.__SHARED__.models[0].b64,
      library: window.__SHARED__.fmLib,
      unknownWall: window.__wallStructureLabel({
        bearing: null,
        status: "existing",
      }),
    }));
    assert.deepEqual(shared.underlay, underlay);
    assert.equal(shared.mesh, exported.models[0].b64);
    assert.equal(shared.desktopElements, 0);
    assert.equal(shared.library, undefined);
    assert.equal(shared.unknownWall, "承重待核实");
    assert.deepEqual(requests, []);
  } finally {
    await recipient.close();
    await page.bringToFront();
  }
  pass(
    "standalone shared HTML renders the placed GLB and calibrated underlay offline without desktop resources",
  );
  phase = "import the model into a new workspace";
  await app.close();
  app = await startServer({
    dataDir: mkdtempSync(join(root, "clean-workspace-")),
  });
  await openWorkspace();
  await (await page.waitForSelector("#plan-file")).uploadFile(planPath);
  editor = await waitForEditor(page);
  await verifyRendered(editor, id);
  assert.deepEqual(
    appData().variants[0].plan.furniture.find((f) => f.modelId === id),
    placed,
  );
  pass("import into a clean workspace preserves geometry and placement");

  phase = "repair a missing model";
  await app.close();
  app = await startServer({
    dataDir: mkdtempSync(join(root, "legacy-workspace-")),
  });
  const legacy = app.store.create({
    name: "旧模型测试",
    variants: [{ name: "旧方案", plan: exported.plan }],
  });
  editor = await openProject(legacy.id);
  await page.waitForSelector("#model-feedback button", { visible: true });
  const legacySource = await page.$eval("#designer", (el) => el.src);
  const restored = page.waitForResponse(
    (r) =>
      r.url().endsWith("/api/models/" + id) && r.request().method() === "PUT",
  );
  await (await page.$("#model-feedback input")).uploadFile(fixture);
  assert.equal((await restored).status(), 200);
  editor = await repairedFrame(legacySource);
  await verifyRendered(editor, id);
  assert.deepEqual(
    appData().variants[0].plan.furniture.find((f) => f.modelId === id),
    placed,
  );
  pass("repair a legacy missing file in place with the original ID");

  phase = "repair a damaged model";
  const modelsDir = join(app.store.directory, "models");
  const damagedFile = join(modelsDir, "model-" + id + ".json"),
    fragment = '{"id":';
  writeFileSync(damagedFile, fragment);
  editor = await openProject(legacy.id);
  await page.waitForSelector("#model-feedback button", { visible: true });
  assert.match(
    await page.$eval("#model-feedback", (el) => el.textContent),
    /已损坏/,
  );
  const other = Buffer.from(readFileSync(fixture)),
    colorAt = other.indexOf("0.85");
  assert.notEqual(colorAt, -1);
  other.write("0.35", colorAt, "ascii");
  const otherPath = join(downloads, "other-tetrahedron.glb");
  writeFileSync(otherPath, other);
  async function submitRepair(file) {
    const input = await page.$("#model-feedback input");
    try {
      const [response] = await Promise.all([
        page.waitForResponse(
          (r) =>
            r.url().endsWith("/api/models/" + id) &&
            r.request().method() === "PUT" &&
            JSON.parse(r.request().postData()).repair === true,
          { timeout: 90000 },
        ),
        input.uploadFile(file),
      ]);
      return response.status();
    } finally {
      await input.dispose();
    }
  }
  phase = "reject a different GLB during damaged model repair";
  assert.equal(await submitRepair(otherPath), 409);
  await page.waitForFunction(
    () =>
      document.querySelector("#toast").textContent.includes("原始校验值") &&
      document.querySelector("#editor-view").getAttribute("aria-busy") ===
        "false",
    { polling: 100 },
  );
  assert.equal(readFileSync(damagedFile, "utf8"), fragment);
  const damagedSource = await page.$eval("#designer", (el) => el.src);
  phase = "persist the original GLB during damaged model repair";
  assert.equal(await submitRepair(fixture), 200);
  phase = "reopen the repaired model without losing its instance";
  editor = await repairedFrame(damagedSource);
  await verifyRendered(editor, id);
  const backups = readdirSync(modelsDir).filter((name) =>
    name.endsWith(".bak"),
  );
  assert.equal(backups.length, 1);
  assert.equal(readFileSync(join(modelsDir, backups[0]), "utf8"), fragment);
  assert.deepEqual(
    appData().variants[0].plan.furniture.find((f) => f.modelId === id),
    placed,
  );
  await page.screenshot({ path: join(root, "model-repaired.png") });
  pass(
    "the damaged model rejects another GLB, backs up the fragment and recovers the original mesh",
  );
  assert.deepEqual(errors, []);
} catch (error) {
  failure = await captureQaFailure(page, root, error, phase);
  throw error;
} finally {
  writeFileSync(
    join(root, "results.json"),
    JSON.stringify({ checks, errors, failure }, null, 2),
  );
  await browser?.close();
  await app.close();
}
