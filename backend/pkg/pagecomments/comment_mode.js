// Comment mode for an HTML page framed by the Orchestrator artifact viewer.
// The local render bootstrap (internal/renderpage/render_bootstrap.js) runs it,
// and the control plane adds it, through standalone.js, to a cloud session's
// HTML file framed in the desktop app. The host turns it on and off with the
// MCP Apps message ui/notifications/host-context-changed, params.comments
// ({ on, picking, select, pending, accent, tint, pins, marks, reveal }); LocalArtifactPageComments.tsx
// in the desktop app is the host. It never contains a closing script tag: it
// is served inline.
//
// notify(method, params) posts to the host; zoomOf() is the page's own zoom
// (the bootstrap scales the page; a page the host zooms from outside is at 1).
// It returns { apply(comments), picking() }, and for a page others look at too
// { selectedText(), quotedRange(quote, occurrence), boxOf(rect) }, and for text
// editing { pathOf(element) }.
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
    var commentOn = false, picking = false, select = false, accent = "#3b82f6", tint = "rgba(59,130,246,0.14)";
    var pinColors = null, places = new Map();
    // One pin per comment, kept across redraws: a pin replaced between press and release would lose its click.
    var pinButtons = new Map();
    var marks = [], revealId = null, markLayer = null, pickBox = null, hovered = null, picked = null, commentStyle = null;
    // Quotes and paths apart: page text may read like a path.
    var picks = new Map(), elementPicks = new Map(), pendingRange = null, pendingQuote = null, dismissedRange = null, selectionScheduled = false, pressAt = null, pressing = false, dragged = false, selectPressControl = false;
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
    function fromRoot(b) {
      var root = document.documentElement.getBoundingClientRect();
      return { x: root.left + b.left * zoomOf(), y: root.top + b.top * zoomOf(), w: b.width * zoomOf(), h: b.height * zoomOf() };
    }
    function pathOf(el) {
      var steps = [];
      for (; el && el !== document.body; el = el.parentElement) {
        var position = 1;
        for (var other = el.previousElementSibling; other; other = other.previousElementSibling) {
          if (other.localName === el.localName) position++;
        }
        steps.unshift(el.localName + ":" + position);
      }
      return el ? ["body"].concat(steps).join(">") : "";
    }
    function nameOf(el) {
      return (el.getAttribute("alt") || el.getAttribute("aria-label") || el.getAttribute("title") || "").replace(/\s+/g, " ").trim().slice(0, 200);
    }
    // The page's text next before or after an element, not one inside it nor a canvas's unseen fallback.
    function textBeside(el, step) {
      var walker = document.createTreeWalker(document.body, 4);
      walker.currentNode = el;
      for (var node = walker[step](); node; node = walker[step]()) {
        if (/\S/.test(node.data) && isPageText(node) && !el.contains(node) && !node.parentElement.closest("canvas,noscript")) return node;
      }
      return null;
    }
    // What tells an element with no text from others once the page is loaded again: its id, or that of a box holding
    // nothing else of its kind; else its name, its source and the text around it. Its turn among its siblings does not.
    function signatureOf(el) {
      var tag = el.localName, before = textBeside(el, "previousNode"), after = textBeside(el, "nextNode");
      var holdsText = function (box) { return box.contains(before) || box.contains(after); };
      for (var box = el; box !== document.body && !holdsText(box); box = box.parentElement) {
        var id = box.getAttribute("id");
        // As long as the host keeps (MAX_SIGNATURE_LENGTH in LocalArtifactPageComments.tsx).
        if (id && document.querySelectorAll("[id=" + JSON.stringify(id) + "]").length === 1 && (box === el || box.getElementsByTagName(tag).length === 1)) return (tag + "#" + id).slice(0, 2000);
      }
      var words = function (node) { return node && box.contains(node) ? node.data.replace(/\s+/g, " ").trim().slice(0, 100) : ""; };
      return JSON.stringify([tag, nameOf(el), (el.getAttribute("src") || "").slice(-200), words(before), words(after)]).slice(0, 2000);
    }
    // The one element with a signature; null when none has it, or several do.
    function elementBySignature(tag, signature) {
      // An id's element is looked up, however many others of its kind the page has.
      var box = signature.charAt(0) === "[" ? null : document.getElementById(signature.slice(tag.length + 1));
      if (box) {
        var el = box.localName === tag ? box : box.getElementsByTagName(tag)[0];
        return el && signatureOf(el) === signature ? el : null;
      }
      var alike = document.body.getElementsByTagName(tag);
      // Too many to compare on every redraw (a drawing's shapes).
      if (alike.length > 100) return null;
      var found = [].filter.call(alike, function (el) { return signatureOf(el) === signature; });
      return found.length === 1 ? found[0] : null;
    }
    // An element by its path on a page known to be the one it was picked on, as `where` describes it; null for one with another name.
    function elementByPath(path, where) {
      var el = path.split(">").slice(1).reduce(function (box, step) {
        var at = step.split(":"), position = 0;
        return box && [].find.call(box.children, function (child) { return child.localName.toLowerCase() === at[0].toLowerCase() && ++position === Number(at[1]); });
      }, document.body);
      var name = where.split("\"")[1];
      return el && (!name || nameOf(el).replace(/"/g, "'").indexOf(name) === 0) ? el : null;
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
      var text = "", block = null, length = 0, gap = false, first = null, cut = null, last = null, blocks = new Map();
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
          first = first || { node: node, offset: start + i };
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
      return { text: text, first: first, cut: cut };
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
    function remember(quote, target, cache) {
      cache = cache || picks;
      cache.delete(quote);
      cache.set(quote, target);
      if (cache.size > 50) cache.delete(cache.keys().next().value);
    }
    // A range the page redrew under it collapses; an element it removed leaves the page.
    function stale(target) {
      return target.nodeType ? !target.isConnected : target.collapsed || !target.startContainer.isConnected;
    }
    function sameRange(a, b) {
      return a && b && a.startContainer === b.startContainer && a.startOffset === b.startOffset && a.endContainer === b.endContainer && a.endOffset === b.endOffset;
    }
    function applyPending(quote) {
      if (quote === null && pendingRange && !picking && select && (!pressing || selectPressControl)) dismissedRange = pendingRange;
      else if (quote !== null) dismissedRange = null;
      pendingQuote = quote;
      var target = quote === null ? undefined : picks.get(quote);
      if (target && stale(target)) target = undefined;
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
    function inControl(node) {
      var el = elementOf(node);
      return Boolean(el && el.closest && el.closest(CONTROLS));
    }
    function rangeIntersectsControl(range) {
      if (inControl(range.commonAncestorContainer) || inControl(range.startContainer) || inControl(range.endContainer)) return true;
      var common = elementOf(range.commonAncestorContainer);
      if (!common || !common.querySelectorAll) return false;
      var controls = common.querySelectorAll(CONTROLS);
      for (var i = 0; i < controls.length; i++) {
        if (range.intersectsNode(controls[i])) return true;
      }
      return false;
    }
    function pickSelection() {
      if (!picking && !select) return;
      if (!picking && selectPressControl) return;
      var range = pageSelection();
      if (!range) return;
      if (!picking && rangeIntersectsControl(range)) return;
      // The longest quote a comment sends whole (MAX_SELECTION_LENGTH in artifact-comment-batch.ts).
      var quoted = rangeText(range, 1200);
      var text = quoted.text.replace(/\s+/g, " ").trim();
      if (!text) {
        if (picking) clearSelection();
        return;
      }
      var pick = range.cloneRange();
      // A drag may begin at the end of the block before the text it quotes.
      pick.setStart(quoted.first.node, quoted.first.offset);
      if (quoted.cut) pick.setEnd(quoted.cut.node, quoted.cut.offset);
      if (!picking && dismissedRange && (sameRange(range, dismissedRange) || sameRange(pick, dismissedRange))) return;
      remember(text, pick);
      if (picking) clearSelection();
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
    function findQuote(quote) {
      var index = textIndex(), wanted = withoutSpace(quote);
      var start = wanted ? index.text.indexOf(wanted) : -1;
      return start < 0 ? null : rangeAt(index, start, wanted.length);
    }
    function withoutSpace(text) {
      return String(text || "").replace(/\s+/g, "");
    }
    function rangeAt(index, start, length) {
      var first = index.at[start], last = index.at[start + length - 1];
      var range = document.createRange();
      range.setStart(first[0], first[1]);
      range.setEnd(last[0], last[1] + 1);
      return range;
    }
    // Once found, a quote is followed only in its own element, as the copy there that was picked, or by its turn among equal matches when that element is redrawn.
    function findPlaced(place, quote, index) {
      var wanted = withoutSpace(quote), starts = [];
      if (!wanted) return null;
      for (var start = index.text.indexOf(wanted); start >= 0; start = index.text.indexOf(wanted, start + wanted.length)) starts.push(start);
      var turn = 0;
      if (place.element && place.element.isConnected) {
        var inside = starts.filter(function (at) { return place.element.contains(index.at[at][0]); }), from = place.picked;
        if (from) place.inner = Math.max(0, inside.findIndex(function (at) { return index.at[at][0] === from.startContainer && index.at[at][1] === from.startOffset; }));
        place.picked = null;
        turn = inside.length ? starts.indexOf(inside[place.inner] === undefined ? inside[0] : inside[place.inner]) : -1;
      }
      else if (place.matches) turn = starts.length === place.matches ? place.turn : -1;
      if (!(turn in starts)) return null;
      var range = rangeAt(index, starts[turn], wanted.length);
      place.element = elementOf(range.startContainer);
      place.turn = turn;
      place.matches = starts.length;
      return range;
    }
    function alikeOf(el) {
      return Array.from(document.body.getElementsByTagName(el.localName));
    }
    // The element now at a mark's path, unless the mark's own was removed: then it was already there beside it, or one fewer of its kind is left.
    function redrawn(place, el) {
      return el && place.alike && (place.alike.indexOf(el) >= 0 || alikeOf(el).length !== place.alike.length) ? null : el;
    }
    // Where a mark is now, or was last while its text or element is gone or not displayed; null until first displayed.
    function placeOf(mark, index) {
      var key = mark.path || mark.quote, place = places.get(mark.id);
      if (!place || place.key !== key) {
        var pick = mark.path ? elementPicks.get(key) : picks.get(key);
        // Another element picked since at the same path is not this comment's.
        if (mark.path) pick = pick && (pick.signature || "") === (mark.signature || "") ? pick.element : null;
        place = { key: key, element: pick ? elementOf(pick.nodeType ? pick : pick.startContainer) : null, picked: pick && !pick.nodeType ? pick : null, inner: 0, turn: 0, matches: 0, box: null };
        places.set(mark.id, place);
      }
      var range = mark.path ? null : findPlaced(place, mark.quote, index);
      if (mark.path && !(place.element && place.element.isConnected)) {
        // By its signature alone, unless the host says (with `where`) that the page has not changed: a path may lead to another element now, and a wrong pin is worse than none.
        place.element = typeof mark.where === "string" ? redrawn(place, elementByPath(mark.path, mark.where)) : mark.signature ? elementBySignature(mark.path.split(">").pop().split(":")[0], mark.signature) : null;
      }
      var live = range || (place.element && place.element.isConnected ? place.element : null);
      // On a slide of a deck that is not showing: it has no pin, and its thread asks for the slide once.
      var slide = live && (range ? range.startContainer.parentElement : live).closest("[data-ao-slide-hidden]");
      if (slide) {
        if (scrollPending && mark.id === revealId) slide.dispatchEvent(new Event("ao-slide-wanted", { bubbles: true }));
        return null;
      }
      if (mark.path && live) place.alike = alikeOf(live);
      var rect = live && live.getBoundingClientRect();
      if (rect && (rect.width || rect.height)) {
        place.box = inRoot(rect);
        return { range: range, element: place.element, box: place.box, rect: boxOf(rect) };
      }
      return place.box && { range: range, element: null, box: place.box, rect: fromRoot(place.box) };
    }
    function inView(b) {
      return b.x + b.w > 0 && b.y + b.h > 0 && b.x < document.documentElement.clientWidth && b.y < window.innerHeight;
    }
    // Out of sight inside the page, which the host cannot see: "scrolled" away in a scroller, or "hidden" by a box that clips its overflow.
    function cutOff(el, at) {
      while (el && el !== document.body && el !== document.documentElement) {
        var style = window.getComputedStyle(el), box = el.getBoundingClientRect();
        var outside = at.y + at.h <= box.top || at.y >= box.bottom || at.x + at.w <= box.left || at.x >= box.right;
        if (outside && /auto|scroll/.test(style.overflow) && box.width && box.height) return "scrolled";
        if (outside && /hidden|clip/.test(style.overflow)) return "hidden";
        el = /absolute|fixed/.test(style.position) ? el.offsetParent : el.parentElement;
      }
      return "";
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
      var ranges = [], revealed = null, kept = new Set();
      var index = marks.length ? pageTextIndex() : null, next = -Infinity;
      var placed = marks.map(function (mark) { return { mark: mark, place: placeOf(mark, index) }; }).filter(function (pin) { return pin.place; });
      // A pin that would cover the one above goes just under it, as in stackPins (LocalArtifactComments.tsx).
      placed.sort(function (a, b) { return a.place.box.top - b.place.box.top || a.mark.n - b.mark.n; });
      placed.forEach(function (item) {
        var mark = item.mark, place = item.place, top = Math.max(place.box.top, next);
        next = top + 26;
        if (place.range) ranges.push(place.range);
        var open = mark.id === revealId;
        if (open) revealed = place;
        var right = inRoot({ left: document.documentElement.clientWidth - 28, top: 0, width: 0, height: 0 }).left;
        var pin = pinButtons.get(mark.id);
        if (!pin || pin.parentNode !== markLayer) {
          pin = document.createElement("button");
          pin.type = "button";
          pin.setAttribute("data-ao-comment-ui", "");
          pin.addEventListener("click", function (e) {
            e.preventDefault();
            e.stopPropagation();
            notify("ao/commentMark", { id: mark.id });
          });
          pinButtons.set(mark.id, pin);
          markLayer.appendChild(pin);
        }
        kept.add(mark.id);
        if (pin.textContent !== String(mark.n)) pin.textContent = String(mark.n);
        pin.setAttribute("aria-expanded", String(open));
        var look = pinColors ? (open ? pinColors.open : pinColors.rest) : { color: "#fff", background: accent };
        pin.style.cssText = "position:absolute;width:20px;height:20px;border-radius:10px 10px 10px 3px;border:0;padding:0;" +
          "font:600 10px/20px system-ui,sans-serif;text-align:center;cursor:pointer;color:" + look.color + ";background:" + look.background +
          ";box-shadow:" + (open ? "0 0 0 2px " + look.color + ",0 0 0 4px " + look.background + ";z-index:1" : "0 0 0 1px color-mix(in srgb," + look.color + " 40%,transparent)") +
          ";left:" + right + "px;top:" + top + "px";
      });
      pinButtons.forEach(function (pin, id) {
        if (kept.has(id)) return;
        pin.remove();
        pinButtons.delete(id);
      });
      var highlights = window.CSS && window.CSS.highlights;
      if (highlights && window.Highlight) {
        if (ranges.length) highlights.set("ao-comment", new window.Highlight(...ranges));
        else highlights.delete("ao-comment");
      }
      if (revealed && scrollPending) {
        // Nothing to scroll to: a last place out of view would open the comment unseen.
        if (!revealed.element && !inView(revealed.rect)) revealed = null;
        else scrollPending = false;
        if (revealed && revealed.element) revealed.element.scrollIntoView({ block: "center", behavior: "smooth" });
      }
      if (!revealId) return;
      var cut = revealed ? cutOff(revealed.element, revealed.rect) : "";
      // Hidden text has no place to open beside, like text not displayed.
      var report = { id: revealId, rect: revealed && cut !== "hidden" ? revealed.rect : null };
      if (cut === "scrolled") report.scrolledAway = true;
      notify("ao/commentRect", report);
    }
    function applyComments(c) {
      commentOn = c.on === true;
      if (!commentOn && !commentStyle) return;
      ensureCommentUi();
      var wasPicking = picking;
      picking = commentOn && c.picking === true;
      select = commentOn && c.select === true;
      if (!picking && !select) {
        pressing = false;
        selectPressControl = false;
        dismissedRange = null;
      }
      // A selection made before comment mode is not one to comment on.
      if (picking && !wasPicking) clearSelection();
      if (!picking && markLayer) markLayer.style.pointerEvents = "";
      if (commentOn) applyPending(typeof c.pending === "string" ? c.pending : null);
      else {
        clearPending();
        pendingQuote = null;
        picked = null;
        picks.clear();
        elementPicks.clear();
      }
      if (typeof c.accent === "string") accent = c.accent;
      if (typeof c.tint === "string") tint = c.tint;
      if (c.pins && c.pins.rest && c.pins.open) pinColors = c.pins;
      marks = commentOn && Array.isArray(c.marks) ? c.marks.filter(function (m) {
        return m && typeof m.id === "string" && (typeof m.quote === "string" || typeof m.path === "string") && typeof m.n === "number";
      }) : [];
      places.forEach(function (_, id) {
        if (!marks.some(function (m) { return m.id === id; })) places.delete(id);
      });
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
        if (!e.isTrusted) return;
        var up = type === "pointerup" || type === "mouseup";
        if (!picking) {
          if (!select || commentUi(e.target)) return;
          if (type === "mousedown") {
            if (!primary(e)) return;
            pressing = true;
            dismissedRange = null;
            selectPressControl = inControl(e.target);
            if (pendingQuote !== null || picked !== null) notify("ao/commentDismiss", {});
          } else if (type === "mouseup" && primary(e)) {
            var fromControl = selectPressControl;
            selectPressControl = false;
            pressing = false;
            if (!fromControl) scheduleSelectionPick();
          } else if (type === "pointercancel") {
            selectPressControl = false;
            pressing = false;
          }
          return;
        }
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
        if (!picking) {
          if (type === "selectionchange" && select) dismissedRange = null;
          return;
        }
        if (commentUi(e.target)) return;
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
      if (!e.isTrusted || !(e.key === "Shift" || e.key === "Meta" || e.key === "Control")) return;
      if (picking && !pressing) scheduleSelectionPick();
      else if (select && !pressing && !inControl(e.target)) scheduleSelectionPick();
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
      // Its text as the page holds it, so findPlaced finds it again for the pin; an element
      // with no text (an image, a chart) sends its name, path and signature instead.
      // A canvas's text is its fallback, which the page does not show.
      var text = el.localName === "canvas" ? "" : pageTextOf(el).replace(/\s+/g, " ").trim().slice(0, 600).trim();
      var pick = { text: text, name: text ? "" : nameOf(el), tag: el.localName, rect: boxOf(el.getBoundingClientRect()) };
      if (!text) {
        pick.path = pathOf(el);
        // What a published link's page takes for its text (an SVG's own styles, say), one past the 200 it hashes: a space there is not the end.
        pick.linkText = Array.from((el.innerText === undefined ? el.textContent : el.innerText).replace(/\s+/g, " ").trim()).slice(0, 201).join("");
        // Told afresh each time: the host gives an open box the new one.
        var signature = signatureOf(el);
        if (elementBySignature(el.localName, signature) === el) pick.signature = signature;
      }
      if (text) remember(text, el);
      else remember(pick.path, { element: el, signature: pick.signature }, elementPicks);
      notify("ao/commentPick", pick);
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
    document.addEventListener("transitionend", redrawSoon);
    // A page that changes all the time (a counter, an animation, staggered
    // transitions) redraws the pins at most a few times a second, and not at all with none to draw.
    var mutationTimer = null;
    function redrawSoon() {
      if (mutationTimer !== null || !commentOn || (!marks.length && !revealId && !picked && pendingQuote === null)) return;
      mutationTimer = window.setTimeout(function () {
        mutationTimer = null;
        if (pendingQuote !== null && (!picked || stale(picked))) applyPending(pendingQuote);
        scheduleMarks();
      }, 200);
    }
    // The page's text as last read, until its text or elements change: a class or style change leaves it as it was.
    var textCache = null, observer = null;
    function onMutations(list) {
      var changed = false;
      for (var i = 0; i < list.length; i++) {
        if (commentUi(list[i].target)) continue;
        changed = true;
        if (list[i].type !== "attributes") textCache = null;
      }
      if (changed) redrawSoon();
    }
    function pageTextIndex() {
      // Changes not yet delivered count too.
      if (observer) onMutations(observer.takeRecords());
      if (!textCache || !observer) textCache = textIndex();
      return textCache;
    }
    if (window.MutationObserver) {
      observer = new window.MutationObserver(onMutations);
      observer.observe(document.documentElement, {
        childList: true, subtree: true, characterData: true,
        // A tab or a section may open this way, moving the text below it.
        attributes: true, attributeFilter: ["class", "style", "hidden", "open"],
      });
    }
    function eachMatch(quote, visit) {
      var index = pageTextIndex(), wanted = withoutSpace(quote);
      if (!wanted) return null;
      for (var start = index.text.indexOf(wanted), turn = 0; start >= 0; start = index.text.indexOf(wanted, start + 1), turn++) {
        if (visit(index.at[start], turn)) return { turn: turn, range: rangeAt(index, start, wanted.length) };
      }
      return null;
    }
    // The page's selected text and which match of it that is, or null.
    function selectedText() {
      var range = picking ? null : pageSelection();
      if (!range) return null;
      var cut = rangeText(range, 1200), quote = cut.text.replace(/\s+/g, " ").trim();
      var match = quote && eachMatch(quote, function (at) { return at[0] === cut.first.node && at[1] === cut.first.offset; });
      return match ? { quote: quote, occurrence: match.turn } : null;
    }
    function quotedRange(quote, occurrence) {
      var match = eachMatch(quote, function (_, turn) { return turn === occurrence; });
      return match && match.range;
    }
  return {
    apply: applyComments,
    picking: function () { return picking; },
    selectedText: selectedText,
    quotedRange: quotedRange,
    boxOf: boxOf,
    pathOf: pathOf,
  };
}
