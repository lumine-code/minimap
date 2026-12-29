const { AnimationFrame, Emitter, CompositeDisposable } = require("lumine");
const EditorMetrics = require("./editor-metrics");
const { configSchema } = require("../package.json");

function dimension(key, value) {
  return Number.isFinite(value) && value >= configSchema[key].minimum ? value : null;
}

let nextModelId = 1;

/**
 * The Minimap class is the underlying model of a <MinimapElement>. Most manipulations of the minimap is done through the model.
 *
 * Any Minimap instance is tied to a `TextEditor`. Their lifecycle follow the one of their target `TextEditor`, so they
 * are destroyed whenever their `TextEditor` is destroyed.
 */
class Minimap {
  /**
   * Creates a new Minimap instance for the given `TextEditor`.
   *
   * @param {Object} options An object with the new Minimap properties
   * @param {TextEditor} options.textEditor The target text editor for the minimap
   * @param {number} [options.width] The minimap width in pixels
   * @param {number} [options.height] The minimap height in pixels
   * @throws {Error} Cannot create a minimap without an editor
   */
  constructor(options = {}) {
    if (!options.textEditor) {
      throw new Error("Cannot create a minimap without an editor");
    }

    /**
     * The Minimap's minimapElement.
     *
     * @type {MinimapElement}
     * @access private
     */
    this.minimapElement = undefined;

    /**
     * The Minimap's text editor.
     *
     * @type {TextEditor}
     * @access private
     */
    this.textEditor = options.textEditor;

    /**
     * The Minimap's text editor element.
     *
     * @access private
     */
    this.editorElement = undefined;

    /**
     * The width of the current Minimap.
     *
     * @type {number}
     * @access private
     */
    this.width = options.width;
    /**
     * The height of the current Minimap.
     *
     * @type {number}
     * @access private
     */
    this.height = options.height;
    /**
     * The id of the current Minimap.
     *
     * @type {Number}
     * @access private
     */
    this.id = nextModelId++;
    /**
     * The events emitter of the current Minimap.
     *
     * @type {Emitter}
     * @access private
     */
    this.emitter = new Emitter();
    /**
     * The Minimap's subscriptions.
     *
     * @type {CompositeDisposable}
     * @access private
     */
    this.subscriptions = new CompositeDisposable();
    /**
     * The adapter object leverage the access to several properties from the `TextEditor`/`TextEditorElement` to support
     * the different APIs between different editor versions.
     *
     * @type {Object}
     * @access private
     */
    this.adapter = undefined;
    /**
     * The char height of the current Minimap, will be `undefined` unless `setCharWidth` is called.
     *
     * @type {number}
     * @access private
     */
    this.charHeight = null;
    /**
     * The char height from the package's configuration. Will be overriden by the instance value.
     *
     * @type {number}
     * @access private
     */
    this.configCharHeight = null;
    /**
     * The char width of the current Minimap, will be `undefined` unless `setCharWidth` is called.
     *
     * @type {number}
     * @access private
     */
    this.charWidth = null;
    /**
     * The char width from the package's configuration. Will be overriden by the instance value.
     *
     * @type {number}
     * @access private
     */
    this.configCharWidth = null;
    /**
     * The interline of the current Minimap, will be `undefined` unless `setCharWidth` is called.
     *
     * @type {number}
     * @access private
     */
    this.interline = null;
    /**
     * The interline from the package's configuration. Will be overriden by the instance value.
     *
     * @type {number}
     * @access private
     */
    this.configInterline = null;
    /**
     * The devicePixelRatioRounding of the current Minimap, will be `undefined` unless `setDevicePixelRatioRounding` is called.
     *
     * @type {boolean}
     * @access private
     */
    this.devicePixelRatioRounding = null;
    /**
     * The devicePixelRatioRounding from the package's configuration. Will be overriden by the instance value.
     *
     * @type {boolean}
     * @access private
     */
    this.configDevicePixelRatioRounding = null;
    /**
     * A number of milliseconds which determines how often the minimap should redraw itself after detecting changes in
     * the text editor. A value of 0 will cause the minimap to redraw immediately.
     *
     * @type {number}
     * @access private
     */
    this.redrawDelay = 0;
    /**
     * A boolean value to store whether this Minimap have been destroyed or not.
     *
     * @type {boolean}
     * @access private
     */
    this.destroyed = false;
    /**
     * A boolean value to store whether the `scrollPastEnd` setting is enabled or not.
     *
     * @type {boolean}
     * @access private
     */
    this.scrollPastEnd = false;

    /**
     * An array of changes registered with textEditor.onDidChange() which have not yet been handled
     *
     * @type {Array}
     * @access private
     */
    this.pendingChangeEvents = [];

    /**
     * Timer reference which, once fired, will flush all the pending changes stored in this.pendingChangeEvents array.
     *
     * @type {Timer | null}
     * @access private
     */
    this.flushChangesTimer = null;
    this.flushFrame = new AnimationFrame();
    this.flushOnFrame = () => this.flushChanges();

    this.adapter = new EditorMetrics(this.textEditor);

    /**
     * When in independent scrolling mode, this value is used instead of the scroll computed from the editor.
     *
     * @type {number}
     * @access private
     */
    this.scrollTop = 0;

    let configSubscription = this.subscribeToConfig();
    if (this.independentMinimapScroll) this.updateScrollTop();

    this.subscriptions.add(
      configSubscription,

      this.textEditor.onDidChangeGrammar(() => {
        if (this.destroyed) return;
        this.subscriptions.remove(configSubscription);
        configSubscription.dispose();

        const next = this.subscribeToConfig();
        configSubscription = next;
        this.subscriptions.add(next);
        this.updateScrollTop(true);
        if (!this.destroyed && configSubscription === next) this.emitter.emit("did-change-config");
      }),

      this.adapter.onDidChangeScrollTop(() => {
        if (this.ignoreTextEditorScroll || this.inChangeScrollTop) return;
        this.inChangeScrollTop = true;
        try {
          this.updateScrollTop(true);
        } finally {
          this.inChangeScrollTop = false;
        }
      }),

      this.adapter.onDidChangeScrollLeft(() => {
        this.emitter.emit("did-change-scroll-left", this);
      }),

      this.textEditor.onDidChange((changes) => {
        this.scheduleChanges(changes);
      }),

      this.getTextEditorElement().onDidDetach(() => {
        this.flushChanges();
      }),

      this.textEditor.onDidDestroy(() => {
        this.destroy();
      }),

      /*
      FIXME Some changes occuring during the tokenization produces
      ranges that deceive the canvas rendering by making some
      lines at the end of the buffer intact while they are in fact not,
      resulting in extra lines appearing at the end of the minimap.
      Forcing a whole repaint to fix that bug is suboptimal but works.
      */
      this.textEditor.onDidTokenize(() => {
        this.emitter.emit("did-change-config");
      }),
    );
  }

