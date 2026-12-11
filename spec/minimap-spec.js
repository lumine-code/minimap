const { styleReader } = require("../lib/style-reader");

describe("minimap", () => {
  // Processing fixtures use a real grammar; None deliberately disables this package.
  beforeEach(async () => {
    await lumine.packages.activatePackage("language-text");
  });

  let workspaceElement, editor, editorElement, mainModule, markerMain, minimap, minimapElement;

  function nextFrame() {
    return new Promise((resolve) => requestAnimationFrame(resolve));
  }

  // The runner freezes `setTimeout`, so asynchronous expectations are polled on
  // animation frames instead of wall-clock time.
  async function until(predicate, description) {
    for (let i = 0; i < 600; i++) {
      if (predicate()) {
        return;
      }
      await nextFrame();
    }
    throw new Error(`Timed out waiting for ${description}`);
  }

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

  beforeEach(async () => {
    workspaceElement = lumine.views.getView(lumine.workspace);
    workspaceElement.style.width = "800px";
    workspaceElement.style.height = "400px";
    jasmine.attachToDOM(workspaceElement);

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

    await until(() => findMinimapElement(), "the minimap element to attach");
    minimapElement = findMinimapElement();
    minimap = minimapElement.getModel();

    spyOn(minimapElement, "drawLines").and.callThrough();
  });

  describe("activation", () => {
    it("attaches a minimap element to the text editor", () => {
      expect(minimapElement).not.toBeNull();
      expect(minimapElement.tagName.toLowerCase()).toBe("lumine-text-editor-minimap");
      expect(editorElement.getAttribute("with-minimap")).toBe("right");
    });

    it("associates the minimap model with the editor", () => {
      expect(minimap.getTextEditor()).toBe(editor);
      expect(mainModule.minimapForEditor(editor)).toBe(minimap);
      expect(lumine.views.getView(minimap)).toBe(minimapElement);
    });

    it("attaches a minimap to editors opened after activation", async () => {
      const otherEditor = await lumine.workspace.open();
      const otherElement = lumine.views.getView(otherEditor);
      await until(
        () => otherElement.querySelector("lumine-text-editor-minimap"),
        "a minimap on the new editor",
      );
      expect(otherElement.querySelector("lumine-text-editor-minimap")).not.toBeNull();
    });

    it("destroys the minimap when the editor is destroyed", async () => {
      editor.destroy();
      await until(() => minimap.isDestroyed(), "the minimap to be destroyed");
      expect(minimap.isDestroyed()).toBe(true);
    });
  });

  describe("minimap:toggle", () => {
    it("removes the minimap element and restores it on the next toggle", async () => {
      lumine.commands.dispatch(workspaceElement, "minimap:toggle");
      await until(() => !findMinimapElement(), "the minimap element to detach");
      expect(findMinimapElement()).toBeNull();
      expect(editorElement.hasAttribute("with-minimap")).toBe(false);

      lumine.commands.dispatch(workspaceElement, "minimap:toggle");
      await until(() => findMinimapElement(), "the minimap element to re-attach");
      expect(findMinimapElement()).not.toBeNull();
      expect(editorElement.getAttribute("with-minimap")).toBe("right");
    });

    it("makes the editors measure around a minimap that comes back", async () => {
      const { component } = editorElement;
      lumine.commands.dispatch(workspaceElement, "minimap:toggle");
      await until(() => !findMinimapElement(), "the minimap element to detach");
      await until(
        () => component.getClientContainerWidth() === clientContainerWidth(component),
        "the editor to settle on its full width",
      );
      const fullWidth = component.getClientContainerWidth();
      await settle();

      lumine.commands.dispatch(workspaceElement, "minimap:toggle");
      await until(() => findMinimapElement(), "the minimap element to re-attach");

      await until(
        () =>
          component.getClientContainerWidth() < fullWidth &&
          component.getClientContainerWidth() === clientContainerWidth(component),
        "the editor to settle around the minimap",
      );
      expect(component.getClientContainerWidth()).toBe(clientContainerWidth(component));
    });
  });

  describe("deactivation", () => {
    it("removes all minimap elements", async () => {
      await lumine.packages.deactivatePackage("minimap");
      expect(findMinimapElement()).toBeNull();
    });

    it("makes the editors re-measure the width the minimap gave back", async () => {
      // The minimap only ever resizes the client container the editor measures, never the
      // `lumine-text-editor` element itself, so an editor that does not pick the width back up keeps
      // rendering short of its right edge until the pane is resized.
      const { component } = editorElement;
      await until(() => minimapElement.isVisible(), "the minimap element to become visible");
      await until(
        () => component.getClientContainerWidth() === clientContainerWidth(component),
        "the editor to settle on the width left by the minimap",
      );
      const widthWithMinimap = component.getClientContainerWidth();
      expect(widthWithMinimap).toBeLessThan(editorElement.offsetWidth);
      await settle();

      await lumine.packages.deactivatePackage("minimap");

      await until(
        () => component.getClientContainerWidth() > widthWithMinimap,
        "the editor to re-measure without the minimap",
      );
      expect(component.getClientContainerWidth()).toBe(clientContainerWidth(component));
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
      expect(mismatch)
        .withContext(
          `Canvas ${canvas.width} × ${canvas.height}, expected ${fresh[mismatch]}, got ${partial[mismatch]}`,
        )
        .toBe(-1);
    }

    it("reads editor geometry once per frame, including at the scroll origin", async () => {
      await settle();
      editorElement.setScrollTop(0);
      const position = spyOn(minimap, "getScrollTop").and.callThrough();
      const editorPosition = spyOn(minimap.adapter, "computeScrollTop").and.callThrough();
      const count = spyOn(editor, "getScreenLineCount").and.callThrough();
      const ratio = spyOn(minimap, "getDevicePixelRatio").and.callThrough();
      minimapElement.forceUpdateNow();
      for (const read of [position, editorPosition, count, ratio]) {
        expect(read).toHaveBeenCalledTimes(1);
      }
      const top = minimapElement.visibleArea.style.top;
      editorElement.setScrollTop(40);
      minimapElement.update();
      expect(minimapElement.visibleArea.style.top).not.toBe(top);
      expect(position).toHaveBeenCalledTimes(2);
      expect(editorPosition).toHaveBeenCalledTimes(2);
    });

    it("replaces transparent rows in the existing backing store when the token limit changes", async () => {
      editor.setText("null\n");
      await settle();
      spyOn(editor, "getInvisibles").and.returnValue({});
      const layer = minimapElement.tokensLayer;
      const reset = spyOn(layer, "resetOffscreenSize").and.callThrough();
      const alpha = () => layer.offscreenContext.getImageData(0, 0, 1, 1).data[3];
      minimapElement.forceUpdateNow();
      expect(alpha()).toBeGreaterThan(0);
      const tokens = spyOn(editor, "tokensForScreenRow").and.callThrough();
      lumine.config.set("minimap.maxTokensInOneLine", 0);
      minimapElement.update();
      expect(alpha()).toBe(0);
      expect(tokens).not.toHaveBeenCalled();
      lumine.config.unset("minimap.maxTokensInOneLine");
      minimapElement.update();
      expect(alpha()).toBeGreaterThan(0);
      expect(reset).not.toHaveBeenCalled();
    });

    it("normalizes screen change batches and ignores offscreen color updates", async () => {
      editor.setText("line\n".repeat(2000));
      await until(() => minimapElement.isVisible(), "the minimap element to become visible");
      await settle();
      minimap.flushChanges();
      minimapElement.forceUpdateNow();
      minimapElement.drawLines.calls.reset();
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
        expect(changed).toEqual([{ start: 1800, end: 1810, screenDelta: 0, bufferDelta: 0 }]);
        expect(minimapElement.drawLines).not.toHaveBeenCalled();
        spyOn(editor, "tokensForScreenRow").and.callThrough();
        emit(5, 6);
        minimap.flushChanges();
        minimapElement.updateCanvas();
        expect(minimapElement.drawLines).toHaveBeenCalledTimes(1);
        const rows = editor.tokensForScreenRow.calls.allArgs().map((args) => args[0]);
        expect(rows).toEqual([5, 6]);

        // Fractional pixels bypass the tile cache, exposing redundant gap reads.
        spyOn(minimap, "getDevicePixelRatio").and.returnValue(1.5);
        minimapElement.updateCanvasesSize(minimapElement.width);
        minimapElement.forceUpdateNow();
        editor.tokensForScreenRow.calls.reset();
        emit(5, 6);
        emit(8, 8);
        minimap.flushChanges();
        minimapElement.updateCanvas();
        expect(editor.tokensForScreenRow.calls.allArgs().map(([row]) => row)).toEqual([5, 6, 8]);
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
      expect(minimap.pendingChangeEvents.length).toBeGreaterThan(0);
      minimapElement.forceUpdateNow();
      expect(minimap.pendingChangeEvents.length).toBe(0);
      minimapElement.drawLines.calls.reset();
      minimap.flushChanges();
      minimapElement.update();
      expect(minimapElement.drawLines).not.toHaveBeenCalled();
      expectFreshPixels();
    });

    it("keeps the raster aligned after scrolling or shifting rows by half a device pixel", async () => {
      editor.setText("text\n".repeat(1000));
      await settle();
      spyOn(minimap, "getDevicePixelRatio").and.returnValue(1.5);
      const scroll = spyOn(minimap, "getScrollTop").and.returnValue(0);
      minimapElement.updateCanvasesSize(minimapElement.width);
      minimapElement.forceUpdateNow();
      scroll.and.returnValue(minimap.getLineHeight());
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

    it("restores the bottom row when a scroll exposes its clipped pixels", async () => {
      editor.setText("text\n".repeat(1000));
      await settle();
      spyOn(minimap, "getDevicePixelRatio").and.returnValue(1);
      spyOn(minimap, "getScreenHeight").and.returnValue(301);
      const scroll = spyOn(minimap, "getScrollTop").and.returnValue(2.5);
      minimapElement.setCanvasesSize(120, 304);
      minimapElement.forceUpdateNow();
      scroll.and.returnValue(5.5);
      minimapElement.update();
      expectFreshPixels();
    });

    it("clamps independent scrolling when edits shorten the document below the editor", async () => {
      editor.setText("text\n".repeat(1000));
      await settle();
      lumine.config.set("minimap.independentMinimapScroll", true);
      minimap.setScrollTop(1500);
      minimapElement.update();
      expect(minimapElement.offscreenFirstRow).toBeGreaterThan(0);
      editor.setText("text\n".repeat(10));
      minimap.flushChanges();
      minimapElement.update();
      expect(minimap.getScrollTop()).toBe(0);
      expect(minimapElement.offscreenFirstRow).toBe(0);
      expectFreshPixels();
    });

    it("is visible and sized within the editor", async () => {
      await until(() => minimapElement.isVisible(), "the minimap element to become visible");
      expect(minimapElement.offsetWidth).toBeGreaterThan(0);
      expect(minimapElement.offsetHeight).toBeGreaterThan(0);
    });

    it("redraws the canvas when the buffer changes", async () => {
      await until(() => minimapElement.isVisible(), "the minimap element to become visible");
      await until(() => minimapElement.drawLines.calls.count() > 0, "an initial draw");

      minimapElement.drawLines.calls.reset();
      editor.setTextInBufferRange(
        [
          [0, 0],
          [0, 0],
        ],
        "some new text ",
      );

      await until(() => minimapElement.drawLines.calls.count() > 0, "a redraw after the edit");
      expect(minimapElement.drawLines).toHaveBeenCalled();
    });

    it("moves the viewport indicator without rewriting unchanged canvas pixels", async () => {
      await until(() => minimapElement.isVisible(), "the minimap element to become visible");
      await settle();
      minimapElement.forceUpdateNow();
      const { canvas, context } = minimapElement.tokensLayer;
      const before = Array.from(context.getImageData(0, 0, canvas.width, canvas.height).data);
      const top = parseFloat(minimapElement.visibleArea.style.top);
      minimapElement.drawLines.calls.reset();
      spyOn(minimapElement.tokensLayer, "clearCanvas").and.callThrough();
      spyOn(minimapElement.tokensLayer, "copyToOffscreen").and.callThrough();
      spyOn(minimapElement.markers, "draw").and.callThrough();

      editorElement.setScrollTop(40);
      minimapElement.update();

      expect(parseFloat(minimapElement.visibleArea.style.top)).toBeGreaterThan(top);
      expect(minimapElement.drawLines).not.toHaveBeenCalled();
      expect(minimapElement.tokensLayer.clearCanvas).not.toHaveBeenCalled();
      expect(minimapElement.tokensLayer.copyToOffscreen).not.toHaveBeenCalled();
      expect(minimapElement.markers.draw).not.toHaveBeenCalled();
      expect(Array.from(context.getImageData(0, 0, canvas.width, canvas.height).data)).toEqual(
        before,
      );
    });

    it("moves tokens and markers together through fractional rows without repainting", async () => {
      editor.setText("row with content\n".repeat(1000));
      await settle();
      const scroll = spyOn(minimap, "getScrollTop").and.returnValue(30.25);
      minimapElement.update();
      spyOn(minimapElement.tokensLayer, "copyToOffscreen").and.callThrough();
      spyOn(minimapElement.markers, "draw").and.callThrough();
      const layer = minimapElement.tokensLayer.canvas.parentElement;
      const origin = () => new DOMMatrix(getComputedStyle(layer).transform).m42;
      const lineHeight = minimap.getLineHeight();
      const firstRow = minimap.getFirstVisibleScreenRow();
      expect(layer).not.toBe(minimapElement);
      expect(minimapElement.markers.element.parentElement).toBe(layer);
      expect(origin() - firstRow * lineHeight).toBeCloseTo(-30.25, 5);

      scroll.and.returnValue(30.75);
      minimapElement.update();
      expect(origin() - firstRow * lineHeight).toBeCloseTo(-30.75, 5);
      expect(minimapElement.tokensLayer.copyToOffscreen).not.toHaveBeenCalled();
      expect(minimapElement.markers.draw).not.toHaveBeenCalled();

      scroll.and.returnValue(30.25 + lineHeight);
      minimapElement.update();
      expect(origin() - minimap.getFirstVisibleScreenRow() * lineHeight).toBeCloseTo(
        -30.25 - lineHeight,
        5,
      );
    });

    it("does not rewrite unchanged canvas styles while the viewport moves", async () => {
      await until(() => minimapElement.isVisible(), "the minimap element to become visible");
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
        expect(observer.takeRecords().length).toBe(0);
        expect(minimapElement.visibleArea.style.top).not.toBe(previousTop);
      } finally {
        observer.disconnect();
      }
    });

    it("reconciles external inline changes and changed transforms after a cached update", async () => {
      await until(() => minimapElement.isVisible(), "the minimap element to become visible");
      await settle();
      minimapElement.forceUpdateNow();
      const canvas = minimapElement.tokensLayer.canvas;
      const previous = canvas.style.cssText;
      canvas.style.color = "red";
      minimapElement.update();
      expect(canvas.style.cssText).toBe(previous);
      minimapElement.useHardwareAcceleration = !minimapElement.useHardwareAcceleration;
      minimapElement.update();
      expect(canvas.style.cssText).not.toBe(previous);
      const observer = new MutationObserver(() => {});
      observer.observe(canvas, { attributes: true, attributeFilter: ["style"] });
      try {
        minimapElement.update();
        expect(observer.takeRecords().length).toBe(0);
      } finally {
        observer.disconnect();
      }
    });

    it("keeps deferred row edits out of geometry-only frames until their redraw delay expires", async () => {
      await until(() => minimapElement.isVisible(), "the minimap element to become visible");
      await settle();
      lumine.config.set("minimap.redrawDelay", 300);
      minimapElement.forceUpdateNow();
      const { canvas, context } = minimapElement.tokensLayer;
      const pixels = () => Array.from(context.getImageData(0, 0, canvas.width, canvas.height).data);
      const before = pixels();
      spyOn(minimapElement.tokensLayer, "copyToOffscreen").and.callThrough();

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

        expect(minimap.pendingChangeEvents.length).toBeGreaterThan(0);
        expect(minimapElement.tokensLayer.copyToOffscreen).not.toHaveBeenCalled();
        expect(pixels()).toEqual(before);

        minimap.flushChanges();
        minimapElement.update();
        expect(minimapElement.tokensLayer.copyToOffscreen).toHaveBeenCalled();
        const after = pixels();
        expect(after).not.toEqual(before);
        minimapElement.forceUpdateNow();
        expect(pixels()).toEqual(after);
      } finally {
        lumine.config.set("minimap.redrawDelay", 0);
      }
    });

    it("redraws newly exposed minimap rows and repaints explicit invalidations", async () => {
      await until(() => minimapElement.isVisible(), "the minimap element to become visible");
      await settle();
      editor.setText(Array.from({ length: 1000 }, (_, i) => `line ${i}`).join("\n"));
      await settle();
      minimapElement.forceUpdateNow();
      const firstRow = minimapElement.offscreenFirstRow;
      minimapElement.drawLines.calls.reset();

      editorElement.setScrollTop(800);
      minimapElement.update();

      expect(minimapElement.offscreenFirstRow).toBeGreaterThan(firstRow);
      expect(minimapElement.drawLines).toHaveBeenCalled();
      minimapElement.drawLines.calls.reset();
      minimapElement.forceUpdateNow();
      expect(minimapElement.drawLines).toHaveBeenCalled();
    });

    it("redraws a reset backing store even when its dimensions did not change", async () => {
      await until(() => minimapElement.isVisible(), "the minimap element to become visible");
      await settle();
      minimapElement.forceUpdateNow();
      const { width, height } = minimapElement.tokensLayer.getSize();
      const { context } = minimapElement.tokensLayer;
      const before = Array.from(context.getImageData(0, 0, width, height).data);
      minimapElement.drawLines.calls.reset();

      minimapElement.setCanvasesSize(width, height);
      minimapElement.updateCanvas();

      expect(minimapElement.drawLines).toHaveBeenCalled();
      expect(Array.from(context.getImageData(0, 0, width, height).data)).toEqual(before);
    });

    it("bounds token materialization to the canvas width on very long rows", async () => {
      editor.setText("x".repeat(100000));
      editor.update({ softWrapped: false, unwrappedLineLengthLimit: Infinity });
      await until(() => minimapElement.isVisible(), "the minimap element to become visible");
      await settle();
      const original = editor.tokensForScreenRow.bind(editor);
      const tokens = spyOn(editor, "tokensForScreenRow").and.callFake((row, options) => {
        expect(Number.isFinite(options.maxColumns)).toBeTrue();
        const result = original(row, options);
        expect(result.reduce((length, token) => length + token.text.length, 0)).toBeLessThanOrEqual(
          options.maxColumns,
        );
        return result;
      });
      const ratio = spyOn(minimap, "getDevicePixelRatio").and.returnValue(1);
      const highlighting = spyOn(editor, "requestHighlightingForScreenRows").and.callThrough();
      for (const scale of [1, 1.5]) {
        ratio.and.returnValue(scale);
        minimapElement.updateCanvasesSize(minimapElement.width);
        minimapElement.forceUpdateNow();
        expect(tokens).toHaveBeenCalled();
        const width = minimapElement.tokensLayer.getSize().width;
        expect(tokens.calls.mostRecent().args[1].maxColumns).toBe(
          Math.ceil(width / (minimap.getCharWidth() * scale)) + 1,
        );
        expect(highlighting.calls.mostRecent().args).toEqual([
          minimapElement,
          minimapElement.offscreenFirstRow,
          minimapElement.offscreenLastRow,
          { maxColumns: tokens.calls.mostRecent().args[1].maxColumns },
        ]);
        tokens.calls.reset();
      }
    });

    it("does not reset an unchanged canvas on a scaled display", async () => {
      await until(() => minimapElement.isVisible(), "the minimap element to become visible");
      await settle();
      spyOn(minimap, "getDevicePixelRatio").and.returnValue(1.5);
      minimapElement.updateCanvasesSize(minimapElement.width);
      minimapElement.forceUpdateNow();
      spyOn(minimapElement, "setCanvasesSize").and.callThrough();
      minimapElement.drawLines.calls.reset();

      minimapElement.updateCanvasesSize(minimapElement.width);
      minimapElement.updateCanvas();

      expect(minimapElement.setCanvasesSize).not.toHaveBeenCalled();
      expect(minimapElement.drawLines).not.toHaveBeenCalled();
    });

    it("refreshes the backing resolution when scale changes without a CSS resize", async () => {
      await until(() => minimapElement.isVisible(), "the minimap element to become visible");
      await settle();
      minimapElement.forceUpdateNow();
      const before = minimapElement.tokensLayer.getSize();
      spyOn(minimap, "getDevicePixelRatio").and.returnValue(1.5);
      minimapElement.drawLines.calls.reset();

      minimapElement.measureHeightAndWidth(false, false);
      minimapElement.update();

      const after = minimapElement.tokensLayer.getSize();
      expect(after.width).toBe(Math.trunc(minimapElement.width * 1.5));
      expect(after.height).toBe(
        Math.trunc((minimapElement.height + minimap.getLineHeight()) * 1.5),
      );
      expect(after).not.toEqual(before);
      expect(minimapElement.drawLines).toHaveBeenCalled();
    });

    it("scrolls the editor when the canvas is pressed", async () => {
      await until(() => minimapElement.isVisible(), "the minimap element to become visible");
      spyOn(minimap, "setTextEditorScrollTop");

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

      expect(minimap.setTextEditorScrollTop).toHaveBeenCalled();
    });

    it("hit-tests the visible fraction of a canvas row after scrolling", async () => {
      await settle();
      const lineHeight = minimap.getLineHeight();
      spyOn(minimap, "getScrollTop").and.returnValue(lineHeight * 10 + lineHeight * 0.75);
      spyOn(minimap, "setTextEditorScrollTop");
      const pixel = spyOn(editorElement, "pixelPositionForScreenPosition").and.callThrough();
      minimapElement.canvasLeftMousePressed(
        minimapElement.getBoundingClientRect().top + lineHeight * 0.5,
      );
      expect(pixel).toHaveBeenCalledWith([11, 0]);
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
        expect(minimap.adapter.getScrollTop()).toBe(0);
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
        expect(component.renderedScreenLineForRow(600)).toBeUndefined();
        minimap.adapter.clearCache();
        const beforePaint = minimap.adapter.getScrollTop();
        component.updateSync();
        minimap.adapter.clearCache();
        expect(beforePaint).toBeCloseTo(600 * lineHeight + 3.25, 5);
        expect(minimap.adapter.getScrollTop()).toBeCloseTo(beforePaint, 5);
      } finally {
        decoration.destroy();
        marker.destroy();
      }
    });

    it("keeps block-aware vertical scroll reads independent of horizontal measurements", async () => {
      await until(() => minimapElement.isVisible(), "the minimap element to become visible");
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
      spyOn(component, "updateSync").and.callThrough();
      spyOn(editorElement, "pixelPositionForScreenPosition").and.callThrough();

      const firstRow = editorElement.getFirstVisibleScreenRow();
      const expected =
        firstRow * editor.getLineHeightInPixels() +
        editorElement.getScrollTop() -
        component.pixelPositionAfterBlocksForRow(firstRow);
      expect(minimap.adapter.getScrollTop()).toBeCloseTo(expected, 5);
      expect(editorElement.pixelPositionForScreenPosition).not.toHaveBeenCalled();
      expect(component.updateSync).not.toHaveBeenCalled();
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

    beforeEach(async () => {
      styleSheets = [];
      await until(() => minimapElement.isVisible(), "the minimap element to become visible");
      readEditorColor();
      spyOn(minimapElement, "forceUpdateNow");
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
      expect(minimapElement.forceUpdateNow).toHaveBeenCalled();
      expect(readEditorColor()).toBe("rgb(12, 34, 56)");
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
      minimapElement.forceUpdateNow.and.callThrough();
      await until(() => tokensLayerHasInk(), "the minimap to paint its tokens");
      expect(tokensLayerHasColor(12, 34, 56)).toBe(false);

      addStyleSheet("lumine-text-editor .editor { color: rgb(12, 34, 56); }");
      await null;

      expect(tokensLayerHasColor(12, 34, 56)).toBe(true);
    });

    it("redraws once for a burst of style changes", async () => {
      addStyleSheet("lumine-text-editor .editor { color: rgb(12, 34, 56); }");
      addStyleSheet("lumine-text-editor .editor { color: rgb(65, 43, 21); }");

      await null;
      expect(minimapElement.forceUpdateNow.calls.count()).toBe(1);
      expect(readEditorColor()).toBe("rgb(65, 43, 21)");
    });

    it("leaves the minimaps alone when the new styles move none of its colors", async () => {
      // These subscriptions fire for every stylesheet attached anywhere in the window.
      addStyleSheet("lumine-text-editor .some-other-package { color: rgb(12, 34, 56); }");

      await null;
      expect(minimapElement.forceUpdateNow).not.toHaveBeenCalled();
    });

    it("redraws for a restyle that changes no stylesheet at all", async () => {
      // A theme variant can be nothing more than an attribute on the document root: it is applied
      // through `lumine.themes.updateAppearance`, which adds and removes no style element. The
      // variable event covers that cascade change alongside ordinary stylesheet changes.
      addStyleSheet('[ui-variant="pure"] lumine-text-editor .editor { color: rgb(12, 34, 56); }');
      await null;
      expect(minimapElement.forceUpdateNow).not.toHaveBeenCalled();

      await lumine.themes.updateAppearance(() =>
        document.documentElement.setAttribute("ui-variant", "pure"),
      );

      expect(minimapElement.forceUpdateNow).toHaveBeenCalled();
      expect(readEditorColor()).toBe("rgb(12, 34, 56)");
    });
  });

  describe("configuration", () => {
    it("moves the minimap to the left when displayMinimapOnLeft is enabled", () => {
      lumine.config.set("minimap.displayMinimapOnLeft", true);
      expect(minimapElement.classList.contains("left")).toBe(true);
      expect(editorElement.getAttribute("with-minimap")).toBe("left");

      lumine.config.set("minimap.displayMinimapOnLeft", false);
      expect(minimapElement.classList.contains("left")).toBe(false);
      expect(editorElement.getAttribute("with-minimap")).toBe("right");
    });

    it("applies the character size settings to the minimap metrics", () => {
      lumine.config.set("minimap.charWidth", 2);
      lumine.config.set("minimap.charHeight", 4);
      lumine.config.set("minimap.interline", 2);

      expect(minimap.getCharWidth()).toBe(2);
      expect(minimap.getCharHeight()).toBe(4);
      expect(minimap.getInterline()).toBe(2);
      expect(minimap.getLineHeight()).toBe(6);
    });

    it("applies the devicePixelRatioRounding setting", () => {
      lumine.config.set("minimap.devicePixelRatioRounding", false);
      expect(minimap.getDevicePixelRatio()).toBe(window.devicePixelRatio);

      lumine.config.set("minimap.devicePixelRatioRounding", true);
      expect(minimap.getDevicePixelRatio()).toBe(Math.round(window.devicePixelRatio));
    });

    it("emits did-change-config when the character size changes", () => {
      const changeSpy = jasmine.createSpy("did-change-config");
      minimap.onDidChangeConfig(changeSpy);

      lumine.config.set("minimap.charHeight", 5);
      expect(changeSpy).toHaveBeenCalled();
    });

    it("applies the configured pixel width and gives the remaining space to the editor", async () => {
      lumine.config.set("minimap.width", 90);
      await until(
        () =>
          minimapElement.offsetWidth === 90 &&
          editorElement.component.getClientContainerWidth() ===
            clientContainerWidth(editorElement.component),
        "the narrower fixed minimap width",
      );
      const initialEditorWidth = clientContainerWidth(editorElement.component);
      expect(minimap.getScreenWidth()).toBe(minimapElement.clientWidth);

      lumine.config.set("minimap.width", 160);
      await until(
        () =>
          minimapElement.offsetWidth === 160 &&
          editorElement.component.getClientContainerWidth() ===
            clientContainerWidth(editorElement.component),
        "the wider fixed minimap width",
      );
      expect(clientContainerWidth(editorElement.component)).toBe(initialEditorWidth - 70);
      expect(minimapElement.tokensLayer.getSize().width).toBe(
        Math.trunc(minimapElement.clientWidth * minimap.getDevicePixelRatio()),
      );
    });

    it("keeps its fixed width across soft wrap policies and line-length changes", async () => {
      lumine.config.set("minimap.width", 100);
      await until(() => minimapElement.offsetWidth === 100, "the fixed minimap width");
      for (const policy of [
        { softWrapped: true, softWrapMinColumn: 0, softWrapMaxColumn: 0 },
        { softWrapped: true, softWrapMinColumn: 30, softWrapMaxColumn: 30 },
        { softWrapped: true, softWrapMinColumn: 90, softWrapMaxColumn: 60 },
        { softWrapped: false, unwrappedLineLengthLimit: 30 },
      ]) {
        await editor.update(policy);
        await settle();
        expect(minimapElement.offsetWidth).toBe(100);
      }

      lumine.config.set("editor.preferredLineLength", 20);
      editor.setText("a long source line ".repeat(100));
      await settle();
      expect(minimapElement.offsetWidth).toBe(100);
      editor.setText("short");
      await settle();
      expect(minimapElement.offsetWidth).toBe(100);
    });

    it("keeps its pixel width when the pane and character size change", async () => {
      lumine.config.set("minimap.width", 100);
      await until(() => minimapElement.offsetWidth === 100, "the fixed minimap width");
      workspaceElement.style.width = "400px";
      lumine.config.set("minimap.charWidth", 0.5);
      await settle();
      expect(minimapElement.offsetWidth).toBe(100);

      workspaceElement.style.width = "1000px";
      lumine.config.set("minimap.charWidth", 2);
      await settle();
      expect(minimapElement.offsetWidth).toBe(100);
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
      await until(() => minimapElement.offsetWidth === 120, "the initial minimap width");
    });

    for (const left of [false, true]) {
      it(`drags the editor-facing edge on the ${left ? "left" : "right"} and saves only the final width`, async () => {
        lumine.config.set("minimap.displayMinimapOnLeft", left);
        const handle = minimapElement.resizeHandle;
        const bounds = minimapElement.getBoundingClientRect();
        const edge = left ? bounds.right : bounds.left;
        const finalX = edge + (left ? 45 : -45);
        const layout = spyOn(lumine.workspace, "beginLayoutDrag").and.callThrough();
        pointer(handle, "pointerdown", edge);
        expect(layout).toHaveBeenCalledTimes(1);
        const dispose = spyOn(layout.calls.mostRecent().returnValue, "dispose").and.callThrough();
        pointer(document, "pointermove", finalX);
        await until(() => minimapElement.offsetWidth === 165, "the dragged minimap width");
        expect(lumine.config.get("minimap.width")).toBe(120);
        expect(handle.getAttribute("aria-valuenow")).toBe("165");

        pointer(document, "pointerup", finalX, 0);
        expect(lumine.config.get("minimap.width")).toBe(165);
        expect(minimapElement.widthResize).toBeNull();
        expect(dispose).toHaveBeenCalledTimes(1);
      });

      it(`resizes the ${left ? "left" : "right"} minimap with the focused separator`, () => {
        lumine.config.set("minimap.displayMinimapOnLeft", left);
        const handle = minimapElement.resizeHandle;
        expect(handle.getAttribute("role")).toBe("separator");
        expect(handle.getAttribute("aria-orientation")).toBe("vertical");
        handle.dispatchEvent(
          new KeyboardEvent("keydown", {
            bubbles: true,
            key: left ? "ArrowRight" : "ArrowLeft",
          }),
        );
        expect(lumine.config.get("minimap.width")).toBe(130);
        expect(handle.getAttribute("aria-valuenow")).toBe("130");
      });
    }

    for (const cancellation of [
      "pointercancel",
      "Escape",
      "lostpointercapture",
      "destroy",
      "detach",
    ]) {
      it(`restores the saved width and releases the resize session on ${cancellation}`, async () => {
        const handle = minimapElement.resizeHandle;
        const edge = minimapElement.getBoundingClientRect().left;
        const layout = spyOn(lumine.workspace, "beginLayoutDrag").and.callThrough();
        pointer(handle, "pointerdown", edge);
        const dispose = spyOn(layout.calls.mostRecent().returnValue, "dispose").and.callThrough();
        pointer(document, "pointermove", edge - 45);
        await until(() => minimapElement.offsetWidth === 165, "the transient resize");

        if (cancellation === "Escape")
          document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
        else if (cancellation === "destroy") minimapElement.destroy();
        else if (cancellation === "detach") minimapElement.detach();
        else pointer(cancellation === "pointercancel" ? document : handle, cancellation, edge, 0);

        expect(lumine.config.get("minimap.width")).toBe(120);
        expect(handle.getAttribute("aria-valuenow")).toBe("120");
        expect(minimapElement.widthResize).toBeNull();
        expect(dispose).toHaveBeenCalledTimes(1);
        pointer(document, "pointermove", edge - 80);
        pointer(document, "pointerup", edge - 80, 0);
        await settle();
        expect(lumine.config.get("minimap.width")).toBe(120);
      });
    }

    it("keeps the drag within positive width and the available editor area", async () => {
      const handle = minimapElement.resizeHandle;
      const edge = minimapElement.getBoundingClientRect().left;
      pointer(handle, "pointerdown", edge);
      pointer(document, "pointermove", edge + 10000);
      await until(() => minimapElement.offsetWidth === 1, "the minimum drag width");
      pointer(document, "pointermove", edge - 10000);
      const maximum = editorElement.getBoundingClientRect().width - 40;
      await until(() => minimapElement.offsetWidth === maximum, "the maximum drag width");
      pointer(document, "pointerup", edge - 10000, 0);
      expect(lumine.config.get("minimap.width")).toBe(maximum);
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
      await until(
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

      expect(markerCanvasRows()).toEqual([2, 5, 6, 7]);
    });

    it("paints the newest markers in their publishing frame without copying the token canvas", async () => {
      let layer;
      let row = 2;
      await registerLayer({
        name: "speclayer",
        initialize: (value) => (layer = value),
        getItems: () => [{ row }],
      });
      await settle();
      minimapElement.forceUpdateNow();
      minimapElement.drawLines.calls.reset();
      spyOn(minimapElement.tokensLayer, "copyToOffscreen").and.callThrough();
      spyOn(minimapElement.markers, "draw").and.callThrough();
      spyOn(minimapElement, "requestUpdate").and.callThrough();
      spyOn(minimapElement, "isVisible").and.throwError("No layout read in the paint phase");

      row = 5;
      layer.update();
      row = 9;
      layer.update();
      expect(minimapElement.markers.draw).not.toHaveBeenCalled();
      lumine.views.performDocumentUpdate();

      expect(markerCanvasRows()).toEqual([9]);
      expect(minimapElement.markers.draw).toHaveBeenCalledTimes(1);
      expect(minimapElement.pendingMarkerUpdate).toBeNull();
      expect(minimapElement.requestUpdate).not.toHaveBeenCalled();
      expect(minimapElement.drawLines).not.toHaveBeenCalled();
      expect(minimapElement.tokensLayer.copyToOffscreen).not.toHaveBeenCalled();
    });

    it("keeps a marker-only paint on the token origin until the next scroll frame", async () => {
      await registerLayer({ name: "speclayer", getItems: () => [{ row: 2 }] });
      await settle();
      minimapElement.forceUpdateNow();
      const firstRow = minimapElement.offscreenFirstRow;
      const lastRow = minimapElement.offscreenLastRow;
      spyOn(minimap, "getFirstVisibleScreenRow").and.returnValue(firstRow + 10);
      spyOn(minimap, "getLastVisibleScreenRow").and.returnValue(lastRow + 10);
      const draw = spyOn(minimapElement, "drawMarkers").and.callThrough();

      minimapElement.requestMarkerUpdate();
      lumine.views.performDocumentUpdate();

      expect(draw).toHaveBeenCalledWith(firstRow, lastRow, minimap.getLineHeight());
      expect(minimapElement.offscreenFirstRow).toBe(firstRow);
    });

    for (const lifecycle of ["disconnectedCallback", "adoptedCallback", "destroy"]) {
      it(`cancels a queued marker paint on ${lifecycle}`, async () => {
        await registerLayer({ name: "speclayer", getItems: () => [{ row: 2 }] });
        await settle();
        const { Disposable } = require("lumine");
        let read, paint;
        const cancelPaint = jasmine.createSpy("cancelPaint");
        spyOn(lumine.views, "readDocument").and.callFake((callback) => {
          read = callback;
          return new Disposable();
        });
        spyOn(lumine.views, "updateDocument").and.callFake((callback) => {
          paint = callback;
          return new Disposable(cancelPaint);
        });
        const draw = spyOn(minimapElement.markers, "draw");
        minimapElement.requestMarkerUpdate();
        read();

        minimapElement[lifecycle]();
        // A callback copied out of the writer queue before disposal stays inert.
        paint();

        expect(cancelPaint).toHaveBeenCalledTimes(1);
        expect(minimapElement.pendingMarkerUpdate).toBeNull();
        expect(draw).not.toHaveBeenCalled();
      });
    }

    it("does not schedule a marker write after destruction cancels its read", async () => {
      await registerLayer({ name: "speclayer", getItems: () => [{ row: 2 }] });
      await settle();
      const { Disposable } = require("lumine");
      let read;
      spyOn(lumine.views, "readDocument").and.callFake((callback) => {
        read = callback;
        return new Disposable();
      });
      spyOn(lumine.views, "updateDocument");
      minimapElement.requestMarkerUpdate();

      minimapElement.destroy();
      const writes = lumine.views.updateDocument.calls.count();
      read();

      expect(lumine.views.updateDocument.calls.count()).toBe(writes);
      expect(minimapElement.pendingMarkerUpdate).toBeNull();
    });

    // The whole point of the contract: rows, not text-buffer markers.
    it("creates no markers on the buffer", async () => {
      const before = editor.getMarkerCount();

      await registerLayer({ name: "speclayer", getItems: () => [{ row: 2 }] });

      expect(editor.getMarkerCount()).toBe(before);
    });

    it("moves a marker when a fold moves its screen row", async () => {
      await registerLayer({
        name: "speclayer",
        getItems: ({ editor: e }) => [{ row: e.screenRowForBufferRow(20) }],
      });
      expect(markerCanvasRows()).toEqual([20]);

      editor.foldBufferRange([
        [1, 0],
        [10, 0],
      ]);
      lumine.views.performDocumentUpdate();
      await until(() => markerCanvasRows()[0] !== 20, "the marker to follow the fold");

      expect(markerCanvasRows()).toEqual([editor.screenRowForBufferRow(20)]);
    });

    it("follows the marker hub's global layer lifecycle", async () => {
      let row = 2;
      const getItems = jasmine.createSpy("getItems").and.callFake(() => [{ row }]);
      await registerLayer({ name: "speclayer", getItems });
      expect(markerCanvasRows()).toEqual([2]);

      lumine.config.set("marker.disabledLayers", ["speclayer"]);
      await until(() => markerCanvasRows().length === 0, "the disabled layer to clear");
      expect(markerCanvasRows()).toEqual([]);
      expect([...mainModule.markerLayers.enabledLayersFor(editor)]).toEqual([]);
      const computes = getItems.calls.count();
      row = 5;
      editor.setCursorBufferPosition([1, 0]);
      lumine.views.performDocumentUpdate();
      expect(getItems.calls.count()).toBe(computes);

      lumine.config.set("marker.disabledLayers", []);
      lumine.views.performDocumentUpdate();
      await until(() => markerCanvasRows()[0] === 5, "the re-enabled layer to refresh");
      expect(getItems.calls.count()).toBeGreaterThan(computes);
      expect(markerCanvasRows()).toEqual([5]);
    });

    it("applies the renderer threshold without changing the hub's items", async () => {
      lumine.config.set("minimap.specThreshold", 1);
      const getItems = jasmine.createSpy("getItems").and.returnValue([{ row: 2 }, { row: 5 }]);
      await registerLayer({
        name: "speclayer",
        threshold: "minimap.specThreshold",
        expectNothing: true,
        getItems,
      });
      expect(markerCanvasRows()).toEqual([]);
      const layer = [...mainModule.markerLayers.enabledLayersFor(editor)];
      expect(layer).toEqual([]);
      const computes = getItems.calls.count();

      lumine.config.set("minimap.thresholdScale", 2);
      await until(() => markerCanvasRows().length === 2, "the threshold to show the layer");
      expect(markerCanvasRows()).toEqual([2, 5]);
      expect([...mainModule.markerLayers.enabledLayersFor(editor)][0].items.length).toBe(2);
      expect(getItems.calls.count()).toBe(computes);
    });

    it("stops drawing when the layer is unregistered", async () => {
      await registerLayer({ name: "speclayer", getItems: () => [{ row: 2 }] });

      layerDisposable.dispose();
      layerDisposable = null;
      await until(() => markerCanvasRows().length === 0, "the markers to be cleared");
    });
  });
});
