import assert from "node:assert/strict";
import { renderEmbeds } from "../src/embeds.ts";

// Failed embeds keep their original text. They must not trigger a full recount.
const nodes = Array.from({ length: 1000 }, () => ({
  dataset: { embed: "missing.md" },
  textContent: "![[missing.md]]",
}));
const preview = { querySelectorAll: () => nodes };
let reads = 0,
  changes = 0,
  current = true;
const render = () =>
  renderEmbeds(
    preview,
    "doc",
    () => current,
    () => changes++,
  );
globalThis.window = {
  __TAURI_INTERNALS__: {
    invoke: async () => {
      reads++;
      throw Error("missing");
    },
  },
};
try {
  await render();
  assert.equal(reads, 10);
  assert.equal(changes, 0);
  for (const node of nodes) {
    assert.equal(node.dataset.embedStatus, "failed");
    assert.equal(node.textContent, "![[missing.md]]");
    assert(node.title);
  }

  // Invalidate the preview while the first read is pending.
  reads = 0;
  const pending = render();
  current = false;
  await pending;
  assert.equal(reads, 1);
  assert.equal(changes, 0);
} finally {
  delete globalThis.window;
}
console.log(
  "PASS: failed and over-limit embeds skip recounts and stop on cancellation.",
);