  /** Destroys the model. */
  destroy() {
    if (this.destroyed) {
      return;
    }

    this.destroyed = true;
    clearTimeout(this.flushChangesTimer);
    this.flushFrame.dispose();
    this.pendingChangeEvents = [];
    this.subscriptions.dispose();
    this.emitter.emit("did-destroy");
    this.emitter.dispose();
  }

  /**
   * Returns `true` when this `Minimap` has benn destroyed.
   *
   * @returns {boolean} Whether this Minimap has been destroyed or not
   */
  isDestroyed() {
    return this.destroyed;
  }

  /**
   * Schedule changes from textEditor.onDidChange() to be handled at a later time
   *
   * @param {Array} changes The changes to be scheduled
   * @returns Void
   * @access private
   */
  scheduleChanges(changes) {
    if (this.destroyed) return;
    // Text edits are arrays. A complete display reset is a single object.
    if (Array.isArray(changes)) {
      for (const change of changes) this.pendingChangeEvents.push(change);
    } else {
      this.pendingChangeEvents.push(changes);
    }

    if (!this.redrawDelay) {
      this.requestFlushChanges();
      return;
    }

    if (!this.flushChangesTimer) {
      // If any changes happened within the timeout's delay, a timeout will already have been
      // scheduled -> no need to schedule again
      this.flushChangesTimer = setTimeout(() => {
        this.requestFlushChanges();
      }, this.redrawDelay);
    }
  }

  /**
   * Flush all changes which have been scheduled for later processing by this.scheduleChanges()
   *
   * @returns Void
   * @access private
   */
  flushChanges() {
    if (this.destroyed) return;
    this.flushFrame.cancel();
    clearTimeout(this.flushChangesTimer);
    this.flushChangesTimer = null;
    if (!this.pendingChangeEvents.length) return;
    const changes = this.pendingChangeEvents;
    this.pendingChangeEvents = [];
    this.emitChanges(changes);
  }

