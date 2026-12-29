const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { StyleReader } = require("../../lib/style-reader");

describe("StyleReader", () => {
  let styleReader, target, styleSheets;

  function addStyleSheet(source) {
    const disposable = lumine.styles.addStyleSheet(source);
    styleSheets.push(disposable);
    return disposable;
  }

  beforeEach(() => {
    styleReader = new StyleReader();
    styleSheets = [];
    target = document.createElement("div");
    globalThis.attachToDOM(target);
  });

  afterEach(() => {
    for (const disposable of styleSheets) {
      disposable.dispose();
    }
  });

  it("reads a style from the DOM and caches it", () => {
    addStyleSheet(".foo { color: rgb(1, 2, 3); }");
    assert.equal(styleReader.retrieveStyleFromDom([".foo"], "color", target), "rgb(1, 2, 3)");

    // The cache is what keeps the drawing loop from hitting the DOM once per token.
    addStyleSheet(".foo { color: rgb(4, 5, 6); }");
    assert.equal(styleReader.retrieveStyleFromDom([".foo"], "color", target), "rgb(1, 2, 3)");

    styleReader.invalidateDOMStylesCache();
    assert.equal(styleReader.retrieveStyleFromDom([".foo"], "color", target), "rgb(4, 5, 6)");
  });

  describe("hasDOMStylesCacheChanged()", () => {
    it("reuses a single branch while rechecking unrelated token colors", () => {
      addStyleSheet(".group .member { color: rgb(1, 2, 3); }");
      for (let i = 0; i < 80; i++)
        styleReader.retrieveStyleFromDom(["group", "member.k" + i], "color", target);
      const observer = new MutationObserver(() => {});
      observer.observe(styleReader.dummyNode, { childList: true, subtree: true });
      try {
        assert.equal(styleReader.hasDOMStylesCacheChanged(), false);
        const additions = observer
          .takeRecords()
          .reduce((n, record) => n + record.addedNodes.length, 0);
        assert.ok(additions <= 2, "one matching two-level branch per recheck, got " + additions);
        assert.equal(styleReader.dummyNode.childElementCount, 0);
      } finally {
        observer.disconnect();
      }
    });

    it("preserves depth and only-child selectors through a theme update", () => {
      target.className = "scope-target";
      addStyleSheet(".scope-target .value {color: rgb(10,20,30)}");
      for (const scopes of [
        ["group", "value.two"],
        ["value.one"],
        ["group", "detail", "value.three"],
      ])
        assert.equal(styleReader.retrieveStyleFromDom(scopes, "color", target), "rgb(10, 20, 30)");
      assert.equal(styleReader.hasDOMStylesCacheChanged(), false);
      addStyleSheet(
        ".scope-target > span:only-child > .group:only-child > .value.two:empty { color: rgb(10, 11, 12) }",
      );
      assert.equal(styleReader.hasDOMStylesCacheChanged(), true);
      assert.equal(styleReader.dummyNode.childElementCount, 0);
      assert.equal(
        styleReader.retrieveStyleFromDom(["group", "value.two"], "color", target),
        "rgb(10, 20, 30)",
      );
    });

    it("compares the final palette even when the theme transitions between token classes", () => {
      addStyleSheet(
        ".swatch{transition:color 60s linear;} .swatch.a { color: rgb(1,2,3) } .swatch.b { color: rgb(4,5,6) }",
      );
      assert.equal(styleReader.retrieveStyleFromDom(["swatch.a"], "color", target), "rgb(1, 2, 3)");
      assert.equal(styleReader.retrieveStyleFromDom(["swatch.b"], "color", target), "rgb(4, 5, 6)");
      assert.equal(styleReader.hasDOMStylesCacheChanged(), false);
      addStyleSheet(".swatch.b {color:rgb(7,8,9)}");
      assert.equal(styleReader.hasDOMStylesCacheChanged(), true);
    });

    it("cleans up an interrupted probe before the next color read", (t) => {
      addStyleSheet(".solid:only-child {color:rgb(1,2,3)}");
      const fail = t.mock.method(window, "getComputedStyle", () => {
        throw new Error("read interrupted");
      });
      try {
        assert.throws(
          () => styleReader.retrieveStyleFromDom(["broken"], "color", target),
          /read interrupted/,
        );
      } finally {
        fail.mock.restore();
      }
      assert.equal(styleReader.dummyNode.childElementCount, 0);
      assert.equal(styleReader.retrieveStyleFromDom(["solid"], "color", target), "rgb(1, 2, 3)");
    });

    it("does not reparent the probe for a cached lookup and recovers after a host rebuild", () => {
      const second = document.createElement("div");
      globalThis.attachToDOM(second);
      addStyleSheet(".sample { color: rgb(1, 2, 3); } .other {color: rgb(4, 5, 6);}");
      styleReader.retrieveStyleFromDom(["sample"], "color", target);
      styleReader.retrieveStyleFromDom(["sample"], "color", second);
      const probe = styleReader.dummyNode;
      assert.equal(styleReader.retrieveStyleFromDom(["sample"], "color", target), "rgb(1, 2, 3)");
      assert.ok(probe.parentNode === second);
      second.replaceChildren();
      assert.equal(styleReader.retrieveStyleFromDom(["other"], "color", second), "rgb(4, 5, 6)");
      assert.ok(probe.parentNode === second);
      styleReader.releaseTarget(second);
      assert.ok(!probe.isConnected);
      assert.equal(styleReader.hasDOMStylesCacheChanged(), false);
      addStyleSheet(".sample { color: rgb(4,5,6); }");
      assert.equal(styleReader.hasDOMStylesCacheChanged(), true);
      assert.ok(!styleReader.targetNode);
    });

    it("keeps editor-specific CSS independent while reusing each target's cached colors", (t) => {
      const second = document.createElement("div");
      target.className = "first-editor";
      second.className = "second-editor";
      globalThis.attachToDOM(second);
      addStyleSheet(
        ".first-editor .token { color: rgb(1, 2, 3); } .second-editor .token { color: rgb(4, 5, 6); }",
      );
      assert.equal(styleReader.retrieveStyleFromDom(["token"], "color", target), "rgb(1, 2, 3)");
      assert.equal(styleReader.retrieveStyleFromDom(["token"], "color", second), "rgb(4, 5, 6)");
      const compute = t.mock.method(styleReader, "computeStyleFromDom");
      for (let i = 0; i < 3; i++) {
        assert.equal(styleReader.retrieveStyleFromDom(["token"], "color", target), "rgb(1, 2, 3)");
        assert.equal(styleReader.retrieveStyleFromDom(["token"], "color", second), "rgb(4, 5, 6)");
      }
      assert.equal(compute.mock.callCount(), 0);
      assert.equal(styleReader.hasDOMStylesCacheChanged(), false);
    });

    it("detects a restyle of another cached editor and restores the probe's current owner", () => {
      const second = document.createElement("div");
      second.className = "second-editor";
      globalThis.attachToDOM(second);
      addStyleSheet(
        ".token { color: rgb(1, 2, 3); } .second-editor .token { color: rgb(4, 5, 6); }",
      );
      styleReader.retrieveStyleFromDom(["token"], "color", second);
      styleReader.retrieveStyleFromDom(["token"], "color", target);
      addStyleSheet(".second-editor .token { color: rgb(7, 8, 9); }");
      assert.equal(styleReader.hasDOMStylesCacheChanged(), true);
      assert.equal(styleReader.dummyNode.parentNode, target);
      assert.equal(styleReader.retrieveStyleFromDom(["token"], "color", second), "rgb(4, 5, 6)");
      styleReader.invalidateDOMStylesCache();
      assert.equal(styleReader.retrieveStyleFromDom(["token"], "color", second), "rgb(7, 8, 9)");
      assert.equal(styleReader.retrieveStyleFromDom(["token"], "color", target), "rgb(1, 2, 3)");
    });

    it("preserves compound classes and nested scope boundaries in lookups and restyle probes", () => {
      addStyleSheet(
        ".foo.bar > .baz { color: rgb(1, 2, 3); } .foo > .bar.baz { color: rgb(4, 5, 6); }",
      );
      assert.equal(
        styleReader.retrieveStyleFromDom(["foo bar", "baz"], "color", target),
        "rgb(1, 2, 3)",
      );
      assert.equal(
        styleReader.retrieveStyleFromDom(["foo", "bar baz"], "color", target),
        "rgb(4, 5, 6)",
      );
      assert.equal(styleReader.hasDOMStylesCacheChanged(), false);
      addStyleSheet(".foo.bar > .baz { color: rgb(7, 8, 9); }");
      assert.equal(styleReader.hasDOMStylesCacheChanged(), true);
      assert.equal(
        styleReader.retrieveStyleFromDom(["foo bar", "baz"], "color", target, false),
        "rgb(7, 8, 9)",
      );
      assert.equal(styleReader.hasDOMStylesCacheChanged(), false);
    });

    it("keeps cached scope paths independent of a caller's array and clears every lookup on invalidation", () => {
      addStyleSheet(".foo { color: rgb(1, 2, 3); } .bar { color: rgb(4, 5, 6); }");
      const scopes = [".foo"];
      styleReader.retrieveStyleFromDom(scopes, "color", target);
      scopes[0] = ".bar";
      assert.equal(styleReader.retrieveStyleFromDom(scopes, "color", target), "rgb(4, 5, 6)");
      assert.equal(styleReader.hasDOMStylesCacheChanged(), false);
      addStyleSheet(".foo { color: rgb(7, 8, 9); }");
      styleReader.invalidateDOMStylesCache();
      assert.equal(styleReader.retrieveStyleFromDom([".foo"], "color", target), "rgb(7, 8, 9)");
    });

    it("is false when nothing has been read yet", () => {
      assert.equal(styleReader.hasDOMStylesCacheChanged(), false);
    });

    it("is false while the cached styles resolve to the same values", () => {
      addStyleSheet(".foo { color: rgb(1, 2, 3); } .bar { background-color: rgb(4, 5, 6); }");
      styleReader.retrieveStyleFromDom([".foo"], "color", target);
      styleReader.retrieveStyleFromDom([".bar"], "background-color", target);

      // Any package can attach a stylesheet to the window at any time; only the styles that were
      // actually read count as a change.
      addStyleSheet(".baz { color: rgb(7, 8, 9); }");
      assert.equal(styleReader.hasDOMStylesCacheChanged(), false);
    });

    it("is true once a cached style resolves differently", () => {
      addStyleSheet(".foo { color: rgb(1, 2, 3); } .bar { background-color: rgb(4, 5, 6); }");
      styleReader.retrieveStyleFromDom([".foo"], "color", target);
      styleReader.retrieveStyleFromDom([".bar"], "background-color", target);

      addStyleSheet(".bar { background-color: rgb(7, 8, 9); }");
      assert.equal(styleReader.hasDOMStylesCacheChanged(), true);
    });

    it("is true for a restyle that changes no stylesheet at all", () => {
      // A theme variant can be nothing more than an attribute on the document root.
      addStyleSheet(".foo { color: rgb(1, 2, 3); } [spec-variant] .foo { color: rgb(4, 5, 6); }");
      styleReader.retrieveStyleFromDom([".foo"], "color", target);

      target.setAttribute("spec-variant", "");
      assert.equal(styleReader.hasDOMStylesCacheChanged(), true);
    });

    it("leaves the cache as it is", () => {
      addStyleSheet(".foo { color: rgb(1, 2, 3); }");
      styleReader.retrieveStyleFromDom([".foo"], "color", target);

      addStyleSheet(".foo { color: rgb(4, 5, 6); }");
      assert.equal(styleReader.hasDOMStylesCacheChanged(), true);
      // The caller decides what to do about it: until the cache is invalidated, the minimap keeps
      // painting with the colors it last drew with.
      assert.equal(styleReader.retrieveStyleFromDom([".foo"], "color", target), "rgb(1, 2, 3)");
    });
  });
});
