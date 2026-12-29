// Slides, for the artifact viewer only: a page whose body holds 1920x1080
// <section data-slide> elements is drawn one slide at a time (the stage) or as
// a column of small ones (the rail). The mode comes in the frame's fragment,
// the slide to show with ui/notifications/host-context-changed, params.deck;
// SlideDeckView.tsx is the host. It never contains a closing script tag: it is
// served inline.
function createDeckMode(notify, textEditing) {
  var WIDTH = 1920, HEIGHT = 1080, MARGIN = 16;
  var state = null, style = null, canvas = "", observer = null;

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
  function draw() {
    if (!state) return;
    var rail = state.mode === "rail", scale, x = 0, y = 0;
    if (document.body && !canvas) canvas = pageCanvas();
    if (rail) scale = state.width / WIDTH;
    else {
      scale = Math.max(0.01, Math.min((window.innerWidth - 2 * MARGIN) / WIDTH, (window.innerHeight - 2 * MARGIN) / HEIGHT));
      x = (window.innerWidth - WIDTH * scale) / 2;
      y = (window.innerHeight - HEIGHT * scale) / 2;
    }
    slides().forEach(function (slide, i) {
      var shown = rail || i === state.index;
      slide.toggleAttribute("data-ao-slide-shown", shown);
      slide.toggleAttribute("data-ao-slide-hidden", !shown);
      if (rail) slide.style.setProperty("--ao-slide-top", i * (HEIGHT * scale + state.gap) + "px");
    });
    style.textContent = "html,body{margin:0!important;padding:0!important;border:0!important;max-width:none!important;height:100%!important;background:transparent!important}" +
      "html,body{overflow:hidden}body{display:block!important;position:static!important}" +
      "body>:not([data-ao-slide-shown]):not([data-ao-comment-ui]){display:none!important}" +
      ":where(body>[data-ao-slide-shown]){background:" + (canvas || "#fff") + "}" +
      "body>[data-ao-slide-shown]{position:absolute!important;inset:" + (rail ? "var(--ao-slide-top)" : "0") + " auto auto 0!important;margin:0!important;box-sizing:border-box!important;" +
      "width:" + WIDTH + "px!important;height:" + HEIGHT + "px!important;min-width:0!important;min-height:0!important;max-width:none!important;max-height:none!important;overflow:hidden!important;border-radius:" + state.radius / scale + "px!important;" +
      "transform-origin:0 0!important;transform:translate(" + x + "px," + y + "px) scale(" + scale + ")!important}";
  }
  function ready() {
    draw();
    if (observer || !document.body) return;
    observer = new MutationObserver(draw);
    observer.observe(document.body, { childList: true });
    notify("ao/deckReady", {});
  }
  function step(key) {
    return key === "ArrowRight" || key === "ArrowDown" || key === "PageDown" ? "next" :
      key === "ArrowLeft" || key === "ArrowUp" || key === "PageUp" ? "previous" : "";
  }
  document.addEventListener("keydown", function (e) {
    if (!state || state.mode === "rail" || !e.isTrusted || e.altKey) return;
    if (e.target.closest && e.target.closest("input,textarea,select,[contenteditable]:not([contenteditable=false]),[data-ao-comment-ui]")) return;
    var command = e.metaKey || e.ctrlKey, action = "";
    if (command && !textEditing() && /^[zy]$/i.test(e.key)) action = e.shiftKey || /y/i.test(e.key) ? "redo" : "undo";
    else if (!command && !e.shiftKey) action = step(e.key);
    if (!action) return;
    e.preventDefault();
    notify("ao/deckKey", { action: action });
  }, true);
  // An opened comment thread asks for the slide it is on (comment_mode.js).
  document.addEventListener("ao-slide-wanted", function (e) {
    if (state && state.mode === "stage") notify("ao/deckKey", { action: "show", index: slides().indexOf(e.target) });
  });
  window.addEventListener("resize", draw);

  return {
    apply: function (next) {
      if (!state) {
        if (next.mode !== "stage" && next.mode !== "rail") return;
        state = { mode: next.mode, index: -1, width: 112, gap: 12, radius: 0 };
        style = document.createElement("style");
        style.id = "ao-deck";
        (document.head || document.documentElement).appendChild(style);
        if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", ready);
        else ready();
      }
      ["index", "width", "gap", "radius"].forEach(function (key) { if (typeof next[key] === "number" && isFinite(next[key])) state[key] = next[key]; });
      draw();
      // What measures itself, such as a chart or a comment's pin, had no size on a hidden slide.
      if (typeof next.index === "number") window.dispatchEvent(new Event("resize"));
    },
  };
}