  /**
   * Requests flush changes if not already requested
   *
   * @returns Void
   * @access private
   */
  requestFlushChanges() {
    if (this.destroyed) return;
    const window = this.getTextEditorElement().ownerDocument.defaultView;
    if (!window) return this.flushChanges();
    this.flushFrame.schedule(window, this.flushOnFrame);
  }

  /**
   * Registers an event listener to the `did-change` event.
   *
   * @param {function(event:Object):void} callback A function to call when the event is triggered. the callback will be
   *   called with an event object with the following properties:
   *
   *   - Start: The change's start row number
   *   - End: The change's end row number
   *   - ScreenDelta: the delta in buffer rows between the versions before and after the change
   *
   * @returns {Disposable} A disposable to stop listening to the event
   */
  onDidChange(callback) {
    return this.emitter.on("did-change", callback);
  }

  /**
   * Registers an event listener to the `did-change-config` event.
   *
   * @param {function():void} callback A function to call when the event is triggered.
   * @returns {Disposable} A disposable to stop listening to the event
   */
  onDidChangeConfig(callback) {
    return this.emitter.on("did-change-config", callback);
  }

  /**
   * Registers an event listener to the `did-change-scroll-top` event.
   *
   * The event is dispatched when the text editor `scrollTop` value have been changed or when the minimap scroll top
   * have been changed in independent scrolling mode.
   *
   * @param {function(minimap:Minimap):void} callback A function to call when the event is triggered. The current
   *   Minimap is passed as argument to the callback.
   * @returns {Disposable} A disposable to stop listening to the event
   */
  onDidChangeScrollTop(callback) {
    return this.emitter.on("did-change-scroll-top", callback);
  }

  /**
   * Registers an event listener to the `did-change-scroll-left` event.
   *
   * @param {function(minimap:Minimap):void} callback A function to call when the event is triggered. The current
   *   Minimap is passed as argument to the callback.
   * @returns {Disposable} A disposable to stop listening to the event
   */
  onDidChangeScrollLeft(callback) {
    return this.emitter.on("did-change-scroll-left", callback);
  }

  /**
   * Registers an event listener to the `did-destroy` event.
   *
   * This event is dispatched when this Minimap have been destroyed. It can occurs either because the {@link destroy}
   * method have been called on the Minimap or because the target text editor have been destroyed.
   *
   * @param {function():void} callback A function to call when the event is triggered.
   * @returns {Disposable} A disposable to stop listening to the event
   */
  onDidDestroy(callback) {
    return this.emitter.on("did-destroy", callback);
  }

  /**
   * Registers to the config changes for the current editor scope.
   *
   * @returns {Disposable} The disposable to dispose all the registered events
   * @access private
   */
  subscribeToConfig() {
    const subs = new CompositeDisposable();
    const opts = { scope: this.textEditor.getRootScopeDescriptor() };
    const redraw = () => this.emitter.emit("did-change-config");
    const resize = () => {
      this.updateScrollTop();
      if (!this.destroyed && !subs.disposed) redraw();
    };
    // A grammar can be removed after the package schema has gone away.
    // Read a complete set of dimensions before notifying the view. A paint
    // with an absent character width would request NaN columns from Core.
    const setting = (key, field, changed) => {
      const assign = (value) => {
        if (key === "charWidth" || key === "charHeight" || key === "interline")
          value = dimension(key, value);
        this[field] = value ?? configSchema[key].default;
      };
      const path = "minimap." + key;
      assign(lumine.config.get(path, opts));
      subs.add(
        lumine.config.onDidChange(path, opts, ({ newValue }) => {
          if (this.destroyed || subs.disposed) return;
          assign(newValue);
          changed?.();
        }),
      );
    };
    this.scrollPastEnd = lumine.config.get("editor.scrollPastEnd", opts);
    subs.add(
      ...["editor.showInvisibles", "editor.invisibles"].map((key) =>
        lumine.config.onDidChange(key, opts, redraw),
      ),
      lumine.config.onDidChange("editor.scrollPastEnd", opts, ({ newValue }) => {
        this.scrollPastEnd = newValue;
        redraw();
      }),
    );
    setting("charHeight", "configCharHeight", resize);
    setting("charWidth", "configCharWidth", resize);
    setting("interline", "configInterline", resize);
    setting("independentMinimapScroll", "independentMinimapScroll", () =>
      this.updateScrollTop(true),
    );
    setting("scrollSensitivity", "scrollSensitivity");
    setting("redrawDelay", "redrawDelay");
    setting("devicePixelRatioRounding", "configDevicePixelRatioRounding", resize);
    return subs;
  }

