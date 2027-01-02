// Runs before the page's own styles and scripts. It hands the page the host
// theme and display mode, reports the page's content height, and asks the host
// to open links and, when the host asks for them, clicked images. A host that
// zooms the page (the artifact viewer) gets its pinch and Cmd+=/-/0 forwarded,
// hears when the pointer nears the bottom edge where its zoom controls float,
// and sets the page zoom. A host that keeps the page's scroll (the artifact
// viewer, to show the page again as it was left) hears where it is scrolled
// and can scroll it back.
// The messages are the MCP Apps postMessage methods, so this host could later
// show upstream MCP apps.
(function () {
  // Enabled only by the local artifact viewer, never by a page itself.
  var findEngine, findBindings = [], findRequest, findAnchor, findAnchorQuery, findOpen = false;
  var findStop, findUnobserve, findMatches, findMatchesGeneration, findStale = false;
  function findPost(method, params) {
    window.parent.postMessage({ jsonrpc: "2.0", method: method, params: params }, "*");
  }
  function cancelFind() {
    if (findStop) findStop.abort();
    findStop = undefined; findMatches = undefined; findStale = false;
    if (findEngine) findEngine.clear();
  }
  function watchFind() {
    if (findUnobserve || !findOpen || !document.body) return;
    // Content that keeps changing must not abort every search: let a running
    // search finish and paint, then ask for one fresh search. Highlights stay
    // up until the next result replaces them.
    findUnobserve = findEngine.observe(document.body, function () {
      if (!findRequest || !findRequest.query.trim() || !findOpen) return;
      if (findStop) { findStale = true; return; }
      findPost("ao/find-changed", { generation: findRequest.generation });
    });
  }
  async function runFind(params) {
    if (!findEngine || typeof params.query !== "string" || !Number.isSafeInteger(params.generation)) return;
    if (findRequest && params.generation < findRequest.generation) return;
    if (!params.query.trim()) { findRequest = params; cancelFind(); return; }
    var cached = findMatchesGeneration === params.generation && findRequest?.query === params.query ? findMatches : undefined;
    // Replace the previous search without clearing its highlights: paint swaps them.
    if (findStop) findStop.abort();
    findMatches = undefined; findStale = false;
    if (findRequest?.query !== params.query && findEngine) findEngine.clear();
    var stop = new AbortController(); findStop = stop;
    var retain = findAnchorQuery === params.query && !params.reveal && findAnchor;
    findRequest = params;
    findPost("ao/find-started", { generation: params.generation });
    try {
    var ranges = cached || await findEngine.search(document.body, params.query, stop.signal);
    if (stop.signal.aborted || findStop !== stop || findRequest !== params) return;
    findMatches = ranges; findMatchesGeneration = params.generation;
    var active = Math.max(0, Math.min(ranges.length - 1, Number.isSafeInteger(params.active) ? params.active : 0));
    var retained = retain ? findEngine.retained(ranges, findAnchor) : -1;
    if (retained >= 0) active = retained;
    var range = ranges[active];
    findAnchorQuery = params.query;
    findAnchor = findEngine.anchor(range);
    findEngine.paint(ranges, active, document);
    if (params.reveal) findEngine.reveal(ranges[active]);
    findPost("ao/find-result", { generation: params.generation, total: ranges.length, active: active });
    findStop = undefined;
    if (findStale) { findStale = false; findPost("ao/find-changed", { generation: params.generation }); }
    } catch (error) {
      if (!stop.signal.aborted && findStop === stop) { findStop = undefined; findStale = false; findPost("ao/find-error", { generation: params.generation }); }
    }
  }
  window.addEventListener("message", function (event) {
    var data = event.data, params = data && data.params;
    if (event.source !== window.parent || !data || data.jsonrpc !== "2.0" || !params || window.parent === window) return;
    if (data.method === "ao/find-configure" && params.exceptions && Array.isArray(params.bindings)) {
      if (!findEngine) {
        findEngine = createArtifactSearchEngine(params.exceptions);
        findEditableSelector = createArtifactSearchEngine.fieldSelector + "," + createArtifactSearchEngine.nativeFindSelector;
        if (!document.body) document.addEventListener("DOMContentLoaded", watchFind, { once: true });
      }
      findBindings = params.bindings;
      findOpen = params.open === true;
      reportFindFocus();
      if (findOpen) watchFind();
      else { cancelFind(); if (findUnobserve) findUnobserve(); findUnobserve = undefined; }
    } else if (data.method === "ao/find") void runFind(params);
    else if (data.method === "ao/find-cancel" && Number.isSafeInteger(params.generation) && (!findRequest || params.generation >= findRequest.generation)) {
      findRequest = { generation: params.generation, query: "" }; cancelFind();
    }
  });
  // Set with the engine, on the host's first configure: before that nothing here
  // reads it, and the bootstrap must also run where no engine is bundled.
  var findEditableSelector;
  var findEditable = false;
  function editableNode(node) {
    // Walks out of shadow roots too: an editor may sit inside a component.
    for (; node; node = node.parentElement || (node.getRootNode && node.getRootNode().host)) {
      if (node.nodeType === 1 && node.matches(findEditableSelector)) return true;
    }
    return false;
  }
  // Tells the host whether focus is in the page's own text field or editor,
  // so an Escape typed there stays the page's and does not close Find.
  function reportFindFocus() {
    if (!findEngine) return;
    var active = document.activeElement;
    while (active && active.shadowRoot && active.shadowRoot.activeElement) active = active.shadowRoot.activeElement;
    var editable = editableNode(active);
    if (editable === findEditable) return;
    findEditable = editable;
    findPost("ao/find-focus", { editable: editable });
  }
  document.addEventListener("focusin", reportFindFocus, true);
  document.addEventListener("focusout", function () { setTimeout(reportFindFocus, 0); }, true);
  document.addEventListener("keydown", function (event) {
    if (!findEngine || event.isComposing || event.repeat) return;
    var inEditor = event.composedPath().some(function (node) { return node.nodeType === 1 && node.matches(findEditableSelector); });
    if (event.key === "Escape") {
      // While Find is open, a plain Escape outside the page's own fields is
      // Find's: the page does not also act on it. Main reports the key to the
      // host, which closes Find, so nothing is posted from here.
      if (findOpen && !inEditor && !event.ctrlKey && !event.metaKey && !event.shiftKey && !event.altKey) { event.preventDefault(); event.stopImmediatePropagation(); }
      return;
    }
    if (inEditor) return;
    var matches = findBindings.some(function (binding) {
      return (String(binding.key).toLowerCase() === String(event.key || "").toLowerCase() || binding.code && binding.code === event.code) &&
        binding.ctrl === event.ctrlKey && binding.meta === event.metaKey && binding.shift === event.shiftKey && binding.alt === event.altKey;
    });
    if (matches) { event.preventDefault(); event.stopImmediatePropagation(); findPost("ao/find-open", {}); }
  }, true);
  var theme = document.getElementById("ao-theme");
  // Created now, so it precedes the page's own styles and they win over it.
  var display = document.createElement("style");
  display.id = "ao-display";
  (document.head || document.documentElement).appendChild(display);
  var wrap = document.createElement("style");
  wrap.id = "ao-wrap";
  (document.head || document.documentElement).appendChild(wrap);
  // While zoomed the page pans by document scrolling, so a page that hides
  // its root overflow (slide decks, app shells) still scrolls.
  var zoomStyle = document.createElement("style");
  zoomStyle.id = "ao-zoom";
  (document.head || document.documentElement).appendChild(zoomStyle);
  var framed = window.parent !== window;
  var seq = 0;
  var images = document.createElement("style");
  images.id = "ao-images";
  (document.head || document.documentElement).appendChild(images);
  var openImages = false;
  function setOpenImages(next) {
    openImages = framed && next === true;
    images.textContent = openImages ? "img:not(a[href] img,button img){cursor:zoom-in}" : "";
  }
  // Fullscreen gives the page the whole dialog width: center a top-level block
  // that has a max width, and show the scrollbar. A scrollable page (AO's own
  // field) scrolls inside a capped inline frame, so it shows the scrollbar
  // too. Inline otherwise stays as it is.
  var mode, scrollable = false, wrapContent = false;
  var showScrollbar = "html{scrollbar-width:auto}html::-webkit-scrollbar{display:block}";
  // Reflow is a reader choice, so it overrides the page's fixed widths and nowrap.
  var wrapCSS = "html,body,body *{min-width:0!important;max-width:100%!important;box-sizing:border-box!important;overflow-wrap:anywhere!important;text-wrap-mode:wrap!important}" +
    "table{width:100%!important;table-layout:fixed!important}colgroup,col,th,td{width:auto!important}img,video{height:auto!important}";
  function setDisplay(nextMode, nextScrollable, nextWrapContent) {
    if (nextMode !== undefined) mode = nextMode;
    if (nextScrollable !== undefined) scrollable = nextScrollable === true;
    if (nextWrapContent !== undefined) wrapContent = nextWrapContent === true;
    display.textContent = mode === "fullscreen"
      ? "body>*{margin-inline:auto}" + showScrollbar
      : scrollable ? showScrollbar : "";
    wrap.textContent = wrapContent ? wrapCSS : "";
  }
  // A page written for a browser's white canvas (the daemon marks it with
  // #ao-recolor) fixes dark text and light panels of its own, which cannot be
  // read on the dark theme. In dark theme, when some of its text has too little
  // contrast on the theme background, every color it fixes is mirrored in
  // lightness, keeping its hue: dark text turns light and light panels turn
  // dark. Color attributes (SVG fill and stroke, a table's bgcolor) are
  // mirrored with them. What the page draws on a dark background of its own,
  // such as a dark wrapper, keeps its colors. Light theme puts the page's
  // colors back.
  var recolor = document.getElementById("ao-recolor"), recolorOn = false, recolored = [], recolorAttributed = [];
  // Which elements paint their own background, and whether it is dark, read
  // once before the first write so mirrored panels are not taken for dark ones.
  var recolorPaint, recolorSkipped;
  // What was written into each style, so a value the page changes since is
  // seen as new, and is not overwritten when the page's colors are put back.
  var recolorWritten = typeof WeakMap === "function" ? new WeakMap() : null, recolorCanvas, recolorTokens = {}, recolorTimer;
  var recolorSkip = /^(?:inherit|initial|unset|revert|revert-layer|currentcolor|transparent|none|auto|canvas|canvastext|linktext|visitedtext|activetext|buttonface|buttontext|buttonborder|field|fieldtext|highlight|highlighttext|selecteditem|selecteditemtext|mark|marktext|graytext|accentcolor|accentcolortext)$/i;
  function colorChannels(value) {
    var m = /^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:\s*[,\/]\s*([\d.]+))?\s*\)$/.exec(value);
    if (m) return [+m[1], +m[2], +m[3], m[4] === undefined ? 1 : +m[4]];
    // A color in another space (oklch, lab, color()) computes to itself, so it
    // is painted to read its sRGB value.
    try {
      if (!recolorCanvas) {
        recolorCanvas = document.createElement("canvas");
        recolorCanvas.width = recolorCanvas.height = 1;
      }
      var context = recolorCanvas.getContext("2d", { willReadFrequently: true });
      context.fillStyle = "#000";
      context.fillStyle = value;
      var spelled = context.fillStyle, hex = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(spelled);
      if (hex) return [parseInt(hex[1], 16), parseInt(hex[2], 16), parseInt(hex[3], 16), 1];
      if (spelled !== value && /^rgba?\(/.test(spelled)) return colorChannels(spelled);
      context.clearRect(0, 0, 1, 1);
      context.fillRect(0, 0, 1, 1);
      var pixel = context.getImageData(0, 0, 1, 1).data;
      return pixel[3] ? [pixel[0], pixel[1], pixel[2], Math.round(pixel[3] / 2.55) / 100] : null;
    } catch (e) { return null; }
  }
  function hsl(channels) {
    var r = channels[0] / 255, g = channels[1] / 255, b = channels[2] / 255;
    var max = Math.max(r, g, b), min = Math.min(r, g, b), l = (max + min) / 2, d = max - min, h = 0, s = 0;
    if (d) {
      s = d / (1 - Math.abs(2 * l - 1));
      h = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
    }
    return [h, s, l];
  }
  function mirrorColor(value) {
    var channels = colorChannels(value);
    if (!channels) return null;
    var parts = hsl(channels), h = parts[0], s = parts[1];
    // White lands near the theme background and black near its text color.
    var l = 0.1 + (1 - parts[2]) * 0.84;
    var c = (1 - Math.abs(2 * l - 1)) * s, x = c * (1 - Math.abs(((h % 2) + 2) % 2 - 1)), base = l - c / 2;
    var sector = Math.floor(((h % 6) + 6) % 6);
    var rgb = [[c, x, 0], [x, c, 0], [0, c, x], [0, x, c], [x, 0, c], [c, 0, x]][sector].map(function (v) {
      return Math.round((v + base) * 255);
    });
    return "rgba(" + rgb.join(", ") + ", " + channels[3] + ")";
  }
  // Any color the browser accepts, as its mirrored value. Read through the
  // canvas, not a styled element, so the page's styles are never recalculated
  // between writes.
  function mirrorToken(token) {
    if (recolorSkip.test(token)) return null;
    if (Object.prototype.hasOwnProperty.call(recolorTokens, token)) return recolorTokens[token];
    var next = window.CSS && CSS.supports("color", token) ? mirrorColor(token) : null;
    recolorTokens[token] = next;
    return next;
  }
  // Every color stop of a gradient, in whatever form it is written. A url or
  // a string is kept whole, so a file named after a color is not renamed.
  var gradientToken = /url\((?:\s*"(?:[^"\\]|\\.)*"\s*|\s*'(?:[^'\\]|\\.)*'\s*|(?:[^)\\]|\\.)*)\)|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color)\([^()]*\)|#[0-9a-f]{3,8}(?![\w-])|(?<![\w.#%-])[a-z][a-z-]*(?![\w(-])/gi;
  function mirrorGradient(value) {
    return value.replace(gradientToken, function (token) {
      if (/^(?:url\(|["'])/i.test(token)) return token;
      return mirrorToken(token) || token;
    });
  }
  function mirrorValue(prop, value) {
    value = value.trim();
    if (!value || value.indexOf("var(") >= 0) return null;
    var custom = prop.slice(0, 2) === "--";
    // The page's own custom properties count when they hold a gradient or a color.
    if ((custom || prop === "background-image") && value.indexOf("gradient(") >= 0) {
      var next = mirrorGradient(value);
      return next === value ? null : next;
    }
    return custom || /color$|^fill$|^stroke$/.test(prop) ? mirrorToken(value) : null;
  }
  // A saturated fill of middle lightness, such as a blue or red button, keeps
  // about its lightness when mirrored, so the text on it is left as written.
  function holdsTextColor(style) {
    var fill = colorChannels(style.getPropertyValue("background-color").trim());
    if (!fill || fill[3] < 0.5) return false;
    var parts = hsl(fill);
    return parts[1] >= 0.4 && parts[2] >= 0.25 && parts[2] <= 0.75;
  }
  // Whether element sits on a background the page paints dark itself: the
  // nearest background behind it, from the snapshot.
  function onDarkPaint(element) {
    for (; element && recolorPaint; element = element.parentElement) {
      if (recolorPaint.has(element)) return recolorPaint.get(element);
    }
    return false;
  }
  function snapshotPaint() {
    recolorPaint = new WeakMap();
    recolorSkipped = new WeakSet();
    var all = document.body.getElementsByTagName("*");
    for (var i = -1; i < all.length; i++) {
      var element = i < 0 ? document.body : all[i], fill = colorChannels(getComputedStyle(element).backgroundColor);
      if (fill && fill[3] >= 0.5) recolorPaint.set(element, luminance(fill) < 0.1);
    }
  }
  // States a rule waits for, and boxes it draws, are matched on their element.
  var selectorState = /::?(?:hover|focus|focus-visible|focus-within|active|visited|before|after|first-line|first-letter|marker|placeholder|selection)(?![\w-])/gi;
  // Whether every element a rule matches sits on the page's own dark paint.
  function onlyOnDarkPaint(selector) {
    var matched;
    try { matched = document.querySelectorAll(selector.replace(selectorState, "")); } catch (e) { return false; }
    if (!matched.length) return false;
    for (var i = 0; i < matched.length; i++) if (!onDarkPaint(matched[i])) return false;
    return true;
  }
  function mirrorStyle(style, selector) {
    if (!style || !recolorWritten || (recolorSkipped && recolorSkipped.has(style))) return;
    var written = recolorWritten.get(style), changes = [], holdText;
    for (var i = 0; i < style.length; i++) {
      var prop = style[i], value = style.getPropertyValue(prop);
      // Still what was written here: already mirrored.
      if (written && written[prop] && written[prop][2] === value) continue;
      if (prop === "color" && (holdText === undefined ? (holdText = holdsTextColor(style)) : holdText)) continue;
      var next = mirrorValue(prop, value);
      if (next) changes.push([prop, value, style.getPropertyPriority(prop), next]);
    }
    if (!changes.length) return;
    if (!written && selector && onlyOnDarkPaint(selector)) {
      recolorSkipped.add(style);
      return;
    }
    if (!written) {
      written = {};
      recolorWritten.set(style, written);
      recolored.push(style);
    }
    changes.forEach(function (change) {
      style.setProperty(change[0], change[3], change[2]);
      // Read back, since the browser stores its own spelling of the value.
      written[change[0]] = [change[1], change[2], style.getPropertyValue(change[0])];
    });
  }
  function mirrorRules(rules) {
    for (var i = 0; i < rules.length; i++) {
      mirrorStyle(rules[i].style, rules[i].selectorText);
      if (rules[i].cssRules) mirrorRules(rules[i].cssRules);
      // An @import holds its rules in a sheet of its own, unreadable when it is another origin's.
      try { if (rules[i].styleSheet) mirrorRules(rules[i].styleSheet.cssRules); } catch (e) {}
    }
  }
  function luminance(c) {
    var v = [c[0], c[1], c[2]].map(function (x) {
      x /= 255;
      return x <= 0.04045 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4);
    });
    return 0.2126 * v[0] + 0.7152 * v[1] + 0.0722 * v[2];
  }
  // Whether some of the page's text stands on the theme's own background with
  // too little contrast to read. Text on a background the page paints itself,
  // such as a dark wrapper or a light card, is left to the page.
  function needsRecolor() {
    var canvas = colorChannels(getComputedStyle(document.body).backgroundColor);
    if (!canvas || !canvas[3]) canvas = colorChannels(getComputedStyle(document.documentElement).backgroundColor);
    if (!canvas || !canvas[3]) return false;
    var canvasLight = luminance(canvas), painted = new Map(), checked = 0;
    function paintsOwn(element) {
      if (!element || element === document.body || element === document.documentElement) return false;
      if (painted.has(element)) return painted.get(element);
      var style = getComputedStyle(element), fill = colorChannels(style.backgroundColor);
      var own = (fill && fill[3] > 0) || style.backgroundImage !== "none" || paintsOwn(element.parentElement);
      painted.set(element, own);
      return own;
    }
    var walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT), node, last;
    while ((node = walker.nextNode()) && checked < 400) {
      var element = node.parentElement;
      if (!element || element === last || !node.data.trim() || /^(?:SCRIPT|STYLE|NOSCRIPT)$/.test(element.tagName)) continue;
      last = element;
      if (element instanceof SVGElement || !element.getClientRects().length) continue;
      checked++;
      var style = getComputedStyle(element), text = colorChannels(style.color);
      if (!text || !text[3] || style.visibility !== "visible" || paintsOwn(element)) continue;
      // Text that is partly transparent shows the background through it.
      var shown = [0, 1, 2].map(function (i) { return text[i] * text[3] + canvas[i] * (1 - text[3]); });
      var light = luminance(shown);
      if ((Math.max(light, canvasLight) + 0.05) / (Math.min(light, canvasLight) + 0.05) < 3) return true;
    }
    return false;
  }
  function mirrorSheets() {
    for (var i = 0; i < document.styleSheets.length; i++) {
      var sheet = document.styleSheets[i], owner = sheet.ownerNode;
      // AO's own sheets hold the theme, not the page's colors.
      if (owner && (/^ao-/.test(owner.id || "") || owner.compareDocumentPosition(recolor) & Node.DOCUMENT_POSITION_FOLLOWING)) continue;
      try { mirrorRules(sheet.cssRules); } catch (e) {}
    }
  }
  // Color attributes: SVG paints, and the legacy bgcolor and <font color>.
  var colorAttributes = "[style],[fill],[stroke],[stop-color],[bgcolor],font[color],svg[color],svg [color]";
  var recolorAttributesWritten = new WeakMap();
  function mirrorAttributes(element) {
    var svg = element instanceof SVGElement;
    var names = svg ? ["fill", "stroke", "stop-color", "color"] : element.tagName === "FONT" ? ["color"] : ["bgcolor"];
    var written = recolorAttributesWritten.get(element);
    names.forEach(function (name) {
      var value = element.getAttribute(name);
      if (value === null || (written && written[name] && written[name][1] === value)) return;
      var token = value.trim();
      // The legacy attributes also take a hex color without its #.
      if (!svg && /^(?:[0-9a-f]{3}){1,2}$/i.test(token)) token = "#" + token;
      var next = mirrorToken(token);
      if (!next) return;
      // HTML parses these attributes the legacy way, which reads only hex.
      if (!svg) next = "#" + colorChannels(next).slice(0, 3).map(function (v) { return (256 | v).toString(16).slice(1); }).join("");
      if (!written) {
        written = {};
        recolorAttributesWritten.set(element, written);
        recolorAttributed.push(element);
      }
      element.setAttribute(name, next);
      written[name] = [value, next];
    });
  }
  function mirrorElement(element) {
    if (onDarkPaint(element)) return;
    if (element.hasAttribute("style")) mirrorStyle(element.style);
    mirrorAttributes(element);
  }
  function mirrorInline(root) {
    if (root.nodeType === 1 && root.matches(colorAttributes)) mirrorElement(root);
    var inline = root.querySelectorAll ? root.querySelectorAll(colorAttributes) : [];
    for (var j = 0; j < inline.length; j++) mirrorElement(inline[j]);
  }
  function syncRecolor() {
    if (!recolor || !recolorWritten || !document.body) return;
    var dark = getComputedStyle(document.documentElement).colorScheme === "dark";
    if (!dark) {
      if (!recolorOn) return;
      recolorOn = false;
      recolored.forEach(function (style) {
        var written = recolorWritten.get(style);
        Object.keys(written).forEach(function (prop) {
          // A value the page set since then is the page's, and stays.
          if (style.getPropertyValue(prop) === written[prop][2]) style.setProperty(prop, written[prop][0], written[prop][1]);
        });
        recolorWritten.delete(style);
      });
      recolored = [];
      recolorAttributed.forEach(function (element) {
        var written = recolorAttributesWritten.get(element);
        Object.keys(written).forEach(function (name) {
          if (element.getAttribute(name) === written[name][1]) element.setAttribute(name, written[name][0]);
        });
        recolorAttributesWritten.delete(element);
      });
      recolorAttributed = [];
      recolorPaint = recolorSkipped = undefined;
      if (recolorObserver) recolorObserver.takeRecords();
      return;
    }
    // Decided before any write, while the page still shows its own colors.
    if (!recolorOn) {
      if (!needsRecolor()) return;
      snapshotPaint();
    }
    // Runs again as the page loads, for styles that arrived or changed since.
    recolorOn = true;
    mirrorSheets();
    mirrorInline(document.documentElement);
    // Drop the records of these writes, so they are not taken for the page's.
    if (recolorObserver) recolorObserver.takeRecords();
  }
  // Content a script adds or restyles after load is recolored too, a little
  // later, in one pass for everything that changed meanwhile.
  var recolorObserver, recolorPending = new Set(), recolorAll = false;
  function flushRecolor() {
    recolorTimer = undefined;
    var pending = recolorPending, all = recolorAll;
    recolorPending = new Set();
    recolorAll = false;
    if (!recolorOn || all) { syncRecolor(); return; }
    if (getComputedStyle(document.documentElement).colorScheme !== "dark") { syncRecolor(); return; }
    pending.forEach(function (element) { if (element.isConnected) mirrorInline(element); });
    recolorObserver.takeRecords();
  }
  function queueRecolor(element) {
    if (element) recolorPending.add(element);
    else recolorAll = true;
    if (!recolorTimer) recolorTimer = setTimeout(flushRecolor, 150);
  }
  function watchRecolor() {
    if (recolorObserver || typeof MutationObserver !== "function") return;
    recolorObserver = new MutationObserver(function (records) {
      records.forEach(function (record) {
        if (record.type === "attributes") {
          // Text a class or attribute reveals is checked again until recoloring is on.
          if (/^(?:class|hidden|open)$/.test(record.attributeName)) { if (!recolorOn) queueRecolor(null); return; }
          queueRecolor(record.target);
          return;
        }
        for (var i = 0; i < record.addedNodes.length; i++) {
          var added = record.addedNodes[i];
          if (added.nodeType !== 1) continue;
          // A new sheet changes rules, not one element.
          queueRecolor(/^(?:STYLE|LINK)$/.test(added.tagName) || added.querySelector("style,link") ? null : added);
        }
      });
    });
    recolorObserver.observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ["style", "class", "hidden", "open", "fill", "stroke", "stop-color", "bgcolor", "color"] });
    // A linked sheet's rules arrive when it loads.
    document.addEventListener("load", function (event) {
      if (event.target && event.target.tagName === "LINK") queueRecolor(null);
    }, true);
  }
  if (recolor) {
    document.addEventListener("DOMContentLoaded", syncRecolor);
    window.addEventListener("load", function () { syncRecolor(); watchRecolor(); });
    try { window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", syncRecolor); } catch (e) {}
  }
  function applyTheme(context) {
    if (!theme || !context || typeof context.variables !== "object" || !context.variables) return;
    theme.textContent = ":root{}";
    if (!theme.sheet) return;
    var declarations = theme.sheet.cssRules[0].style;
    declarations.setProperty("color-scheme", context.appearance === "light" ? "light" : "dark");
    Object.keys(context.variables).forEach(function (name) {
      if (/^--[a-z0-9-]+$/.test(name)) declarations.setProperty(name, String(context.variables[name]));
    });
    syncRecolor();
  }
  var initialDeck = null;
  try {
    var fragment = new URLSearchParams(location.hash.slice(1));
    if (framed && fragment.has("ao-deck")) {
      initialDeck = JSON.parse(fragment.get("ao-deck"));
      history.replaceState(history.state, "", location.pathname + location.search);
    }
    if (fragment.has("ao-theme")) {
      var initial = JSON.parse(fragment.get("ao-theme"));
      applyTheme(initial);
      if (initial) {
        setDisplay(initial.displayMode, initial.scrollable, initial.wrapContent);
        setOpenImages(initial.openImages);
      }
      history.replaceState(history.state, "", location.pathname + location.search);
    }
  } catch (e) {}
  // The host owns the zoom level. The page scales with a transform, without
  // relayout, keeping the point under the pinch (or the viewport's center) in
  // place; below fit it stays centered. Zoomed, it pans by native scroll.
  var zoomable = false, zoom = 1, revealPx = 0;
  function setZoom(next, anchor) {
    next = Number(next);
    if (!(next >= 0.1 && next <= 10) || next === zoom) return;
    var ax = anchor && typeof anchor.x === "number" ? anchor.x : window.innerWidth / 2;
    var ay = anchor && typeof anchor.y === "number" ? anchor.y : window.innerHeight / 2;
    var ratio = next / zoom;
    var left = (window.scrollX + ax) * ratio - ax, top = (window.scrollY + ay) * ratio - ay;
    zoom = next;
    var root = document.documentElement;
    root.style.transformOrigin = next === 1 ? "" : "0 0";
    // Below fit the page stays centered: a percentage of its own width keeps
    // that true when the pane is resized.
    root.style.transform = next === 1 ? "" :
      "translateX(" + (next < 1 ? (1 - next) * 50 : 0) + "%) scale(" + next + ")";
    zoomStyle.textContent = next === 1 ? "" : "html,body{overflow:visible!important}";
    window.scrollTo(left, top);
  }
  // A page shown again goes back to where it was scrolled. It may still be
  // laying out, so this is tried again as its size changes, until it is
  // reached, the reader takes over, or a few seconds pass. The deadline has
  // its own timer, since a page that never resizes would never check it.
  var scrollReport = false, restoreTarget = null, restoreUntil = 0, restoreTimer = 0;
  function restoreScroll() {
    if (!restoreTarget) return;
    if (Date.now() > restoreUntil) return stopRestore();
    // Instant, so a page with smooth scrolling neither animates back nor misses the check below.
    window.scrollTo({ left: restoreTarget.x, top: restoreTarget.y, behavior: "instant" });
    if (Math.abs(window.scrollX - restoreTarget.x) <= 1 && Math.abs(window.scrollY - restoreTarget.y) <= 1) stopRestore();
  }
  function stopRestore() {
    if (!restoreTarget) return;
    restoreTarget = null;
    window.clearTimeout(restoreTimer);
    scheduleScrollReport();
  }
  var isParked = false;
  var audioContexts = [];
  var suspendedAudio = typeof WeakSet === "function" ? new WeakSet() : null;
  var resumingAudio = typeof WeakMap === "function" ? new WeakMap() : null;
  var resumeSeq = 0;
  function suspendAudioContext(ctx) {
    if (typeof ctx.suspend !== "function") return;
    if (suspendedAudio) suspendedAudio.add(ctx);
    var p = ctx.suspend();
    if (p && typeof p.catch === "function") p.catch(function () {});
  }
  if (framed) {
    document.addEventListener("play", function (e) {
      if (!isParked) return;
      var target = e.target;
      if (target && typeof target.pause === "function") {
        try { target.pause(); } catch (err) {}
      }
    }, true);
  }
  // Media the page never puts in the document (`new Audio(src).play()`) or keeps in
  // a shadow root is invisible to querySelectorAll and the capture listener above.
  // Every element play() is called on is watched directly; only elements that are
  // playing are held, so the set can't grow past what is audible.
  var playingMedia = typeof Set === "function" ? new Set() : null;
  var watchedMedia = typeof WeakSet === "function" ? new WeakSet() : null;
  function onMediaPlay(e) {
    var el = e.target;
    if (!isParked) {
      playingMedia.add(el);
      return;
    }
    try { el.pause(); } catch (err) {}
  }
  function onMediaStop(e) {
    playingMedia.delete(e.target);
  }
  function watchMedia(el) {
    if (!el || watchedMedia.has(el) || typeof el.addEventListener !== "function") return;
    watchedMedia.add(el);
    el.addEventListener("play", onMediaPlay);
    el.addEventListener("pause", onMediaStop);
    el.addEventListener("ended", onMediaStop);
    el.addEventListener("emptied", onMediaStop);
  }
  var mediaProto = window.HTMLMediaElement && window.HTMLMediaElement.prototype;
  var nativePlay = mediaProto && mediaProto.play;
  if (framed && playingMedia && watchedMedia && typeof nativePlay === "function") {
    try {
      mediaProto.play = function () {
        watchMedia(this);
        if (isParked) return Promise.resolve();
        return nativePlay.apply(this, arguments);
      };
    } catch (e) {
      playingMedia = null;
    }
  } else {
    playingMedia = null;
  }
  if (framed && typeof window.WeakRef === "function") {
    ["AudioContext", "webkitAudioContext"].forEach(function (ctorName) {
      var Orig = window[ctorName];
      if (typeof Orig !== "function") return;
      try {
        var Wrapped = function () {
          var ctx = Reflect.construct(Orig, arguments, new.target || Orig);
          audioContexts.push(new window.WeakRef(ctx));
          var origResume = ctx.resume;
          if (typeof origResume === "function") {
            ctx.resume = function () {
              if (isParked) {
                suspendAudioContext(ctx);
                return Promise.resolve();
              }
              return origResume.apply(this, arguments);
            };
          }
          if (isParked) suspendAudioContext(ctx);
          return ctx;
        };
        Wrapped.prototype = Orig.prototype;
        Object.setPrototypeOf(Wrapped, Orig);
        window[ctorName] = Wrapped;
      } catch (e) {}
    });
  }
  function setParked(parked) {
    isParked = parked;
    if (parked) {
      try {
        var media = document.querySelectorAll("audio, video");
        for (var i = 0; i < media.length; i++) {
          if (!media[i].paused) media[i].pause();
        }
      } catch (e) {}
      if (playingMedia) {
        playingMedia.forEach(function (el) {
          try { if (!el.paused) el.pause(); } catch (e) {}
        });
      }
    }
    if (!audioContexts.length) return;
    var alive = [];
    for (var j = 0; j < audioContexts.length; j++) {
      var ctx = audioContexts[j].deref();
      if (!ctx) continue;
      alive.push(audioContexts[j]);
      try {
        if (parked && (ctx.state === "running" || (resumingAudio && resumingAudio.has(ctx)))) {
          suspendAudioContext(ctx);
        } else if (!parked && suspendedAudio && suspendedAudio.has(ctx) && typeof ctx.resume === "function") {
          suspendedAudio.delete(ctx);
          var token = ++resumeSeq;
          if (resumingAudio) resumingAudio.set(ctx, token);
          var res = ctx.resume();
          if (res && typeof res.then === "function") {
            (function (targetCtx, targetToken) {
              res.then(function () {
                if (resumingAudio && resumingAudio.get(targetCtx) === targetToken) resumingAudio.delete(targetCtx);
                if (isParked) suspendAudioContext(targetCtx);
              }, function () {
                if (resumingAudio && resumingAudio.get(targetCtx) === targetToken) resumingAudio.delete(targetCtx);
              });
            })(ctx, token);
          } else if (resumingAudio && resumingAudio.get(ctx) === token) {
            resumingAudio.delete(ctx);
          }
        }
      } catch (e) {}
    }
    audioContexts = alive;
  }
  var pendingCopies = Object.create(null);
  window.addEventListener("message", function (e) {
    var d = e.data;
    if (e.source === window.parent && d && d.jsonrpc === "2.0" && d.method === undefined && typeof d.id === "string" && pendingCopies[d.id] && (d.error !== undefined || "result" in d)) {
      var pending = pendingCopies[d.id];
      delete pendingCopies[d.id];
      window.clearTimeout(pending.timer);
      if (d.error !== undefined) pending.reject(pending.error);
      else pending.resolve();
      return;
    }
    var p = d && d.params;
    if (e.source !== window.parent || !d || d.jsonrpc !== "2.0" ||
        d.method !== "ui/notifications/host-context-changed" || !p) return;
    // MCP Apps context updates may be partial; an absent field is unchanged.
    setDisplay(p.displayMode, p.scrollable, p.wrapContent);
    if (p.openImages !== undefined) setOpenImages(p.openImages);
    if (p.styles) applyTheme({ appearance: p.theme, variables: p.styles.variables });
    if (p.zoomable !== undefined) zoomable = p.zoomable === true;
    if (typeof p.zoomRevealPx === "number" && p.zoomRevealPx >= 0) revealPx = p.zoomRevealPx;
    if (p.zoom !== undefined) setZoom(p.zoom, p.zoomAnchor);
    if (p.scrollReport !== undefined) scrollReport = p.scrollReport === true;
    if (p.parked !== undefined) setParked(p.parked === true);
    // The artifact viewer's comments (see commentMode below); only a framed page has them.
    if (p.comments && framed) commentMode.apply(p.comments);
    if (p.textEdit && framed) textEditMode.apply(p.textEdit);
    // A slide redraws when picking a comment starts or stops, which can come apart from its own state.
    if ((p.deck || p.comments) && framed) deckMode.apply(p.deck || {});
    var to = p.scrollTo;
    if (to && typeof to.x === "number" && typeof to.y === "number" && isFinite(to.x) && isFinite(to.y)) {
      window.clearTimeout(restoreTimer);
      restoreTarget = { x: to.x, y: to.y };
      restoreUntil = Date.now() + 3000;
      restoreTimer = window.setTimeout(stopRestore, 3000);
      restoreScroll();
    }
    // A host that starts listening hears where the page is now, even at its top
    // with no scroll to come; not while a restore is on its way.
    if (p.scrollReport === true) scheduleScrollReport();
  });
  if (!framed) return;
  function notify(method, params, id) {
    var message = { jsonrpc: "2.0", method: method, params: params };
    if (id !== undefined) message.id = id;
    window.parent.postMessage(message, "*");
  }
  function hostCopyText(text, fallbackError) {
    return new Promise(function (resolve, reject) {
      var id = "ao-copy-" + (++seq);
      var err = fallbackError || new Error("Clipboard write failed");
      var timer = window.setTimeout(function () {
        if (!pendingCopies[id]) return;
        delete pendingCopies[id];
        reject(err);
      }, 2000);
      pendingCopies[id] = { resolve: resolve, reject: reject, timer: timer, error: err };
      notify("ao/clipboard-write", { text: String(text) }, id);
    });
  }
  try {
    var nav = window.navigator;
    if (nav) {
      var clip = nav.clipboard;
      if (clip && typeof clip.writeText === "function") {
        var nativeWriteText = clip.writeText.bind(clip);
        var wrappedWriteText = function (text) {
          try {
            return Promise.resolve(nativeWriteText(text)).catch(function (err) {
              return hostCopyText(text, err);
            });
          } catch (err) {
            return hostCopyText(text, err);
          }
        };
        try {
          Object.defineProperty(clip, "writeText", { configurable: true, writable: true, value: wrappedWriteText });
        } catch (e) {
          var proto = Object.getPrototypeOf(clip);
          if (proto) Object.defineProperty(proto, "writeText", { configurable: true, writable: true, value: wrappedWriteText });
        }
      } else {
        Object.defineProperty(nav, "clipboard", {
          configurable: true,
          value: { writeText: function (text) { return hostCopyText(text); } },
        });
      }
    }
  } catch (e) {}
  function zoomRequest(params) {
    notify("ao/zoom", params);
  }
  // Where the page is scrolled, once a frame at most, for a host that asked.
  // Nothing is reported while a restore is on its way there.
  var scrollScheduled = false;
  function scheduleScrollReport() {
    if (!scrollReport || restoreTarget || scrollScheduled) return;
    scrollScheduled = true;
    window.requestAnimationFrame(function () {
      scrollScheduled = false;
      if (scrollReport && !restoreTarget) notify("ao/scroll", { x: window.scrollX, y: window.scrollY });
    });
  }
  window.addEventListener("scroll", scheduleScrollReport, { passive: true });
  // The reader scrolling or pressing first ends a restore.
  window.addEventListener("pointerdown", stopRestore, { capture: true, passive: true });
  window.addEventListener("touchstart", stopRestore, { capture: true, passive: true });
  // A trackpad pinch arrives as a wheel event with ctrlKey.
  window.addEventListener("wheel", function (e) {
    stopRestore();
    if (!zoomable || !e.ctrlKey) return;
    e.preventDefault();
    zoomRequest({ deltaY: e.deltaY, deltaMode: e.deltaMode, x: e.clientX, y: e.clientY });
  }, { passive: false });
  // The host's zoom controls float over the page's bottom edge, and pointer
  // moves inside the frame never reach the host; report entering that zone.
  var lastReveal = 0;
  window.addEventListener("pointermove", function (e) {
    if (!zoomable || !revealPx || window.innerHeight - e.clientY > revealPx) return;
    var now = Date.now();
    if (now - lastReveal < 250) return;
    lastReveal = now;
    zoomRequest({ reveal: true });
  }, { passive: true });
  document.addEventListener("keydown", function (e) {
    stopRestore();
    if (!zoomable || e.altKey || !(e.metaKey || e.ctrlKey)) return;
    var action = e.key === "=" || e.key === "+" ? "in" : e.key === "-" || e.key === "_" ? "out" : e.key === "0" ? "reset" : "";
    if (!action) return;
    e.preventDefault();
    zoomRequest({ action: action });
  }, true);
  document.addEventListener("click", function (event) {
    // In comment mode a click picks an element, and in text editing it edits text (both below): no link opens.
    if (!event.isTrusted || commentMode.picking() || textEditMode.on()) return;
    for (var node of event.composedPath()) {
      if (!node || node.nodeType !== 1 || node.localName !== "a" || !node.hasAttribute("href")) continue;
      try {
        var destination = new URL(node.getAttribute("href"), document.baseURI);
        if (destination.protocol !== "http:" && destination.protocol !== "https:") return;
        var href = destination.href;
        var currentPage = new URL(location.href);
        destination.hash = "";
        currentPage.hash = "";
        if (destination.href === currentPage.href) return;
        event.preventDefault();
        notify("ui/open-link", { url: href }, "ao-link-" + (++seq));
      } catch (error) {}
      return;
    }
  }, true);
  window.addEventListener("click", function (e) {
    var img = e.target;
    if (!openImages || !e.isTrusted || e.defaultPrevented || !img || img.tagName !== "IMG" || img.closest("a[href],button")) return;
    var src = img.currentSrc || img.src;
    if (!/^data:image\//i.test(src)) return;
    notify("ao/open-image", { src: src, alt: img.alt });
  });
  var selectionShown = false, selectionPending = false, selectionWithText = false;
  function selectionRect(r) {
    return { left: r.left, top: r.top, width: r.width, height: r.height };
  }
  function reportSelection(withText) {
    selectionWithText = selectionWithText || withText === true;
    if (selectionPending) return;
    selectionPending = true;
    window.requestAnimationFrame(function () {
      var full = selectionWithText;
      selectionPending = selectionWithText = false;
      var selection = document.getSelection();
      var range = !textEditMode.on() && selection && selection.rangeCount && !selection.isCollapsed ? selection.getRangeAt(0) : null;
      var text = range && full ? selection.toString() : "";
      if (!range || (full && !text.trim())) {
        if (selectionShown) notify("ao/selection", { text: "" });
        selectionShown = false;
        return;
      }
      if (!full && !selectionShown) return;
      var extent = range.getBoundingClientRect(), first = extent, lines = range.getClientRects();
      for (var i = 0; i < lines.length; i++) {
        if (lines[i].width > 0 && lines[i].height > 0) { first = lines[i]; break; }
      }
      var params = { first: selectionRect(first), extent: selectionRect(extent) };
      if (full) params.text = text;
      selectionShown = true;
      notify("ao/selection", params);
    });
  }
  document.addEventListener("pointerup", function () { reportSelection(true); }, true);
  document.addEventListener("keyup", function (e) {
    if (/^(Arrow(Up|Down|Left|Right)|Home|End|PageUp|PageDown|Shift|Meta|Control|a|A)$/.test(e.key)) reportSelection(true);
  }, true);
  document.addEventListener("selectionchange", function () {
    var selection = document.getSelection();
    if (selectionShown && (!selection || selection.isCollapsed)) reportSelection(false);
  });
  document.addEventListener("scroll", function () {
    if (selectionShown) reportSelection(false);
  }, { capture: true, passive: true });
  var reportedHeight, scheduled = false;
  // Comments on a local artifact page, for the artifact viewer only (see
  // pkg/pagecomments/comment_mode.js). Created after the link handler above,
  // so in comment mode a click on a link picks it instead of opening it.
  var commentMode = createCommentMode(notify, function () { return zoom; });
  var textEditMode = createTextEditMode(notify, commentMode.pathOf);
  var deckMode = createDeckMode(notify, textEditMode, commentMode.picking, commentMode.pathOf);
  if (initialDeck) {
    deckMode.apply(initialDeck);
    // The rail is a picture of the slides: nothing in it plays.
    if (initialDeck.mode === "rail") window.addEventListener("load", function () { setParked(true); });
    // A frame can start before it has a size, and getting its first one is no resize event.
    else if (window.ResizeObserver) new window.ResizeObserver(function () { deckMode.apply({}); }).observe(document.documentElement);
    // Presenting turns the slide by the fragment: a message drawn into a second window does not come from this page's parent.
    window.addEventListener("hashchange", function () {
      try {
        var next = JSON.parse(new URLSearchParams(location.hash.slice(1)).get("ao-deck"));
        if (!next) return;
        history.replaceState(history.state, "", location.pathname + location.search);
        deckMode.apply({ index: next.index });
      } catch (e) {}
    });
  }
  function scheduleHeight() {
    if (scheduled) return;
    scheduled = true;
    window.requestAnimationFrame(function () {
      scheduled = false;
      restoreScroll();
      var root = document.documentElement;
      var overflowing = root.scrollHeight > root.clientHeight;
      var height = Math.ceil(overflowing ? root.scrollHeight : root.getBoundingClientRect().height);
      if (height !== reportedHeight) {
        reportedHeight = height;
        notify("ui/notifications/size-changed", { height: height });
      }
    });
  }
  var sizeObserver = window.ResizeObserver ? new window.ResizeObserver(scheduleHeight) : null;
  if (sizeObserver) sizeObserver.observe(document.documentElement);
  function pageReady() {
    if (sizeObserver && document.body) sizeObserver.observe(document.body);
    scheduleHeight();
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", pageReady, { once: true });
  else pageReady();
  window.addEventListener("load", scheduleHeight, { once: true });
})();
