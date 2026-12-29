const dotRegexp = /\.+/g;
const rgbExtractRegexp = /rgb(a?)\((\d+), (\d+), (\d+)(, (\d+(\.\d+)?))?\)/;
const hueRegexp = /hue-rotate\((-?\d+)deg\)/;
const STYLE_DATA = Symbol("styleData");

class StyleReader {
  constructor() {
    this.cachesByTarget = new WeakMap();
    this.cachedTargets = new Set();
    this.dummyNode = undefined;
    this.targetNode = undefined;
  }

  retrieveStyleFromDom(scopes, property, targetNode, getFromCache = true) {
    if (scopes.length === 0) {
      return "";
    }

    const cache = this.cacheFor(targetNode);
    const entry = entryFor(cache, scopes);
    const cachedData = entry.values;

    if (getFromCache) {
      const value = cachedData[property];
      if (value !== undefined) {
        return value;
      }
    }

    // A hit on a different split must not move a live node between editors.
    this.ensureDummyNodeExistence(targetNode);
    const value = this.computeStyleFromDom(scopes, property);

    if (value !== "") {
      cachedData[property] = value;
      cache.styles.set(entry.scopes, cachedData);
    }

    return value;
  }

  /**
   * Reads a style from the DOM, bypassing the cache.
   *
   * The dummy node must have been created first, as the scopes are resolved by building a matching
   * node structure inside it.
   *
   * @param {string[]} scopes An array of scopes to match
   * @param {string} property The CSS property to read
   * @returns {string} The computed value of `property`
   * @access private
   */
  computeStyleFromDom(scopes, property) {
    const root = this.dummyNode;
    try {
      return readProperty(scopeStyle(root, scopes), property);
    } finally {
      root.replaceChildren();
    }
  }

  // A tile may receive dozens of new scopes in one syntax publication.
  // Cache hits use the same paths as individual reads. The caller collects
  // misses only until it has to publish this part of the canvas.
  colorBatch(target) {
    const cache = this.cacheFor(target);
    const empty = { color: "" };
    let pending;
    return {
      get(scopes) {
        if (!scopes.length) return empty;
        const { scopes: key, values } = entryFor(cache, scopes);
        if (values.color === undefined) (pending ??= new Map()).set(key, values);
        return values;
      },
      resolve: () => {
        if (!pending?.size) return;
        this.ensureDummyNodeExistence(target);
        this.probeStyles(pending, (style, scopes, values) => {
          const color = readProperty(style, "color");
          if (color) {
            values.color = color;
            cache.styles.set(scopes, values);
          }
        });
        pending.clear();
      },
    };
  }

  compareTargetStyles(cache) {
    if (!cache.styles.size) return false;
    return this.probeStyles(cache.styles, (style, scopes, values) => {
      for (const property in values)
        if (readProperty(style, property) !== values[property]) return true;
      return false;
    });
  }

  probeStyles(styles, visit) {
    const root = this.dummyNode;
    // Keep an exact, single-child path. Parallel siblings would change
    // :only-child and :last-child selectors. Shortest first means that the
    // branch can grow but the current token is always a leaf.
    const entries = [...styles].sort(([a], [b]) => a.length - b.length);
    // Reusing a span across classes must not start a color transition.
    root.style.display = "none";
    try {
      for (const [scopes, values] of entries) {
        if (visit(scopeStyle(root, scopes), scopes, values)) return true;
      }
      return false;
    } finally {
      root.replaceChildren();
      root.style.removeProperty("display");
    }
  }

  cacheFor(targetNode) {
    const document = targetNode.ownerDocument;
    let cache = this.cachesByTarget.get(targetNode);
    if (!cache || cache.document !== document) {
      for (const reference of this.cachedTargets)
        if (!reference.deref()) this.cachedTargets.delete(reference);
      if (cache) this.cachedTargets.delete(cache.target);
      cache = { document, target: new WeakRef(targetNode), styles: new Map(), scopes: new Map() };
      this.cachesByTarget.set(targetNode, cache);
      this.cachedTargets.add(cache.target);
    }
    return cache;
  }

  ensureDummyNodeExistence(targetNode) {
    if (!this.dummyNode) {
      this.dummyNode = targetNode.ownerDocument.createElement("span");
      this.dummyNode.style.visibility = "hidden";
    }
    if (this.dummyNode.parentNode !== targetNode) targetNode.appendChild(this.dummyNode);
    this.targetNode = targetNode;
  }

  releaseTarget(target) {
    const cache = this.cachesByTarget.get(target);
    if (cache) {
      this.cachedTargets.delete(cache.target);
      this.cachesByTarget.delete(target);
    }
    if (target && this.targetNode === target) this.releaseProbe();
  }

  releaseProbe() {
    this.dummyNode?.remove();
    this.dummyNode = this.targetNode = undefined;
  }

