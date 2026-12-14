import assert from "node:assert/strict";
import { mkdir, writeFile, readFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";
const run = promisify(execFile);

export async function testDocumentTabs({
  page,
  root,
  dialog,
  waitFor,
  restart,
  processId,
  closeWindow,
}) {
  const dir = path.join(root, "标签 中文");
  await mkdir(path.join(dir, "子目录"), { recursive: true });
  const a = path.join(dir, "甲.md"),
    b = path.join(dir, "乙.md"),
    c = path.join(dir, "子目录", "丙.md");
  await writeFile(a, "# 甲\n\n原始甲");
  await writeFile(b, "# 乙\n\n原始乙");
  await writeFile(c, "# 丙");
  const native = () =>
    page.evaluate(() => window.__TAURI_INTERNALS__.invoke("document_state"));
  const idle = () =>
    page.waitForFunction(() => !document.querySelector("#tab-new").disabled);
  const tabs = () => page.locator('#document-tabs [role="tab"]');
  const tab = (name) =>
    page.locator('#document-tabs [role="tab"]').filter({ hasText: name });
  const settings = async () => {
    await page
      .locator(
        (await page.locator("#home").isVisible())
          ? "#home-settings"
          : "#document-settings",
      )
      .click();
    await page.locator("#settings-general").click();
  };
  const open = async (file) => {
    await page
      .locator(
        (await page.locator("#home").isVisible()) ? "#home-open" : "#open",
      )
      .click();
    await dialog(file);
    await idle();
  };
  const select = async (name) => {
    await tab(name).click();
    await idle();
  };
  const edit = async (text) => {
    await page.locator("#split-mode").click();
    await page.locator("#editor .cm-content").fill(text);
    await waitFor(
      async () => (await native()).content === text,
      "tab edit sync",
    );
  };
  await settings();
  assert.equal(await page.locator("#setting-open-mode").inputValue(), "tab");
  assert(!(await page.locator("#setting-open-folder").isChecked()));
  await page.evaluate(() => {
    window.tabsStorageSet = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
      if (key === "mdmd.settings") throw new Error("simulated storage failure");
      return window.tabsStorageSet.call(this, key, value);
    };
  });
  await page.locator("#setting-open-folder").click();
  assert(
    !(await page.locator("#setting-open-folder").isChecked()),
    "failed setting write keeps previous choice",
  );
  await page.evaluate(() => {
    Storage.prototype.setItem = window.tabsStorageSet;
  });
  await page.locator("#setting-open-folder").check();
  await page.locator("#settings-close").click();
  await open(a);
  assert(await page.locator("#document-tabs-bar").isHidden());
  await page.screenshot({ path: path.join(root, "single-document.png") });
  assert(await page.locator("#folder-panel").isVisible());
  assert.equal(await page.locator("#folder-files button").count(), 2);
  assert.equal(
    await tabs().count(),
    1,
    "folder scan does not load all files as tabs",
  );
  const aId = (await native()).id;
  await edit("# 甲\n\n未保存甲");
  await page.locator('#folder-files button[data-name="乙.md"]').click();
  await idle();
  assert.equal(await tabs().count(), 2);
  assert(await page.locator("#document-tabs-bar").isVisible());
  assert((await page.locator("#document-tabs-bar").boundingBox()).height <= 36);
  assert(await page.locator("#confirm-dialog").isHidden());
  await edit("# 乙\n\n未保存乙");
  await select("甲.md");
  await page.locator("#tab-open-window").click();
  await page.locator("#confirm-dialog[open]").waitFor();
  assert(
    await page.locator('#confirm-dialog button[value="discard"]').isHidden(),
  );
  await page.locator('#confirm-dialog button[value="cancel"]').click();
  await idle();
  assert.equal((await native()).id, aId);
  assert.equal(
    await page
      .locator("#editor .cm-line")
      .evaluateAll((lines) => lines.map((line) => line.textContent).join("\n")),
    "# 甲\n\n未保存甲",
  );
  await page.locator("#editor .cm-content").focus();
  await page.keyboard.press("Control+z");
  await waitFor(
    async () => (await native()).content === "# 甲\n\n原始甲",
    "per-tab undo",
  );
  await page.keyboard.press("Control+y");
  await waitFor(
    async () => (await native()).content.includes("未保存甲"),
    "per-tab redo",
  );
  await open(b);
  assert.equal(
    await tabs().count(),
    2,
    "opening existing path selects its draft",
  );
  assert((await native()).content.includes("未保存乙"));
  // Save As must never overwrite a file whose separate tab owns an unsaved draft.
  await page.locator("#save-as").click();
  await dialog(a);
  await run(
    "powershell.exe",
    [
      "-NoProfile",
      "-ExecutionPolicy",
      "Bypass",
      "-File",
      path.resolve("tests/native-dialog.ps1"),
      "-AppProcessId",
      String(processId()),
      "-ConfirmOverwrite",
    ],
    { windowsHide: true },
  );
  await idle();
  assert(await page.locator("#error").isVisible());
  assert.equal(await readFile(a, "utf8"), "# 甲\n\n原始甲");
  await page.locator("#dismiss-error").click();
  await page
    .getByRole("button", { name: "关闭标签：乙.md", exact: true })
    .click();
  await page.locator("#confirm-dialog[open]").waitFor();
  await page.locator('#confirm-dialog button[value="cancel"]').click();
  await idle();
  assert.equal(await tabs().count(), 2);
  await page
    .getByRole("button", { name: "关闭标签：乙.md", exact: true })
    .click();
  await page.locator('#confirm-dialog button[value="discard"]').click();
  await idle();
  assert.equal(await tabs().count(), 1);
  assert(
    await page.locator("#document-tabs-bar").isHidden(),
    "closing down to one tab hides the bar",
  );
  assert.equal((await native()).id, aId);
  // Disk changes while a tab is parked retain the original conflict baseline.
  await open(b);
  await writeFile(a, "# 外部甲");
  await select("甲.md");
  await page.locator("#save").click();
  await idle();
  assert.equal(await readFile(a, "utf8"), "# 外部甲");
  assert((await native()).dirty);
  await page.locator("#dismiss-error").click();
  await page
    .getByRole("button", { name: "关闭标签：甲.md", exact: true })
    .click();
  await page.locator('#confirm-dialog button[value="discard"]').click();
  await idle();
  await page.locator("#new").click();
  await idle();
  await edit("未命名草稿");
  await select("乙.md");
  // Window-close must find dirty background tabs and allow cancellation.
  await closeWindow();
  await page.locator("#confirm-dialog[open]").waitFor();
  assert.match(await page.locator("#confirm-detail").innerText(), /未命名/);
  await page.locator('#confirm-dialog button[value="cancel"]').click();
  await idle();
  assert.equal((await native()).content, "未命名草稿");
  await page
    .getByRole("button", { name: "关闭标签：未命名.md", exact: true })
    .click();
  await page.locator('#confirm-dialog button[value="discard"]').click();
  await idle();
  assert.equal(await tabs().count(), 1);
  // Existing folder browser remains available, including subdirectories.
  await page.locator('#folder-directories button[data-name="子目录"]').click();
  await idle();
  await page.locator('#folder-files button[data-name="丙.md"]').click();
  await idle();
  assert.equal(await tabs().count(), 2);
  await select("乙.md");
  await tab("乙.md").press("ArrowRight");
  await idle();
  assert.equal((await native()).name, "丙.md");
  await page.screenshot({ path: path.join(root, "document-tabs.png") });

  // Observe an actual disk poll so a focus assertion cannot pass before it runs.
  const saveState = () =>
    page.locator("#save-status").getAttribute("data-state");
  await tab("丙.md").focus();
  await writeFile(c, "# 外部丙");
  await waitFor(
    async () => (await saveState()) === "conflict",
    "external edit",
  );
  const keptFocus = await tab("丙.md").evaluate(
    (button) => document.activeElement === button,
  );
  await writeFile(c, "# 丙");
  await waitFor(async () => (await saveState()) === "saved", "disk restored");

  await settings();
  await page.locator("#setting-autosave").check();
  await page.locator("#settings-close").click();
  await page.locator("#tab-outline").click();
  const saved = "# 丙\n\n自动保存";
  await edit(saved);
  await waitFor(
    async () =>
      (await saveState()) === "saved" && (await readFile(c, "utf8")) === saved,
    "automatic save in current folder",
  );
  await idle();
  const keptOutline =
    (await page.locator("#tab-outline").getAttribute("aria-pressed")) ===
    "true";

  // The backup generated above is a real old version, separate from the saved text.
  await page.locator("#versions-open").click();
  await page.locator("#versions-list button").first().click();
  await page.locator("#versions-apply:not(:disabled)").click();
  await waitFor(
    async () => (await native()).content === "# 丙",
    "restore draft",
  );
  const paused = () =>
    page.locator("#autosave-status").getAttribute("data-paused");
  assert.equal(await paused(), "true");
  await select("乙.md");
  assert.equal(await paused(), "false", "other tabs can still autosave");
  await select("丙.md");
  // Include a full one-second quiet interval and the 250 ms autosave poll.
  await page.waitForTimeout(1500);
  await idle();
  assert.deepEqual(
    {
      keptFocus,
      keptOutline,
      paused: await paused(),
      dirty: (await native()).dirty,
      disk: await readFile(c, "utf8"),
    },
    {
      keptFocus: true,
      keptOutline: true,
      paused: "true",
      dirty: true,
      disk: saved,
    },
    "disk polling preserves tab focus, autosave respects navigation and restored drafts stay paused",
  );
  await page.locator("#save").click();
  await idle();
  assert.equal(await readFile(c, "utf8"), "# 丙");
  assert.equal(await paused(), "false", "manual save resumes autosave");
  await settings();
  await page.locator("#setting-autosave").uncheck();
  await page.locator("#setting-open-mode").selectOption("window");
  await page.screenshot({
    path: path.join(root, "document-opening-settings.png"),
  });
  await page.locator("#settings-close").click();
  // Verify a real child window, using only processes spawned by this test app.
  let children = [];
  const childWindows = async () => {
    const { stdout } = await run(
      "powershell.exe",
      [
        "-NoProfile",
        "-Command",
        `[Console]::OutputEncoding=[Text.UTF8Encoding]::new()
         $parentPath = (Get-Process -Id ${processId()} -ErrorAction Stop).Path
         if (-not $parentPath) { throw 'Cannot resolve the test application path' }
         Get-CimInstance Win32_Process -Filter "ParentProcessId=${processId()}" |
           ForEach-Object { Get-Process -Id $_.ProcessId -ErrorAction SilentlyContinue } |
           Where-Object { $_.Path -eq $parentPath } |
           Select-Object Id,MainWindowTitle | ConvertTo-Json -Compress`,
      ],
      { windowsHide: true },
    );
    const data = stdout.trim() ? JSON.parse(stdout) : [];
    return Array.isArray(data) ? data : [data];
  };
  try {
    const before = (await native()).id;
    await open(a);
    const deadline = Date.now() + 25000;
    await waitFor(async () => {
      children = await childWindows();
      assert(
        Date.now() < deadline,
        "new-window process did not become ready within 25 seconds",
      );
      return children.some((p) => p.MainWindowTitle.includes("甲.md"));
    }, "independent window opened");
    assert.equal((await native()).id, before);
    assert.equal(await tabs().count(), 2);
  } finally {
    children = await childWindows();
    for (const child of children)
      await run(
        "powershell.exe",
        [
          "-NoProfile",
          "-Command",
          `Stop-Process -Id ${child.Id} -ErrorAction SilentlyContinue`,
        ],
        { windowsHide: true },
      );
  }
  await settings();
  await page.locator("#setting-open-mode").selectOption("replace");
  await page.locator("#setting-open-folder").uncheck();
  await page.locator("#settings-close").click();
  await open(a);
  assert.equal(await tabs().count(), 2, "replace mode preserves other tabs");
  assert(await page.locator("#folder-panel").isHidden());
  page = await restart();
  await settings();
  assert.equal(
    await page.locator("#setting-open-mode").inputValue(),
    "replace",
  );
  assert(!(await page.locator("#setting-open-folder").isChecked()));
  await page.locator("#settings-close").click();
  console.log(
    "PASS: automatic parent folder, subdirectories, tab drafts/undo/reopen/close, parked disk conflicts, Save As collision, close-window cancellation, keyboard navigation, actual independent window and persisted opening preferences.",
  );
  return page;
}
