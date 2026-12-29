const { describe, beforeEach, it, afterEach } = require("node:test");
const assert = require("node:assert/strict");

function isCloseTo(actual, expected, precision = 2) {
  if (actual === null || expected === null) throw new TypeError("Expected numbers");
  if (Math.abs(expected) === Infinity) return actual === expected;
  const scale = 10 ** (precision + 1);
  return Math.round(Math.abs(expected - actual) * scale) <= (10 ** -precision / 2) * scale;
}
const { styleReader } = require("../../lib/style-reader");

describe("minimap", () => {
  // Processing fixtures use a real grammar; None deliberately disables this package.
  beforeEach(async () => {
    await lumine.packages.activatePackage("language-text");
  });

  let workspaceElement, editor, editorElement, mainModule, markerMain, minimap, minimapElement;

  function nextFrame() {
    return new Promise((resolve) => requestAnimationFrame(resolve));
  }

  const waitForPaint = (predicate, description) =>
    globalThis.waitForFrames(predicate, { description });

  function findMinimapElement() {
    return editorElement.querySelector("lumine-text-editor-minimap");
  }

  function clientContainerWidth(component) {
    return component.refs.clientContainer.offsetWidth;
  }

  // An editor re-arms its resize observer a tick after each measurement, and re-observing delivers
  // one callback: specs that check whether a measurement is refreshed at all have to let that
  // settle first, or the pending callback refreshes it for them.
  async function settle() {
    for (let i = 0; i < 3; i++) {
      await nextFrame();
    }
  }

  beforeEach(async (t) => {
    workspaceElement = lumine.views.getView(lumine.workspace);
    workspaceElement.style.width = "800px";
    workspaceElement.style.height = "400px";
    globalThis.attachToDOM(workspaceElement);

    // Redraw immediately on buffer changes instead of debouncing through the
    // frozen `setTimeout`.
    lumine.config.set("minimap.redrawDelay", 0);
    lumine.config.set("marker.cursors.enabled", false);

    // The map draws layers the marker hub computes, so the specs run against
    // the real hub package -- bundled with the editor, so the name resolves
    // in the workspace and in CI alike.
    const markerPack = await lumine.packages.activatePackage("marker");
    markerMain = markerPack.mainModule;

    // The package defers its activation to the shell-environment hook.
    const activation = lumine.packages.activatePackage("minimap");
    Promise.resolve();
    lumine.hooks.trigger("core:loaded-shell-environment");
    mainModule = (await activation).mainModule;

    editor = await lumine.workspace.open();
    editor.setText(
      Array.from({ length: 60 }, (_, i) => `line ${i} with some content`).join("\n") + "\n",
    );
    editorElement = lumine.views.getView(editor);

    await waitForPaint(() => findMinimapElement(), "the minimap element to attach");
    minimapElement = findMinimapElement();
    minimap = minimapElement.getModel();

    t.mock.method(minimapElement, "drawLines");
  });

  describe("activation", () => {
    it("attaches a minimap element to the text editor", () => {
      assert.notEqual(minimapElement, null);
      assert.equal(minimapElement.tagName.toLowerCase(), "lumine-text-editor-minimap");
      assert.equal(editorElement.getAttribute("with-minimap"), "right");
    });

    it("associates the minimap model with the editor", () => {
      assert.equal(minimap.getTextEditor(), editor);
      assert.equal(mainModule.minimapForEditor(editor), minimap);
      assert.equal(lumine.views.getView(minimap), minimapElement);
    });

    it("attaches a minimap to editors opened after activation", async () => {
      const otherEditor = await lumine.workspace.open();
      const otherElement = lumine.views.getView(otherEditor);
      await waitForPaint(
        () => otherElement.querySelector("lumine-text-editor-minimap"),
        "a minimap on the new editor",
      );
      assert.notEqual(otherElement.querySelector("lumine-text-editor-minimap"), null);
    });

    it("destroys the minimap when the editor is destroyed", async () => {
      editor.destroy();
      await waitForPaint(() => minimap.isDestroyed(), "the minimap to be destroyed");
      assert.equal(minimap.isDestroyed(), true);
    });

    it("restores highlighting without repainting unchanged canvas rows on tab return", async (t) => {
      const pane = lumine.workspace.paneForItem(editor);
      lumine.config.set("minimap.displayCodeHighlights", true);
      await settle();
      minimapElement.forceUpdateNow();
      const requests = t.mock.method(editor, "requestHighlightingForScreenRows");
      const reads = t.mock.method(editor, "tokensForScreenRow");
      const first = minimapElement.offscreenFirstRow;
      const last = minimapElement.offscreenLastRow;
      const other = await lumine.workspace.open();
      await waitForPaint(() => !minimapElement.layoutVisible, "the first minimap to hide");
      globalThis.assertCalledWith(requests, minimapElement, 0, 0);
      for (let i = 0; i < 2; i++) {
        requests.mock.resetCalls();
        reads.mock.resetCalls();
        minimapElement.drawLines.mock.resetCalls();
        pane.activateItem(editor);
        await waitForPaint(() => minimapElement.layoutVisible, "the minimap to return");
        await settle();
        assert.ok(
          requests.mock.calls.some(
            ({ arguments: args }) =>
              args[0] === minimapElement &&
              args[1] === first &&
              args[2] === last &&
              Number.isFinite(args[3]?.maxColumns),
          ),
        );
        assert.equal(minimapElement.drawLines.mock.callCount(), 0);
        assert.equal(reads.mock.callCount(), 0);
        pane.activateItem(other);
        await waitForPaint(() => !minimapElement.layoutVisible, "the minimap to hide again");
      }
    });

    it("reconciles an editor height published after the canvas has already resized", async (t) => {
      editor.setText("text\n".repeat(2400));
      await settle();
      const height = editorElement.getHeight();
      assert.ok(height > 0);
      const read = t.mock.method(editorElement, "getHeight", () => height / 2);
      minimapElement.forceUpdateNow();
      const indicator = () => parseFloat(minimapElement.visibleArea.style.height);
      const previous = indicator();
      read.mock.restore();
      const expected = Math.round(minimap.measureViewport().visibleAreaHeight);
      assert.ok(previous < expected);
      const update = t.mock.method(minimapElement, "update");
      const publish = () =>
        editorElement.emitter.emit("did-change-scroll-geometry", { verticalTrackSize: height });
      publish();
      assert.equal(indicator(), expected);
      assert.equal(update.mock.callCount(), 1);
      publish();
      assert.equal(update.mock.callCount(), 1);
    });

    it("does not read or paint the intermediate box during a connected pane move", async (t) => {
      await settle();
      const read = t.mock.getter(minimapElement, "clientWidth");
      const update = t.mock.method(minimapElement, "update");
      minimapElement.connectedMoveCallback();
      assert.equal(read.mock.callCount(), 0);
      assert.equal(update.mock.callCount(), 0);
      await settle();
      assert.ok(update.mock.callCount() > 0);
      assert.equal(
        parseFloat(minimapElement.visibleArea.style.height),
        Math.round(minimap.measureViewport().visibleAreaHeight),
      );
    });

    it("draws once when editor geometry arrives before the canvas resize notification", async (t) => {
      editor.setText("text\n".repeat(2400));
      await settle();
      const height = editorElement.getHeight();
      const canvasHeight = minimapElement.clientHeight;
      assert.ok(height > 0 && canvasHeight > 0);
      const editorRead = t.mock.method(editorElement, "getHeight", () => height / 2);
      const mapRead = t.mock.getter(minimapElement, "clientHeight", () =>
        Math.floor(canvasHeight / 2),
      );
      minimapElement.measureHeightAndWidth(false, true);
      editorRead.mock.restore();
      mapRead.mock.restore();
      const update = t.mock.method(minimapElement, "update");
      editorElement.emitter.emit("did-change-scroll-geometry", { verticalTrackSize: height });
      minimapElement.measureHeightAndWidth(false, false);
      assert.equal(update.mock.callCount(), 1);
      assert.equal(minimapElement.height, canvasHeight);
      assert.equal(
        parseFloat(minimapElement.visibleArea.style.height),
        Math.round(minimap.measureViewport().visibleAreaHeight),
      );
    });

    it("keeps the visible area aligned after splitting and closing a lower pane", async () => {
      editor.setText("text\n".repeat(2400));
      const pane = lumine.workspace.paneForItem(editor);
      await settle();
      editorElement.setScrollTop(Math.round(editorElement.getMaxScrollTop() * 0.49));
      await settle();
      const indicator = () => parseFloat(minimapElement.visibleArea.style.height);
      const original = indicator();
      const bottom = pane.splitDown();
      try {
        await settle();
        assert.ok(indicator() < original);
        assert.equal(indicator(), Math.round(minimap.measureViewport().visibleAreaHeight));
      } finally {
        bottom.destroy();
      }
      await settle();
      assert.equal(indicator(), original);
      assert.equal(indicator(), Math.round(minimap.measureViewport().visibleAreaHeight));
    });

    it("keeps an independently scrolled minimap at the same rows on tab return", async () => {
      const pane = lumine.workspace.paneForItem(editor);
      editor.setText("text\n".repeat(1200));
      lumine.config.set("minimap.independentMinimapScroll", true);
      await settle();
      minimap.setScrollTop(1200);
      await settle();
      const first = minimapElement.offscreenFirstRow;
      assert.ok(first > 0);
      await lumine.workspace.open();
      await waitForPaint(() => !minimapElement.layoutVisible, "the independent map to hide");
      pane.activateItem(editor);
      await waitForPaint(() => minimapElement.layoutVisible, "the independent map to return");
      assert.equal(minimap.getScrollTop(), 1200);
      assert.equal(minimapElement.offscreenFirstRow, first);
    });

    it("releases hidden highlighting and displays the edited text on the first same-size reveal", async (t) => {
      const pane = lumine.workspace.paneForItem(editor);
      const requests = t.mock.method(editor, "requestHighlightingForScreenRows");
      const hasInk = () => {
        const { canvas, context } = minimapElement.tokensLayer;
        const { data } = context.getImageData(0, 0, canvas.width, 16);
        return data.some((value, i) => i % 4 === 3 && value > 0);
      };
      await settle();
      minimapElement.forceUpdateNow();
      assert.equal(hasInk(), true);
      await lumine.workspace.open();
      await waitForPaint(() => !minimapElement.layoutVisible, "the original minimap to hide");
      globalThis.assertCalledWith(requests, minimapElement, 0, 0);
      const paint = t.mock.method(minimapElement, "update");
      editor.setText("\n".repeat(60));
      minimap.flushChanges();
      await settle();
      assert.equal(minimapElement.pendingChanges.length, 0);
      assert.equal(paint.mock.callCount(), 0);
      let firstPaint;
      const observer = new ResizeObserver(() => {
        if (minimapElement.clientWidth > 0) firstPaint ??= hasInk();
      });
      observer.observe(minimapElement);
      try {
        pane.activateItem(editor);
        await waitForPaint(() => firstPaint != null, "the first minimap measurement on reveal");
        assert.equal(firstPaint, false);
      } finally {
        observer.disconnect();
      }
    });
  });

  describe("minimap:toggle", () => {
    it("removes the minimap element and restores it on the next toggle", async () => {
      lumine.commands.dispatch(workspaceElement, "minimap:toggle");
      await waitForPaint(() => !findMinimapElement(), "the minimap element to detach");
      assert.equal(findMinimapElement(), null);
      assert.equal(editorElement.hasAttribute("with-minimap"), false);

      lumine.commands.dispatch(workspaceElement, "minimap:toggle");
      await waitForPaint(() => findMinimapElement(), "the minimap element to re-attach");
      assert.notEqual(findMinimapElement(), null);
      assert.equal(editorElement.getAttribute("with-minimap"), "right");
    });

    it("makes the editors measure around a minimap that comes back", async () => {
      const { component } = editorElement;
      lumine.commands.dispatch(workspaceElement, "minimap:toggle");
      await waitForPaint(() => !findMinimapElement(), "the minimap element to detach");
      await waitForPaint(
        () => component.getClientContainerWidth() === clientContainerWidth(component),
        "the editor to settle on its full width",
      );
      const fullWidth = component.getClientContainerWidth();
      await settle();

      lumine.commands.dispatch(workspaceElement, "minimap:toggle");
      await waitForPaint(() => findMinimapElement(), "the minimap element to re-attach");

      await waitForPaint(
        () =>
          component.getClientContainerWidth() < fullWidth &&
          component.getClientContainerWidth() === clientContainerWidth(component),
        "the editor to settle around the minimap",
      );
      assert.equal(component.getClientContainerWidth(), clientContainerWidth(component));
    });
  });

  describe("deactivation", () => {
    it("removes all minimap elements", async () => {
      await lumine.packages.deactivatePackage("minimap");
      assert.equal(findMinimapElement(), null);
    });

    it("makes the editors re-measure the width the minimap gave back", async () => {
      // The minimap only ever resizes the client container the editor measures, never the
      // `lumine-text-editor` element itself, so an editor that does not pick the width back up keeps
      // rendering short of its right edge until the pane is resized.
      const { component } = editorElement;
      await waitForPaint(() => minimapElement.isVisible(), "the minimap element to become visible");
      await waitForPaint(
        () => component.getClientContainerWidth() === clientContainerWidth(component),
        "the editor to settle on the width left by the minimap",
      );
      const widthWithMinimap = component.getClientContainerWidth();
      assert.ok(widthWithMinimap < editorElement.offsetWidth);
      await settle();

      await lumine.packages.deactivatePackage("minimap");

      await waitForPaint(
        () => component.getClientContainerWidth() > widthWithMinimap,
        "the editor to re-measure without the minimap",
      );
      assert.equal(component.getClientContainerWidth(), clientContainerWidth(component));
    });
  });

  describe("rendering", () => {
    function expectFreshPixels() {
      const { canvas } = minimapElement.tokensLayer;
      // Repeated readback can switch Chromium's rendering backend and change
      // antialiasing between the two draws. Read a copy instead.
      const copy = document.createElement("canvas");
      copy.width = canvas.width;
      copy.height = canvas.height;
      const context = copy.getContext("2d", { willReadFrequently: true });
      context.globalCompositeOperation = "copy";
      const pixels = () => {
        context.drawImage(canvas, 0, 0);
        return context.getImageData(0, 0, canvas.width, canvas.height).data;
      };
      const partial = pixels();
      minimapElement.forceUpdateNow();
      const fresh = pixels();
      const mismatch = partial.findIndex((value, i) => value !== fresh[i]);
      assert.equal(
        mismatch,
        -1,
        `Canvas ${canvas.width} × ${canvas.height}, expected ${fresh[mismatch]}, got ${partial[mismatch]}`,
      );
    }

    it("reads editor geometry once per frame, including at the scroll origin", async (t) => {
      await settle();
      editorElement.setScrollTop(0);
      const position = t.mock.method(minimap, "getScrollTop");
      const editorPosition = t.mock.method(minimap.adapter, "computeScrollTop");
      const count = t.mock.method(editor, "getScreenLineCount");
      const ratio = t.mock.method(minimap, "getDevicePixelRatio");
      minimapElement.forceUpdateNow();
      for (const read of [position, editorPosition, count, ratio]) {
        assert.equal(read.mock.callCount(), 1);
      }
      const top = minimapElement.visibleArea.style.top;
      editorElement.setScrollTop(40);
      minimapElement.update();
      assert.notEqual(minimapElement.visibleArea.style.top, top);
      assert.equal(position.mock.callCount(), 2);
      assert.equal(editorPosition.mock.callCount(), 2);
    });

    it("replaces transparent rows in the existing backing store when the token limit changes", async (t) => {
      editor.setText("null\n");
      await settle();
      const invisibles = {};
      t.mock.method(editor, "getInvisibles", () => invisibles);
      const layer = minimapElement.tokensLayer;
      const reset = t.mock.method(layer, "resetOffscreenSize");
      const alpha = () => layer.offscreenContext.getImageData(0, 0, 1, 1).data[3];
      minimapElement.forceUpdateNow();
      assert.ok(alpha() > 0);
      const tokens = t.mock.method(editor, "tokensForScreenRow");
      lumine.config.set("minimap.maxTokensInOneLine", 0);
      minimapElement.update();
      assert.equal(alpha(), 0);
      assert.equal(tokens.mock.callCount(), 0);
      lumine.config.unset("minimap.maxTokensInOneLine");
      minimapElement.update();
      assert.ok(alpha() > 0);
      assert.equal(reset.mock.callCount(), 0);
    });

    it("normalizes screen change batches and ignores offscreen color updates", async (t) => {
      editor.setText("line\n".repeat(2000));
      await waitForPaint(() => minimapElement.isVisible(), "the minimap element to become visible");
      await settle();
      minimap.flushChanges();
      minimapElement.forceUpdateNow();
      minimapElement.drawLines.mock.resetCalls();
      const { Range } = require("lumine");
      const changed = [];
      const subscription = minimap.onDidChange((change) => changed.push(change));
      const emit = (first, last) =>
        editor.displayLayer.emitter.emit("did-change", [
          {
            oldRange: new Range([first, 0], [last, 0]),
            newRange: new Range([first, 0], [last, 0]),
            origin: "highlight",
          },
        ]);
      try {
        emit(1800, 1810);
        minimap.flushChanges();
        minimapElement.updateCanvas();
        assert.deepEqual(changed, [{ start: 1800, end: 1810, screenDelta: 0, bufferDelta: 0 }]);
        assert.equal(minimapElement.drawLines.mock.callCount(), 0);
        t.mock.method(editor, "tokensForScreenRow");
        emit(5, 6);
        minimap.flushChanges();
        minimapElement.updateCanvas();
        assert.equal(minimapElement.drawLines.mock.callCount(), 1);
        const rows = globalThis.callArgs(editor.tokensForScreenRow).map((args) => args[0]);
        assert.deepEqual(rows, [5, 6]);

        // Fractional pixels bypass the tile cache, exposing redundant gap reads.
        t.mock.method(minimap, "getDevicePixelRatio", () => 1.5);
        minimapElement.updateCanvasesSize(minimapElement.width);
        minimapElement.forceUpdateNow();
        editor.tokensForScreenRow.mock.resetCalls();
        emit(5, 6);
        emit(8, 8);
        minimap.flushChanges();
        minimapElement.updateCanvas();
        assert.deepEqual(
          globalThis.callArgs(editor.tokensForScreenRow).map(([row]) => row),
          [5, 6, 8],
        );
        expectFreshPixels();
      } finally {
        subscription.dispose();
      }
    });

    it("matches a fresh draw after a batch shifts rows in both directions", async () => {
      editor.setText(Array.from({ length: 60 }, (_, row) => "x".repeat(row + 1)).join("\n"));
      await settle();
      minimap.flushChanges();
      minimapElement.forceUpdateNow();
      editor.setTextInBufferRange(
        [
          [4, 0],
          [4, 0],
        ],
        "new\nnew\n",
      );
      editor.setTextInBufferRange(
        [
          [12, 0],
          [15, 0],
        ],
        "",
      );
      editor.setTextInBufferRange(
        [
          [2, 0],
          [2, 1],
        ],
        "more",
      );
      minimap.flushChanges();
      minimapElement.update();
      expectFreshPixels();
    });

    it("applies deferred edits once when a fresh draw precedes the redraw timer", async () => {
      await settle();
      lumine.config.set("minimap.redrawDelay", 300);
      minimapElement.forceUpdateNow();
      editor.setTextInBufferRange(
        [
          [0, 0],
          [0, 0],
        ],
        "new\n",
      );
      assert.ok(minimap.pendingChangeEvents.length > 0);
      minimapElement.forceUpdateNow();
      assert.equal(minimap.pendingChangeEvents.length, 0);
      minimapElement.drawLines.mock.resetCalls();
      minimap.flushChanges();
      minimapElement.update();
      assert.equal(minimapElement.drawLines.mock.callCount(), 0);
      expectFreshPixels();
    });

    it("keeps the raster aligned after scrolling or shifting rows by half a device pixel", async (t) => {
      editor.setText("text\n".repeat(1000));
      await settle();
      t.mock.method(minimap, "getDevicePixelRatio", () => 1.5);
      const scroll = t.mock.method(minimap, "getScrollTop", () => 0);
      minimapElement.updateCanvasesSize(minimapElement.width);
      minimapElement.forceUpdateNow();
      const scrollTop = minimap.getLineHeight();
      scroll.mock.mockImplementation(() => scrollTop);
      minimapElement.update();
      expectFreshPixels();
      editor.setTextInBufferRange(
        [
          [4, 0],
          [4, 0],
        ],
        "extra\n",
      );
      minimap.flushChanges();
      minimapElement.update();
      expectFreshPixels();
    });

    it("restores the bottom row when a scroll exposes its clipped pixels", async (t) => {
      editor.setText("text\n".repeat(1000));
      await settle();
      t.mock.method(minimap, "getDevicePixelRatio", () => 1);
      t.mock.method(minimap, "getScreenHeight", () => 301);
      const scroll = t.mock.method(minimap, "getScrollTop", () => 2.5);
      minimapElement.setCanvasesSize(120, 304);
      minimapElement.forceUpdateNow();
      scroll.mock.mockImplementation(() => 5.5);
      minimapElement.update();
      expectFreshPixels();
    });

    it("clamps independent scrolling when edits shorten the document below the editor", async () => {
      editor.setText("text\n".repeat(1000));
      await settle();
      lumine.config.set("minimap.independentMinimapScroll", true);
      minimap.setScrollTop(1500);
      minimapElement.update();
      assert.ok(minimapElement.offscreenFirstRow > 0);
      editor.setText("text\n".repeat(10));
      minimap.flushChanges();
      minimapElement.update();
      assert.equal(minimap.getScrollTop(), 0);
      assert.equal(minimapElement.offscreenFirstRow, 0);
      expectFreshPixels();
    });

    it("is visible and sized within the editor", async () => {
      await waitForPaint(() => minimapElement.isVisible(), "the minimap element to become visible");
      assert.ok(minimapElement.offsetWidth > 0);
      assert.ok(minimapElement.offsetHeight > 0);
    });

    it("redraws the canvas when the buffer changes", async () => {
      await waitForPaint(() => minimapElement.isVisible(), "the minimap element to become visible");
      await waitForPaint(() => minimapElement.drawLines.mock.callCount() > 0, "an initial draw");

      minimapElement.drawLines.mock.resetCalls();
      editor.setTextInBufferRange(
        [
          [0, 0],
          [0, 0],
        ],
        "some new text ",
      );

      await waitForPaint(
        () => minimapElement.drawLines.mock.callCount() > 0,
        "a redraw after the edit",
      );
      assert.ok(minimapElement.drawLines.mock.callCount() > 0);
    });

    it("moves the viewport indicator without rewriting unchanged canvas pixels", async (t) => {
      await waitForPaint(() => minimapElement.isVisible(), "the minimap element to become visible");
      await settle();
      minimapElement.forceUpdateNow();
      const { canvas, context } = minimapElement.tokensLayer;
      const before = Array.from(context.getImageData(0, 0, canvas.width, canvas.height).data);
      const top = parseFloat(minimapElement.visibleArea.style.top);
      minimapElement.drawLines.mock.resetCalls();
      t.mock.method(minimapElement.tokensLayer, "clearCanvas");
      t.mock.method(minimapElement.tokensLayer, "copyToOffscreen");
      t.mock.method(minimapElement.markers, "draw");

      editorElement.setScrollTop(40);
      minimapElement.update();

      assert.ok(parseFloat(minimapElement.visibleArea.style.top) > top);
      assert.equal(minimapElement.drawLines.mock.callCount(), 0);
      assert.equal(minimapElement.tokensLayer.clearCanvas.mock.callCount(), 0);
      assert.equal(minimapElement.tokensLayer.copyToOffscreen.mock.callCount(), 0);
      assert.equal(minimapElement.markers.draw.mock.callCount(), 0);
      assert.deepEqual(
        Array.from(context.getImageData(0, 0, canvas.width, canvas.height).data),
        before,
      );
    });

    it("moves tokens and markers together through fractional rows without repainting", async (t) => {
      editor.setText("row with content\n".repeat(1000));
      await settle();
      const scroll = t.mock.method(minimap, "getScrollTop", () => 30.25);
      minimapElement.update();
      t.mock.method(minimapElement.tokensLayer, "copyToOffscreen");
      t.mock.method(minimapElement.markers, "draw");
      const layer = minimapElement.tokensLayer.canvas.parentElement;
      const origin = () => new DOMMatrix(getComputedStyle(layer).transform).m42;
      const lineHeight = minimap.getLineHeight();
      const firstRow = minimap.getFirstVisibleScreenRow();
      assert.notEqual(layer, minimapElement);
      assert.equal(minimapElement.markers.element.parentElement, layer);
      assert.ok(isCloseTo(origin() - firstRow * lineHeight, -30.25, 5));

      scroll.mock.mockImplementation(() => 30.75);
      minimapElement.update();
      assert.ok(isCloseTo(origin() - firstRow * lineHeight, -30.75, 5));
      assert.equal(minimapElement.tokensLayer.copyToOffscreen.mock.callCount(), 0);
      assert.equal(minimapElement.markers.draw.mock.callCount(), 0);

      const nextScrollTop = 30.25 + lineHeight;
      scroll.mock.mockImplementation(() => nextScrollTop);
      minimapElement.update();
      assert.ok(
        isCloseTo(
          origin() - minimap.getFirstVisibleScreenRow() * lineHeight,
          -30.25 - lineHeight,
          5,
        ),
      );
    });

    it("does not rewrite unchanged canvas styles while the viewport moves", async () => {
      await waitForPaint(() => minimapElement.isVisible(), "the minimap element to become visible");
      await settle();
      minimapElement.forceUpdateNow();
      const canvas = minimapElement.tokensLayer.canvas;
      const observer = new MutationObserver(() => {});
      observer.observe(canvas, { attributes: true, attributeFilter: ["style"] });
      try {
        const previousTop = minimapElement.visibleArea.style.top;
        for (const top of [20, 40, 60]) {
          editorElement.setScrollTop(top);
          minimapElement.update();
        }
        assert.equal(observer.takeRecords().length, 0);
        assert.notEqual(minimapElement.visibleArea.style.top, previousTop);
      } finally {
        observer.disconnect();
      }
    });

    it("reconciles external inline changes and changed transforms after a cached update", async () => {
      await waitForPaint(() => minimapElement.isVisible(), "the minimap element to become visible");
      await settle();
      minimapElement.forceUpdateNow();
      const canvas = minimapElement.tokensLayer.canvas;
      const previous = canvas.style.cssText;
      canvas.style.color = "red";
      minimapElement.update();
      assert.equal(canvas.style.cssText, previous);
      minimapElement.useHardwareAcceleration = !minimapElement.useHardwareAcceleration;
      minimapElement.update();
      assert.notEqual(canvas.style.cssText, previous);
      const observer = new MutationObserver(() => {});
      observer.observe(canvas, { attributes: true, attributeFilter: ["style"] });
      try {
        minimapElement.update();
        assert.equal(observer.takeRecords().length, 0);
      } finally {
        observer.disconnect();
      }
    });

    it("keeps deferred row edits out of geometry-only frames until their redraw delay expires", async (t) => {
      await waitForPaint(() => minimapElement.isVisible(), "the minimap element to become visible");
      await settle();
      lumine.config.set("minimap.redrawDelay", 300);
      minimapElement.forceUpdateNow();
      const { canvas, context } = minimapElement.tokensLayer;
      const pixels = () => Array.from(context.getImageData(0, 0, canvas.width, canvas.height).data);
      const before = pixels();
      t.mock.method(minimapElement.tokensLayer, "copyToOffscreen");

      try {
        editor.setTextInBufferRange(
          [
            [2, 0],
            [2, 0],
          ],
          "new row\n",
        );
        editorElement.setScrollTop(40);
        minimapElement.update();

        assert.ok(minimap.pendingChangeEvents.length > 0);
        assert.equal(minimapElement.tokensLayer.copyToOffscreen.mock.callCount(), 0);
        assert.deepEqual(pixels(), before);

        minimap.flushChanges();
        minimapElement.update();
        assert.ok(minimapElement.tokensLayer.copyToOffscreen.mock.callCount() > 0);
        const after = pixels();
        assert.notDeepEqual(after, before);
        minimapElement.forceUpdateNow();
        assert.deepEqual(pixels(), after);
      } finally {
        lumine.config.set("minimap.redrawDelay", 0);
      }
    });

    it("redraws newly exposed minimap rows and repaints explicit invalidations", async () => {
      await waitForPaint(() => minimapElement.isVisible(), "the minimap element to become visible");
      await settle();
      editor.setText(Array.from({ length: 1000 }, (_, i) => `line ${i}`).join("\n"));
      await settle();
      minimapElement.forceUpdateNow();
      const firstRow = minimapElement.offscreenFirstRow;
      minimapElement.drawLines.mock.resetCalls();

      editorElement.setScrollTop(800);
      minimapElement.update();

      assert.ok(minimapElement.offscreenFirstRow > firstRow);
      assert.ok(minimapElement.drawLines.mock.callCount() > 0);
      minimapElement.drawLines.mock.resetCalls();
      minimapElement.forceUpdateNow();
      assert.ok(minimapElement.drawLines.mock.callCount() > 0);
    });

    it("redraws a reset backing store even when its dimensions did not change", async () => {
      await waitForPaint(() => minimapElement.isVisible(), "the minimap element to become visible");
      await settle();
      minimapElement.forceUpdateNow();
      const { width, height } = minimapElement.tokensLayer.getSize();
      const { context } = minimapElement.tokensLayer;
      const before = Array.from(context.getImageData(0, 0, width, height).data);
      minimapElement.drawLines.mock.resetCalls();

      minimapElement.setCanvasesSize(width, height);
      minimapElement.updateCanvas();

      assert.ok(minimapElement.drawLines.mock.callCount() > 0);
      assert.deepEqual(Array.from(context.getImageData(0, 0, width, height).data), before);
    });

    it("bounds token materialization to the canvas width on very long rows", async (t) => {
      editor.setText("x".repeat(100000));
      editor.update({ softWrapped: false, unwrappedLineLengthLimit: Infinity });
      await waitForPaint(() => minimapElement.isVisible(), "the minimap element to become visible");
      await settle();
      const original = editor.tokensForScreenRow.bind(editor);
      const tokens = t.mock.method(editor, "tokensForScreenRow", (row, options) => {
        assert.equal(Number.isFinite(options.maxColumns), true);
        const result = original(row, options);
        assert.ok(
          result.reduce((length, token) => length + token.text.length, 0) <= options.maxColumns,
        );
        return result;
      });
      const ratio = t.mock.method(minimap, "getDevicePixelRatio", () => 1);
      const highlighting = t.mock.method(editor, "requestHighlightingForScreenRows");
      for (const scale of [1, 1.5]) {
        ratio.mock.mockImplementation(() => scale);
        minimapElement.updateCanvasesSize(minimapElement.width);
        minimapElement.forceUpdateNow();
        assert.ok(tokens.mock.callCount() > 0);
        const width = minimapElement.tokensLayer.getSize().width;
        assert.equal(
          tokens.mock.calls.at(-1).arguments[1].maxColumns,
          Math.ceil(width / (minimap.getCharWidth() * scale)) + 1,
        );
        assert.deepEqual(highlighting.mock.calls.at(-1).arguments, [
          minimapElement,
          minimapElement.offscreenFirstRow,
          minimapElement.offscreenLastRow,
          { maxColumns: tokens.mock.calls.at(-1).arguments[1].maxColumns },
        ]);
        tokens.mock.resetCalls();
      }
    });

    it("does not reset an unchanged canvas on a scaled display", async (t) => {
      await waitForPaint(() => minimapElement.isVisible(), "the minimap element to become visible");
      await settle();
      t.mock.method(minimap, "getDevicePixelRatio", () => 1.5);
      minimapElement.updateCanvasesSize(minimapElement.width);
      minimapElement.forceUpdateNow();
      t.mock.method(minimapElement, "setCanvasesSize");
      minimapElement.drawLines.mock.resetCalls();

      minimapElement.updateCanvasesSize(minimapElement.width);
      minimapElement.updateCanvas();

      assert.equal(minimapElement.setCanvasesSize.mock.callCount(), 0);
      assert.equal(minimapElement.drawLines.mock.callCount(), 0);
    });

    it("refreshes the backing resolution when scale changes without a CSS resize", async (t) => {
      await waitForPaint(() => minimapElement.isVisible(), "the minimap element to become visible");
      await settle();
      minimapElement.forceUpdateNow();
      const before = minimapElement.tokensLayer.getSize();
      t.mock.method(minimap, "getDevicePixelRatio", () => 1.5);
      minimapElement.drawLines.mock.resetCalls();

      minimapElement.measureHeightAndWidth(false, false);

      const after = minimapElement.tokensLayer.getSize();
      assert.equal(after.width, Math.trunc(minimapElement.width * 1.5));
      assert.equal(
        after.height,
        Math.trunc((minimapElement.height + minimap.getLineHeight()) * 1.5),
      );
      assert.notDeepEqual(after, before);
      assert.ok(minimapElement.drawLines.mock.callCount() > 0);
    });

    it("scrolls the editor when the canvas is pressed", async (t) => {
      await waitForPaint(() => minimapElement.isVisible(), "the minimap element to become visible");
      t.mock.method(minimap, "setTextEditorScrollTop", () => {});

      const canvas = minimapElement.getFrontCanvas();
      const { top, left } = canvas.getBoundingClientRect();
      canvas.dispatchEvent(
        new MouseEvent("mousedown", {
          button: 0,
          bubbles: true,
          clientX: Math.round(left) + 2,
          clientY: Math.round(top) + 20,
        }),
      );

      assert.ok(minimap.setTextEditorScrollTop.mock.callCount() > 0);
    });

    it("hit-tests the visible fraction of a canvas row after scrolling", async (t) => {
      await settle();
      const lineHeight = minimap.getLineHeight();
      const scrollOffset = lineHeight * 10 + lineHeight * 0.75;
      t.mock.method(minimap, "getScrollTop", () => scrollOffset);
      t.mock.method(minimap, "setTextEditorScrollTop", () => {});
      const pixel = t.mock.method(editorElement, "pixelPositionForScreenPosition");
      minimapElement.canvasLeftMousePressed(
        minimapElement.getBoundingClientRect().top + lineHeight * 0.5,
      );
      globalThis.assertCalledWith(pixel, [11, 0]);
    });
  });

  describe("editor scroll metrics", () => {
    it("keeps a leading block at the start of the overview", async () => {
      const block = document.createElement("div");
      block.style.height = "80px";
      const marker = editor.markBufferPosition([0, 0]);
      const decoration = editor.decorateMarker(marker, {
        type: "block",
        position: "before",
        item: block,
      });
      try {
        await settle();
        editorElement.component.setScrollTop(40);
        minimap.adapter.clearCache();
        assert.equal(minimap.adapter.getScrollTop(), 0);
      } finally {
        decoration.destroy();
        marker.destroy();
      }
    });

    it("keeps block-aware scroll coordinates while the destination tile is not mounted", async () => {
      editor.setText("row\n".repeat(1000));
      const block = document.createElement("div");
      block.style.height = "80px";
      const marker = editor.markBufferPosition([0, 0]);
      const decoration = editor.decorateMarker(marker, {
        type: "block",
        position: "before",
        item: block,
      });
      try {
        await settle();
        const component = editorElement.component;
        const lineHeight = editor.getLineHeightInPixels();
        component.setScrollTop(component.pixelPositionAfterBlocksForRow(600) + 3.25);
        assert.equal(component.renderedScreenLineForRow(600), undefined);
        minimap.adapter.clearCache();
        const beforePaint = minimap.adapter.getScrollTop();
        component.updateSync();
        minimap.adapter.clearCache();
        assert.ok(isCloseTo(beforePaint, 600 * lineHeight + 3.25, 5));
        assert.ok(isCloseTo(minimap.adapter.getScrollTop(), beforePaint, 5));
      } finally {
        decoration.destroy();
        marker.destroy();
      }
    });

    it("keeps block-aware vertical scroll reads independent of horizontal measurements", async (t) => {
      await waitForPaint(() => minimapElement.isVisible(), "the minimap element to become visible");
      const block = document.createElement("div");
      block.style.height = "40px";
      const marker = editor.markBufferPosition([0, 0]);
      const decoration = editor.decorateMarker(marker, {
        type: "block",
        position: "before",
        item: block,
      });
      await settle();
      const component = editorElement.component;
      editorElement.setScrollTop(component.pixelPositionAfterBlocksForRow(8) + 3.25);
      await settle();
      component.horizontalPixelPositionsByScreenLineId.clear();
      minimap.adapter.clearCache();
      t.mock.method(component, "updateSync");
      t.mock.method(editorElement, "pixelPositionForScreenPosition");

      const firstRow = editorElement.getFirstVisibleScreenRow();
      const expected =
        firstRow * editor.getLineHeightInPixels() +
        editorElement.getScrollTop() -
        component.pixelPositionAfterBlocksForRow(firstRow);
      assert.ok(isCloseTo(minimap.adapter.getScrollTop(), expected, 5));
      assert.equal(editorElement.pixelPositionForScreenPosition.mock.callCount(), 0);
      assert.equal(component.updateSync.mock.callCount(), 0);
      decoration.destroy();
      marker.destroy();
    });
  });

  describe("style changes", () => {
    let styleSheets;

    function addStyleSheet(source) {
      const disposable = lumine.styles.addStyleSheet(source);
      styleSheets.push(disposable);
      return disposable;
    }

    // The colors the minimap paints with are read from the DOM once and cached, by the drawing
    // loop that is spied on here; seed the cache the way a draw does.
    function readEditorColor() {
      return styleReader.retrieveStyleFromDom([".editor"], "color", editorElement);
    }

    function tokensLayerPixels() {
      const { canvas } = minimapElement.tokensLayer;
      return canvas.getContext("2d").getImageData(0, 0, canvas.width, canvas.height).data;
    }

    function tokensLayerHasInk() {
      const data = tokensLayerPixels();
      for (let i = 3; i < data.length; i += 4) {
        if (data[i] > 0) {
          return true;
        }
      }
      return false;
    }

    // Tokens are drawn as filled rectangles, so their color lands on the canvas exactly. Only the
    // edges are blended, and an interior pixel is enough to tell which palette painted them.
    function tokensLayerHasColor(r, g, b) {
      const data = tokensLayerPixels();
      for (let i = 0; i < data.length; i += 4) {
        if (data[i] === r && data[i + 1] === g && data[i + 2] === b && data[i + 3] > 0) {
          return true;
        }
      }
      return false;
    }

    beforeEach(async (t) => {
      styleSheets = [];
      await waitForPaint(() => minimapElement.isVisible(), "the minimap element to become visible");
      readEditorColor();
      t.mock.method(minimapElement, "forceUpdateNow", () => {});
    });

    afterEach(() => {
      for (const disposable of styleSheets) {
        disposable.dispose();
      }
      document.documentElement.removeAttribute("ui-variant");
    });

    it("re-reads the colors in the same task as the style change", async () => {
      // A theme switch attaches its stylesheets inside a View Transition and the window cross-fades
      // from there, so a minimap that waits on a timer only paints its new colors once the fade is
      // over. The update is coalesced on a microtask instead, not debounced.
      addStyleSheet("lumine-text-editor .editor { color: rgb(12, 34, 56); }");

      await null;
      assert.ok(minimapElement.forceUpdateNow.mock.callCount() > 0);
      assert.equal(readEditorColor(), "rgb(12, 34, 56)");
    });

    it("repaints the canvas in the same task, without waiting for a frame", async () => {
      // The other expectations here stop at the call. This one follows it through to the pixels,
      // which is where the frame that `requestAnimationFrame` used to cost would show up: the
      // transition has snapshotted the window by then, and the minimap fades in holding the old
      // palette.
      // With the code highlights off the tokens are drawn in the editor's own color, which is the
      // one this block restyles; with them on they take their color from each token's own scopes.
      // At full opacity that color reaches the canvas unpremultiplied, so it can be matched exactly.
      lumine.config.set("minimap.displayCodeHighlights", false);
      lumine.config.set("minimap.textOpacity", 1);
      minimapElement.forceUpdateNow.mock.restore();
      await waitForPaint(() => tokensLayerHasInk(), "the minimap to paint its tokens");
      assert.equal(tokensLayerHasColor(12, 34, 56), false);

      addStyleSheet("lumine-text-editor .editor { color: rgb(12, 34, 56); }");
      await null;

      assert.equal(tokensLayerHasColor(12, 34, 56), true);
    });

    it("redraws once for a burst of style changes", async () => {
      addStyleSheet("lumine-text-editor .editor { color: rgb(12, 34, 56); }");
      addStyleSheet("lumine-text-editor .editor { color: rgb(65, 43, 21); }");

      await null;
      assert.equal(minimapElement.forceUpdateNow.mock.callCount(), 1);
      assert.equal(readEditorColor(), "rgb(65, 43, 21)");
    });

    it("repaints changed markers without discarding verified token colors", async (t) => {
      t.mock.method(minimapElement, "markerStylesChanged", () => true);
      const invalidate = t.mock.method(styleReader, "invalidateDOMStylesCache");
      const color = readEditorColor();
      addStyleSheet("lumine-text-editor .unrelated-to-syntax {color: rgb(7, 8, 9);}");
      await null;
      assert.equal(minimapElement.forceUpdateNow.mock.callCount(), 1);
      assert.equal(invalidate.mock.callCount(), 0);
      const compute = t.mock.method(styleReader, "computeStyleFromDom");
      assert.equal(readEditorColor(), color);
      assert.equal(compute.mock.callCount(), 0);
    });

    it("leaves the minimaps alone when the new styles move none of its colors", async () => {
      // These subscriptions fire for every stylesheet attached anywhere in the window.
      addStyleSheet("lumine-text-editor .some-other-package { color: rgb(12, 34, 56); }");

      await null;
      assert.equal(minimapElement.forceUpdateNow.mock.callCount(), 0);
    });

    it("redraws for a restyle that changes no stylesheet at all", async () => {
      // A theme variant can be nothing more than an attribute on the document root: it is applied
      // through `lumine.themes.updateAppearance`, which adds and removes no style element. The
      // variable event covers that cascade change alongside ordinary stylesheet changes.
      addStyleSheet('[ui-variant="pure"] lumine-text-editor .editor { color: rgb(12, 34, 56); }');
      await null;
      assert.equal(minimapElement.forceUpdateNow.mock.callCount(), 0);

      await lumine.themes.updateAppearance(() =>
        document.documentElement.setAttribute("ui-variant", "pure"),
      );

      assert.ok(minimapElement.forceUpdateNow.mock.callCount() > 0);
      assert.equal(readEditorColor(), "rgb(12, 34, 56)");
    });
  });

  describe("configuration", () => {
    it("moves the minimap to the left when displayMinimapOnLeft is enabled", () => {
      lumine.config.set("minimap.displayMinimapOnLeft", true);
      assert.equal(minimapElement.classList.contains("left"), true);
      assert.equal(editorElement.getAttribute("with-minimap"), "left");

      lumine.config.set("minimap.displayMinimapOnLeft", false);
      assert.equal(minimapElement.classList.contains("left"), false);
      assert.equal(editorElement.getAttribute("with-minimap"), "right");
    });

    it("applies the character size settings to the minimap metrics", () => {
      lumine.config.set("minimap.charWidth", 2);
      lumine.config.set("minimap.charHeight", 4);
      lumine.config.set("minimap.interline", 2);

      assert.equal(minimap.getCharWidth(), 2);
      assert.equal(minimap.getCharHeight(), 4);
      assert.equal(minimap.getInterline(), 2);
      assert.equal(minimap.getLineHeight(), 6);
    });

    it("keeps fractional overrides and restores configured dimensions for invalid sizes", () => {
      lumine.config.set("minimap.charWidth", 2);
      lumine.config.set("minimap.charHeight", 4);
      lumine.config.set("minimap.interline", 1);
      minimap.setCharWidth(0.5);
      minimap.setCharHeight(0.5);
      minimap.setInterline(0.5);
      assert.equal(minimap.getCharWidth(), 0.5);
      assert.equal(minimap.getLineHeight(), 1);
      assert.doesNotThrow(() => minimapElement.forceUpdateNow());
      minimap.setCharWidth(NaN);
      minimap.setCharHeight(0);
      minimap.setInterline(-1);
      assert.equal(minimap.getCharWidth(), 2);
      assert.equal(minimap.getLineHeight(), 5);
      assert.doesNotThrow(() => minimapElement.forceUpdateNow());
    });

    it("applies the devicePixelRatioRounding setting", () => {
      lumine.config.set("minimap.devicePixelRatioRounding", false);
      assert.equal(minimap.getDevicePixelRatio(), window.devicePixelRatio);

      lumine.config.set("minimap.devicePixelRatioRounding", true);
      assert.equal(minimap.getDevicePixelRatio(), Math.round(window.devicePixelRatio));
    });

    it("emits did-change-config when the character size changes", (t) => {
      const changeSpy = t.mock.fn();
      minimap.onDidChangeConfig(changeSpy);

      lumine.config.set("minimap.charHeight", 5);
      assert.ok(changeSpy.mock.callCount() > 0);
    });

    it("applies the configured pixel width and gives the remaining space to the editor", async () => {
      lumine.config.set("minimap.width", 90);
      await waitForPaint(
        () =>
          minimapElement.offsetWidth === 90 &&
          editorElement.component.getClientContainerWidth() ===
            clientContainerWidth(editorElement.component),
        "the narrower fixed minimap width",
      );
      const initialEditorWidth = clientContainerWidth(editorElement.component);
      assert.equal(minimap.getScreenWidth(), minimapElement.clientWidth);

      lumine.config.set("minimap.width", 160);
      await waitForPaint(
        () =>
          minimapElement.offsetWidth === 160 &&
          editorElement.component.getClientContainerWidth() ===
            clientContainerWidth(editorElement.component),
        "the wider fixed minimap width",
      );
      assert.equal(clientContainerWidth(editorElement.component), initialEditorWidth - 70);
      assert.equal(
        minimapElement.tokensLayer.getSize().width,
        Math.trunc(minimapElement.clientWidth * minimap.getDevicePixelRatio()),
      );
    });

    it("keeps its fixed width across soft wrap policies and line-length changes", async () => {
      lumine.config.set("minimap.width", 100);
      await waitForPaint(() => minimapElement.offsetWidth === 100, "the fixed minimap width");
      for (const policy of [
        { softWrapped: true, softWrapMinColumn: 0, softWrapMaxColumn: 0 },
        { softWrapped: true, softWrapMinColumn: 30, softWrapMaxColumn: 30 },
        { softWrapped: true, softWrapMinColumn: 90, softWrapMaxColumn: 60 },
        { softWrapped: false, unwrappedLineLengthLimit: 30 },
      ]) {
        await editor.update(policy);
        await settle();
        assert.equal(minimapElement.offsetWidth, 100);
      }

      lumine.config.set("editor.preferredLineLength", 20);
      editor.setText("a long source line ".repeat(100));
      await settle();
      assert.equal(minimapElement.offsetWidth, 100);
      editor.setText("short");
      await settle();
      assert.equal(minimapElement.offsetWidth, 100);
    });

    it("keeps its pixel width when the pane and character size change", async () => {
      lumine.config.set("minimap.width", 100);
      await waitForPaint(() => minimapElement.offsetWidth === 100, "the fixed minimap width");
      workspaceElement.style.width = "400px";
      lumine.config.set("minimap.charWidth", 0.5);
      await settle();
      assert.equal(minimapElement.offsetWidth, 100);

      workspaceElement.style.width = "1000px";
      lumine.config.set("minimap.charWidth", 2);
      await settle();
      assert.equal(minimapElement.offsetWidth, 100);
    });
  });

  describe("resizing its width", () => {
    function pointer(target, type, x, buttons = 1) {
      const document = target.ownerDocument ?? target;
      target.dispatchEvent(
        new document.defaultView.PointerEvent(type, {
          bubbles: true,
          cancelable: true,
          pointerId: 7,
          isPrimary: true,
          button: 0,
          buttons,
          clientX: x,
        }),
      );
    }

    beforeEach(async () => {
      lumine.config.set("minimap.width", 120);
      await waitForPaint(() => minimapElement.offsetWidth === 120, "the initial minimap width");
    });

    for (const left of [false, true]) {
      it(`drags the editor-facing edge on the ${left ? "left" : "right"} and saves only the final width`, async (t) => {
        lumine.config.set("minimap.displayMinimapOnLeft", left);
        const handle = minimapElement.resizeHandle;
        const bounds = minimapElement.getBoundingClientRect();
        const edge = left ? bounds.right : bounds.left;
        const finalX = edge + (left ? 45 : -45);
        const layout = t.mock.method(lumine.workspace, "beginLayoutDrag");
        pointer(handle, "pointerdown", edge);
        assert.equal(layout.mock.callCount(), 1);
        const dispose = t.mock.method(layout.mock.calls.at(-1).result, "dispose");
        pointer(document, "pointermove", finalX);
        await waitForPaint(() => minimapElement.offsetWidth === 165, "the dragged minimap width");
        assert.equal(lumine.config.get("minimap.width"), 120);
        assert.equal(handle.getAttribute("aria-valuenow"), "165");

        pointer(document, "pointerup", finalX, 0);
        assert.equal(lumine.config.get("minimap.width"), 165);
        assert.equal(minimapElement.widthResize, null);
        assert.equal(dispose.mock.callCount(), 1);
      });

      it(`resizes the ${left ? "left" : "right"} minimap with the focused separator`, () => {
        lumine.config.set("minimap.displayMinimapOnLeft", left);
        const handle = minimapElement.resizeHandle;
        assert.equal(handle.getAttribute("role"), "separator");
        assert.equal(handle.getAttribute("aria-orientation"), "vertical");
        handle.dispatchEvent(
          new KeyboardEvent("keydown", {
            bubbles: true,
            key: left ? "ArrowRight" : "ArrowLeft",
          }),
        );
        assert.equal(lumine.config.get("minimap.width"), 130);
        assert.equal(handle.getAttribute("aria-valuenow"), "130");
      });
    }

    for (const cancellation of [
      "pointercancel",
      "Escape",
      "lostpointercapture",
      "destroy",
      "detach",
    ]) {
      it(`restores the saved width and releases the resize session on ${cancellation}`, async (t) => {
        const handle = minimapElement.resizeHandle;
        const edge = minimapElement.getBoundingClientRect().left;
        const layout = t.mock.method(lumine.workspace, "beginLayoutDrag");
        pointer(handle, "pointerdown", edge);
        const dispose = t.mock.method(layout.mock.calls.at(-1).result, "dispose");
        pointer(document, "pointermove", edge - 45);
        await waitForPaint(() => minimapElement.offsetWidth === 165, "the transient resize");

        if (cancellation === "Escape")
          document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
        else if (cancellation === "destroy") minimapElement.destroy();
        else if (cancellation === "detach") minimapElement.detach();
        else pointer(cancellation === "pointercancel" ? document : handle, cancellation, edge, 0);

        assert.equal(lumine.config.get("minimap.width"), 120);
        assert.equal(handle.getAttribute("aria-valuenow"), "120");
        assert.equal(minimapElement.widthResize, null);
        assert.equal(dispose.mock.callCount(), 1);
        pointer(document, "pointermove", edge - 80);
        pointer(document, "pointerup", edge - 80, 0);
        await settle();
        assert.equal(lumine.config.get("minimap.width"), 120);
      });
    }

    it("keeps the drag within positive width and the available editor area", async () => {
      const handle = minimapElement.resizeHandle;
      const edge = minimapElement.getBoundingClientRect().left;
      pointer(handle, "pointerdown", edge);
      pointer(document, "pointermove", edge + 10000);
      await waitForPaint(() => minimapElement.offsetWidth === 1, "the minimum drag width");
      pointer(document, "pointermove", edge - 10000);
      const maximum = editorElement.getBoundingClientRect().width - 40;
      await waitForPaint(() => minimapElement.offsetWidth === maximum, "the maximum drag width");
      pointer(document, "pointerup", edge - 10000, 0);
      assert.equal(lumine.config.get("minimap.width"), maximum);
    });
  });

  describe("marker layers", () => {
    let specStyle, layerDisposable;

    function markerCanvasRows() {
      const { canvas } = minimapElement.markers;
      const context = canvas.getContext("2d");
      const { data } = context.getImageData(0, 0, canvas.width, canvas.height);
      const lineHeight = minimap.getLineHeight() * minimap.getDevicePixelRatio();
      const rows = new Set();
      for (let i = 3; i < data.length; i += 4) {
        if (data[i] === 0) {
          continue;
        }
        const pixel = (i - 3) / 4;
        rows.add(Math.floor(Math.floor(pixel / canvas.width) / lineHeight));
      }
      return [...rows].sort((a, b) => a - b);
    }

    async function registerLayer(props) {
      layerDisposable = markerMain.consumeMarkerLayer(props);
      // Compute the hub's pending items before awaiting the canvas redraw.
      lumine.views.performDocumentUpdate();
      await waitForPaint(
        () => markerCanvasRows().length > 0 || props.expectNothing,
        "a marker to be drawn",
      );
    }

    beforeEach(() => {
      specStyle = document.createElement("style");
      specStyle.textContent = ".marker.marker-speclayer { background-color: rgb(255, 0, 0); }";
      document.head.appendChild(specStyle);
    });

    afterEach(() => {
      layerDisposable?.dispose();
      specStyle.remove();
    });

    it("draws a layer's rows, and a range as one band", async () => {
      await registerLayer({
        name: "speclayer",
        getItems: () => [{ row: 2 }, { row: 5, end: 7 }],
      });

      assert.deepEqual(markerCanvasRows(), [2, 5, 6, 7]);
    });

    it("paints the newest markers in their publishing frame without copying the token canvas", async (t) => {
      let layer;
      let row = 2;
      await registerLayer({
        name: "speclayer",
        initialize: (value) => (layer = value),
        getItems: () => [{ row }],
      });
      await settle();
      minimapElement.forceUpdateNow();
      minimapElement.drawLines.mock.resetCalls();
      t.mock.method(minimapElement.tokensLayer, "copyToOffscreen");
      t.mock.method(minimapElement.markers, "draw");
      t.mock.method(minimapElement, "requestUpdate");
      t.mock.method(minimapElement, "isVisible", () => {
        throw new Error("No layout read in the paint phase");
      });

      row = 5;
      layer.update();
      row = 9;
      layer.update();
      assert.equal(minimapElement.markers.draw.mock.callCount(), 0);
      lumine.views.performDocumentUpdate();

      assert.deepEqual(markerCanvasRows(), [9]);
      assert.equal(minimapElement.markers.draw.mock.callCount(), 1);
      assert.equal(minimapElement.pendingMarkerUpdate, null);
      assert.equal(minimapElement.requestUpdate.mock.callCount(), 0);
      assert.equal(minimapElement.drawLines.mock.callCount(), 0);
      assert.equal(minimapElement.tokensLayer.copyToOffscreen.mock.callCount(), 0);
    });

    it("keeps a marker-only paint on the token origin until the next scroll frame", async (t) => {
      await registerLayer({ name: "speclayer", getItems: () => [{ row: 2 }] });
      await settle();
      minimapElement.forceUpdateNow();
      const firstRow = minimapElement.offscreenFirstRow;
      const lastRow = minimapElement.offscreenLastRow;
      const shiftedFirstRow = firstRow + 10;
      t.mock.method(minimap, "getFirstVisibleScreenRow", () => shiftedFirstRow);
      const shiftedLastRow = lastRow + 10;
      t.mock.method(minimap, "getLastVisibleScreenRow", () => shiftedLastRow);
      const draw = t.mock.method(minimapElement, "drawMarkers");

      minimapElement.requestMarkerUpdate();
      lumine.views.performDocumentUpdate();

      globalThis.assertCalledWith(draw, firstRow, lastRow, minimap.getLineHeight());
      assert.equal(minimapElement.offscreenFirstRow, firstRow);
    });

    for (const lifecycle of ["disconnectedCallback", "adoptedCallback", "destroy"]) {
      it(`cancels a queued marker paint on ${lifecycle}`, async (t) => {
        await registerLayer({ name: "speclayer", getItems: () => [{ row: 2 }] });
        await settle();
        const { Disposable } = require("lumine");
        let read, paint;
        const cancelPaint = t.mock.fn();
        t.mock.method(lumine.views, "readDocument", (callback) => {
          read = callback;
          return new Disposable();
        });
        t.mock.method(lumine.views, "updateDocument", (callback) => {
          paint = callback;
          return new Disposable(cancelPaint);
        });
        const draw = t.mock.method(minimapElement.markers, "draw", () => {});
        minimapElement.requestMarkerUpdate();
        read();

        minimapElement[lifecycle]();
        // A callback copied out of the writer queue before disposal stays inert.
        paint();

        assert.equal(cancelPaint.mock.callCount(), 1);
        assert.equal(minimapElement.pendingMarkerUpdate, null);
        assert.equal(draw.mock.callCount(), 0);
      });
    }

    it("does not schedule a marker write after destruction cancels its read", async (t) => {
      await registerLayer({ name: "speclayer", getItems: () => [{ row: 2 }] });
      await settle();
      const { Disposable } = require("lumine");
      let read;
      t.mock.method(lumine.views, "readDocument", (callback) => {
        read = callback;
        return new Disposable();
      });
      t.mock.method(lumine.views, "updateDocument", () => {});
      minimapElement.requestMarkerUpdate();

      minimapElement.destroy();
      const writes = lumine.views.updateDocument.mock.callCount();
      read();

      assert.equal(lumine.views.updateDocument.mock.callCount(), writes);
      assert.equal(minimapElement.pendingMarkerUpdate, null);
    });

    // The whole point of the contract: rows, not text-buffer markers.
    it("creates no markers on the buffer", async () => {
      const before = editor.getMarkerCount();

      await registerLayer({ name: "speclayer", getItems: () => [{ row: 2 }] });

      assert.equal(editor.getMarkerCount(), before);
    });

    it("moves a marker when a fold moves its screen row", async () => {
      await registerLayer({
        name: "speclayer",
        getItems: ({ editor: e }) => [{ row: e.screenRowForBufferRow(20) }],
      });
      assert.deepEqual(markerCanvasRows(), [20]);

      editor.foldBufferRange([
        [1, 0],
        [10, 0],
      ]);
      lumine.views.performDocumentUpdate();
      await waitForPaint(() => markerCanvasRows()[0] !== 20, "the marker to follow the fold");

      assert.deepEqual(markerCanvasRows(), [editor.screenRowForBufferRow(20)]);
    });

    it("follows the marker hub's global layer lifecycle", async (t) => {
      let row = 2;
      const getItems = t.mock.fn(() => [{ row }]);
      await registerLayer({ name: "speclayer", getItems });
      assert.deepEqual(markerCanvasRows(), [2]);

      lumine.config.set("marker.disabledLayers", ["speclayer"]);
      await waitForPaint(() => markerCanvasRows().length === 0, "the disabled layer to clear");
      assert.deepEqual(markerCanvasRows(), []);
      assert.deepEqual([...mainModule.markerLayers.enabledLayersFor(editor)], []);
      const computes = getItems.mock.callCount();
      row = 5;
      editor.setCursorBufferPosition([1, 0]);
      lumine.views.performDocumentUpdate();
      assert.equal(getItems.mock.callCount(), computes);

      lumine.config.set("marker.disabledLayers", []);
      lumine.views.performDocumentUpdate();
      await waitForPaint(() => markerCanvasRows()[0] === 5, "the re-enabled layer to refresh");
      assert.ok(getItems.mock.callCount() > computes);
      assert.deepEqual(markerCanvasRows(), [5]);
    });

    it("applies the renderer threshold without changing the hub's items", async (t) => {
      lumine.config.set("minimap.specThreshold", 1);
      const providedItems = [{ row: 2 }, { row: 5 }];
      const getItems = t.mock.fn(() => providedItems);
      await registerLayer({
        name: "speclayer",
        threshold: "minimap.specThreshold",
        expectNothing: true,
        getItems,
      });
      assert.deepEqual(markerCanvasRows(), []);
      const layer = [...mainModule.markerLayers.enabledLayersFor(editor)];
      assert.deepEqual(layer, []);
      const computes = getItems.mock.callCount();

      lumine.config.set("minimap.thresholdScale", 2);
      await waitForPaint(() => markerCanvasRows().length === 2, "the threshold to show the layer");
      assert.deepEqual(markerCanvasRows(), [2, 5]);
      assert.equal([...mainModule.markerLayers.enabledLayersFor(editor)][0].items.length, 2);
      assert.equal(getItems.mock.callCount(), computes);
    });

    it("stops drawing when the layer is unregistered", async () => {
      await registerLayer({ name: "speclayer", getItems: () => [{ row: 2 }] });

      layerDisposable.dispose();
      layerDisposable = null;
      await waitForPaint(() => markerCanvasRows().length === 0, "the markers to be cleared");
    });
  });
});
