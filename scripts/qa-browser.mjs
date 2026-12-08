import { existsSync } from "node:fs";
import { join } from "node:path";
import puppeteer from "puppeteer-core";

export async function launchQaBrowser(width, height) {
  const browser = await puppeteer.launch({
    executablePath:
      process.env.HOUSEDIY_BROWSER ||
      [
        "C:/Program Files/Google/Chrome/Application/chrome.exe",
        "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
      ].find(existsSync),
    headless: true,
    args: [
      "--no-proxy-server",
      "--use-angle=swiftshader",
      "--enable-unsafe-swiftshader",
      "--disable-background-timer-throttling",
      "--disable-renderer-backgrounding",
    ],
    defaultViewport: { width, height },
    protocolTimeout: 90000,
  });
  console.log("Browser UI acceptance using " + (await browser.version()));
  return browser;
}

export async function navigateQaPage(page, url) {
  // Tests below wait for the project or editor they use. The browser's load
  // event can wait for unrelated assets and teardown of the previous scene.
  const options = { waitUntil: "domcontentloaded", timeout: 90000 };
  try {
    return await page.goto(url, options);
  } catch (error) {
    const address = new URL(url);
    if (
      error.message.includes("net::ERR_ABORTED") &&
      address.pathname === "/bootstrap"
    ) {
      console.log(
        "Browser interrupted the workspace bootstrap. Retrying once.",
      );
      try {
        return await page.goto(url, options);
      } catch (retryError) {
        error = retryError;
      }
    }
    throw new Error(error.message.replaceAll(url, address.pathname));
  }
}

export async function waitForEditor(page, expected = {}) {
  const status = await page.waitForFunction(
    ({ projectId, variantId }) => {
      const view = document.querySelector("#editor-view");
      if (view?.hidden) return false;
      const iframe = document.querySelector("#designer");
      const [, route, project, variant] = new URL(
        iframe.src,
        location.href,
      ).pathname.split("/");
      if (
        route !== "editor" ||
        (projectId && project !== projectId) ||
        (variantId && variant !== variantId)
      )
        return false;
      const loading = document.querySelector("#editor-loading");
      if (loading.querySelector("button") && !loading.hidden)
        return { error: loading.innerText };
      return loading.hidden && view.getAttribute("aria-busy") === "false";
    },
    { polling: 200, timeout: 90000 },
    expected,
  );
  const result = await status.jsonValue();
  await status.dispose();
  if (result !== true) throw new Error(result.error);
  const iframe = await page.$("#designer");
  try {
    const frame = await iframe.contentFrame();
    if (!frame) throw new Error("Editor reported ready without a frame");
    return frame;
  } finally {
    await iframe.dispose();
  }
}

async function diagnose(task) {
  let timeout;
  try {
    return await Promise.race([
      task(),
      new Promise((resolve) => {
        timeout = setTimeout(() => resolve(null), 6000);
      }),
    ]);
  } catch {
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

export async function captureQaFailure(page, directory, error, phase) {
  const state = await diagnose(() =>
    page?.evaluate(() => {
      const iframe = document.querySelector("#designer");
      const runtime = iframe?.contentWindow?.__designer;
      return {
        navigation: location.pathname,
        document: document.readyState,
        busy: document.querySelector("#editor-view")?.getAttribute("aria-busy"),
        loading: document.querySelector("#editor-loading:not([hidden])")
          ?.innerText,
        save: document.querySelector("#save-status")?.textContent,
        toast: document.querySelector("#toast:not([hidden])")?.textContent,
        editorView: runtime?.app?.view,
        editor3d: runtime?.S3?.ready,
        transitioning: runtime?.app?.transitioning,
      };
    }),
  );
  await diagnose(() =>
    page?.screenshot({ path: join(directory, "failure.png") }),
  );
  const failure = { phase, error: error.message, state };
  console.error("Browser acceptance failed", JSON.stringify(failure));
  return failure;
}
