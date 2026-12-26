const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { coalesce } = require("../../lib/utils");

describe("coalesce", () => {
  it("collapses a burst into a single call", async () => {
    let calls = 0;
    const coalesced = coalesce(() => calls++);

    coalesced();
    coalesced();
    coalesced();
    assert.equal(calls, 0);

    await Promise.resolve();
    assert.equal(calls, 1);
  });

  it("runs before the next task, so its work makes the same frame", async () => {
    // This is the whole point of using it over a debounce: the theme switch wraps its stylesheet
    // swap in a View Transition, and the minimap has to re-read the colors within that same task
    // to redraw as part of the cross-fade.
    const order = [];
    const coalesced = coalesce(() => order.push("coalesced"));

    const task = new Promise((resolve) =>
      setTimeout(() => {
        order.push("task");
        resolve();
      }, 0),
    );
    coalesced();

    await task;
    assert.deepEqual(order, ["coalesced", "task"]);
  });

  it("re-arms after running", async () => {
    let calls = 0;
    const coalesced = coalesce(() => calls++);

    coalesced();
    await Promise.resolve();
    coalesced();
    await Promise.resolve();
    assert.equal(calls, 2);
  });

  it("passes through the arguments of the first call in a burst", async () => {
    let seen;
    const coalesced = coalesce((...args) => (seen = args));

    coalesced("a", 1);
    coalesced("b", 2);

    await Promise.resolve();
    assert.deepEqual(seen, ["a", 1]);
  });
});
