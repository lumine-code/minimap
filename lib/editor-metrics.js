/**
 * The editor scroll metrics the minimap renders against, with an opt-in cache so a single
 * update reads each of them at most once.
 *
 * @access private
 */
class EditorMetrics {
  constructor(textEditor) {
    this.textEditor = textEditor;
    this.textEditorElement = lumine.views.getView(this.textEditor);
  }

  enableCache() {
    this.cache = {};
  }

  clearCache() {
    this.cache = null;
  }

  onDidChangeScrollTop(callback) {
    return this.textEditorElement.onDidChangeScrollTop(callback);
  }

  onDidChangeScrollLeft(callback) {
    return this.textEditorElement.onDidChangeScrollLeft(callback);
  }

  getHeight() {
    if (this.editorDestroyed()) return 0;
    if (!this.cache) return this.textEditorElement.getHeight();
    return (this.cache.height ??= this.textEditorElement.getHeight());
  }

  getScreenLineCount() {
    if (this.cache?.screenLineCount != null) return this.cache.screenLineCount;
    const count = this.hasUnprojectedRows()
      ? this.textEditor.getApproximateScreenLineCount()
      : this.textEditor.getScreenLineCount();
    if (this.cache) this.cache.screenLineCount = count;
    return count;
  }

  hasUnprojectedRows() {
    const { displayLayer } = this.textEditor;
    return (
      displayLayer.softWrapColumn !== Infinity &&
      displayLayer.indexedBufferRowCount < this.textEditor.getLineCount()
    );
  }

  // Resolve only the page the canvas can paint, before reading the shared
  // extent. A linked map follows the editor's top with one page of slack for
  // scroll-past-end. An independent map may be far ahead of the editor.
  prepareViewport(lineHeight, independentTop) {
    if (this.editorDestroyed() || !this.hasUnprojectedRows()) return;
    const start =
      independentTop == null
        ? this.textEditorElement.getFirstVisibleScreenRow() + this.textEditor.getRowsPerPage()
        : Math.floor(independentTop / lineHeight);
    const end = start + Math.ceil(this.getHeight() / lineHeight);
    if (Number.isFinite(end)) this.textEditor.lineLengthForScreenRow(end);
  }

  getScrollTop() {
    if (!this.cache) return this.computeScrollTop();
    return (this.cache.scrollTop ??= this.computeScrollTop());
  }

  computeScrollTop() {
    if (this.editorDestroyed()) {
      return 0;
    }

    const scrollTop = this.textEditorElement.getScrollTop();
    const lineHeight = this.textEditor.getLineHeightInPixels();
    let firstRow = this.textEditorElement.getFirstVisibleScreenRow();

    if (Number.isNaN(firstRow)) {
      return 0;
    }

    const component = this.textEditorElement.component;
    // Reading a full pixel position can synchronously measure column zero.
    // The vertical index works before the destination tile is mounted too.
    // Falling back to raw pixels there would temporarily count block heights
    // that this row-based overview otherwise omits, then jump back on paint.
    let lineTop = component.pixelPositionAfterBlocksForRow(firstRow);

    if (lineTop > scrollTop) {
      firstRow -= 1;
      if (firstRow < 0) return 0;
      lineTop = component.pixelPositionAfterBlocksForRow(firstRow);
    }

    const lineY = firstRow * lineHeight;
    const offset = Math.min(scrollTop - lineTop, lineHeight);
    return lineY + offset;
  }

  setScrollTop(scrollTop) {
    if (this.editorDestroyed()) {
      return;
    }

    this.textEditorElement.setScrollTop(scrollTop);
  }

  getScrollLeft() {
    if (this.editorDestroyed()) {
      return 0;
    }

    return this.textEditorElement.getScrollLeft();
  }

  getMaxScrollTop() {
    if (this.editorDestroyed()) {
      return 0;
    }

    // Use the raw value from the editor, which already includes the extra scroll space
    // added by the scrollPastEnd setting. No compensation is applied here: the
    // minimap scroll ratio uses this as its denominator, so the minimap proportionally
    // tracks the full scroll range and only reaches its own maximum when the editor
    // is fully in the scroll-past-end zone (last line at the top of the viewport).
    return this.textEditorElement.getMaxScrollTop();
  }

  editorDestroyed() {
    return (
      !this.textEditor ||
      this.textEditor.isDestroyed() ||
      !this.textEditorElement.component ||
      !this.textEditorElement.getModel() ||
      !this.textEditorElement.parentNode
    );
  }
}

module.exports = EditorMetrics;