  /** @returns {MinimapElement} Returns the current minimapElement */
  getMinimapElement() {
    return this.minimapElement;
  }

  /**
   * Returns the `TextEditor` that this minimap represents.
   *
   * @returns {TextEditor} This Minimap's text editor
   */
  getTextEditor() {
    return this.textEditor;
  }

  /**
   * Returns the `TextEditorElement` for the Minimap's `TextEditor`.
   *
   * @returns {TextEditorElement} The minimap's text editor element
   */
  getTextEditorElement() {
    if (this.editorElement) {
      return this.editorElement;
    }

    this.editorElement = lumine.views.getView(this.getTextEditor());
    return this.editorElement;
  }

  /**
   * Returns the height of the `TextEditor` at the Minimap scale.
   *
   * @returns {number} The scaled height of the text editor
   */
  getTextEditorScaledHeight() {
    return this.adapter.getHeight() * this.getVerticalScaleFactor();
  }

  /**
   * Returns the `TextEditor` scroll top value at the Minimap scale.
   *
   * @returns {number} The scaled scroll top of the text editor
   */
  getTextEditorScaledScrollTop() {
    return this.adapter.getScrollTop() * this.getVerticalScaleFactor();
  }

  /**
   * Returns the `TextEditor` scroll left value at the Minimap scale.
   *
   * @returns {number} The scaled scroll left of the text editor
   */
  getTextEditorScaledScrollLeft() {
    return this.adapter.getScrollLeft() * this.getHorizontalScaleFactor();
  }

  /**
   * Returns the `TextEditor` maximum scroll top value.
   *
   * @returns {number} The maximum scroll top of the text editor
   */
  getTextEditorMaxScrollTop() {
    return this.adapter.getMaxScrollTop();
  }

  /**
   * Returns the `TextEditor` scroll top value.
   *
   * @returns {number} The scroll top of the text editor
   */
  getTextEditorScrollTop() {
    return this.adapter.getScrollTop();
  }

  /**
   * Sets the scroll top of the `TextEditor`.
   *
   * @param {number} scrollTop The new scroll top value
   */
  setTextEditorScrollTop(scrollTop, ignoreTextEditorScroll = false) {
    // The editor emits synchronously and skips an unchanged or clipped
    // offset. A silent write must never consume the next user's scroll.
    const previous = this.ignoreTextEditorScroll;
    this.ignoreTextEditorScroll = ignoreTextEditorScroll;
    try {
      this.adapter.setScrollTop(scrollTop);
    } finally {
      this.ignoreTextEditorScroll = previous;
    }
  }

  /**
   * Returns the `TextEditor` scroll left value.
   *
   * @returns {number} The scroll left of the text editor
   */
  getTextEditorScrollLeft() {
    return this.adapter.getScrollLeft();
  }

  /**
   * Returns the height of the `TextEditor`.
   *
   * @returns {number} The height of the text editor
   */
  getTextEditorHeight() {
    return this.adapter.getHeight();
  }

  /**
   * Returns the `TextEditor` scroll as a value normalized between `0` and `1`.
   *
   * When the `scrollPastEnd` setting is enabled the value may exceed `1` as the maximum scroll value used to compute
   * this ratio compensate for the extra height in the editor. **Use {@link getCapedTextEditorScrollRatio} when you need
   * a value that is strictly between `0` and `1`.**
   *
   * @returns {number} The scroll ratio of the text editor
   */
  getTextEditorScrollRatio() {
    return this.adapter.getScrollTop() / (this.getTextEditorMaxScrollTop() || 1);
  }

  /**
   * Returns the `TextEditor` scroll as a value normalized between `0` and `1`.
   *
   * The returned value will always be strictly between `0` and `1`.
   *
   * @returns {number} The scroll ratio of the text editor strictly between 0 and 1
   */
  getCapedTextEditorScrollRatio() {
    return Math.min(1, this.getTextEditorScrollRatio());
  }

  /**
   * Returns the height of the whole minimap in pixels based on the `minimap` settings.
   *
   * @returns {number} The height of the minimap
   */
  getHeight() {
    const additionalHeight = this.scrollPastEnd ? this.textEditor.getRowsPerPage() : 0;
    return (this.adapter.getScreenLineCount() + additionalHeight) * this.getLineHeight();
  }

