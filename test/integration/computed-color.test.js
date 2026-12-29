const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

describe("Minimap computed CSS colors", () => {
  // Processing fixtures use a real grammar; None deliberately disables this package.
  beforeEach(async () => {
    await lumine.packages.activatePackage("language-text");
  });

  let main, editor, minimap, view, styles, styleReader, workspace, previousWidth, previousHeight;

  beforeEach(async (t) => {
    for (const method of ["openExternal", "openPath", "showItemInFolder", "openApplication"])
      t.mock.method(lumine.shell, method, async () => {});
    t.mock.method(lumine.application, "openWindow", async () => {});
    lumine.config.set("minimap.autoToggle", false);
    lumine.config.set("minimap.textOpacity", 0.5);
    const pack = await lumine.packages.activatePackage("minimap");
    main = pack.mainModule;
    ({ styleReader } = require(path.join(pack.path, "lib/style-reader")));
    editor = await lumine.workspace.open();
    editor.setText("xx\n");
    editor.element.classList.add("owned-minimap-color");
    workspace = lumine.workspace.getElement();
    previousWidth = workspace.style.width;
    previousHeight = workspace.style.height;
    workspace.style.width = "800px";
    workspace.style.height = "400px";
    globalThis.attachToDOM(workspace);
    for (let frame = 0; frame < 3; frame++)
      await new Promise((resolve) => requestAnimationFrame(resolve));
    minimap = main.minimapForEditor(editor);
    view = main.createMinimapElement();
    view.setModel(minimap);
    view.setDisplayCodeHighlights(false);
    view.setCanvasesSize(32, 12);
  });

  afterEach(async () => {
    view?.destroy();
    await lumine.packages.deactivatePackage("minimap");
    // This package registers a custom element that requires restart on update;
    // retain its module identities and acquire the current package on activation.
    styles?.dispose();
    editor?.destroy();
    lumine.config.unset("minimap.autoToggle");
    lumine.config.unset("minimap.textOpacity");
    workspace.style.width = previousWidth;
    workspace.style.height = previousHeight;
    main = editor = minimap = view = styles = styleReader = null;
    workspace = previousWidth = previousHeight = null;
  });

  function draw(color, expected) {
    styles = lumine.styles.addStyleSheet(
      `lumine-text-editor.owned-minimap-color .editor { color: ${color}; }`,
      { sourcePath: "owned-minimap-color-fixture" },
    );
    styleReader.invalidateDOMStylesCache();
    const computed = styleReader.retrieveStyleFromDom([".editor"], "color", editor.element);
    assert.notEqual(computed, "");
    assert.ok(minimap.getScreenHeight() > 0);
    assert.ok(editor.tokensForScreenRow(0).length > 0);
    view.updateCanvas();
    assert.deepEqual(Array.from(view.tokensLayer.context.getImageData(0, 0, 1, 1).data), expected);
    return computed;
  }

  it("keeps ordinary RGB colors and the configured text opacity", () => {
    assert.match(draw("rgb(255, 0, 0)", [255, 0, 0, 128]), /^rgb\(/);
  });

  it("resolves new token colors in a single branch before the tile is copied", (t) => {
    styles = lumine.styles.addStyleSheet(
      ".owned-minimap-color .leaf:empty { color: rgb(255,0,0) }" +
        ".owned-minimap-color .parent:only-child > .leaf:only-child {color: rgb(0,0,255)}" +
        ".owned-minimap-color .parent:only-child > .inner > .leaf:empty {color: rgb(0,255,0)}",
    );
    view.setDisplayCodeHighlights(true);
    styleReader.invalidateDOMStylesCache();
    styleReader.ensureDummyNodeExistence(editor.element);
    const root = styleReader.dummyNode;
    const writes = new MutationObserver(() => {});
    t.after(() => writes.disconnect());
    writes.observe(root, { subtree: true, childList: true });
    const paths = [["parent", "inner"], [], ["parent"]];
    const tokens = Array.from({ length: 24 }, (_, i) => ({
      text: "x",
      scopes: [...paths[i % 3], "leaf.kind" + i],
    }));
    tokens.splice(2, 0, { text: "  ", scopes: ["space"] });
    const fetch = t.mock.method(editor, "tokensForScreenRow", () => tokens);
    const paint = () => {
      view.tokenRasterCache.clear();
      view.drawLines(
        { firstRow: 0, lastRow: 1, screenLineCount: 1 },
        {
          editor,
          lineHeight: 4,
          charHeight: 2,
          charWidth: 1,
          canvasWidth: 32,
          maxColumns: 32,
          invisibles: {},
        },
      );
    };
    paint();
    const pixels = () => view.tokensLayer.context.getImageData(0, 0, 26, 1).data;
    const first = pixels();
    const expected = [
      [0, 255, 0, 128],
      [255, 0, 0, 128],
      [0, 0, 255, 128],
    ];
    for (let i = 0; i < 24; i++) {
      const start = (i < 2 ? i : i + 2) * 4;
      assert.deepEqual(Array.from(first.slice(start, start + 4)), expected[i % 3]);
    }
    assert.ok(first.slice(8, 16).every((v) => v === 0));
    assert.equal(fetch.mock.callCount(), 1);
    const added = writes.takeRecords().reduce((n, r) => n + r.addedNodes.length, 0);
    assert.equal(added, 3);
    assert.equal(root.childElementCount, 0);
    paint();
    assert.deepEqual(pixels(), first);
    assert.equal(writes.takeRecords().length, 0);
    assert.equal(fetch.mock.callCount(), 2);
  });

  it("keeps fractional token positions and paint order across a large first draw", (t) => {
    styles = lumine.styles.addStyleSheet(
      ".owned-minimap-color .fresh {color: rgb(255,0,0)}" +
        ".owned-minimap-color .cached {color: rgb(0,255,0)}" +
        ".owned-minimap-color .last {color: rgb(0,0,255)}",
    );
    view.setDisplayCodeHighlights(true);
    view.setCanvasesSize(96, 112);
    styleReader.invalidateDOMStylesCache();
    styleReader.retrieveStyleFromDom(["cached"], "color", editor.element);
    const row = Array.from({ length: 64 }, (_, i) => ({
      text: i % 4 === 3 ? "x x" : "x",
      scopes: [i % 2 ? "cached" : "fresh"],
    }));
    const last = [{ text: "xxxx", scopes: ["last"] }];
    t.mock.method(editor, "tokensForScreenRow", (i) => (i === 32 ? last : row));
    const paint = () => {
      view.drawLines(
        { firstRow: 0, lastRow: 33, screenLineCount: 33 },
        {
          editor,
          lineHeight: 3.25,
          charHeight: 2,
          charWidth: 0.9,
          canvasWidth: 96,
          maxColumns: 108,
          invisibles: {},
        },
      );
      return view.tokensLayer.context.getImageData(0, 0, 96, 112).data;
    };
    const cold = paint();
    const hot = paint();
    assert.ok(cold.every((value, i) => value === hot[i]));
    assert.deepEqual(Array.from(cold.slice(104 * 96 * 4, 104 * 96 * 4 + 4)), [0, 0, 255, 128]);
  });

  it("draws a native color(srgb) computed color with the configured opacity", () => {
    assert.match(draw("color(srgb 0 1 0)", [0, 255, 0, 128]), /^color\(srgb/);
  });

  it("draws the native computed value of a relative HSL color", () => {
    assert.match(draw("hsl(from rgb(0, 0, 255) h s l)", [0, 0, 255, 128]), /^color\(srgb/);
  });
});
