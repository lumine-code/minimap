const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
describe("minimap in editor windows", () => {
  // Processing fixtures use a real grammar; None deliberately disables this package.
  beforeEach(async () => {
    await lumine.packages.activatePackage("language-text");
  });

  beforeEach(async () => {
    globalThis.attachToDOM(lumine.workspace.getElement());
    lumine.config.set("minimap.redrawDelay", 0);
    await lumine.packages.activatePackage("minimap");
  });
  afterEach(async () => {
    await lumine.packages.deactivatePackage("minimap");
    await lumine.workspace.discardEditorWindows();
  });
  it("keeps its model and binds frames, pixels and drag events to the new document", async (t) => {
    const editor = await lumine.workspace.open();
    editor.setText("alpha\n".repeat(100));
    await conditionPromise(() => !!editor.getElement().querySelector("lumine-text-editor-minimap"));
    const view = editor.getElement().querySelector("lumine-text-editor-minimap");
    const model = view.getModel();
    await conditionPromise(() => !view.paintFrame.pending && !model.flushFrame.pending);
    const staleFrames = [];
    const oldFrame = t.mock.method(window, "requestAnimationFrame", (callback) => {
      staleFrames.push(callback);
      return -staleFrames.length;
    });
    view.requestUpdate();
    view.requestUpdate();
    model.requestFlushChanges();
    model.requestFlushChanges();
    assert.equal(staleFrames.length, 2);
    oldFrame.mock.restore();

    const extra = await lumine.workspace.detachItem(editor, { show: true });
    const nativeWindow = extra.getDocument().defaultView;
    assert.equal(editor.getElement().querySelector("lumine-text-editor-minimap"), view);
    assert.equal(view.getModel(), model);
    assert.equal(view.ownerDocument, extra.getDocument());
    t.mock.getter(nativeWindow, "devicePixelRatio", () => 1.25);
    model.setDevicePixelRatioRounding(false);
    assert.equal(model.getDevicePixelRatio(), 1.25);
    await conditionPromise(() => !view.paintFrame.pending && !model.flushFrame.pending);
    const paint = t.mock.method(view, "update");
    const flush = t.mock.method(model, "flushChanges");
    for (const callback of staleFrames) callback(0);
    assert.equal(paint.mock.callCount(), 0);
    assert.equal(flush.mock.callCount(), 0);

    const frame = t.mock.method(nativeWindow, "requestAnimationFrame");
    view.requestForcedUpdate();
    view.requestUpdate();
    model.requestFlushChanges();
    model.requestFlushChanges();
    assert.equal(frame.mock.callCount(), 2);
    const resizeEdge = view.getBoundingClientRect().left;
    const initialWidth = lumine.config.get("minimap.width");
    const resizePointer = (target, type, x, buttons = 1) =>
      target.dispatchEvent(
        new nativeWindow.PointerEvent(type, {
          bubbles: true,
          cancelable: true,
          pointerId: 7,
          isPrimary: true,
          button: 0,
          buttons,
          clientX: x,
        }),
      );
    resizePointer(view.resizeHandle, "pointerdown", resizeEdge);
    frame.mock.resetCalls();
    resizePointer(extra.getDocument(), "pointermove", resizeEdge - 10);
    resizePointer(extra.getDocument(), "pointermove", resizeEdge - 20);
    assert.equal(frame.mock.callCount(), 1);
    await conditionPromise(() => view.offsetWidth === initialWidth + 20);
    assert.equal(lumine.config.get("minimap.width"), initialWidth);
    resizePointer(extra.getDocument(), "pointerup", resizeEdge - 20, 0);
    assert.equal(lumine.config.get("minimap.width"), initialWidth + 20);
    assert.equal(view.widthResize, null);
    const drag = t.mock.method(view, "drag", () => {});
    view.startDrag({ y: 10, isLeftMouse: true });
    extra
      .getDocument()
      .body.dispatchEvent(new nativeWindow.MouseEvent("mousemove", { clientY: 20, buttons: 1 }));
    assert.ok(drag.mock.callCount() > 0);
    extra.getDocument().body.dispatchEvent(new nativeWindow.MouseEvent("mouseup"));
    assert.equal(view.dragSubscription, null);
    const wheels = [];
    const record = (event) => wheels.push(event);
    editor.getElement().addEventListener("wheel", record);
    view.getFrontCanvas().dispatchEvent(
      new nativeWindow.WheelEvent("wheel", {
        view: nativeWindow,
        bubbles: true,
        cancelable: true,
        deltaY: 10,
      }),
    );
    editor.getElement().removeEventListener("wheel", record);
    assert.equal(wheels.length, 1);
    assert.ok(wheels[0].target === editor.getElement());
    assert.ok(wheels[0] instanceof nativeWindow.WheelEvent);
    assert.ok(wheels[0].view === nativeWindow);
    await lumine.workspace.attachWindow(extra);
    assert.equal(view.ownerDocument, document);
    assert.equal(view.attached, true);
  });
});
