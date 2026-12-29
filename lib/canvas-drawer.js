const markerLayers = require("./marker-layers");
const { styleReader } = require("./style-reader");
const CanvasLayer = require("./canvas-layer");
const candidateItemsInRange = require("./marker-range-index");
const TokenRasterCache = require("./token-raster-cache");

const regexEscape = /[$()*+./?[\\\]^{|}-]/g;

function escapeRegExp(string) {
  return string ? string.replace(regexEscape, "\\$&") : "";
}

function signaturesEqual(previous, next) {
  return previous?.length === next.length && previous.every((value, i) => value === next[i]);
}

/**
 * `CanvasDrawer` is responsible for the rendering of a `Minimap` in a `canvas` element.
 *
 * It is the base class of `MinimapElement`, which supplies the model and the display settings the
 * drawing reads.
 */
class CanvasDrawer extends HTMLElement {
  /** Initializes the canvas elements needed to perform the `Minimap` rendering. */
  initializeCanvas() {
    /**
     * The main canvas layer where lines are rendered.
     *
     * @type {CanvasLayer}
     */
    this.tokensLayer = new CanvasLayer();
    this.tokenRasterCache = new TokenRasterCache();
    this.tokenDrawSignature = null;
    this.markerDrawSignature = null;

    /**
     * The marker layers other packages provide, drawn under the text. Created
     * lazily by `ensureMarkers`: the canvas machinery arrives through the
     * marker hub's service, which is wired only after activation -- and the
     * first elements are built during it.
     *
     * @type {MarkerCanvas | null}
     */
    this.markers = null;
    // Seeded empty rather than undefined: with no probes yet the digest is the
    // empty string, and an unseeded field would read that as a change and force
    // a redraw on the first unrelated stylesheet the window attaches.
    this.markerSignature = "";

    if (!this.pendingChanges) {
      /**
       * Stores the changes from the text editor.
       *
       * @type {Object[]}
       * @access private
       */
      this.pendingChanges = [];
    }
  }

  /**
   * Returns the uppermost canvas in the MinimapElement.
   *
   * @returns {HTMLCanvasElement} The html canvas element
   */
  getFrontCanvas() {
    return this.tokensLayer.canvas;
  }

  /**
   * Attaches the canvases into the specified container.
   *
   * @param {HTMLElement} parent The canvases' container
   * @access private
   */
  attachCanvases(parent) {
    this.canvasesContainer = parent;
    this.ensureMarkers();
    this.tokensLayer.attach(parent);
  }

  /**
   * Builds the marker canvas once the hub's toolkit is available.
   *
   * Inserted before the tokens canvas, so the markers sit under the code rather
   * than over it: they are absolutely positioned siblings, and document order
   * is what stacks them.
   *
   * @returns {MarkerCanvas | null}
   * @access private
   */
  ensureMarkers() {
    if (this.markerRegistry !== markerLayers.registry) {
      const previous = this.markers;
      this.markers = null;
      this.markerRegistry = markerLayers.registry;
      previous?.destroy();
    }
    if (!this.markers && this.canvasesContainer) {
      this.markers = markerLayers.createMarkerCanvas({ className: "minimap-markers" });
      if (this.markers) {
        this.canvasesContainer.insertBefore(
          this.markers.element,
          this.canvasesContainer.firstChild,
        );
      }
    }
    return this.markers;
  }

  /**
   * Changes the size of all the canvas layers at once.
   *
   * @param {number} width The new width for the three canvases
   * @param {number} height The new height for the three canvases
   * @access private
   */
  setCanvasesSize(width, height) {
    this.tokensLayer.setSize(width, height);
    this.offscreenFirstRow = this.offscreenLastRow = null;
    this.tokenDrawSignature = this.markerDrawSignature = null;
  }

