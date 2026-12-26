const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

describe("minimap with no grammar", () => {
  let editor, main;
  beforeEach(async () => {
    await lumine.packages.activatePackage("language-text");
    globalThis.attachToDOM(lumine.workspace.getElement());
    lumine.config.set("minimap.autoToggle", true);
    editor = await lumine.workspace.open();
    editor.setGrammar(lumine.grammars.nullGrammar);
    main = (await lumine.packages.activatePackage(path.join(__dirname, "../.."))).mainModule;
    await flushMicrotasks();
  });
  afterEach(async () => {
    editor?.destroy();
    await lumine.packages.deactivatePackage("minimap");
    lumine.config.unset("minimap.autoToggle");
  });

  it("does not create a model, frees an existing model and recreates only on resume", () => {
    assert.equal(main.minimapForEditor(editor), undefined);
    assert.equal(main.editorsMinimaps.has(editor), false);
    const grammar = lumine.grammars.grammarForScopeName("text.plain");
    editor.setGrammar(grammar);
    const model = main.editorsMinimaps.get(editor);
    assert.notEqual(model, undefined);
    editor.setGrammar(lumine.grammars.nullGrammar);
    assert.equal(model.destroyed, true);
    assert.equal(main.editorsMinimaps.has(editor), false);
    assert.equal(editor.getElement().querySelector("lumine-text-editor-minimap"), null);
    editor.setGrammar(grammar);
    assert.notEqual(main.editorsMinimaps.get(editor), model);
  });
});
