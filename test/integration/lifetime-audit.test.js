const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
describe("Minimap runtime lifetime audit", () => {
  // Processing fixtures use a real grammar; None deliberately disables this package.
  beforeEach(async () => {
    await lumine.packages.activatePackage("language-text");
  });

  let main, editor, view, model, registries, leases, observed, toolkit, Registry;
  beforeEach(async () => {
    const workspace = lumine.views.getView(lumine.workspace);
    workspace.style.width = "800px";
    workspace.style.height = "400px";
    globalThis.attachToDOM(workspace);
    const marker = await lumine.packages.activatePackage("marker");
    toolkit = marker.mainModule.provideMarkerRegistry();
    Registry = marker.mainModule.registry.constructor;
    await lumine.packages.deactivatePackage("marker");
    lumine.config.set("minimap.autoToggle", true);
    main = (await lumine.packages.activatePackage("minimap")).mainModule;
    editor = await lumine.workspace.open();
    editor.setText(Array(50).fill("controlled minimap").join("\n"));
    await conditionPromise(() =>
      lumine.views.getView(editor).querySelector("lumine-text-editor-minimap"),
    );
    view = lumine.views.getView(editor).querySelector("lumine-text-editor-minimap");
    model = view.getModel();
    registries = [];
    leases = [];
    observed = [];
  });
  afterEach(async () => {
    view.dragSubscription?.dispose();
    for (const lease of leases) lease.dispose();
    await lumine.packages.deactivatePackage("minimap");
    for (const entry of observed) entry.disconnect();
    for (const registry of registries) registry.destroy();
    editor.destroy();
    lumine.config.unset("minimap.autoToggle");
  });
  it("releases the last style probe with its editor and on deactivation", async () => {
    const { styleReader } = require("../../lib/style-reader");
    const target = model.getTextEditorElement();
    styleReader.retrieveStyleFromDom([".editor"], "color", target, false);
    const node = styleReader.dummyNode;
    assert.ok(node.parentNode === target);
    model.destroy();
    assert.ok(!node.isConnected);
    assert.ok(!styleReader.targetNode);
    assert.ok(!styleReader.cachesByTarget.has(target));
    styleReader.retrieveStyleFromDom([".editor"], "color", target, false);
    const last = styleReader.dummyNode;
    await lumine.packages.deactivatePackage("minimap");
    assert.ok(!last.isConnected);
    assert.ok(!styleReader.targetNode);
    assert.equal(styleReader.cachedTargets.size, 0);
  });
  function service() {
    const registry = new Registry();
    registries.push(registry);
    const payload = {
      ...toolkit,
      attach: (target) => registry.attach(target),
      providers: () => [...registry.providers.values()],
      onDidChangeItems: (cb) => registry.onDidChangeItems(cb),
      onDidChangeLayers: (cb) => registry.onDidChangeLayers(cb),
    };
    return { registry, payload };
  }
  function provide(payload) {
    const lease = lumine.packages.serviceHub.provide("marker.registry", "1.0.0", payload);
    leases.push(lease);
    return lease;
  }
  it("keeps the newest marker hold when an older provider disappears", () => {
    const older = service(),
      newer = service();
    const first = provide(older.payload);
    main.markerLayers.attach(editor);
    provide(newer.payload);
    main.markerLayers.attach(editor);
    first.dispose();
    assert.equal(main.markerLayers.registry, newer.payload);
    assert.equal(newer.registry.sets.get(editor)?.refs, 1);
    assert.equal(older.registry.sets.has(editor), false);
  });
  it("shares a payload hold until its final real service edge disappears", () => {
    const { registry, payload } = service();
    const first = provide(payload);
    main.markerLayers.attach(editor);
    const second = provide(payload);
    main.markerLayers.attach(editor);
    assert.equal(main.markerLayers.registry, payload);
    assert.equal(registry.sets.get(editor)?.refs, 1);
    first.dispose();
    assert.equal(main.markerLayers.registry, payload);
    assert.equal(registry.sets.get(editor)?.refs, 1);
    second.dispose();
    assert.equal(registry.sets.has(editor), false);
    assert.equal(registry.destroyed, false);
  });
  it("retires the native intersection observer on every actual DOM detach", (t) => {
    view.detach();
    const Original = window.IntersectionObserver;
    t.mock.method(window, "IntersectionObserver", function (callback) {
      const observer = new Original(callback);
      t.mock.method(observer, "disconnect");
      observed.push(observer);
      return observer;
    });
    view.attach();
    const first = observed[0];
    view.detach();
    assert.equal(first.disconnect.mock.callCount(), 1);
    view.attach();
    const second = observed[1];
    view.destroy();
    assert.equal(second.disconnect.mock.callCount(), 1);
    assert.equal(first.disconnect.mock.callCount(), 1);
  });

  it("preserves the connected minimap and native observers while its center item moves", async (t) => {
    const owner = view.attachmentSubscriptions;
    const observer = view.intersectionObserver;
    const disconnect = t.mock.method(observer, "disconnect");
    const { pane } = await lumine.workspace.movePaneItem(editor, { splitDirection: "right" });
    assert.equal(pane.getActiveItem(), editor);
    assert.equal(view.attachmentSubscriptions, owner);
    assert.equal(view.intersectionObserver, observer);
    assert.equal(view.getModel(), model);
    assert.equal(view.isConnected, true);
    assert.equal(disconnect.mock.callCount(), 0);
    assert.notEqual(view.destroyed, true);
  });
  describe("drag ownership", () => {
    const mouse = (target, type, button, buttons, clientY) =>
      target.dispatchEvent(new MouseEvent(type, { bubbles: true, button, buttons, clientY }));
    const touch = (target, type, points) => {
      const event = new Event(type, { bubbles: true });
      Object.defineProperty(event, "changedTouches", {
        value: points.map(([identifier, y]) => ({ identifier, clientY: y, pageY: y })),
      });
      target.dispatchEvent(event);
    };
    it("stops a lost release instead of treating a later hover as a drag", (t) => {
      const scroll = t.mock.method(view, "scrollEditorToOffset", () => {});
      mouse(view.visibleArea, "mousedown", 0, 1, 15);
      mouse(document.body, "mousemove", 0, 0, 31);
      assert.equal(scroll.mock.callCount(), 0);
      assert.ok(!view.dragSubscription);
      mouse(document.body, "mousemove", 0, 1, 70);
      assert.equal(scroll.mock.callCount(), 0);
    });
    for (const [button, mask] of [
      [0, 1],
      [1, 4],
    ]) {
      it("finishes button " + button + " only on its own release, even over a control", (t) => {
        const scroll = t.mock.method(view, "scrollEditorToOffset", () => {});
        const control = document.createElement("button");
        globalThis.attachToDOM(control);
        control.addEventListener("mouseup", (event) => event.stopPropagation(), { once: true });
        mouse(view.visibleArea, "mousedown", button, mask, 15);
        mouse(document.body, "mouseup", 2, mask, 15);
        assert.ok(view.dragSubscription);
        mouse(document.body, "mousemove", 0, mask, 35);
        assert.equal(scroll.mock.callCount(), 1);
        mouse(control, "mouseup", button, 0, 45);
        assert.ok(!view.dragSubscription);
        assert.equal(scroll.mock.callCount(), 2);
        const offsets = scroll.mock.calls.map((call) => call.arguments[0]);
        assert.equal(offsets[1] - offsets[0], 10);
        mouse(document.body, "mousemove", 0, mask, 65);
        assert.equal(scroll.mock.callCount(), 2);
      });
    }
    it("retires the gesture on window blur and when hiding a retained tab", async (t) => {
      const scroll = t.mock.method(view, "scrollEditorToOffset", () => {});
      mouse(view.visibleArea, "mousedown", 0, 1, 15);
      view.visibleArea.dispatchEvent(new FocusEvent("blur"));
      assert.ok(view.dragSubscription);
      window.dispatchEvent(new FocusEvent("blur"));
      assert.ok(!view.dragSubscription);
      mouse(view.visibleArea, "mousedown", 0, 1, 15);
      const pane = lumine.workspace.paneForItem(editor);
      const other = lumine.workspace.buildTextEditor();
      t.after(() => other.destroy());
      pane.activateItem(other, { activatePane: true });
      await conditionPromise(() => !editor.getElement().isVisible());
      assert.ok(!view.dragSubscription);
      mouse(document.body, "mousemove", 0, 1, 65);
      assert.equal(scroll.mock.callCount(), 0);
    });
    it("keeps the original touch when a second finger moves or lifts", (t) => {
      const scroll = t.mock.method(view, "scrollEditorToOffset", () => {});
      touch(view.visibleArea, "touchstart", [[4, 10]]);
      touch(view.visibleArea, "touchstart", [[5, 80]]);
      touch(document.body, "touchmove", [[5, 90]]);
      mouse(document.body, "mousemove", 0, 1, 25);
      assert.equal(scroll.mock.callCount(), 0);
      touch(document.body, "touchend", [[5, 95]]);
      assert.ok(view.dragSubscription);
      touch(document.body, "touchmove", [[4, 25]]);
      assert.equal(scroll.mock.callCount(), 1);
      touch(document.body, "touchcancel", [[4, 40]]);
      assert.ok(!view.dragSubscription);
      assert.equal(scroll.mock.callCount(), 1);
    });
    it("reports a finite ratio for a document that fits", (t) => {
      t.mock.method(model, "getMaxScrollTop", () => 0);
      t.mock.method(model, "getScrollTop", () => 0);
      assert.equal(model.getScrollRatio(), 0);
    });
    it("does not start dragging a map retired by the initial middle click", (t) => {
      t.mock.method(view, "canvasMiddleMousePressed", () => view.destroy());
      const measure = t.mock.method(view.visibleArea, "getBoundingClientRect");
      view.canvasPressed({ y: 30, isMiddleMouse: true });
      assert.equal(measure.mock.callCount(), 0);
      assert.ok(!view.dragSubscription);
    });

    it("does not scroll a zero-length track or pass through a nonfinite offset", (t) => {
      t.mock.method(model, "getVisibleHeight", () => 120);
      t.mock.method(model, "getTextEditorScaledHeight", () => 120);
      const scroll = t.mock.method(model, "setTextEditorScrollTop", () => {});
      view.scrollEditorToOffset(0);
      view.scrollEditorToOffset(125);
      view.scrollEditorToOffset(NaN);
      assert.equal(scroll.mock.callCount(), 0);
    });
  });

  it("ends native body drag listeners when the view is destroyed mid gesture", (t) => {
    view.visibleArea.dispatchEvent(
      new MouseEvent("mousedown", { bubbles: true, button: 0, clientY: 10 }),
    );
    view.destroy();
    const scroll = t.mock.method(model, "setTextEditorScrollTop", () => {});
    document.body.dispatchEvent(
      new MouseEvent("mousemove", { bubbles: true, button: 0, clientY: 20 }),
    );
    assert.equal(scroll.mock.callCount(), 0);
  });
  it("publishes model retirement before a did-destroy observer reenters destroy", () => {
    let calls = 0;
    model.onDidDestroy(() => {
      if (++calls === 1) model.destroy();
    });
    model.destroy();
    assert.equal(calls, 1);
    assert.equal(model.isDestroyed(), true);
  });
  it("does not create a model through a retired package handle", () => {
    main.deactivate();
    const returned = main.minimapForEditor(editor);
    if (returned) returned.destroy();
    assert.equal(returned, undefined);
    assert.equal(main.editorsMinimaps?.size ?? 0, 0);
  });
  it("applies the configured opacity to an actual computed rgba theme color", () => {
    leases.push(
      lumine.styles.addStyleSheet("lumine-text-editor { color: rgba(20, 80, 140, 0.3); }"),
    );
    lumine.config.set("minimap.textOpacity", 0.5);
    view.setDisplayCodeHighlights(false);
    require("../../lib/style-reader").styleReader.invalidateDOMStylesCache();
    assert.equal(view.isVisible(), true);
    const context = view.tokensLayer.context;
    context.fillStyle = "#ff00ff";
    view.forceUpdateNow();
    const probe = document.createElement("canvas");
    probe.width = probe.height = 1;
    const pixels = probe.getContext("2d");
    // Inspect the published pixels, whether they were drawn directly or copied
    // from a retained tile. Context fillStyle is not the canvas's output.
    const rendered = context.getImageData(0, 0, context.canvas.width, context.canvas.height).data;
    let strongest = 0;
    for (let i = 4; i < rendered.length; i += 4)
      if (rendered[i + 3] > rendered[strongest + 3]) strongest = i;
    const actual = Array.from(rendered.slice(strongest, strongest + 4));
    pixels.fillStyle = "rgba(20, 80, 140, 0.5)";
    pixels.fillRect(0, 0, 1, 1);
    assert.deepEqual(actual, Array.from(pixels.getImageData(0, 0, 1, 1).data));
    lumine.config.unset("minimap.textOpacity");
  });
  it("preserves a newer toggle from a real model destruction observer", () => {
    model.onDidDestroy(() => main.toggle());
    main.toggle();
    const current = lumine.views.getView(editor).querySelector("lumine-text-editor-minimap");
    assert.notEqual(current, null);
    assert.equal(current?.getModel().isDestroyed(), false);
    assert.equal(main.minimapForEditor(editor), current?.getModel());
  });
  it("releases its exact editor registration when an editor's model is manually destroyed", (t) => {
    model.destroy();
    const registrations = [];
    const subscribe = editor.onDidDestroy.bind(editor);
    t.mock.method(editor, "onDidDestroy", (callback) => {
      const registration = subscribe(callback);
      t.mock.method(registration, "dispose");
      registrations.push(registration);
      return registration;
    });
    const replacement = main.minimapForEditor(editor);
    replacement.destroy();
    assert.ok(registrations.length > 0);
    for (const registration of registrations) assert.ok(registration.dispose.mock.callCount() > 0);
    assert.equal(editor.isDestroyed(), false);
  });
  it("disposes an actual registry subscription returned after allocation retires its consumer", (t) => {
    const { registry, payload } = service();
    let subscription;
    payload.onDidChangeItems = (callback) => {
      subscription = registry.onDidChangeItems(callback);
      t.mock.method(subscription, "dispose");
      main.deactivate();
      return subscription;
    };
    provide(payload);
    assert.equal(subscription.dispose.mock.callCount(), 1);
    assert.equal(registry.destroyed, false);
  });
  it("publishes one complete set of dimensions when a grammar loses its scoped settings", (t) => {
    let changeGrammar;
    const subscribe = editor.onDidChangeGrammar.bind(editor);
    t.mock.method(editor, "onDidChangeGrammar", (callback) => {
      changeGrammar = callback;
      return subscribe(callback);
    });
    const minimap = new model.constructor({ textEditor: editor });
    const snapshots = [];
    try {
      const read = lumine.config.get.bind(lumine.config);
      t.mock.method(lumine.config, "get", (key, ...args) =>
        key?.startsWith("minimap.") ? undefined : read(key, ...args),
      );
      minimap.onDidChangeConfig(() => {
        snapshots.push([minimap.getCharWidth(), minimap.getCharHeight(), minimap.getInterline()]);
      });
      changeGrammar(editor.getGrammar());
      assert.deepEqual(snapshots, [[1, 2, 1]]);
      assert.ok(Number.isFinite(minimap.measureViewport().visibleAreaHeight));
    } finally {
      minimap.destroy();
    }
  });

  it("does not recreate native configuration subscriptions through a copied retired grammar callback", (t) => {
    model.destroy();
    let copied;
    const subscribe = editor.onDidChangeGrammar.bind(editor);
    t.mock.method(editor, "onDidChangeGrammar", (callback) => {
      copied = callback;
      return subscribe(callback);
    });
    const replacement = new model.constructor({ textEditor: editor });
    replacement.destroy();
    const registrations = [];
    const observe = lumine.config.onDidChange.bind(lumine.config);
    t.mock.method(lumine.config, "onDidChange", (...args) => {
      const registration = observe(...args);
      registrations.push(registration);
      return registration;
    });
    try {
      copied(editor.getGrammar());
      assert.equal(registrations.length, 0);
    } finally {
      for (const registration of registrations) registration.dispose();
    }
  });
});

describe("Minimap style probe ownership", () => {
  it("moves its singleton probe between real target elements without leaving old probes", () => {
    const { StyleReader } = require("../../lib/style-reader");
    const reader = new StyleReader();
    const first = document.createElement("div"),
      second = document.createElement("div");
    globalThis.attachToDOM(first);
    globalThis.attachToDOM(second);
    reader.retrieveStyleFromDom(["controlled.first"], "color", first, false);
    const oldProbe = reader.dummyNode;
    reader.retrieveStyleFromDom(["controlled.second"], "color", second, false);
    assert.equal(reader.dummyNode, oldProbe);
    assert.equal(oldProbe.parentNode, second);
    assert.equal(first.childElementCount, 0);
    assert.equal(second.childElementCount, 1);
  });
});
