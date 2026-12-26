const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const TokenRasterCache = require("../../lib/token-raster-cache");

describe("minimap token raster cache", () => {
  let cache, context, paint;
  beforeEach((t) => {
    cache = new TokenRasterCache();
    const canvas = document.createElement("canvas");
    canvas.width = 16;
    canvas.height = 400;
    context = canvas.getContext("2d");
    paint = t.mock.fn((target, first, last, offset) => {
      target.clearRect(0, offset * 2, 16, (last - first) * 2);
      target.fillStyle = "#ff0000";
      target.fillRect(0, offset * 2, 16, (last - first) * 2);
    });
  });
  afterEach(() => cache.clear());

  it("reuses colored pixels across distant viewport changes", () => {
    cache.draw(context, 0, 20, 0, 16, 2, paint);
    cache.draw(context, 1000, 1020, 0, 16, 2, paint);
    context.clearRect(0, 0, 16, 400);
    cache.draw(context, 0, 20, 0, 16, 2, paint);
    assert.equal(paint.mock.callCount(), 2);
    assert.deepEqual([...context.getImageData(0, 0, 1, 1).data], [255, 0, 0, 255]);
  });

  it("repaints changed colors and invalidates shifted rows", () => {
    cache.draw(context, 0, 20, 0, 16, 2, paint);
    paint.mock.resetCalls();
    cache.invalidate([{ start: 5, end: 6, screenDelta: 0 }]);
    cache.draw(context, 0, 20, 0, 16, 2, paint);
    assert.deepEqual(paint.mock.calls.at(-1).arguments.slice(1), [5, 7, 5]);
    paint.mock.resetCalls();
    cache.invalidate([{ start: 10, end: 10, screenDelta: 2 }]);
    cache.draw(context, 0, 20, 0, 16, 2, paint);
    assert.deepEqual(paint.mock.calls.at(-1).arguments.slice(1), [10, 20, 10]);
  });

  it("releases evicted canvases within a byte allowance", () => {
    cache.draw(context, 0, 128, 0, 2048, 8, () => {});
    const first = cache.tiles.get(0).canvas;
    cache.draw(context, 128, 384, 0, 2048, 8, () => {});
    assert.ok(cache.bytes <= 16 * 1024 * 1024);
    assert.equal(cache.tiles.size, 2);
    assert.equal(first.width, 0);
    cache.clear();
    assert.equal(cache.bytes, 0);
  });

  it("retains direct drawing for fractional row pixels", () => {
    assert.equal(cache.draw(context, 0, 20, 0, 16, 2.5, paint), false);
    assert.equal(paint.mock.callCount(), 0);
    assert.equal(cache.tiles.size, 0);
  });
});
