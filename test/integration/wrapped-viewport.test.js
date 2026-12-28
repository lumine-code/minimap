const { beforeEach, describe, it } = require("node:test");
const assert = require("node:assert/strict");

describe("Minimap viewport projection", () => {
  let editor, element, minimap, view;
  const wide = "  example ".repeat(9) + "\n";

  beforeEach(async () => {
    await lumine.packages.activatePackage("language-text");
    const workspace = lumine.workspace.getElement();
    workspace.style.cssText = "width:800px;height:400px";
    globalThis.attachToDOM(workspace);
    await lumine.packages.activatePackage("marker");
    await lumine.packages.activatePackage("minimap");
    editor = await lumine.workspace.open();
    editor.setText("text\n".repeat(300) + wide.repeat(3700));
    editor.setCursorBufferPosition([0, 0]);
    element = editor.getElement();
    await globalThis.waitForFrames(
      () => element.querySelector("lumine-text-editor-minimap")?.isVisible(),
      { description: "the minimap to become visible" },
    );
    view = element.querySelector("lumine-text-editor-minimap");
    minimap = view.getModel();
  });

  function verifyPosition() {
    const viewport = minimap.measureViewport();
    assert.ok(viewport.visibleAreaTop >= -1);
    assert.ok(
      viewport.visibleAreaTop + viewport.visibleAreaHeight <= minimap.getScreenHeight() + 1,
    );
    assert.ok(
      Math.abs(
        viewport.scrollTop + viewport.visibleAreaTop - minimap.getTextEditorScaledScrollTop(),
      ) < 0.01,
    );
    assert.equal(view.offscreenFirstRow, viewport.firstRow);
    assert.equal(view.offscreenLastRow, viewport.lastRow);
    return viewport;
  }

  it("draws only the visible rows after changing wrapping and resolves a drag to the true end", () => {
    const layer = editor.displayLayer;
    for (const width of [40, 24]) {
      layer.reset({ softWrapColumn: width });
      view.forceUpdateNow();
      const viewport = verifyPosition();
      assert.ok(layer.indexedBufferRowCount < 300);
      assert.ok(layer.screenLineLengths.length >= viewport.lastRow);
    }
    const estimate = editor.getApproximateScreenLineCount();
    const bottom = minimap.getVisibleHeight() - minimap.getTextEditorScaledHeight();
    view.drag({ y: bottom, isLeftMouse: true }, { dragOffset: 0, offsetTop: 0 });
    const count = editor.getScreenLineCount();
    assert.ok(count > estimate);
    assert.equal(element.getScrollTop(), element.getMaxScrollTop());
    view.forceUpdateNow();
    assert.equal(verifyPosition().screenLineCount, count);
  });

  it("keeps the first page bounded across a fold and reveals the following lines", () => {
    editor.foldBufferRange([
      [4, 2],
      [3200, 3],
    ]);
    const layer = editor.displayLayer;
    layer.reset({ softWrapColumn: 35 });
    view.forceUpdateNow();
    const viewport = verifyPosition();
    assert.ok(layer.indexedBufferRowCount >= 3200);
    assert.ok(layer.indexedBufferRowCount < 3600);
    assert.ok(viewport.screenLineCount >= viewport.lastRow);
  });

  it("clamps an independent map after an overestimate without painting past the last row", () => {
    editor.setText(wide.repeat(150) + "x\n".repeat(2800));
    editor.setCursorBufferPosition([0, 0]);
    lumine.config.set("minimap.independentMinimapScroll", true);
    editor.displayLayer.reset({ softWrapColumn: 24 });
    view.forceUpdateNow();
    const estimate = editor.getApproximateScreenLineCount();
    minimap.setScrollTop(minimap.getMaxScrollTop());
    view.forceUpdateNow();
    const count = editor.getScreenLineCount();
    assert.ok(count < estimate);
    assert.equal(minimap.getScrollTop(), minimap.getMaxScrollTop());
    assert.equal(view.offscreenFirstRow, minimap.getFirstVisibleScreenRow());
    assert.equal(view.offscreenLastRow, minimap.getLastVisibleScreenRow());
  });

  it("keeps the viewport aligned at a high unwrapped offset", () => {
    editor.update({ softWrapped: false, unwrappedLineLengthLimit: Infinity });
    editor.setText("x\n".repeat(1_000_000));
    element.setScrollTop(900000 * editor.getLineHeightInPixels() + 3.25);
    view.forceUpdateNow();
    assert.ok(verifyPosition().firstRow > 890000);
  });
});
