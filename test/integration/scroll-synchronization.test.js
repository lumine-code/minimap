const { beforeEach, describe, it } = require("node:test");
const assert = require("node:assert/strict");

describe("Minimap scroll synchronization", () => {
  let editor, element, minimap, view;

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
    view = element.querySelector("lumine-text-editor-minimap");
    minimap = view.getModel();
  });

  describe("wheel input", () => {
    beforeEach(() => {
      editor.update({ smoothScrolling: false, wheelScrollMultiplier: 1 });
      element.setScrollTop(500);
      lumine.config.set("minimap.independentMinimapScroll", true);
      lumine.config.set("minimap.scrollSensitivity", 0.5);
      minimap.setScrollTop(100);
    });

    function wheel(deltaY, options = {}, target = view.getFrontCanvas()) {
      const event = new WheelEvent("wheel", {
        bubbles: true,
        cancelable: true,
        composed: true,
        view: window,
        deltaY,
        ...options,
      });
      target.dispatchEvent(event);
      return event;
    }

    function editorWheels(t) {
      const events = [];
      const record = (event) => events.push(event);
      element.addEventListener("wheel", record);
      t.after(() => element.removeEventListener("wheel", record));
      return events;
    }

    it("scrolls only the independent map once per wheel, including fractional input", (t) => {
      const events = editorWheels(t);
      const positions = [];
      const subscription = minimap.onDidChangeScrollTop((map) =>
        positions.push(map.getScrollTop()),
      );
      t.after(() => subscription.dispose());
      assert.equal(wheel(80).defaultPrevented, true);
      view.dispatchEvent(new WheelEvent("mousewheel", { bubbles: true, deltaY: 80 }));
      wheel(-0.5, {}, view.visibleArea);
      wheel(-0.5);
      assert.deepEqual(positions, [140, 139.75, 139.5]);
      assert.equal(element.getScrollTop(), 500);
      assert.equal(events.length, 0);
    });

    it("uses the map's own line and page sizes and honors canceled input", () => {
      wheel(2, { deltaMode: WheelEvent.DOM_DELTA_LINE });
      const top = 100 + minimap.getLineHeight();
      assert.equal(minimap.getScrollTop(), top);
      wheel(1, { deltaMode: WheelEvent.DOM_DELTA_PAGE });
      const next = top + minimap.getScreenHeight() / 2;
      assert.equal(minimap.getScrollTop(), next);
      view.getFrontCanvas().addEventListener("wheel", (event) => event.preventDefault(), {
        once: true,
      });
      wheel(80);
      assert.equal(minimap.getScrollTop(), next);
      assert.equal(element.getScrollTop(), 500);
    });

    it("keeps both ends local, skips redundant changes and allows reversal", (t) => {
      const events = editorWheels(t);
      const maximum = minimap.getMaxScrollTop();
      const positions = [];
      const subscription = minimap.onDidChangeScrollTop((map) =>
        positions.push(map.getScrollTop()),
      );
      t.after(() => subscription.dispose());
      for (const delta of [maximum * 2, 80, -40, -maximum * 2, -80, 40]) {
        assert.equal(wheel(delta).defaultPrevented, true);
      }
      assert.deepEqual(positions, [maximum, maximum - 20, 0, 20]);
      assert.equal(element.getScrollTop(), 500);
      assert.equal(events.length, 0);
    });

    it("routes one wheel to the editor after disabling independent scrolling", (t) => {
      const events = editorWheels(t);
      lumine.config.set("minimap.independentMinimapScroll", false);
      editor.update({ altWheelScrollMultiplier: 2 });
      const input = wheel(40, { altKey: true, buttons: 1, clientX: 20 });
      assert.equal(element.getScrollTop(), 580);
      assert.equal(input.defaultPrevented, true);
      assert.equal(events.length, 1);
      assert.ok(events[0].target === element);
      assert.equal(events[0].timeStamp, input.timeStamp);
      assert.equal(events[0].altKey, true);
      assert.equal(events[0].buttons, 1);
      assert.equal(events[0].clientX, 20);
      assert.equal(minimap.getScrollTop(), minimap.getScrollTopFromEditor());
      lumine.config.set("minimap.independentMinimapScroll", true);
      const linked = minimap.getScrollTop();
      wheel(40);
      assert.equal(minimap.getScrollTop(), linked + 20);
      assert.equal(element.getScrollTop(), 580);
      assert.equal(events.length, 1);
    });

    it("keeps momentum and timing when forwarding through a smooth editor", async (t) => {
      editor.update({ nativeScrolling: true, smoothScrolling: true, wheelScrollDuration: 120 });
      await new Promise(requestAnimationFrame);
      const events = editorWheels(t);
      lumine.config.set("minimap.independentMinimapScroll", false);
      const input = new WheelEvent("wheel", {
        bubbles: true,
        cancelable: true,
        deltaY: 40,
      });
      Object.defineProperty(input, "momentum", { value: true });
      Object.defineProperty(input, "timeStamp", { value: 123.25 });
      view.getFrontCanvas().dispatchEvent(input);
      assert.equal(input.defaultPrevented, true);
      assert.equal(events.length, 1);
      assert.equal(events[0].momentum, true);
      assert.equal(events[0].timeStamp, 123.25);
      await globalThis.waitForFrames(() => element.getScrollTop() === 540, {
        description: "the editor to consume exactly one forwarded wheel",
      });
      assert.equal(minimap.getScrollTop(), minimap.getScrollTopFromEditor());
    });

    it("lets a short map scroll a taller document without trapping its edges", (t) => {
      const events = editorWheels(t);
      editor.setText("text\n".repeat(40));
      element.setScrollTop(0);
      view.forceUpdateNow();
      assert.equal(minimap.getMaxScrollTop(), 0);
      assert.ok(element.getMaxScrollTop() >= 40);
      assert.equal(wheel(-40).defaultPrevented, false);
      assert.equal(wheel(40).defaultPrevented, true);
      assert.equal(element.getScrollTop(), 40);
      assert.equal(minimap.getScrollTop(), 0);
      assert.equal(events.length, 2);
      assert.ok(events.every((event) => event.target === element));
    });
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
