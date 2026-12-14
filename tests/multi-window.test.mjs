// Two real Tauri processes share test records but have independent WebView profiles.
import { chromium } from "playwright-core";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, writeFile, readFile } from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { once } from "node:events";
import assert from "node:assert/strict";

const exe = process.env.MDMD_TEST_EXE;
assert(exe, "Set MDMD_TEST_EXE to an isolated Windows build");
await mkdir("test-results", { recursive: true });
const root = await mkdtemp(path.resolve("test-results", "windows-"));
const data = path.join(root, "data");
const windows = [];
async function open(name, anchor = false) {
  const file = path.join(root, name);
  await writeFile(
    file,
    "# Start\n\n[Go](" +
      name +
      "#finish)\n\n" +
      "line\n\n".repeat(80) +
      "## Finish\n",
  );
  const server = net.createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = server.address().port;
  await new Promise((r) => server.close(r));
  const endpoint = "http://127.0.0.1:" + port;
  const app = spawn(exe, [file, ...(anchor ? ["--mdmd-anchor=finish"] : [])], {
    windowsHide: true,
    stdio: "ignore",
    env: {
      ...process.env,
      MDMD_DATA_DIR: data,
      MDMD_INTEGRATION_TEST_ID: randomUUID(),
      WEBVIEW2_USER_DATA_FOLDER: path.join(root, randomUUID()),
      WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: "--remote-debugging-port=" + port,
    },
  });
  const win = { app };
  windows.push(win);
  const end = Date.now() + 20000;
  while (
    !(await fetch(endpoint + "/json/version").then(
      (r) => r.ok,
      () => false,
    ))
  ) {
    assert(Date.now() < end && app.exitCode === null, "CDP timeout");
    await sleep(40);
  }
  win.browser = await chromium.connectOverCDP(endpoint);
  const context = win.browser.contexts()[0];
  const page = context.pages()[0] || (await context.waitForEvent("page"));
  await page.locator("#preview h2").waitFor();
  await page.locator("#open:not(:disabled)").waitFor();
  win.command = (cmd, opts = {}) =>
    page.evaluate(
      async ({ cmd, opts }) => {
        const invoke = window.__TAURI_INTERNALS__.invoke;
        const { id, revision } = await invoke("document_state");
        return invoke(cmd, { id, revision, ...opts });
      },
      { cmd, opts },
    );
  if (!anchor) await page.locator("#preview a").click();
  await page.waitForFunction(
    () => document.querySelector("#preview-scroll").scrollTop > 100,
    null,
    { timeout: 7000 },
  );
  await page.evaluate(
    () =>
      new Promise((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      ),
  );
  assert(
    await page
      .locator("#preview h2")
      .evaluate(
        (node) =>
          node.getBoundingClientRect().bottom <=
          document.querySelector("#preview-scroll").getBoundingClientRect()
            .bottom +
            1,
      ),
    "navigation survives the initial layout",
  );
  return win.command;
}
const entries = async (kind) =>
  JSON.parse(await readFile(path.join(data, kind + ".json"), "utf8"))
    .entries.map((e) => path.basename(e.path))
    .sort();
try {
  const a = await open("甲.md");
  const b = await open("乙.md", true);
  for (const invoke of [a, b])
    await invoke("favorite_action", {
      kind: "file",
      action: "file",
      entry: null,
    });
  assert.deepEqual(await entries("favorites"), ["乙.md", "甲.md"].sort());
  assert.deepEqual(await entries("history"), ["乙.md", "甲.md"].sort());
  await a("clear_collection", { collection: "favorites" });
  await b("favorite_action", { kind: "file", action: "file", entry: null });
  assert.deepEqual(await entries("favorites"), ["乙.md"]);
  await a("clear_collection", { collection: "history" });
  await open("丙.md");
  assert.deepEqual(await entries("history"), ["丙.md"]);
  for (const { app, command } of windows) {
    const exited = once(app, "exit", { signal: AbortSignal.timeout(10000) });
    await command("document_action", { name: "close", discard: false }).catch(
      (e) => {
        if (!String(e).includes("closed")) throw e;
      },
    );
    await exited;
    assert.equal(app.exitCode, 0);
  }
  console.log(
    "PASS: self/child anchors, shared history, interleaved favorites, clear/re-add, clean exits.",
  );
} finally {
  for (const { app, browser } of windows) {
    if (browser) await browser.close();
    if (app.exitCode === null) app.kill();
  }
}
