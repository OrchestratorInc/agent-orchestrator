// Comment mode on its own, for an HTML page that has no render bootstrap: a
// cloud session's file, which the control plane serves and the desktop app
// frames (CloudArtifactFrame). It runs after comment_mode.js, in one
// function, and only in a frame. The page zooms from outside (the frame is
// scaled), so its own zoom is 1. It hears only its parent's comment state and
// asks nothing else of the page: links, scrolling and size stay the page's.
if (window.parent !== window) {
  var commentMode = createCommentMode(function (method, params) {
    window.parent.postMessage({ jsonrpc: "2.0", method: method, params: params }, "*");
  }, function () { return 1; });
  window.addEventListener("message", function (e) {
    var d = e.data;
    var p = d && d.params;
    if (e.source !== window.parent || !d || d.jsonrpc !== "2.0" ||
        d.method !== "ui/notifications/host-context-changed" || !p || !p.comments) return;
    commentMode.apply(p.comments);
  });
}
