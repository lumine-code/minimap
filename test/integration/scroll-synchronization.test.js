const { beforeEach, describe, it } = require("node:test");
const assert = require("node:assert/strict");

describe("Minimap scroll synchronization", () => {
  let editor, element, minimap;

  beforeEach(async () => {
    await lumine.packages.activatePackage("language-text");
    const workspace = lumine.workspace.getElement();
    workspace.style.cssText = "width:800px;height:400px";
    globalThis.attachToDOM(workspace);
    await lumine.packages.activatePackage("marker");
    await lumine.packages.activatePackage("minimap");
    editor = await lumine.workspace.open();
    editor.setText("text\n".repeat(1000));
    element = editor.getElement();
    await globalThis.waitForFrames(
      () => element.querySelector("lumine-text-editor-minimap")?.isVisible(),
      { description: "the minimap to become visible" },
    );
    minimap = element.querySelector("lumine-text-editor-minimap").getModel();
  });

  it("sends one notification per editor scroll and resynchronizes an independent map", (t) => {
    lumine.config.set("minimap.independentMinimapScroll", true);
    minimap.setScrollTop(800);
    const positions = [];
    const subscription = minimap.onDidChangeScrollTop((map) => positions.push(map.getScrollTop()));
    t.after(() => subscription.dispose());
    element.setScrollTop(200);
    assert.deepEqual(positions, [minimap.getScrollTopFromEditor()]);
    minimap.setScrollTop(600);
    assert.equal(positions.length, 2);
    lumine.config.set("minimap.independentMinimapScroll", false);
    assert.equal(positions.length, 3);
    assert.equal(positions.at(-1), minimap.getScrollTopFromEditor());
    element.setScrollTop(300);
    assert.equal(positions.length, 4);
  });

  it("does not suppress the next editor scroll after a no-op silent write", (t) => {
    const notify = t.mock.fn();
    const subscription = minimap.onDidChangeScrollTop(notify);
    t.after(() => subscription.dispose());
    minimap.setTextEditorScrollTop(100, true);
    minimap.setTextEditorScrollTop(100, true);
    assert.equal(notify.mock.callCount(), 0);
    element.setScrollTop(200);
    assert.equal(notify.mock.callCount(), 1);
  });

  it("accepts another editor scroll after a listener throws", (t) => {
    const error = new Error("failed scroll subscriber");
    const notify = t.mock.fn(() => {
      if (notify.mock.callCount() === 0) throw error;
    });
    const subscription = minimap.onDidChangeScrollTop(notify);
    t.after(() => subscription.dispose());
    assert.throws(() => element.setScrollTop(100), error);
    element.setScrollTop(200);
    assert.equal(notify.mock.callCount(), 2);
  });
});
