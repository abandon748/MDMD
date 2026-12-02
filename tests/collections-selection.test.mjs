import assert from "node:assert/strict";
import { writeFile, readFile, rename, mkdir, rmdir } from "node:fs/promises";
import path from "node:path";

export async function testCollectionsSelection({
  page,
  root,
  dialog,
  restart,
  waitFor,
}) {
  const fixtureDir = path.join(root, "collections-selection");
  await mkdir(fixtureDir);
  const file = path.join(fixtureDir, "记录清空与选区.md");
  const source =
    "# 选区验证\n\n- 依据：用户提供的FS60产品简介及性能指标图。\n\n### 产品简介\n\n```text\n产品简介\n产品简介\n```\n";
  await writeFile(file, source);
  await page.locator("#home-open").click();
  await dialog(file);
  await page.locator("#open:not(:disabled)").waitFor();
  const native = () =>
    page.evaluate(() => window.__TAURI_INTERNALS__.invoke("document_state"));
  await page.locator("#tab-favorites").click();
  assert(await page.locator("#favorites-clear").isDisabled());
  await page.locator("#favorite-file").click();
  await page.locator("#favorite-folder:not(:disabled)").click();
  await waitFor(
    async () =>
      (await page.locator("#favorites-list .favorite-open").count()) === 2,
    "file and folder favorites",
  );
  await page.locator("#split-mode").click();

  async function selectText(selector, word) {
    const line = page.locator(selector).first();
    await line.scrollIntoViewIfNeeded();
    const box = await line.evaluate((el, word) => {
      const walk = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      while (walk.nextNode()) {
        const n = walk.currentNode,
          at = n.textContent.indexOf(word);
        if (at < 0) continue;
        const range = document.createRange();
        range.setStart(n, at);
        range.setEnd(n, at + word.length);
        const b = range.getBoundingClientRect();
        return { x: b.x, y: b.y, width: b.width, height: b.height };
      }
      throw Error("Selection text missing");
    }, word);
    await page.mouse.move(box.x + 0.5, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width - 0.5, box.y + box.height / 2, {
      steps: 10,
    });
    await page.mouse.up();
    assert.equal(await page.evaluate(() => getSelection().toString()), word);
    const editor = selector.startsWith("#editor")
      ? "#editor"
      : "#inline-source";
    await waitFor(
      async () => page.locator(`${editor} .cm-selectionBackground`).count(),
      "selection layer",
    );
    const colors = await page
      .locator(`${editor} .cm-activeLine`)
      .evaluate((el) => {
        const color = getComputedStyle(el).backgroundColor;
        const ctx = document.createElement("canvas").getContext("2d");
        ctx.fillStyle = color;
        ctx.fillRect(0, 0, 1, 1);
        return { color, alpha: ctx.getImageData(0, 0, 1, 1).data[3] };
      });
    assert(
      colors.alpha < 150,
      `active line must not hide selection: ${colors.color}`,
    );
    const rect = await page
      .locator(`${editor} .cm-selectionBackground`)
      .first()
      .boundingBox();
    assert(
      rect &&
        Math.abs(rect.y - box.y) < box.height &&
        Math.abs(rect.x - box.x) < 3,
      "selection layer follows actual range",
    );
  }
  for (const theme of ["light", "dark"]) {
    await page.emulateMedia({ colorScheme: theme });
    await selectText('#editor .cm-line:has-text("依据：用户")', "产品简介");
    await page.screenshot({ path: path.join(root, `selection-${theme}.png`) });
    await page.keyboard.press("Backspace");
    await waitFor(
      async () =>
        (await native()).content === source.replace("FS60产品简介", "FS60"),
      "delete only actual selection",
    );
    await page.keyboard.press("Control+z");
    await waitFor(
      async () => (await native()).content === source,
      "undo selection deletion",
    );
    await page.keyboard.press("Control+y");
    await waitFor(
      async () =>
        (await native()).content === source.replace("FS60产品简介", "FS60"),
      "redo selection deletion",
    );
    await page.keyboard.press("Control+z");
    await waitFor(
      async () => (await native()).content === source,
      "restore source",
    );
  }
  await page.emulateMedia({ colorScheme: "light" });
  await page.locator("#editor .cm-content").click();
  await page.keyboard.press("Control+End");
  await page.keyboard.insertText("\n未保存草稿");
  await waitFor(
    async () => (await native()).content.includes("未保存草稿"),
    "dirty draft",
  );
  const dirty = await native();
  async function clear(name, answer) {
    await page.locator(`#tab-${name}`).click();
    await page.locator(`#${name}-clear`).click();
    await page.locator("#collection-clear-dialog[open]").waitFor();
    if (answer === "escape") await page.keyboard.press("Escape");
    else
      await page
        .locator(
          `#collection-clear-dialog button[value="${answer === "cancel" ? "keep" : answer}"]`,
        )
        .click();
    await page.locator("#collection-clear-dialog").waitFor({ state: "hidden" });
    await waitFor(
      async () =>
        (await page.locator(`#${name}-clear`).isEnabled()) ||
        !(await page.locator(`#${name}-list button`).count()),
      "clear settled",
    );
  }
  for (const name of ["history", "favorites"]) {
    const store = path.join(root, "app-data", `${name}.json`);
    const before = await readFile(store, "utf8");
    await clear(name, "cancel");
    assert.equal(await readFile(store, "utf8"), before);
    await clear(name, "escape");
    assert.equal(await readFile(store, "utf8"), before);
    await rename(store, store + ".saved");
    await mkdir(store);
    await clear(name, "clear");
    await page.locator(`#${name}-clear-message:not([hidden])`).waitFor();
    assert(
      await page.locator(`#${name}-clear`).isEnabled(),
      "failed clear remains retryable",
    );
    assert.equal(await readFile(store + ".saved", "utf8"), before);
    await rmdir(store);
    await rename(store + ".saved", store);
    await clear(name, "clear");
    await waitFor(
      async () => await page.locator(`#${name}-clear`).isDisabled(),
      "empty clear disabled",
    );
    assert.deepEqual(JSON.parse(await readFile(store, "utf8")).entries, []);
    assert.equal((await native()).content, dirty.content);
    assert.equal((await native()).revision, dirty.revision);
    assert.equal(
      await readFile(file, "utf8"),
      source,
      "clear never saves or deletes document",
    );
  }
  await page.locator("#save").click();
  await page.locator('#save-status[data-state="saved"]').waitFor();
  // Inline source drafts remain staged when collection controls take focus.
  await page.locator("#favorite-file").click();
  await page.locator("#read-mode").click();
  await page.locator("#preview pre code").click();
  await page.locator("#inline-mode").click();
  await page.locator("#inline-source .cm-content").waitFor();
  await selectText('#inline-source .cm-line:has-text("产品简介")', "产品简介");
  await page.screenshot({ path: path.join(root, "selection-inline.png") });
  const inlineBefore = await page
    .locator("#inline-source .cm-content")
    .innerText();
  await page.keyboard.insertText("块草稿");
  const staged = await page.locator("#inline-source .cm-content").innerText();
  await page.keyboard.press("Control+z");
  assert.equal(
    await page.locator("#inline-source .cm-content").innerText(),
    inlineBefore,
  );
  await page.keyboard.press("Control+y");
  assert.equal(
    await page.locator("#inline-source .cm-content").innerText(),
    staged,
  );
  await clear("favorites", "clear");
  assert.equal(
    await page.locator("#inline-source .cm-content").innerText(),
    staged,
  );
  assert.equal((await native()).content, dirty.content);
  await page.locator("#inline-cancel").click();
  page = await restart();
  for (const name of ["history", "favorites"])
    assert.deepEqual(
      JSON.parse(
        await readFile(path.join(root, "app-data", `${name}.json`), "utf8"),
      ).entries,
      [],
    );
  console.log(
    "PASS: clear cancellation/Esc, persistence, write-failure recovery, file/folder safety, dirty/inline draft preservation; main light/dark and inline source selection geometry and delete/undo/redo.",
  );
  return page;
}