  /**
   * Tells whether any of the cached styles now resolves to a different value.
   *
   * The styles are re-read from the DOM without touching the cache, so that a caller can tell an
   * actual restyle apart from the stylesheet churn any package can cause at any time.
   *
   * @returns {boolean} Whether a cached style has changed
   */
  hasDOMStylesCacheChanged() {
    if (!this.cachedTargets.size) {
      return false;
    }

    const previousTarget = this.targetNode;
    try {
      // A stylesheet can affect a split other than the most recently drawn
      // minimap. Retain only weak references to the targets for this rare scan.
      for (const reference of this.cachedTargets) {
        const target = reference.deref();
        if (!target) {
          this.cachedTargets.delete(reference);
          continue;
        }
        const cache = this.cachesByTarget.get(target);
        if (cache.document !== target.ownerDocument) return true;
        this.ensureDummyNodeExistence(target);
        if (this.compareTargetStyles(cache)) return true;
      }
      return false;
    } finally {
      if (previousTarget) this.ensureDummyNodeExistence(previousTarget);
      else this.releaseProbe();
    }
  }

  invalidateDOMStylesCache() {
    this.releaseProbe();
    this.cachesByTarget = new WeakMap();
    this.cachedTargets.clear();
  }
}

function entryFor(cache, scopes) {
  // Look up the scope path without allocating a joined string for every
  // painted token. Scope boundaries also distinguish nested selectors from
  // multiple classes on one span.
  let node = cache.scopes;
  for (const scope of scopes) {
    let child = node.get(scope);
    if (!child) node.set(scope, (child = new Map()));
    node = child;
  }
  let entry = node.get(STYLE_DATA);
  if (!entry) {
    entry = { scopes: scopes.slice(), values: Object.create(null) };
    node.set(STYLE_DATA, entry);
  }
  return entry;
}

function scopeStyle(root, scopes) {
  const document = root.ownerDocument;
  let parent = root;
  for (const scope of scopes) {
    const classes = scope.replace(dotRegexp, " ");
    let span = parent.firstElementChild;
    if (!span) {
      span = document.createElement("span");
      span.className = classes;
      parent.appendChild(span);
    } else if (span.className !== classes) {
      span.className = classes;
    }
    parent = span;
  }
  return document.defaultView.getComputedStyle(parent);
}

function readProperty(style, property) {
  const value = style.getPropertyValue(property);
  const filter = style.getPropertyValue("-webkit-filter");
  return filter.includes("hue-rotate") ? rotateHue(value, filter) : value;
}

function rotateHue(value, filter) {
  const match = value.match(rgbExtractRegexp);
  if (match === null) {
    return "";
  }

  const [, , rStr, gStr, bStr, , aStr] = match;
  const hueMatch = filter.match(hueRegexp);
  if (hueMatch === null) {
    return "";
  }

  const [, hueStr] = hueMatch;
  let [r, g, b, a, hue] = [rStr, gStr, bStr, aStr, hueStr].map(Number);
  [r, g, b] = rotate(r, g, b, hue);

  if (isNaN(a)) {
    return `rgb(${r}, ${g}, ${b})`;
  } else {
    return `rgba(${r}, ${g}, ${b}, ${a})`;
  }
}

function rotate(r, g, b, angle) {
  const matrix = [1, 0, 0, 0, 1, 0, 0, 0, 1];
  const lumR = 0.2126;
  const lumG = 0.7152;
  const lumB = 0.0722;
  const hueRotateR = 0.143;
  const hueRotateG = 0.14;
  const hueRotateB = 0.283;
  const cos = Math.cos((angle * Math.PI) / 180);
  const sin = Math.sin((angle * Math.PI) / 180);
  matrix[0] = lumR + (1 - lumR) * cos - lumR * sin;
  matrix[1] = lumG - lumG * cos - lumG * sin;
  matrix[2] = lumB - lumB * cos + (1 - lumB) * sin;
  matrix[3] = lumR - lumR * cos + hueRotateR * sin;
  matrix[4] = lumG + (1 - lumG) * cos + hueRotateG * sin;
  matrix[5] = lumB - lumB * cos - hueRotateB * sin;
  matrix[6] = lumR - lumR * cos - (1 - lumR) * sin;
  matrix[7] = lumG - lumG * cos + lumG * sin;
  matrix[8] = lumB + (1 - lumB) * cos + lumB * sin;
  return [
    clamp(matrix[0] * r + matrix[1] * g + matrix[2] * b),
    clamp(matrix[3] * r + matrix[4] * g + matrix[5] * b),
    clamp(matrix[6] * r + matrix[7] * g + matrix[8] * b),
  ];
}

function clamp(num) {
  return Math.ceil(Math.max(0, Math.min(255, num)));
}

// One movable probe for the window, with separate caches for editor-specific
// CSS. A theme invalidation drops all target caches together.
const styleReader = new StyleReader();

module.exports = { StyleReader, styleReader };