  /** Performs an update of the rendered `Minimap` based on the changes registered in the instance. */
  updateCanvas(viewport = this.minimap.measureViewport()) {
    const { firstRow, lastRow, devicePixelRatio } = viewport;
    const lineHeight = viewport.lineHeight * devicePixelRatio;
    const charHeight = this.minimap.getCharHeight() * devicePixelRatio;
    const charWidth = this.minimap.getCharWidth() * devicePixelRatio;
    const { width: canvasWidth, height: canvasHeight } = this.tokensLayer.getSize();
    const editor = this.minimap.getTextEditor();
    const invisibles = editor.getInvisibles();
    // Row-count changes arrive through the delayed pendingChanges queue.
    // Comparing the live count here would paint them before applying that queue.
    const signature = [
      editor,
      canvasWidth,
      canvasHeight,
      devicePixelRatio,
      lineHeight,
      charHeight,
      charWidth,
      this.displayCodeHighlights,
      this.textOpacity,
      this.maxTokensInOneLine,
      invisibles.cr,
      invisibles.eol,
      invisibles.space,
      invisibles.tab,
    ];
    const forced = this.offscreenFirstRow == null || this.offscreenLastRow == null;
    const inputsChanged = !signaturesEqual(this.tokenDrawSignature, signature);
    const visibleChange = this.pendingChanges.some(
      ({ start, end, screenDelta }) => start < lastRow && (end >= firstRow || screenDelta !== 0),
    );
    const tokensChanged =
      forced ||
      inputsChanged ||
      visibleChange ||
      firstRow !== this.offscreenFirstRow ||
      lastRow !== this.offscreenLastRow;

    // A draw reads the latest buffer. Consume its delayed edits before
    // reusing pixels, so the timer cannot later shift those rows again.
    if (tokensChanged) this.minimap.flushChanges();
    if (forced || inputsChanged) this.tokenRasterCache.clear();
    else this.tokenRasterCache.invalidate(this.pendingChanges);

    const maxColumns = Math.ceil(canvasWidth / charWidth) + 1;
    if (tokensChanged || this.highlightingReleased) {
      this.highlightingReleased = false;
      if (this.displayCodeHighlights && this.maxTokensInOneLine > 0) {
        editor.requestHighlightingForScreenRows(this, firstRow, lastRow, { maxColumns });
      } else {
        editor.requestHighlightingForScreenRows(this, 0, 0);
      }
    }

    if (tokensChanged) {
      // Incompatible geometry or colors invalidate both pixel caches.
      if (inputsChanged) this.offscreenFirstRow = this.offscreenLastRow = null;
      this.drawLines(viewport, {
        editor,
        lineHeight,
        charHeight,
        charWidth,
        canvasWidth,
        maxColumns,
        invisibles,
      });
      this.tokenDrawSignature = signature;
      this.offscreenFirstRow = firstRow;
      this.offscreenLastRow = lastRow;
    }
    this.pendingChanges = [];

    // Explicit invalidations also repaint marker styles; ordinary viewport
    // movement leaves unchanged tokens and marker layers alone.
    if (forced) this.markerDrawSignature = null;
    this.drawMarkers(firstRow, lastRow, viewport.lineHeight);
  }

  /**
   * Draws the marker layers for the visible rows.
   *
   * A layer speaks in screen rows, and a minimap row is a fixed height, so a
   * range is one rectangle rather than one per row. Colours, widths and
   * stacking come from the same style probe scrollmap uses, which is what lets
   * a layer package ship one stylesheet for both maps.
   *
   * @param {number} firstRow The first visible screen row
   * @param {number} lastRow The last visible screen row
   * @param {number} lineHeight The height of a row in CSS pixels
   * @access private
   */
  drawMarkers(firstRow, lastRow, lineHeight) {
    const markers = this.ensureMarkers();
    const width = this.width;
    const height = this.height + lineHeight;
    if (!markers || !(width > 0) || !(height > 0)) {
      return;
    }

    const layers = [...markerLayers.enabledLayersFor(this.minimap.getTextEditor())];
    const signature = [
      markers,
      firstRow,
      lastRow,
      width,
      height,
      lineHeight,
      this.ownerDocument.defaultView.devicePixelRatio,
    ];
    for (const layer of layers) signature.push(layer.props, layer.items);
    if (signaturesEqual(this.markerDrawSignature, signature)) return;

    const regions = [];
    for (const layer of layers) {
      for (const item of candidateItemsInRange(layer.items, firstRow, lastRow)) {
        const start = item.row;
        const end = item.end ?? item.row;
        if (end < firstRow || start > lastRow) continue;
        const top = Math.max(start, firstRow);
        const bottom = Math.min(end, lastRow);
        regions.push({
          y: (top - firstRow) * lineHeight,
          height: (bottom - top + 1) * lineHeight,
          className: markerLayers.classNameFor(layer.props, item),
        });
      }
    }

    markers.draw(regions, width, height);
    this.markerDrawSignature = signature;
  }

