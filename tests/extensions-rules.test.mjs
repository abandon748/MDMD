import assert from "node:assert/strict";
import MarkdownIt from "markdown-it";
import { installTasks } from "../src/tasks.ts";
import { installExtensions } from "../src/extensions.ts";
const md = installExtensions(new MarkdownIt({ html: false }));
const source =
  "正文[^a] 重复[^a] 未定义[^none]\n\n> [!TIP]\n> 提示引用[^a]\n\n[^a]: 第一段 **粗体**\n\n    第二段\n\n    - 列表\n\n末段\n";
const result = md.render(source);
assert.equal((result.match(/id="fnref-1-/g) || []).length, 3);
assert.equal((result.match(/class="footnote-back"/g) || []).length, 3);
assert.match(result, /<p>第二段<\/p>/);
assert.match(result, /<li>列表<\/li>/);
assert.match(result, /未定义\[\^none\]/);
assert.match(result, /TIP|Tip/);
assert(!result.includes("<script>"));
const html = md.render(
  "x[^a]\n\n[^a]: <script>alert(1)</script>\n\n[^a]: duplicate\n",
);
assert(!html.includes("<script>"));
assert.match(html, /duplicate/);
const empty = md.render("x[^e]\n\n[^e]:\n    body\n");
assert.match(empty, /body/);
assert(!md.render("[^notdefined]").includes("footnote-ref"));
console.log(
  "PASS: multiline/blank/empty/duplicate/undefined footnotes, repeated and alert references have unique IDs/backlinks; HTML escaped.",
);

const notes =
  "摘要\n说明\n• 事项一\n\n    ◦ **细节**\n\t◦ 次项\n• 事项二\n\n# 下节";
for (const breaks of [true, false]) {
  md.options.breaks = breaks;
  const tokens = md.parse(notes, {});
  assert.deepEqual(
    tokens.filter((t) => t.type === "bullet_list_open").map((t) => t.map),
    [
      [2, 7],
      [4, 6],
    ],
  );
  assert.deepEqual(
    tokens.filter((t) => t.type === "list_item_open").map((t) => t.map),
    [
      [2, 6],
      [4, 5],
      [5, 6],
      [6, 7],
    ],
  );
  assert.deepEqual(tokens.find((t) => t.type === "heading_open").map, [8, 9]);
  const html = md.render(notes);
  assert.equal(html.includes("<br>"), breaks);
  assert.match(html, /<strong>细节<\/strong>/);
  assert(!html.includes("<pre>"));
}
assert.match(md.render("• 父\n　　◦ 子"), /<li>父\n<ul>\n<li>子/);
assert.match(md.render("• ---\n• # 标签"), /<li>---<\/li>\n<li># 标签<\/li>/);
const taskSource = notes + "\n\n- [ ] 后续任务";
const taskHtml = installTasks(installExtensions(new MarkdownIt())).render(
  taskSource,
);
assert(
  taskHtml.includes(
    'data-task-offset="' + (taskSource.indexOf("[ ]") + 1) + '"',
  ),
);
const ordinary = new MarkdownIt({ breaks: false });
for (const literal of [
  "    ◦ 普通缩进代码",
  "```txt\n• 一\n    ◦ 二\n```",
  "段落中 • 圆点\n•无空格",
  "- 普通列表\n  - 子项",
]) {
  assert.equal(md.render(literal), ordinary.render(literal));
}
console.log(
  "PASS: pasted bullet indentation, line maps, inline markup, soft breaks, and literal code.",
);