  /**
   * Returns the width of the whole minimap in pixels based on the `minimap` settings.
   *
   * @returns {number} The width of the minimap
   */
  getWidth() {
    return this.textEditor.getMaxScreenLineLength() * this.getCharWidth();
  }

  /**
   * Returns the height the Minimap content will take on screen.
   *
   * When the Minimap height is greater than the `TextEditor` height, the `TextEditor` height is returned instead.
   *
   * @returns {number} The visible height of the Minimap
   */
  getVisibleHeight() {
    return Math.min(this.getScreenHeight(), this.getHeight());
  }

  /**
   * Returns the height the minimap should take once displayed, which is the height of the `TextEditor`.
   *
   * @returns {number} The total height of the Minimap
   */
  getScreenHeight() {
    return this.adapter.getHeight();
  }

  /**
   * Returns the width the whole Minimap will take on screen.
   *
   * @returns {number} The width of the Minimap when displayed
   */
  getVisibleWidth() {
    return Math.min(this.getScreenWidth(), this.getWidth());
  }

  /**
   * Returns the measured width of the Minimap viewport.
   *
   * @returns {number} The Minimap screen width
   */
  getScreenWidth() {
    return this.width ?? 0;
  }

  /**
   * Sets the height and width the Minimap is displayed at.
   *
   * This method is called by the <MinimapElement> for this Minimap so that the model is kept in sync with the view.
   *
   * @param {number} height The new height of the Minimap
   * @param {number} width The new width of the Minimap
   */
  setScreenHeightAndWidth(height, width) {
    if (this.width !== width || this.height !== height) {
      this.height = height;
      this.width = width;
      this.updateScrollTop();
    }
  }

  /**
   * Returns the vertical scaling factor when converting coordinates from the `TextEditor` to the Minimap.
   *
   * @returns {number} The Minimap vertical scaling factor
   */
  getVerticalScaleFactor() {
    return this.getLineHeight() / this.textEditor.getLineHeightInPixels();
  }

  /**
   * Returns the horizontal scaling factor when converting coordinates from the `TextEditor` to the Minimap.
   *
   * @returns {number} The Minimap horizontal scaling factor
   */
  getHorizontalScaleFactor() {
    return this.getCharWidth() / this.textEditor.getDefaultCharWidth();
  }

  /**
   * Returns the height of a line in the Minimap in pixels.
   *
   * @returns {number} A line's height in the Minimap
   */
  getLineHeight() {
    return this.getCharHeight() + this.getInterline();
  }

  /**
   * Returns the width of a character in the Minimap in pixels.
   *
   * @returns {number} A character's width in the Minimap
   */
  getCharWidth() {
    if (this.charWidth != null) {
      return this.charWidth;
    } else {
      return this.configCharWidth;
    }
  }

  /**
   * Sets the char width for this Minimap. This value will override the value from the config for this instance only. A
   * `did-change-config` event is dispatched.
   *
   * @fires {did-change-config} when The value is changed
   * @param {number} charWidth The new width of a char in the Minimap
   */
  setCharWidth(charWidth) {
    this.charWidth = dimension("charWidth", charWidth);
    this.emitter.emit("did-change-config");
  }

  /**
   * Returns the height of a character in the Minimap in pixels.
   *
   * @returns {number} A character's height in the Minimap
   */
  getCharHeight() {
    if (this.charHeight != null) {
      return this.charHeight;
    } else {
      return this.configCharHeight;
    }
  }

  /**
   * Sets the char height for this Minimap. This value will override the value from the config for this instance only. A
   * `did-change-config` event is dispatched.
   *
   * @fires {did-change-config} when The value is changed
   * @param {number} charHeight The new height of a char in the Minimap
   */
  setCharHeight(charHeight) {
    this.charHeight = dimension("charHeight", charHeight);
    this.emitter.emit("did-change-config");
  }

  /**
   * Returns the height of an interline in the Minimap in pixels.
   *
   * @returns {number} The interline's height in the Minimap
   */
  getInterline() {
    if (this.interline != null) {
      return this.interline;
    } else {
      return this.configInterline;
    }
  }

