import type MarkdownIt from "markdown-it";

// Office and web text can contain the displayed bullets instead of Markdown
// markers. Require a top-level first item to preserve ordinary indented code.
export function installPastedLists(md: InstanceType<typeof MarkdownIt>) {
  const marker = /^([\u00a0\u3000 \t]*)[•◦○●▪][ \t\u00a0\u3000]+(?=\S)/u;
  md.block.ruler.before(
    "list",
    "mdmd-pasted-list",
    (state, start, end, silent) => {
      if (state.level || state.blkIndent || state.sCount[start] >= 4)
        return false;
      const line = (row: number) =>
        state.src.slice(
          state.bMarks[row] + state.tShift[row],
          state.eMarks[row],
        );
      if (!marker.test(line(start))) return false;
      if (silent) return true;

      type Span = [number, number];
      const stack: { indent: number; list: Span; item: Span }[] = [];
      let after = start;
      const closeList = () => {
        const current = stack.pop()!;
        current.list[1] = current.item[1] = after;
        state.push("list_item_close", "li", -1);
        state.push("bullet_list_close", "ul", -1);
      };
      for (let row = start; row < end; row++) {
        if (state.isEmpty(row)) continue;
        const text = line(row);
        const match = marker.exec(text);
        if (!match) break;
        const indent =
          state.sCount[row] + match[1].replace(/\u3000/g, "  ").length;
        while (stack.length > 1 && indent <= stack[stack.length - 2].indent)
          closeList();
        const current = stack[stack.length - 1];
        const item: Span = [row, row + 1];
        if (
          !current ||
          (indent > current.indent && state.level + 3 < md.options.maxNesting)
        ) {
          const list: Span = [row, row + 1];
          state.push("bullet_list_open", "ul", 1).map = list;
          stack.push({ indent, list, item });
        } else {
          current.item[1] = after;
          state.push("list_item_close", "li", -1);
          current.item = item;
          current.indent = Math.min(current.indent, indent);
        }
        state.push("list_item_open", "li", 1).map = item;
        const paragraph = state.push("paragraph_open", "p", 1);
        paragraph.hidden = true;
        paragraph.map = [row, row + 1];
        const inline = state.push("inline", "", 0);
        inline.content = text.slice(match[0].length);
        inline.children = [];
        inline.map = [row, row + 1];
        state.push("paragraph_close", "p", -1).hidden = true;
        after = row + 1;
      }
      while (stack.length) closeList();
      state.line = after;
      return true;
    },
    { alt: ["paragraph", "reference"] },
  );
}
