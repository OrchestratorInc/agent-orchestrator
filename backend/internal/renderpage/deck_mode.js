// Slides, for the artifact viewer only: a page whose body holds 1920x1080
// <section data-slide> elements is drawn one slide at a time (the stage) or as
// a column of small ones (the rail). The mode comes in the frame's fragment,
// the slide to show with ui/notifications/host-context-changed, params.deck;
// SlideDeckView.tsx is the host. With params.deck.edit on, everything on the
// stage's slide is a box: a press picks it (ao/deckSelect) and a drag moves it,
// a second click on picked text or typing edits it (text_edit.js), and moves,
// resizes and removals are reported (ao/deckEdit) for the host to save. It
// never contains a closing script tag: it is served inline.
function createDeckMode(notify, textEdit, picking, pathOf) {
  var WIDTH = 1920, HEIGHT = 1080, MARGIN = 16, PICTURES = "img,svg,picture,canvas,video,iframe";
  // The host's DESIGN_PROPS (canvas-comments.ts).
  var PROPS = ["color", "background-color", "font-family", "font-size", "font-weight", "font-style", "line-height", "letter-spacing", "text-align", "text-decoration-line", "border-radius", "translate", "width", "height", "border-color", "border-width", "border-style", "opacity", "object-fit"];
  var HOVER = "data-ao-deck-hover";
  // Strong enough to beat a deck's own cursor rules: on a slide the pointer is an arrow, and a text cursor only in the text being edited.
  var SHOWN = "body>[data-ao-slide-shown]:not(#ao-deck-arrow):not(#ao-deck-arrow)";
  var ARROWS = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };
  var state = null, style = null, canvas = "", observer = null, picked = null, hovered = null, scale = 1, press = null, sizing = null, wanted = null, queued = false, previewed = null, nudged = null, drawn = false, raised = [];

  function slides() {
    return document.body ? Array.prototype.filter.call(document.body.children, function (el) { return el.matches("section[data-slide]"); }) : [];
  }
  // A slide without a background of its own keeps the page's.
  function pageCanvas() {
    style.disabled = true;
    var found = [document.body, document.documentElement].map(function (el) { return window.getComputedStyle(el); }).find(function (css) {
      return css.backgroundImage !== "none" || !/^(transparent|rgba\(.*, 0\))$/.test(css.backgroundColor);
    });
    var value = found ? found.background : "#fff";
    style.disabled = false;
    return value;
  }
  function editing() {
    return !!state && state.mode === "stage" && state.edit && !picking();
  }
  // The box a press at `target` picks: a whole picture, the text's own block, or the nearest element big enough to grab.
  function boxAt(target) {
    var el = target && target.nodeType === 1 ? target : target && target.parentElement;
    var slide = el && el.closest ? el.closest("[data-ao-slide-shown]") : null;
    if (!slide || slide.parentElement !== document.body || el === slide) return null;
    for (var svg = el.closest("svg"); svg; svg = svg.parentElement && svg.parentElement.closest("svg")) el = svg;
    // A table moves whole: a cell is never a box of its own, only text to type into once the table is picked.
    var table = el.closest("table");
    el = table && slide.contains(table) ? table : el.closest("picture") || textEdit.editableAt(el) || el;
    for (; el && el !== slide; el = el.parentElement) {
      var r = el.getBoundingClientRect();
      if (r.width >= 8 * scale && r.height >= 8 * scale) return el;
    }
    return null;
  }
  // An empty div or span is a shape, not text waiting to be typed: only a text tag is text while empty.
  function kindOf(el) {
    if (el.matches(PICTURES)) return "image";
    return textEdit.editable(el) && (/\S/.test(el.textContent || "") || !el.matches("div,span")) ? "text" : "box";
  }
  function describe(el) {
    var r = el.getBoundingClientRect(), css = window.getComputedStyle(el), values = {};
    PROPS.forEach(function (prop) { values[prop] = css.getPropertyValue(prop); });
    return {
      path: pathOf(el),
      tag: el.localName,
      text: (el.textContent || "").replace(/\s+/g, " ").trim().slice(0, 300),
      rect: { x: r.left, y: r.top, w: r.width, h: r.height },
      style: values,
      plainText: el.childElementCount === 0 && !el.matches(PICTURES),
      kind: kindOf(el),
      editing: textEdit.active() === el,
    };
  }
  // Once a frame at most, however often a drag or typing moves the box.
  function reportPicked() {
    if (queued) return;
    queued = true;
    window.requestAnimationFrame(function () {
      queued = false;
      if (picked && (!picked.isConnected || !picked.closest("[data-ao-slide-shown]") || !editing())) picked = null;
      notify("ao/deckSelect", picked ? describe(picked) : {});
    });
  }
  function pick(el) {
    if (picked === el) return;
    picked = el;
    if (el && editing()) raise(el);
    else if (!el && raised.length && editing() && raised[0].el.isConnected) report(raised[0].el, {});
    else if (!el) lower();
    reportPicked();
  }
  function hover(el) {
    if (hovered === el) return;
    if (hovered) hovered.removeAttribute(HOVER);
    hovered = el;
    if (el) el.setAttribute(HOVER, "");
  }
  function pixels(value) {
    var parts = value === "none" || !value ? [] : value.trim().split(/\s+/);
    if (parts.some(function (part) { return !/^-?[\d.]+px$/.test(part); }) || parts.length > 2) return null;
    return [parseFloat(parts[0] || "0"), parseFloat(parts[1] || "0")];
  }
  function round(n) {
    return Math.round(n * 10) / 10;
  }
  function at(path) {
    var steps = typeof path === "string" ? path.split(">") : [];
    if (steps.shift() !== "body") return null;
    var el = document.body;
    steps.forEach(function (step) {
      var match = /^([a-z][a-z0-9-]*):([1-9][0-9]*)$/i.exec(step), n = match ? Number(match[2]) : 0, found = null;
      for (var child = el && el.firstElementChild; child && match; child = child.nextElementSibling) {
        if (child.localName === match[1].toLowerCase() && --n === 0) { found = child; break; }
      }
      el = found;
    });
    return el;
  }
  // A picked box comes to the top of its slide on the page; that is saved with the next change, or once nothing is picked.
  function report(el, values, extra) {
    var own = raised.find(function (each) { return each.el === el; }), style = {};
    if (own) Object.keys(own.values).forEach(function (prop) { style[prop] = own.values[prop]; });
    Object.keys(values).forEach(function (prop) { style[prop] = values[prop]; });
    var edit = { path: pathOf(el), tag: el.localName, style: style };
    if (extra) Object.keys(extra).forEach(function (key) { edit[key] = extra[key]; });
    var also = raised.filter(function (each) { return each.el !== el && each.el.isConnected; });
    if (also.length) edit.also = also.map(function (each) { return { path: pathOf(each.el), tag: each.el.localName, style: each.values }; });
    raised = [];
    notify("ao/deckEdit", edit);
  }
  // Editing ended with nothing saved: the page goes back to what the file has.
  function lower() {
    raised.forEach(function (each) {
      Object.keys(each.before).forEach(function (prop) {
        if (each.before[prop]) each.el.style.setProperty(prop, each.before[prop]);
        else each.el.style.removeProperty(prop);
      });
    });
    raised = [];
  }
  function zOf(el) {
    var z = parseInt(window.getComputedStyle(el).zIndex, 10);
    return isFinite(z) ? z : 0;
  }
  // Not a background or anything covering nearly all of the slide, and only over something it overlaps.
  function raise(el) {
    var slide = el.closest("[data-ao-slide-shown]"), parent = el.parentElement;
    if (!slide || !parent) return;
    var r = el.getBoundingClientRect(), s = slide.getBoundingClientRect();
    if (r.width * r.height >= 0.9 * s.width * s.height) return;
    var own = zOf(el), after = false, top = own, covered = false;
    Array.prototype.forEach.call(parent.children, function (other) {
      if (other === el) return void (after = true);
      var z = zOf(other), o = other.getBoundingClientRect();
      top = Math.max(top, z);
      var above = z > own || (z === own && after);
      if (above && o.width > 0 && o.left < r.right && o.right > r.left && o.top < r.bottom && o.bottom > r.top) covered = true;
    });
    if (!covered) return;
    var values = { "z-index": String(top + 1) }, before = {};
    if (window.getComputedStyle(el).position === "static") values.position = "relative";
    var earlier = raised.find(function (each) { return each.el === el; });
    Object.keys(values).forEach(function (prop) {
      before[prop] = earlier && prop in earlier.before ? earlier.before[prop] : el.style.getPropertyValue(prop);
      el.style.setProperty(prop, values[prop]);
    });
    raised = raised.filter(function (each) { return each !== earlier; }).concat([{ el: el, values: values, before: before }]);
    if (picked === el) reportPicked();
  }
  // A preview keeps the box's own values to go back to; a kept change forgets them.
  function restyle(values, preview) {
    if (!picked || !values || typeof values !== "object") return;
    if (!previewed || previewed.el !== picked) previewed = { el: picked, values: {} };
    PROPS.forEach(function (prop) {
      var value = values[prop];
      if (typeof value !== "string" || value.length > 200) return;
      if (!(prop in previewed.values)) previewed.values[prop] = picked.style.getPropertyValue(prop);
      if (value) picked.style.setProperty(prop, value);
      else picked.style.removeProperty(prop);
    });
    if (!preview) previewed = null;
    reportPicked();
  }
  function revert() {
    if (!previewed || !previewed.el.isConnected) return (previewed = null);
    var el = previewed.el, values = previewed.values;
    previewed = null;
    Object.keys(values).forEach(function (prop) {
      if (values[prop]) el.style.setProperty(prop, values[prop]);
      else el.style.removeProperty(prop);
    });
    reportPicked();
  }
  // A corner or edge dragged by the host, by dx and dy of the host's pixels since the press: the opposite side stays put.
  // An edge changes only its own way; a picture keeps its proportions either way.
  function resize(change) {
    if (!picked || !change || typeof change.dx !== "number" || typeof change.dy !== "number" || !isFinite(change.dx) || !isFinite(change.dy)) return;
    var el = picked, css = window.getComputedStyle(el);
    if (!sizing || sizing.el !== el) {
      var from = pixels(css.translate);
      if (!from) return;
      var r = el.getBoundingClientRect(), inner = css.boxSizing === "border-box" ? 0 : 1;
      sizing = {
        el: el, from: from, rect: r, w: r.width / scale, h: r.height / scale, kind: kindOf(el), em: parseFloat(css.fontSize) || 8,
        wrap: css.whiteSpace === "nowrap" ? "normal" : css.whiteSpace === "pre" ? "pre-wrap" : "",
        padX: inner * (parseFloat(css.paddingLeft) + parseFloat(css.paddingRight) + parseFloat(css.borderLeftWidth) + parseFloat(css.borderRightWidth)),
        padY: inner * (parseFloat(css.paddingTop) + parseFloat(css.paddingBottom) + parseFloat(css.borderTopWidth) + parseFloat(css.borderBottomWidth)),
      };
    }
    var handle = String(change.handle || ""), across = /[ew]/.test(handle), down = /[ns]/.test(handle);
    var s = sizing, west = /w/.test(handle), north = /^n/.test(handle);
    var w = across ? Math.max(s.kind === "text" ? s.em + s.padX : 8, s.w + (west ? -1 : 1) * change.dx / scale) : s.w;
    var h = down ? Math.max(8, s.h + (north ? -1 : 1) * change.dy / scale) : s.h;
    if (s.kind === "image") {
      if (across) h = w * s.h / s.w;
      else w = h * s.w / s.h;
    }
    var values = { width: round(w - s.padX) + "px" };
    if (s.kind !== "text") values.height = round(h - s.padY) + "px";
    else {
      // Text wraps at the new width, breaks a word wider than it, and grows to fit its lines.
      values["overflow-wrap"] = "anywhere";
      if (s.wrap) values["white-space"] = s.wrap;
    }
    Object.keys(values).forEach(function (prop) { el.style.setProperty(prop, values[prop]); });
    if (s.kind === "text" && el.scrollHeight > el.clientHeight + 1) {
      values.height = "auto";
      el.style.setProperty("height", "auto");
    }
    el.style.setProperty("translate", s.from[0] + "px " + s.from[1] + "px");
    var now = el.getBoundingClientRect();
    var tx = s.from[0] + ((west ? s.rect.right - now.right : s.rect.left - now.left) / scale);
    // Text keeps its place in the page's own layout as it grows; moving it down would run it into what follows.
    var ty = s.kind === "text" ? s.from[1] : s.from[1] + ((north ? s.rect.bottom - now.bottom : s.rect.top - now.top) / scale);
    values.translate = round(tx) + "px " + round(ty) + "px";
    el.style.setProperty("translate", values.translate);
    reportPicked();
    if (!change.done) return;
    sizing = null;
    report(el, values);
  }
  function draw() {
    if (!state) return;
    var rail = state.mode === "rail", x = 0, y = 0;
    if (document.body && !canvas) canvas = pageCanvas();
    if (rail) scale = state.width / WIDTH;
    else {
      // The slide fits beside what floats over the page's left edge, and may run under it.
      var inset = Math.max(0, Math.min(state.inset, window.innerWidth / 2));
      scale = Math.max(0.01, Math.min((window.innerWidth - inset - 2 * MARGIN) / WIDTH, (window.innerHeight - 2 * MARGIN) / HEIGHT));
      x = inset + (window.innerWidth - inset - WIDTH * scale) / 2;
      y = (window.innerHeight - HEIGHT * scale) / 2;
    }
    slides().forEach(function (slide, i) {
      var shown = rail || i === state.index;
      slide.toggleAttribute("data-ao-slide-shown", shown);
      slide.toggleAttribute("data-ao-slide-hidden", !shown);
      if (rail) slide.style.setProperty("--ao-slide-top", i * (HEIGHT * scale + state.gap) + "px");
    });
    var accent = state.accent || "#3b82f6";
    var css = "html,body{margin:0!important;padding:0!important;border:0!important;max-width:none!important;height:100%!important;background:transparent!important}" +
      "html,body{overflow:hidden}body{display:block!important;position:static!important}" +
      "body>:not([data-ao-slide-shown]):not([data-ao-comment-ui]){display:none!important}" +
      ":where(body>[data-ao-slide-shown]){background:" + (canvas || "#fff") + "}" +
      "body>[data-ao-slide-shown]{position:absolute!important;inset:" + (rail ? "var(--ao-slide-top)" : "0") + " auto auto 0!important;margin:0!important;box-sizing:border-box!important;" +
      "width:" + WIDTH + "px!important;height:" + HEIGHT + "px!important;min-width:0!important;min-height:0!important;max-width:none!important;max-height:none!important;overflow:hidden!important;border-radius:" + state.radius / scale + "px!important;" +
      "transform-origin:0 0!important;transform:translate(" + x + "px," + y + "px) scale(" + scale + ")!important}" +
      (rail || picking() ? "" : SHOWN + "," + SHOWN + " *{cursor:default!important}" + SHOWN + " [data-ao-text-editing]," + SHOWN + " [data-ao-text-editing] *{cursor:text!important}") +
      (editing() ? ":where(body>[data-ao-slide-shown],body>[data-ao-slide-shown] *){-webkit-user-select:none!important;user-select:none!important}" +
        "[" + HOVER + "]{outline:" + 1 / scale + "px solid " + accent + "!important;outline-offset:0!important}" : "");
    if (style.textContent !== css) style.textContent = css;
    if (picked) reportPicked();
  }
  function ready() {
    draw();
    if (observer || !document.body) return;
    observer = new MutationObserver(draw);
    observer.observe(document.body, { childList: true });
    notify("ao/deckReady", {});
  }
  // Two frames after everything has loaded, the slides are painted. The query tells one load of the page from the next.
  function reportDrawn() {
    window.requestAnimationFrame(function () {
      window.requestAnimationFrame(function () { notify("ao/deckDrawn", { search: location.search }); });
    });
  }
  function step(key) {
    return key === "ArrowRight" || key === "ArrowDown" || key === "PageDown" ? "next" :
      key === "ArrowLeft" || key === "ArrowUp" || key === "PageUp" ? "previous" : "";
  }
  document.addEventListener("keydown", function (e) {
    if (!state || state.mode === "rail" || !e.isTrusted || e.altKey || e.isComposing) return;
    var command = e.metaKey || e.ctrlKey;
    if (editing() && picked && !textEdit.active() && !command) {
      if (e.key === "Escape") {
        e.preventDefault();
        pick(null);
        return notify("ao/textEditEscape", {});
      }
      if (e.key === "Backspace" || e.key === "Delete") {
        e.preventDefault();
        var gone = picked;
        report(gone, {}, { remove: true });
        return pick(null);
      }
      var arrow = ARROWS[e.key];
      if (arrow) {
        var from = pixels(picked.style.getPropertyValue("translate") || window.getComputedStyle(picked).translate);
        if (!from) return;
        e.preventDefault();
        var by = e.shiftKey ? 10 : 1;
        picked.style.setProperty("translate", round(from[0] + arrow[0] * by) + "px " + round(from[1] + arrow[1] * by) + "px");
        nudged = picked;
        return reportPicked();
      }
      // Typing on picked text edits it from its end; the key pressed lands there.
      if (kindOf(picked) === "text" && (e.key === "Enter" || e.key.length === 1)) {
        if (e.key === "Enter") e.preventDefault();
        return textEdit.begin(picked);
      }
    }
    if (e.target.closest && e.target.closest("input,textarea,select,[contenteditable]:not([contenteditable=false]),[data-ao-comment-ui]")) return;
    var action = "";
    if (command && !textEdit.on() && /^[zy]$/i.test(e.key)) action = e.shiftKey || /y/i.test(e.key) ? "redo" : "undo";
    else if (!command && !e.shiftKey) action = step(e.key);
    if (!action) return;
    e.preventDefault();
    notify("ao/deckKey", { action: action });
  }, true);
  // Held arrows move the box on every repeat and save once, when let go.
  document.addEventListener("keyup", function (e) {
    if (!nudged || !ARROWS[e.key]) return;
    var el = nudged;
    nudged = null;
    if (el.isConnected) report(el, { translate: el.style.getPropertyValue("translate") });
  }, true);
  function down(e) {
    if (textEdit.active()) textEdit.finish(true);
    window.focus();
    var el = boxAt(e.target), again = !!el && el === picked;
    hover(null);
    pick(el);
    press = el ? { el: el, target: e.target, id: e.pointerId, x: e.clientX, y: e.clientY, again: again, moved: false, from: pixels(window.getComputedStyle(el).translate) } : null;
    if (press) try { document.documentElement.setPointerCapture(e.pointerId); } catch (err) { /* a pointer the page has already let go of */ }
  }
  function up(e) {
    if (!press || e.pointerId !== press.id || !press.moved) return;
    report(press.el, { translate: press.el.style.getPropertyValue("translate") });
  }
  function clicked(e) {
    var pressed = press;
    press = null;
    if (!pressed || pressed.moved || !pressed.again) return;
    var cell = pressed.el.matches("table") ? textEdit.editableAt(pressed.target) || pressed.target.closest && pressed.target.closest("td,th") : null;
    if (cell && pressed.el.contains(cell)) textEdit.begin(cell, e.clientX, e.clientY);
    else if (kindOf(pressed.el) === "text") textEdit.begin(pressed.el, e.clientX, e.clientY);
  }
  // On the window, ahead of text editing's and the page's own handlers on the document: a press on a slide picks, never acts on the page.
  ["pointerdown", "mousedown", "pointerup", "mouseup", "click", "dblclick", "auxclick", "submit", "dragstart", "drop"].forEach(function (type) {
    window.addEventListener(type, function (e) {
      if (!editing() || !e.isTrusted || (e.target.closest && e.target.closest("[data-ao-comment-ui]"))) return;
      var active = textEdit.active();
      if (active && e.target.nodeType && active.contains(e.target)) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      if (type === "pointerdown" && e.button === 0) down(e);
      else if (type === "pointerup") up(e);
      else if (type === "click") clicked(e);
    }, true);
  });
  window.addEventListener("pointermove", function (e) {
    if (!editing() || !e.isTrusted) return;
    if (!press) {
      var box = e.buttons ? null : boxAt(e.target);
      return hover(box === picked ? null : box);
    }
    if (e.pointerId !== press.id || !press.from) return;
    var dx = e.clientX - press.x, dy = e.clientY - press.y;
    if (!press.moved && Math.abs(dx) + Math.abs(dy) < 4) return;
    press.moved = true;
    press.el.style.setProperty("translate", round(press.from[0] + dx / scale) + "px " + round(press.from[1] + dy / scale) + "px");
    reportPicked();
  }, true);
  window.addEventListener("pointercancel", function () { press = null; }, true);
  document.addEventListener("mouseleave", function () { hover(null); });
  textEdit.watch(function () {
    if (wanted && textEdit.on()) {
      var el = wanted;
      wanted = null;
      if (el === picked && kindOf(el) === "text") textEdit.begin(el, undefined, undefined, true);
    }
    if (picked) reportPicked();
  });
  // An opened comment thread asks for the slide it is on (comment_mode.js).
  document.addEventListener("ao-slide-wanted", function (e) {
    if (state && state.mode === "stage") notify("ao/deckKey", { action: "show", index: slides().indexOf(e.target) });
  });
  window.addEventListener("resize", draw);

  // The page shows a new picture from its decoded bytes; the app saves the data URL itself.
  function imageBlobUrl(src) {
    var match = /^data:(image\/[a-z0-9.+-]+)(;base64)?,([\s\S]*)$/i.exec(src);
    if (!match) return null;
    try {
      var body = match[3];
      if (match[2]) {
        var text = atob(body);
        body = new Uint8Array(text.length);
        for (var i = 0; i < text.length; i += 1) body[i] = text.charCodeAt(i);
      } else body = decodeURIComponent(body);
      return URL.createObjectURL(new Blob([body], { type: match[1] }));
    } catch (_) {
      return null;
    }
  }

  return {
    apply: function (next) {
      if (!state) {
        if (next.mode !== "stage" && next.mode !== "rail") return;
        state = { mode: next.mode, index: -1, width: 112, gap: 12, radius: 0, inset: 0, edit: false, accent: "" };
        style = document.createElement("style");
        style.id = "ao-deck";
        (document.head || document.documentElement).appendChild(style);
        if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", ready);
        else ready();
      }
      var turned = typeof next.index === "number" && next.index !== state.index;
      ["index", "width", "gap", "radius", "inset"].forEach(function (key) { if (typeof next[key] === "number" && isFinite(next[key])) state[key] = next[key]; });
      if (typeof next.edit === "boolean") state.edit = next.edit;
      if (typeof next.accent === "string" && /^#[0-9a-f]{3,8}$/i.test(next.accent)) state.accent = next.accent;
      draw();
      if (!editing()) {
        hover(null);
        if (textEdit.active()) textEdit.finish(true);
        pick(null);
      }
      if (next.style) restyle(next.style, next.preview === true);
      if (next.revert === true) revert();
      var picture = typeof next.src === "string" && picked && picked.localName === "img" ? imageBlobUrl(next.src) : null;
      if (picture) {
        picked.addEventListener("load", reportPicked, { once: true });
        picked.removeAttribute("srcset");
        picked.src = picture;
      }
      if (next.resize) resize(next.resize);
      var chosen = typeof next.select === "string" ? at(next.select) : null;
      if (chosen && editing() && chosen.closest("[data-ao-slide-shown]")) {
        window.focus();
        pick(chosen);
        wanted = next.typeIn === true ? chosen : null;
        if (wanted && textEdit.on()) {
          wanted = null;
          if (kindOf(chosen) === "text") textEdit.begin(chosen, undefined, undefined, true);
        }
      }
      // What measures itself, such as a chart or a comment's pin, had no size on a hidden slide.
      if (turned) window.dispatchEvent(new Event("resize"));
      if (!drawn && (state.mode === "rail" || state.index >= 0)) {
        drawn = true;
        if (document.readyState === "complete") reportDrawn();
        else window.addEventListener("load", reportDrawn, { once: true });
      }
    },
  };
}