  /**
   * Sets the interline height for this Minimap. This value will override the value from the config for this instance
   * only. A `did-change-config` event is dispatched.
   *
   * @fires {did-change-config} when The value is changed
   * @param {number} interline The new height of an interline in the Minimap
   */
  setInterline(interline) {
    this.interline = dimension("interline", interline);
    this.emitter.emit("did-change-config");
  }

  /**
   * Returns the status of devicePixelRatioRounding in the Minimap.
   *
   * @returns {boolean} The devicePixelRatioRounding status in the Minimap
   */
  getDevicePixelRatioRounding() {
    if (this.devicePixelRatioRounding != null) {
      return this.devicePixelRatioRounding;
    } else {
      return this.configDevicePixelRatioRounding;
    }
  }

  /**
   * Sets the devicePixelRatioRounding status for this Minimap. This value will override the value from the config for
   * this instance only. A `did-change-config` event is dispatched.
   *
   * @fires {did-change-config} when The value is changed
   * @param {boolean} devicePixelRatioRounding The new status of devicePixelRatioRounding in the Minimap
   */
  setDevicePixelRatioRounding(devicePixelRatioRounding) {
    this.devicePixelRatioRounding = devicePixelRatioRounding;
    this.emitter.emit("did-change-config");
  }

  /**
   * Returns the devicePixelRatio in the Minimap in pixels.
   *
   * @returns {number} The devicePixelRatio in the Minimap
   */
  getDevicePixelRatio() {
    const devicePixelRatio = this.getTextEditorElement().ownerDocument.defaultView.devicePixelRatio;
    if (this.getDevicePixelRatioRounding()) {
      if (devicePixelRatio >= 1) {
        return Math.round(devicePixelRatio);
      } else {
        return Math.max(Math.round(devicePixelRatio * 10) / 10, 0.1);
      }
    }
    return devicePixelRatio;
  }

  /**
   * Returns the index of the first visible row in the Minimap.
   *
   * @returns {number} The index of the first visible row
   */
  getFirstVisibleScreenRow(scrollTop = this.getScrollTop()) {
    return Math.floor(scrollTop / this.getLineHeight());
  }

  /**
   * Returns the index of the last visible row in the Minimap.
   *
   * @returns {number} The index of the last visible row
   */
  getLastVisibleScreenRow(scrollTop = this.getScrollTop()) {
    return Math.ceil((scrollTop + this.getScreenHeight()) / this.getLineHeight());
  }

  // Measure before updating the DOM. The indicator, raster and marker layers
  // must all use the same fractional scroll position for this frame.
  measureViewport() {
    this.adapter.enableCache();
    try {
      this.adapter.prepareViewport(
        this.getLineHeight(),
        this.independentMinimapScroll ? this.scrollTop : null,
      );
      // Editing below the editor viewport can shorten an independently
      // scrolled map without generating an editor scroll event.
      if (this.independentMinimapScroll) {
        this.scrollTop = Math.min(this.scrollTop, this.getMaxScrollTop());
      }
      const scrollTop = this.getScrollTop();
      return {
        scrollTop,
        firstRow: this.getFirstVisibleScreenRow(scrollTop),
        lastRow: this.getLastVisibleScreenRow(scrollTop),
        lineHeight: this.getLineHeight(),
        devicePixelRatio: this.getDevicePixelRatio(),
        visibleAreaLeft: this.getTextEditorScaledScrollLeft(),
        visibleAreaTop: this.getTextEditorScaledScrollTop() - scrollTop,
        visibleAreaHeight: this.getTextEditorScaledHeight(),
        editorHeight: this.adapter.getHeight(),
        screenLineCount: this.adapter.getScreenLineCount(),
      };
    } finally {
      this.adapter.clearCache();
    }
  }

  /**
   * Returns true when the `independentMinimapScroll` setting have been enabled.
   *
   * @returns {boolean} Whether the minimap can scroll independently
   */
  scrollIndependentlyOnMouseWheel() {
    return this.independentMinimapScroll;
  }

  /**
   * Returns the current scroll of the Minimap.
   *
   * The Minimap can scroll only when its height is greater that the height of its `TextEditor`.
   *
   * @returns {number} The scroll top of the Minimap
   */
  getScrollTop() {
    return this.independentMinimapScroll ? this.scrollTop : this.getScrollTopFromEditor();
  }

  /**
   * Sets the minimap scroll top value.
   *
   * @fires {did-change-scroll-top} if The Minimap scrolls independently of its editor
   * @param {number} scrollTop The new scroll top for the Minimap
   */
  setScrollTop(scrollTop) {
    this.applyScrollTop(scrollTop, this.getMaxScrollTop());
  }

