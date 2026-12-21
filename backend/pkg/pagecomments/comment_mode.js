// Comment mode for an HTML page framed by the Orchestrator artifact viewer.
// The local render bootstrap (internal/renderpage/render_bootstrap.js) runs it,
// and the control plane adds it, through standalone.js, to a cloud session's
// HTML file framed in the desktop app. The host turns it on and off with the
// MCP Apps message ui/notifications/host-context-changed, params.comments
// ({ on, picking, pending, accent, tint, marks, reveal }); LocalArtifactPageComments.tsx
// in the desktop app is the host. It never contains a closing script tag: it
// is served inline.
//
// notify(method, params) posts to the host; zoomOf() is the page's own zoom
// (the bootstrap scales the page; a page the host zooms from outside is at 1).
// It returns { apply(comments), picking() }.
function createCommentMode(notify, zoomOf) {
    // Comments on a local artifact page, for the artifact viewer only (it asks
    // through host-context-changed). In comment mode the element under the
    // pointer is outlined and a click on it is reported (ao/commentPick)
    // instead of acting on the page; released selected text is reported the
    // same way, tinted while the host's pending quote is its text. Unsent
    // comments' text is tinted with a numbered pin beside it; a pin click is
    // reported (ao/commentMark). The host can ask to bring one comment's text
    // into view; its place is then reported (ao/commentRect) until the host
    // lets it go. Escape is reported (ao/commentEscape) while the host has
    // comments on, as the page has focus.
    var commentOn = false, picking = false, accent = "#3b82f6", tint = "rgba(59,130,246,0.14)";
    var marks = [], revealId = null, markLayer = null, pickBox = null, hovered = null, picked = null, commentStyle = null;
    var picks = new Map(), pendingRange = null, pendingQuote = null, selectionScheduled = false, pressAt = null, pressing = false, dragged = false;
    // A new reveal scrolls its text into view once, when that text is first found: it may render after the reveal.
    var scrollPending = false;
    function commentUi(node) {
      return node && node.closest && node.closest("[data-ao-comment-ui]");
    }
    function ensureCommentUi() {
      if (commentStyle) return;
      commentStyle = document.createElement("style");
      (document.head || document.documentElement).appendChild(commentStyle);
      markLayer = document.createElement("div");
      markLayer.setAttribute("data-ao-comment-ui", "");
      markLayer.style.cssText = "position:absolute;left:0;top:0;width:0;height:0;z-index:2147483646";
      pickBox = document.createElement("div");
      pickBox.setAttribute("data-ao-comment-ui", "");
      pickBox.style.cssText = "position:fixed;pointer-events:none;z-index:2147483647;border-radius:3px;display:none";
      // On the root, not the body: the pins are placed in the root's space, which a positioned body would offset.
      document.documentElement.appendChild(markLayer);
      document.documentElement.appendChild(pickBox);
    }
    function paintCommentStyle() {
      if (!commentStyle) return;
      commentStyle.textContent = "::highlight(ao-comment),::highlight(ao-comment-pending){background-color:" + tint + "}" +
        (picking ? "html,html *{cursor:crosshair!important}" +
          "html *:not([data-ao-comment-ui]){-webkit-user-select:text!important;user-select:text!important;-webkit-user-drag:none!important}" : "");
      pickBox.style.outline = "2px solid " + accent;
      pickBox.style.outlineOffset = "2px";
      pickBox.style.background = tint;
    }
    // The smallest visible element under the pointer, at least 8x8, not the page itself.
    function pickable(node) {
      for (var el = node && node.nodeType === 1 ? node : node && node.parentElement; el; el = el.parentElement) {
        if (el === document.documentElement || el === document.body) return null;
        if (commentUi(el)) return null;
        var r = el.getBoundingClientRect();
        if (r.width >= 8 && r.height >= 8) return el;
      }
      return null;
    }
    function boxOf(r) {
      return { x: r.left, y: r.top, w: r.width, h: r.height };
    }
    // The outline and pins sit inside the root, which a zoom transforms: a
    // viewport rectangle (already scaled and scrolled) in the root's own,
    // unscaled space, where they are placed.
    function inRoot(r) {
      var root = document.documentElement.getBoundingClientRect();
      return { left: (r.left - root.left) / zoomOf(), top: (r.top - root.top) / zoomOf(), width: r.width / zoomOf(), height: r.height / zoomOf() };
    }
    function inRootless(r) {
      return { left: r.left, top: r.top, width: r.width, height: r.height };
    }
    function showPickBox(el) {
      hovered = el;
      if (!el) { pickBox.style.display = "none"; return; }
      // Fixed, the box is placed in the viewport, or in the transformed root while zoomed.
      var r = zoomOf() === 1 ? inRootless(el.getBoundingClientRect()) : inRoot(el.getBoundingClientRect());
      pickBox.style.display = "block";
      pickBox.style.left = r.left + "px";
      pickBox.style.top = r.top + "px";
      pickBox.style.width = r.width + "px";
      pickBox.style.height = r.height + "px";
    }
    // The page's text without whitespace, each character with its place: built
    // once per redraw and shared by every mark's search.
    // The text nodes under root that count as the page's text: not a script's or
    // style's, nor comment mode's own. A pick quotes by the same rule, so its pin is found again.
    function isPageText(node) {
      if (commentUi(node.parentElement)) return false;
      var tag = node.parentElement && node.parentElement.localName;
      return tag !== "script" && tag !== "style";
    }
    function eachPageText(root, visit) {
      if (root.nodeType === 3) {
        if (isPageText(root)) visit(root);
        return;
      }
      var walker = document.createTreeWalker(root, 4); // NodeFilter.SHOW_TEXT
      for (var node = walker.nextNode(); node; node = walker.nextNode()) {
        if (isPageText(node)) visit(node);
      }
    }
    function pageTextOf(el) {
      var text = "";
      eachPageText(el, function (node) { text += node.data; });
      return text;
    }
    // The selected page text, cut where its whitespace-collapsed form reaches `limit` characters.
    function rangeText(range, limit) {
      var text = "", block = null, length = 0, gap = false, cut = null, last = null, blocks = new Map();
      eachPageText(range.commonAncestorContainer, function (node) {
        if (cut || !range.intersectsNode(node)) return;
        var start = node === range.startContainer ? range.startOffset : 0;
        var end = node === range.endContainer ? range.endOffset : node.data.length;
        var part = node.data.slice(start, end);
        if (/\S/.test(part)) {
          var parent = node.parentElement;
          if (!blocks.has(parent)) blocks.set(parent, blockOf(parent));
          var nodeBlock = blocks.get(parent);
          if (block && nodeBlock !== block && /\S/.test(text.charAt(text.length - 1)) && /\S/.test(part.charAt(0))) {
            text += " ";
            gap = true;
          }
          block = nodeBlock;
        }
        for (var i = 0; i < part.length; i++) {
          if (/\s/.test(part[i])) {
            if (length) gap = true;
            continue;
          }
          // A surrogate pair (an emoji) is kept or cut whole.
          var units = (part.charCodeAt(i) & 0xfc00) === 0xd800 && (part.charCodeAt(i + 1) & 0xfc00) === 0xdc00 ? 2 : 1;
          var next = length + (gap ? 1 : 0) + units;
          if (next > limit) {
            part = part.slice(0, i);
            cut = last || { node: node, offset: start + i };
            break;
          }
          length = next;
          gap = false;
          i += units - 1;
          last = { node: node, offset: start + i + 1 };
          if (length === limit) {
            part = part.slice(0, i + 1);
            cut = last;
            break;
          }
        }
        text += part;
      });
      return { text: text, cut: cut };
    }
    function blockOf(el) {
      var view = document.defaultView || window;
      for (; el && el !== document.body; el = el.parentElement) {
        var display = view.getComputedStyle ? view.getComputedStyle(el).display : "";
        if (display && display !== "inline" && display !== "contents" && display !== "none") return el;
      }
      return document.body;
    }
    function clearSelection() {
      var selection = document.getSelection && document.getSelection();
      if (selection && selection.rangeCount) selection.removeAllRanges();
    }
    function elementOf(node) {
      return node && (node.nodeType === 1 ? node : node.parentElement);
    }
    function pageSelection() {
      var selection = document.getSelection && document.getSelection();
      if (!selection || selection.isCollapsed || !selection.rangeCount || !document.body) return null;
      var range = selection.getRangeAt(0);
      var common = range.commonAncestorContainer;
      if (!document.body.contains(common) || commentUi(elementOf(common))) return null;
      return range;
    }
    function paintPending() {
      var highlights = window.CSS && window.CSS.highlights;
      if (!highlights || !window.Highlight) return;
      if (pendingRange) highlights.set("ao-comment-pending", new window.Highlight(pendingRange));
      else highlights.delete("ao-comment-pending");
    }
    function clearPending() {
      if (picked && picked === pendingRange) picked = null;
      if (!pendingRange) return;
      pendingRange = null;
      paintPending();
    }
    function remember(quote, target) {
      picks.delete(quote);
      picks.set(quote, target);
      if (picks.size > 50) picks.delete(picks.keys().next().value);
    }
    // A range the page redrew under it collapses; an element it removed leaves the page.
    function stale(target) {
      return target.nodeType ? !target.isConnected : target.collapsed || !target.startContainer.isConnected;
    }
    function applyPending(quote) {
      pendingQuote = quote;
      var target = quote === null ? undefined : picks.get(quote);
      if (target && stale(target)) {
        picks.delete(quote);
        target = undefined;
      }
      if (quote !== null && !target && (target = findQuote(quote))) remember(quote, target);
      var was = picked;
      if (target && !target.nodeType) {
        pendingRange = target;
        picked = target;
        paintPending();
      } else {
        clearPending();
        if (target) picked = target;
        else if (quote !== null) picked = null;
      }
      if (picked !== was) schedulePicked();
    }
    function scheduleSelectionPick() {
      if (selectionScheduled) return;
      selectionScheduled = true;
      window.requestAnimationFrame(function () {
        selectionScheduled = false;
        pickSelection();
      });
    }
    function pickSelection() {
      if (!picking) return;
      var range = pageSelection();
      if (!range) return;
      // The longest quote a comment sends whole (MAX_SELECTION_LENGTH in artifact-comment-batch.ts).
      var quoted = rangeText(range, 1200);
      var text = quoted.text.replace(/\s+/g, " ").trim();
      if (!text) {
        clearSelection();
        return;
      }
      var pick = range.cloneRange();
      if (quoted.cut) pick.setEnd(quoted.cut.node, quoted.cut.offset);
      remember(text, pick);
      clearSelection();
      pendingRange = pick;
      picked = pick;
      paintPending();
      var el = elementOf(range.commonAncestorContainer);
      notify("ao/commentPick", { text: text, name: "", tag: el ? el.localName : "body", rect: boxOf(pick.getBoundingClientRect()) });
    }
    function textIndex() {
      var text = "", at = [];
      if (!document.body) return { text: text, at: at };
      eachPageText(document.body, function (node) {
        for (var i = 0; i < node.data.length; i++) {
          if (/\s/.test(node.data[i])) continue;
          text += node.data[i];
          at.push([node, i]);
        }
      });
      return { text: text, at: at };
    }
    // The first range whose text reads as quote, ignoring whitespace.
    function findQuote(quote, index) {
      var wanted = String(quote || "").replace(/\s+/g, "");
      if (!wanted || !document.body) return null;
      index = index || textIndex();
      var text = index.text, at = index.at;
      var start = text.indexOf(wanted);
      if (start < 0) return null;
      var range = document.createRange();
      range.setStart(at[start][0], at[start][1]);
      range.setEnd(at[start + wanted.length - 1][0], at[start + wanted.length - 1][1] + 1);
      return range;
    }
    var marksScheduled = false;
    function scheduleMarks() {
      if (marksScheduled || !commentOn) return;
      marksScheduled = true;
      window.requestAnimationFrame(function () {
        marksScheduled = false;
        drawMarks();
        // A resize or a change to the page may move the picked element too.
        reportPicked();
      });
    }
    var pickedScheduled = false;
    function schedulePicked() {
      if (pickedScheduled || !picked) return;
      pickedScheduled = true;
      window.requestAnimationFrame(function () {
        pickedScheduled = false;
        reportPicked();
      });
    }
    // The new comment's box follows the element it was opened on.
    function reportPicked() {
      if (picked && (picked === pendingRange ? !picked.collapsed && picked.startContainer.isConnected : picked.isConnected)) notify("ao/commentPickRect", { rect: boxOf(picked.getBoundingClientRect()) });
    }
    function drawMarks() {
      if (!markLayer) return;
      markLayer.textContent = "";
      var ranges = [], revealed = null;
      var index = marks.length ? textIndex() : null;
      marks.forEach(function (mark) {
        var range = findQuote(mark.quote, index);
        if (!range) return;
        ranges.push(range);
        if (mark.id === revealId) revealed = range;
        var r = inRoot(range.getBoundingClientRect());
        var right = inRoot({ left: document.documentElement.clientWidth - 28, top: 0, width: 0, height: 0 }).left;
        var pin = document.createElement("button");
        pin.type = "button";
        pin.setAttribute("data-ao-comment-ui", "");
        pin.textContent = String(mark.n);
        pin.style.cssText = "position:absolute;width:20px;height:20px;border-radius:10px 10px 10px 3px;border:0;padding:0;" +
          "font:600 10px/20px system-ui,sans-serif;text-align:center;cursor:pointer;color:#fff;background:" + accent +
          ";left:" + right + "px;top:" + r.top + "px";
        pin.addEventListener("click", function (e) {
          e.preventDefault();
          e.stopPropagation();
          notify("ao/commentMark", { id: mark.id });
        });
        markLayer.appendChild(pin);
      });
      var highlights = window.CSS && window.CSS.highlights;
      if (highlights && window.Highlight) {
        if (ranges.length) highlights.set("ao-comment", new window.Highlight(...ranges));
        else highlights.delete("ao-comment");
      }
      if (revealed && scrollPending) {
        scrollPending = false;
        var target = revealed.startContainer.parentElement;
        if (target) target.scrollIntoView({ block: "center", behavior: "smooth" });
      }
      if (revealId) notify("ao/commentRect", { id: revealId, rect: revealed ? boxOf(revealed.getBoundingClientRect()) : null });
    }
    function applyComments(c) {
      commentOn = c.on === true;
      if (!commentOn && !commentStyle) return;
      ensureCommentUi();
      var wasPicking = picking;
      picking = commentOn && c.picking === true;
      if (!picking) pressing = false;
      // A selection made before comment mode is not one to comment on.
      if (picking && !wasPicking) clearSelection();
      if (!picking && markLayer) markLayer.style.pointerEvents = "";
      if (commentOn) applyPending(typeof c.pending === "string" ? c.pending : null);
      else {
        clearPending();
        pendingQuote = null;
        picked = null;
        picks.clear();
      }
      if (typeof c.accent === "string") accent = c.accent;
      if (typeof c.tint === "string") tint = c.tint;
      marks = commentOn && Array.isArray(c.marks) ? c.marks.filter(function (m) {
        return m && typeof m.id === "string" && typeof m.quote === "string" && typeof m.n === "number";
      }) : [];
      var nextReveal = commentOn && typeof c.reveal === "string" ? c.reveal : null;
      if (!nextReveal) scrollPending = false;
      else if (nextReveal !== revealId) scrollPending = true;
      revealId = nextReveal;
      if (!picking) showPickBox(null);
      paintCommentStyle();
      drawMarks();
    }
    document.addEventListener("mousemove", function (e) {
      if (picking) showPickBox(e.buttons ? null : pickable(e.target));
    }, true);
    document.addEventListener("mouseleave", function () {
      if (picking) showPickBox(null);
    });
    // Ahead of the page's own handlers (the bootstrap runs first), so nothing on
    // the page acts in comment mode: no press opens a menu, no form submits, and
    // a click on nothing pickable does nothing either.
    function block(e) {
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
    }
    // A primary press on text keeps its default, so a drag selects; on a control it does not, so nothing opens.
    var CONTROLS = "input,textarea,select,option,button,[contenteditable]:not([contenteditable=false]),video,audio,iframe,embed,object";
    function primary(e) {
      return e.button === undefined || e.button === 0;
    }
    function selects(type, e) {
      if ((type !== "mousedown" && type !== "pointerdown") || !primary(e)) return false;
      var el = elementOf(e.target);
      return !el || !el.closest || !el.closest(CONTROLS);
    }
    ["pointerdown", "mousedown", "pointerup", "mouseup", "pointercancel", "dblclick", "auxclick", "submit", "selectstart", "dragstart"].forEach(function (type) {
      document.addEventListener(type, function (e) {
        if (!picking || !e.isTrusted) return;
        var up = type === "pointerup" || type === "mouseup";
        if (up || type === "pointercancel") {
          pressing = false;
          if (markLayer) markLayer.style.pointerEvents = "";
        }
        if (type === "mousedown") dragged = false;
        if (type === "mouseup") {
          var moved = pressAt ? Math.abs(e.clientX - pressAt[0]) + Math.abs(e.clientY - pressAt[1]) : NaN;
          // The click ending a drag picks nothing; one that slips a few pixels picks its element, not a letter or two.
          dragged = moved >= 4;
          if (moved < 4 && e.detail < 2 && !e.shiftKey) clearSelection();
        }
        if (type === "mouseup" || type === "pointercancel") pressAt = null;
        // Before the comment UI check: a drag may end on a pin.
        if (up && primary(e)) scheduleSelectionPick();
        if (commentUi(e.target)) return;
        if (type === "selectstart") {
          e.stopPropagation();
          e.stopImmediatePropagation();
          return;
        }
        if (selects(type, e)) {
          // A drag passes under the pins, which sit after <body> and would carry the selection to the page's end.
          if (markLayer) markLayer.style.pointerEvents = "none";
          if (type === "mousedown") pressAt = [e.clientX, e.clientY];
          pressing = true;
          e.stopPropagation();
          e.stopImmediatePropagation();
        } else {
          block(e);
          if (type === "mousedown" || type === "pointerdown") {
            pressAt = null;
            clearSelection();
          }
        }
      }, true);
    });
    // A press keeps its default, so the page must not see focus move or the selection change.
    ["focus", "focusin", "blur", "focusout", "selectionchange"].forEach(function (type) {
      document.addEventListener(type, function (e) {
        if (!picking || commentUi(e.target)) return;
        e.stopPropagation();
        e.stopImmediatePropagation();
        var el = e.target;
        // After the press's default, or Chromium drops the selection it starts.
        if (type === "focusin" && el && el !== document.body && el.blur && !(el.closest && el.closest(CONTROLS))) {
          window.requestAnimationFrame(function () {
            if (picking && document.activeElement === el) el.blur();
          });
        }
      }, true);
    });
    document.addEventListener("keyup", function (e) {
      // Mid-drag the release reports the selection.
      if (picking && e.isTrusted && !pressing && (e.key === "Shift" || e.key === "Meta" || e.key === "Control")) scheduleSelectionPick();
    }, true);
    document.addEventListener("click", function (e) {
      if (!picking || !e.isTrusted || commentUi(e.target)) return;
      block(e);
      var wasDragged = dragged;
      dragged = false;
      var selected = pageSelection();
      // 2: room for an emoji.
      if (wasDragged || (selected && /\S/.test(rangeText(selected, 2).text))) return;
      var el = pickable(e.target);
      if (!el) return;
      clearPending();
      picked = el;
      // Its text as the page holds it, so findQuote finds it again for the pin; an element
      // with no text (an image, a chart) sends its name instead, and is told by that.
      var text = pageTextOf(el).replace(/\s+/g, " ").trim().slice(0, 600).trim();
      var name = text ? "" : (el.getAttribute("alt") || el.getAttribute("aria-label") || el.getAttribute("title") || "").replace(/\s+/g, " ").trim();
      if (text) remember(text, el);
      notify("ao/commentPick", { text: text, name: name.slice(0, 200), tag: el.localName, rect: boxOf(el.getBoundingClientRect()) });
    }, true);
    document.addEventListener("keydown", function (e) {
      if (commentOn && e.key === "Escape") notify("ao/commentEscape", {});
    }, true);
    document.addEventListener("scroll", function () {
      if (picking && hovered) showPickBox(hovered);
      // Any scroller may move the commented text, the page's or one inside it.
      if (revealId || marks.length) scheduleMarks();
      schedulePicked();
    }, { passive: true, capture: true });
    window.addEventListener("resize", scheduleMarks);
    // A page that changes all the time (a counter, an animation) redraws the
    // pins at most a few times a second, and not at all with none to draw.
    var mutationTimer = null;
    if (window.MutationObserver) {
      new window.MutationObserver(function (list) {
        if (mutationTimer !== null || !commentOn || (!marks.length && !revealId && !picked && pendingQuote === null)) return;
        for (var i = 0; i < list.length; i++) {
          if (commentUi(list[i].target)) continue;
          mutationTimer = window.setTimeout(function () {
            mutationTimer = null;
            if (pendingQuote !== null && (!picked || stale(picked))) applyPending(pendingQuote);
            scheduleMarks();
          }, 200);
          return;
        }
      }).observe(document.documentElement, { childList: true, subtree: true, characterData: true });
    }
  return {
    apply: applyComments,
    picking: function () { return picking; },
  };
}