  /**
   * Whether the marker styles would draw differently than they last did.
   *
   * Re-reads the probes without writing the cache, so a stylesheet that never
   * touched a marker costs a layout read and nothing else.
   *
   * @returns {boolean}
   * @access private
   */
  markerStylesChanged() {
    if (!this.markers) {
      return false;
    }
    const signature = this.markers.signature(this.width, this.height);
    if (signature === this.markerSignature) {
      return false;
    }
    this.markerSignature = signature;
    return true;
  }

  // Reuse intact pixels from the previous viewport, then fill the exposed
  // gaps from raster tiles. Fractional row heights paint directly.
  drawLines(
    viewport,
    { editor, lineHeight, charHeight, charWidth, canvasWidth, maxColumns, invisibles },
  ) {
    const { firstRow, lastRow, screenLineCount } = viewport;
    const tokenOptions = {
      highlightingOwner: this,
      maxTokens: this.maxTokensInOneLine,
      maxColumns,
    };
    const editorElement = this.minimap.getTextEditorElement();
    const invisibleRegExp = getInvisibleRegExp(invisibles);
    const palette = this.displayCodeHighlights ? styleReader.colorBatch(editorElement) : null;
    let defaultColor;
    const { textOpacity } = this;

    const { tokensLayer, tokenRasterCache } = this;
    const paint = (context, first, last, offset) => {
      // The front canvas was cleared once. Only reused tiles contain old
      // pixels, and their row boundaries are always integral.
      if (context !== tokensLayer.context) {
        context.clearRect(0, offset * lineHeight, canvasWidth, (last - first) * lineHeight);
      }
      // Paint cached colors directly until the first miss. Finish the
      // remaining tokens in source order before the tile can be reused.
      // Bound the queue even when a fractional row height bypasses tiles.
      let deferred;
      const flush = () => {
        palette.resolve();
        for (const { text, colors, x, y } of deferred)
          drawToken(
            context,
            text,
            transparentize(colors.color ?? "", textOpacity),
            x,
            y,
            charWidth,
            charHeight,
          );
        deferred = null;
      };
      for (let row = first; row < last; row++) {
        const tokens = editor.tokensForScreenRow(row, tokenOptions);
        const y = (offset + row - first) * lineHeight;
        let x = 0;
        for (const token of tokens) {
          if (x >= canvasWidth) break;
          const text = invisibleRegExp ? token.text.replace(invisibleRegExp, " ") : token.text;
          if (whitespaceTokenRegex.test(text)) {
            x += text.length * charWidth;
          } else {
            if (!palette) {
              defaultColor ??= getTokenColor([".editor"], editorElement, textOpacity);
              x = drawToken(context, text, defaultColor, x, y, charWidth, charHeight);
              continue;
            }
            const colors = palette.get(token.scopes);
            if (!deferred && colors.color !== undefined) {
              x = drawToken(
                context,
                text,
                transparentize(colors.color, textOpacity),
                x,
                y,
                charWidth,
                charHeight,
              );
            } else {
              (deferred ??= []).push({ text, colors, x, y });
              // Match drawToken's fractional column rounding.
              for (let i = 0; i < text.length; i++) x += charWidth;
              if (deferred.length === 2048) flush();
            }
          }
        }
      }
      if (deferred) flush();
    };

    const { context } = tokensLayer;
    const drawGap = (first, last) => {
      last = Math.min(last, screenLineCount);
      if (first >= last || tokenOptions.maxTokens <= 0) return;
      const offset = first - firstRow;
      if (!tokenRasterCache.draw(context, first, last, offset, canvasWidth, lineHeight, paint)) {
        paint(context, first, last, offset);
      }
    };

    // The bottom row may be cropped by the backing store. Reuse only
    // complete rows when a scroll would move those pixels into view.
    const completeRows = Math.floor(tokensLayer.canvas.height / lineHeight);
    const intactRanges = computeIntactRanges(
      firstRow,
      lastRow,
      this.pendingChanges,
      this.offscreenFirstRow,
      Math.min(this.offscreenLastRow, this.offscreenFirstRow + completeRows),
      lineHeight,
    );
    tokensLayer.clearCanvas();
    for (const range of intactRanges) {
      const top = Math.floor((range.start - firstRow) * lineHeight);
      const bottom = Math.floor((range.end - firstRow) * lineHeight);
      tokensLayer.copyPartFromOffscreen(
        Math.floor(range.offscreenRow * lineHeight),
        top,
        bottom - top,
      );
    }
    let currentRow = firstRow;
    for (const range of intactRanges) {
      drawGap(currentRow, range.start);
      currentRow = range.end;
    }
    drawGap(currentRow, lastRow);
    tokensLayer.copyToOffscreen();
  }
}

