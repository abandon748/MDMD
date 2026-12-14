// Windows only. Use a dedicated app copy, a fresh WebView profile and a loopback CDP port.
import { chromium } from "playwright-core";
import { spawn, execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { once } from "node:events";
import assert from "node:assert/strict";

const exe = process.env.MDMD_TEST_EXE;
assert(exe, "Set MDMD_TEST_EXE to an isolated Windows build");
const idleMs = Number(process.env.MDMD_BENCH_IDLE_MS || 6000);
assert(Number.isSafeInteger(idleMs) && idleMs > 0 && idleMs <= 3600000);
await mkdir("test-results", { recursive: true });
const root = await mkdtemp(path.resolve("test-results", "metrics-"));
const file = path.join(root, "测试文档.md");
await writeFile(file, "# Sample\n\n" + "0123456789abcdef".repeat(6400));
const server = net.createServer();
server.listen(0, "127.0.0.1");
await once(server, "listening");
const endpoint = "http://127.0.0.1:" + server.address().port;
await new Promise((resolve) => server.close(resolve));
const start = performance.now();
const app = spawn(exe, [file], {
  windowsHide: true,
  stdio: "ignore",
  env: {
    ...process.env,
    MDMD_DATA_DIR: path.join(root, "data"),
    MDMD_INTEGRATION_TEST_ID: randomUUID(),
    WEBVIEW2_USER_DATA_FOLDER: path.join(root, "wv"),
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS:
      "--remote-debugging-port=" + endpoint.split(":").pop(),
  },
});
const query = () =>
  JSON.parse(
    execFileSync(
      "powershell.exe",
      [
        "-NoProfile",
        "-Command",
        "Get-Process -Id " +
          app.pid +
          " | Select-Object CPU,WorkingSet64,PeakWorkingSet64,HandleCount | ConvertTo-Json -Compress",
      ],
      { windowsHide: true, encoding: "utf8" },
    ),
  );
let browser;
try {
  while (
    !(await fetch(endpoint + "/json/version").then(
      (r) => r.ok,
      () => false,
    ))
  ) {
    assert(performance.now() - start < 20000, "CDP timeout");
    await sleep(25);
  }
  browser = await chromium.connectOverCDP(endpoint);
  const context = browser.contexts()[0];
  const page =
    context.pages()[0] ||
    (await context.waitForEvent("page", { timeout: 10000 }));
  page.setDefaultTimeout(12000);
  await page.locator("#preview h1").waitFor();
  const result = {
    webview: browser.version(),
    readyMs: Math.round(performance.now() - start),
  };
  await page.locator("#new").click();
  const tabs = page.locator('#document-tabs [role="tab"]');
  await tabs.nth(1).waitFor();
  await tabs.first().click();
  await page.locator("#preview h1").waitFor();
  await page.locator("#split-mode").click();
  await page.locator("#editor .cm-content").focus();
  const session = await context.newCDPSession(page);
  await session.send("Performance.enable");
  const stats = async () =>
    Object.fromEntries(
      (await session.send("Performance.getMetrics")).metrics
        .filter((m) =>
          ["TaskDuration", "Nodes", "JSHeapUsedSize"].includes(m.name),
        )
        .map((m) => [m.name, m.value]),
    );
  await page.evaluate(() => {
    window.adds = 0;
    new MutationObserver((records) => {
      for (const r of records) window.adds += r.addedNodes.length;
    }).observe(document.querySelector("#document-tabs"), { childList: true });
  });
  result.initial = await stats();
  const t = performance.now();
  for (let i = 0; i < 100; i++) await page.keyboard.press("ArrowRight");
  result.keysMs = Math.round(performance.now() - t);
  result.addedTabs = await page.evaluate(() => window.adds);
  result.keys = await stats();
  result.native = query();
  result.idleStart = await stats();
  const idle = performance.now();
  await sleep(idleMs);
  result.end = query();
  result.idleMs = Math.round(performance.now() - idle);
  result.idleEnd = await stats();
  result.ack = await page.evaluate(async () => {
    const invoke = window.__TAURI_INTERNALS__.invoke;
    const { id, revision, content } = await invoke("document_state");
    const t = performance.now();
    let ack;
    for (let n = 1; n <= 30; n++)
      ack = await invoke("document_edit", {
        id,
        revision: revision + n,
        content,
      });
    return {
      ms: Math.round(performance.now() - t),
      bytes: new TextEncoder().encode(JSON.stringify(ack)).length,
      dirty: ack.dirty,
    };
  });
  assert.equal(result.ack.dirty, false);
  const exit = once(app, "exit");
  await page
    .evaluate(async () => {
      const invoke = window.__TAURI_INTERNALS__.invoke;
      const { id, revision } = await invoke("document_state");
      void invoke("document_action", {
        id,
        revision,
        name: "close",
        discard: false,
      });
    })
    .catch((e) => {
      if (!String(e).includes("closed")) throw e;
    });
  const timeout = AbortSignal.timeout(10000);
  await Promise.race([
    exit,
    once(timeout, "abort").then(() => {
      throw Error("close timeout");
    }),
  ]);
  result.exitCode = app.exitCode;
  console.log(JSON.stringify(result));
} finally {
  if (browser) await browser.close();
  if (app.exitCode === null) app.kill();
}
