// Text editing on a local artifact page, for the artifact viewer only. The host
// turns it on and off with ui/notifications/host-context-changed,
// params.textEdit ({ on, accent, revert }); ArtifactPageTextEditor.tsx is
// the host. A click on text edits it in place, and each text node it changed is
// reported (ao/textEdit) by its place in the page, for the host to write into
// the page's source. Managed ({ managed: true }), slides (deck_mode.js) pick
// what to edit and when, and an empty box can be typed into (ao/textEditFill).
// Managed, what is typed is also sent as it is typed (ao/textEditDraft), for
// the host to save should the page go away before the edit is finished.
// It never contains a closing script tag: it is served inline.
function createTextEditMode(notify, pathOf) {
  var UNEDITABLE = "script,style,textarea,input,select,svg,canvas,video,audio,iframe,object,noscript,template,[data-ao-comment-ui],[contenteditable]:not([contenteditable=false]):not([data-ao-text-editing])";
  var FILLABLE = "p,h1,h2,h3,h4,h5,h6,li,td,th,blockquote,figcaption,div,span,label";
  var HOVER = "data-ao-text-hover", EDITING = "data-ao-text-editing";
  var on = false, managed = false, style = null, hovered = null, active = null, seq = 0, sent = new Map(), watcher = null;

  function holdsText(node) {
    return node.nodeType === 3 && /[^ \t\n\f\r]/.test(node.data);
  }
  function hasOwnText(el) {
    return Array.prototype.some.call(el.childNodes, holdsText);
  }
  // The text's own element, or the paragraph around it when it is only a styled part of one.
  function editableAt(target) {
    var el = target && target.nodeType === 1 ? target : target && target.parentElement;
    if (!el || !document.body || !document.body.contains(el) || el === document.body || el.closest(UNEDITABLE) || !hasOwnText(el)) return null;
    while (/^inline/.test(window.getComputedStyle(el).display) && el.parentElement !== document.body && hasOwnText(el.parentElement)) el = el.parentElement;
    return el;
  }
  function fillable(el) {
    return managed && el.nodeType === 1 && el !== document.body && document.body.contains(el) && el.childElementCount === 0 &&
      !/\S/.test(el.textContent) && el.matches(FILLABLE) && !el.closest(UNEDITABLE);
  }
  function mark(el) {
    if (hovered === el) return;
    if (hovered) hovered.removeAttribute(HOVER);
    hovered = el;
    if (el) el.setAttribute(HOVER, "");
  }
  function textNodesIn(el) {
    var walker = document.createTreeWalker(el, 4), nodes = [];
    for (var node = walker.nextNode(); node; node = walker.nextNode()) nodes.push(node);
    return nodes;
  }
  function runOf(node) {
    var parent = node.parentElement, turn = Array.prototype.filter.call(parent.childNodes, holdsText).indexOf(node);
    return { node: node, before: node.data, path: parent.closest(UNEDITABLE) ? "" : pathOf(parent), turn: turn };
  }
  function begin(el, x, y, all) {
    finish(true);
    mark(null);
    var boxes = [el].concat(Array.prototype.slice.call(el.querySelectorAll("*")));
    active = {
      id: ++seq,
      el: el,
      attribute: el.getAttribute("contenteditable"),
      runs: textNodesIn(el).map(runOf),
      boxes: boxes.map(function (box) { return { el: box, children: Array.prototype.slice.call(box.childNodes) }; }),
      lines: /^(pre|break-spaces)/.test(window.getComputedStyle(el).whiteSpace),
      empty: !/\S/.test(el.textContent),
      managed: managed,
    };
    notify("ao/textEditTyping", { active: true });
    el.setAttribute(EDITING, "");
    el.setAttribute("contenteditable", "plaintext-only");
    el.focus({ preventScroll: true });
    var caret = typeof x === "number" && document.caretRangeFromPoint && document.caretRangeFromPoint(x, y);
    if (!caret || !el.contains(caret.startContainer)) {
      caret = document.createRange();
      caret.selectNodeContents(el);
      if (!all) caret.collapse(false);
    }
    var selection = document.getSelection();
    selection.removeAllRanges();
    selection.addRange(caret);
    changed();
  }
  // Typing may split, join or drop text nodes: text in a new one belongs to the node before it.
  function typedText(edit) {
    var known = new Map(), leading = "", last = null;
    edit.runs.forEach(function (run) { known.set(run.node, ""); });
    textNodesIn(edit.el).forEach(function (node) {
      if (known.has(node)) {
        known.set(node, leading + node.data);
        leading = "";
        last = node;
      } else if (last) known.set(last, known.get(last) + node.data);
      else leading += node.data;
    });
    if (leading && edit.runs.length) known.set(edit.runs[0].node, leading);
    // A space between two styled parts is no text of its own in the source: what was typed in it joins the text beside it.
    edit.runs.forEach(function (run, i) {
      if (run.turn >= 0) return;
      var text = known.get(run.node);
      known.set(run.node, run.before);
      if (!/\S/.test(text)) return;
      var earlier = edit.runs.slice(0, i).filter(function (other) { return other.turn >= 0; }).pop();
      var later = edit.runs.slice(i).find(function (other) { return other.turn >= 0; });
      if (earlier) known.set(earlier.node, known.get(earlier.node) + text.trimEnd());
      else if (later) known.set(later.node, text.trimStart() + known.get(later.node));
    });
    return known;
  }
  function show(edit, textOf) {
    edit.boxes.forEach(function (box) {
      var same = box.children.length === box.el.childNodes.length && box.children.every(function (child, i) { return box.el.childNodes[i] === child; });
      if (!same) box.el.replaceChildren.apply(box.el, box.children);
    });
    edit.runs.forEach(function (run) {
      var text = textOf(run);
      if (run.node.data !== text) run.node.data = text;
    });
  }
  // The text each run now holds, as the source writes it: the editor writes some spaces as no-break ones.
  function afterOf(edit) {
    var typed = typedText(edit);
    return function (run) {
      var text = typed.get(run.node);
      return run.before.indexOf("\u00a0") < 0 ? text.replace(/\u00a0/g, " ") : text;
    };
  }
  function filledText(edit) {
    var filled = edit.el.textContent;
    return edit.lines ? filled : filled.replace(/\s+/g, " ").trim();
  }
  function changesOf(edit, after) {
    return edit.runs.filter(function (run) { return after(run) !== run.before; }).map(function (run) {
      return { path: run.path, turn: run.turn, before: run.before, after: after(run) };
    });
  }
  function draft() {
    var edit = active;
    if (!edit || !managed) return;
    if (edit.empty) notify("ao/textEditDraft", { id: edit.id, fill: { path: pathOf(edit.el), tag: edit.el.localName, text: filledText(edit) } });
    else notify("ao/textEditDraft", { id: edit.id, changes: changesOf(edit, afterOf(edit)) });
  }
  // The host saved a hand-over of the open edit: what it saved is where the edit now starts, for Escape and what is reported next.
  function adopt(edit, saved) {
    if (Array.isArray(saved.changes)) {
      edit.runs.forEach(function (run) {
        var change = saved.changes.find(function (c) { return c && c.path === run.path && c.turn === run.turn; });
        if (change && typeof change.after === "string") run.before = change.after;
      });
      return;
    }
    var nodes = textNodesIn(edit.el);
    if (!edit.empty || !saved.fill || typeof saved.fill.text !== "string" || nodes.length !== 1) return;
    var run = runOf(nodes[0]);
    run.before = saved.fill.text;
    edit.runs = [run];
    edit.boxes = [{ el: edit.el, children: [nodes[0]] }];
    edit.empty = false;
  }
  function finish(keep) {
    var edit = active;
    if (!edit) return;
    active = null;
    var after = afterOf(edit);
    edit.el.removeAttribute(EDITING);
    if (edit.attribute === null) edit.el.removeAttribute("contenteditable");
    else edit.el.setAttribute("contenteditable", edit.attribute);
    if (document.activeElement === edit.el) edit.el.blur();
    if (edit.empty) {
      if (!keep || !/\S/.test(edit.el.textContent)) edit.el.replaceChildren();
      else notify("ao/textEditFill", { id: edit.id, path: pathOf(edit.el), tag: edit.el.localName, text: filledText(edit) });
      ended(edit, [{ path: pathOf(edit.el), turn: 0, text: filledText(edit) }]);
      return changed();
    }
    show(edit, keep ? after : function (run) { return run.before; });
    if (keep) report(edit, after);
    ended(edit, edit.runs.map(function (run) { return { path: run.path, turn: run.turn, text: run.node.data }; }));
    changed();
  }
  // Managed, with the text it leaves: a hand-over on its way may have saved another, which nothing was reported for.
  function ended(edit, texts) {
    notify("ao/textEditTyping", edit.managed ? { active: false, id: edit.id, texts: texts } : { active: false });
  }
  function changed() {
    if (watcher) watcher();
  }
  function report(edit, after) {
    var changes = changesOf(edit, after);
    if (!changes.length) return;
    var id = edit.id;
    sent.set(id, edit);
    if (sent.size > 20) sent.delete(sent.keys().next().value);
    notify("ao/textEdit", { id: id, changes: changes });
  }
  function insertText(text) {
    document.execCommand("insertText", false, text);
  }
  function within(e) {
    return active && e.target && e.target.nodeType && active.el.contains(e.target);
  }
  function hide(e) {
    e.stopPropagation();
    e.stopImmediatePropagation();
  }

  document.addEventListener("mousemove", function (e) {
    if (on && !managed) mark(e.buttons || within(e) ? null : editableAt(e.target));
  }, true);
  document.addEventListener("mouseleave", function () { mark(null); });
  // Ahead of the page's own handlers, so a click on text edits it instead of acting on the page.
  ["pointerdown", "mousedown", "pointerup", "mouseup", "click", "dblclick", "auxclick", "submit", "dragstart", "drop"].forEach(function (type) {
    document.addEventListener(type, function (e) {
      if (!on || !e.isTrusted || (e.target.closest && e.target.closest("[data-ao-comment-ui]"))) return;
      hide(e);
      var inside = within(e);
      if (!inside || type === "drop" || type === "dragstart" || type === "auxclick" || type === "click") e.preventDefault();
      if (inside || managed) return;
      if (type === "mousedown") {
        finish(true);
        // The press keeps no default, which would have moved the keyboard here.
        window.focus();
      }
      if (type !== "click") return;
      var el = editableAt(e.target);
      if (el) begin(el, e.clientX, e.clientY);
    }, true);
  });
  ["keyup", "keypress", "beforeinput", "input", "focus", "focusin", "focusout"].forEach(function (type) {
    document.addEventListener(type, function (e) {
      if (!within(e)) return;
      hide(e);
      if (type === "input") {
        changed();
        draft();
      }
    }, true);
  });
  document.addEventListener("blur", function (e) {
    if (!active || e.target !== active.el) return;
    hide(e);
    finish(true);
  }, true);
  document.addEventListener("paste", function (e) {
    if (!within(e)) return;
    hide(e);
    e.preventDefault();
    var text = e.clipboardData ? e.clipboardData.getData("text/plain") : "";
    insertText(active.lines ? text : text.replace(/\s+/g, " "));
  }, true);
  document.addEventListener("keydown", function (e) {
    if (!on || !e.isTrusted || e.isComposing) return;
    var command = e.metaKey || e.ctrlKey;
    if (active) {
      hide(e);
      if (e.key === "Escape") {
        e.preventDefault();
        finish(false);
        if (managed) notify("ao/textEditEscape", {});
      } else if (e.key === "Enter" && (command || !active.lines)) {
        e.preventDefault();
        finish(true);
      } else if (e.key === " " && !command && e.target.closest("button,summary")) {
        e.preventDefault();
        insertText(" ");
      }
      return;
    }
    if (e.key === "Escape") {
      if (managed) return;
      hide(e);
      notify("ao/textEditEscape", {});
    } else if (command && !e.altKey && /^[zy]$/i.test(e.key)) {
      hide(e);
      e.preventDefault();
      notify("ao/textEditHistory", { redo: e.shiftKey || /y/i.test(e.key) });
    }
  }, true);

  return {
    on: function () { return on; },
    active: function () { return active ? active.el : null; },
    editable: function (el) { return on && el ? (editableAt(el) === el || fillable(el)) : false; },
    editableAt: function (target) { return on ? editableAt(target) : null; },
    begin: function (el, x, y, all) { if (on) begin(el, x, y, all); },
    finish: finish,
    watch: function (fn) { watcher = fn; },
    apply: function (state) {
      if (state.saved && active && active.id === state.saved.id) adopt(active, state.saved);
      if (typeof state.revert === "number") {
        var refused = sent.get(state.revert);
        sent.delete(state.revert);
        if (refused && refused.el.isConnected && !active) show(refused, function (run) { return run.before; });
      }
      if (state.on === undefined) return;
      on = state.on === true;
      managed = on && state.managed === true;
      if (!on) {
        finish(true);
        mark(null);
      }
      changed();
      if (!style) {
        if (!on) return;
        style = document.createElement("style");
        (document.head || document.documentElement).appendChild(style);
      }
      var accent = typeof state.accent === "string" ? state.accent : "#3b82f6";
      var outline = managed ? "outline:none!important;" : "outline:2px solid " + accent + "!important;outline-offset:2px!important;";
      style.textContent = on ? "[" + HOVER + "]{outline:1px solid " + accent + "!important;outline-offset:2px!important;cursor:text!important}" +
        "[" + EDITING + "]{" + outline + "cursor:text!important;-webkit-user-select:text!important;user-select:text!important}" : "";
    },
  };
}