const whitespaceTokenRegex = /^\s+$/;

/**
 * Draws a single token on the given context.
 *
 * @param {CanvasRenderingContext2D} context The target canvas context
 * @param {string} text The token's text content
 * @param {string} color The token's CSS color
 * @param {number} x The x position of the token in the line
 * @param {number} y The y position of the line in the minimap
 * @param {number} charWidth The width of a character in the minimap
 * @param {number} charHeight The height of a character in the minimap
 * @returns {number} The x position at the end of the token
 * @access private
 */
function drawToken(context, text, color, x, y, charWidth, charHeight) {
  context.fillStyle = color;

  let chars = 0;
  for (let j = 0, len = text.length; j < len; j++) {
    const char = text[j];
    if (char === " ") {
      if (chars > 0) {
        context.fillRect(x - chars * charWidth, y, chars * charWidth, charHeight);
      }
      chars = 0;
    } else {
      chars++;
    }
    x += charWidth;
  }
  if (chars > 0) {
    context.fillRect(x - chars * charWidth, y, chars * charWidth, charHeight);
  }
  return x;
}

/**
 * Returns the regexp to replace invisibles substitution characters in editor lines.
 *
 * @param {Object} invisibles
 * @returns {RegExp|null} The regular expression to match invisible characters
 * @access private
 */
function getInvisibleRegExp({ cr, eol, space, tab }) {
  const symbols = [cr, eol, space, tab].filter((s) => typeof s === "string" && s.length > 0);
  return symbols.length ? new RegExp(symbols.map(escapeRegExp).join("|"), "g") : null;
}

/**
 * Returns the text color for the passed-in scopes
 *
 * The color value is read from the DOM by creating a node structure that match the token `scope` property.
 *
 * @param {string[]} scopes An array of scopes for a `TextEditor` token (token.scopeDescriptor || token.scopes)
 * @param {TextEditorElement} editorElement
 * @param {number} textOpacity
 * @returns {string} The CSS color for the provided token
 */
function getTokenColor(scopes, editorElement, textOpacity) {
  const color = styleReader.retrieveStyleFromDom(scopes, "color", editorElement, true);

  return transparentize(color, textOpacity);
}

/**
 * Applies the specified opacity to a computed CSS color through the native color parser.
 *
 * @param {string} color The computed CSS color to transparentize
 * @param {number} opacity The opacity amount
 * @returns {string} The transparentized CSS color
 * @access private
 */
function transparentize(color, opacity) {
  return `rgb(from ${color} r g b / ${opacity})`;
}

// Changes include their end row. Pixel copies use half-open ranges, kept in
// order so each gap is painted once, even for multiple edits in one frame.
function computeIntactRanges(
  firstRow,
  lastRow,
  changes,
  offscreenFirstRow,
  offscreenLastRow,
  lineHeight,
) {
  if (offscreenFirstRow == null || offscreenLastRow == null) return [];
  let ranges = [{ start: offscreenFirstRow, end: offscreenLastRow, offscreenRow: 0 }];

  for (const { start, end, screenDelta } of changes) {
    if (!ranges.length) return [];
    if (start >= ranges.at(-1).end || (screenDelta === 0 && end < ranges[0].start)) continue;
    const next = [];
    for (const range of ranges) {
      if (start >= range.end || (end < range.start && screenDelta === 0)) {
        next.push(range);
        continue;
      }

      if (start > range.start) next.push({ ...range, end: start });
      // Rows after the old affected span move by the edit's delta. Their
      // source pixels stay at the same offset in the previous viewport.
      const suffix = Math.max(range.start, end + 1);
      if (suffix < range.end) {
        next.push({
          start: suffix + screenDelta,
          end: range.end + screenDelta,
          offscreenRow: range.offscreenRow + suffix - range.start,
        });
      }
    }
    ranges = next;
  }

  return ranges.filter((range) => {
    // A subpixel translation changes coverage at glyph edges. The cached
    // bitmap can be reused only when the two rows have the same pixel phase.
    const shift = (range.start - firstRow - range.offscreenRow) * lineHeight;
    if (!Number.isInteger(shift)) return false;
    if (range.start < firstRow) {
      range.offscreenRow += firstRow - range.start;
      range.start = firstRow;
    }
    range.end = Math.min(range.end, lastRow);
    return range.start < range.end;
  });
}

module.exports = CanvasDrawer;
