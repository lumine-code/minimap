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

  it("draws a native color(srgb) computed color with the configured opacity", () => {
    assert.match(draw("color(srgb 0 1 0)", [0, 255, 0, 128]), /^color\(srgb/);
  });

  it("draws the native computed value of a relative HSL color", () => {
    assert.match(draw("hsl(from rgb(0, 0, 255) h s l)", [0, 0, 255, 128]), /^color\(srgb/);
  });
});