  applyScrollTop(scrollTop, maximum) {
    this.scrollTop = Math.max(0, Math.min(maximum, scrollTop));

    if (this.independentMinimapScroll) {
      this.emitter.emit("did-change-scroll-top", this);
    }
  }

  /**
   * Returns the minimap scroll as a ration between 0 and 1.
   *
   * @returns {number} The minimap scroll ratio
   */
  getScrollRatio() {
    const maximum = this.getMaxScrollTop();
    return maximum ? this.getScrollTop() / maximum : 0;
  }

  /**
   * Updates the scroll top value with the one computed from the text editor when the minimap is in the independent
   * scrolling mode.
   *
   * @access private
   */
  updateScrollTop(notify = false) {
    // A linked map reads the editor directly. In independent mode reset the
    // stored position first and publish the same single notification.
    if (this.independentMinimapScroll) this.scrollTop = this.getScrollTopFromEditor();
    if (notify || this.independentMinimapScroll) this.emitter.emit("did-change-scroll-top", this);
  }

  /**
   * Returns the scroll top as computed from the text editor scroll top.
   *
   * @returns {number} The computed scroll top value
   */
  getScrollTopFromEditor() {
    return Math.abs(this.getCapedTextEditorScrollRatio() * this.getMaxScrollTop());
  }

  /**
   * Returns the maximum scroll value of the Minimap.
   *
   * @returns {number} The maximum scroll top for the Minimap
   */
  getMaxScrollTop() {
    return Math.max(0, this.getHeight() - this.getScreenHeight());
  }

  /**
   * Returns `true` when the Minimap can scroll.
   *
   * @returns {boolean} Whether this Minimap can scroll or not
   */
  canScroll() {
    return this.getMaxScrollTop() > 0;
  }

  /**
   * Scrolls an independent map, keeping wheel gestures local at both ends.
   *
   * @param {WheelEvent} event The mouse wheel event
   * @returns {boolean} Whether the map owns this wheel event
   * @access private
   */
  onMouseWheel(event) {
    if (!this.scrollIndependentlyOnMouseWheel() || !event.deltaY) return false;
    const maximum = this.getMaxScrollTop();
    if (!maximum) return false;

    event.preventDefault();
    let delta = event.deltaY * this.scrollSensitivity;
    if (event.deltaMode === WheelEvent.DOM_DELTA_LINE) delta *= this.getLineHeight();
    if (event.deltaMode === WheelEvent.DOM_DELTA_PAGE) delta *= this.getScreenHeight();
    if ((delta < 0 && this.scrollTop > 0) || (delta > 0 && this.scrollTop < maximum))
      this.applyScrollTop(this.scrollTop + delta, maximum);
    return true;
  }

  /**
   * Delegates to `TextEditor#getMarker`.
   *
   * @access private
   */
  getMarker(id) {
    return this.textEditor.getMarker(id);
  }

  /**
   * Delegates to `TextEditor#findMarkers`.
   *
   * @access private
   */
  findMarkers(o) {
    try {
      return this.textEditor.findMarkers(o);
    } catch {
      return [];
    }
  }

  /**
   * Delegates to `TextEditor#markBufferRange`.
   *
   * @access private
   */
  markBufferRange(range) {
    return this.textEditor.markBufferRange(range);
  }

  /**
   * Emits a change events with the passed-in changes as data.
   *
   * @param {Object} changes A change to dispatch
   * @access private
   */
  emitChanges(changes) {
    for (const change of changes) {
      const { oldRange, newRange } = change;
      if (!oldRange || !newRange) {
        this.emitter.emit("did-change", {
          start: 0,
          end: Infinity,
          screenDelta: 0,
          bufferDelta: 0,
        });
        continue;
      }
      const removed = oldRange.end.row - oldRange.start.row;
      const inserted = newRange.end.row - newRange.start.row;
      // Changes in a batch use their resulting coordinates. Applying them in
      // order keeps the previously painted rows in that same coordinate space.
      this.emitter.emit("did-change", {
        start: newRange.start.row,
        end: newRange.start.row + removed,
        screenDelta: inserted - removed,
        bufferDelta: inserted - removed,
      });
    }
  }

  editorDestroyed() {
    this.adapter.editorDestroyed();
  }
}

module.exports = Minimap;
