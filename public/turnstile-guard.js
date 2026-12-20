/*
 * turnstile-guard.js — keeps the Cloudflare human-check gate un-skippable on the client.
 * The REAL enforcement is on the server (lib/turnstileGuard.js: every API except the gate
 * answers 403 TURNSTILE_REQUIRED until the user passed the check once). This script only:
 *   1) remembers that the gate is required (from /api/user or a 403 TURNSTILE_REQUIRED),
 *   2) re-shows the gate if someone hides/removes it (DevTools),
 *   3) reloads the app once right after a successful verification so every screen loads its data.
 * It never touches balances, tasks or any other app function.
 */
(function () {
  "use strict";
  var origFetch = window.fetch;
  if (typeof origFetch !== "function") return;

  var needGate = false;
  var RELOAD_KEY = "th_ts_reload_at";
  var Z = "2147483000";

  function isUserUrl(u) {
    try { return new URL(u, location.href).pathname.replace(/\.js$/, "") === "/api/user"; } catch (e) { return false; }
  }
  function reloadOnce() {
    try {
      var t = Number(sessionStorage.getItem(RELOAD_KEY) || 0);
      if (Date.now() - t < 15000) return;
      sessionStorage.setItem(RELOAD_KEY, String(Date.now()));
    } catch (e) {}
    location.reload();
  }
  function gateVisible() {
    var g = document.getElementById("cfTurnstileGate");
    if (!g) return false;
    var cs = window.getComputedStyle(g);
    return cs.display !== "none" && cs.visibility !== "hidden" && cs.opacity !== "0";
  }

  window.fetch = function (input, init) {
    var p = origFetch.apply(this, arguments);
    try {
      var url = typeof input === "string" ? input : ((input && input.url) || "");
      if (url.indexOf("/api/") === -1) return p;
      p.then(function (res) {
        try {
          if (!res || typeof res.clone !== "function") return;
          if (res.status === 403) {
            res.clone().json().then(function (j) {
              if (j && j.code === "TURNSTILE_REQUIRED") {
                needGate = true;
                if (!isUserUrl(url)) {
                  setTimeout(function () { if (needGate && !gateVisible()) reloadOnce(); }, 3000);
                }
              }
            }).catch(function () {});
            return;
          }
          if (isUserUrl(url)) {
            res.clone().json().then(function (j) {
              if (!j) return;
              if (j.turnstileSiteKey && j.turnstileVerified !== true && j.isBanned !== true) {
                needGate = true;
              } else if (j.turnstileVerified === true && needGate) {
                needGate = false;
                setTimeout(function () { location.reload(); }, 1100);
              }
            }).catch(function () {});
          }
        } catch (e) {}
      }).catch(function () {});
    } catch (e) {}
    return p;
  };

  setInterval(function () {
    if (!needGate) return;
    var g = document.getElementById("cfTurnstileGate");
    if (!g) { reloadOnce(); return; }
    if (!gateVisible() || g.style.zIndex !== Z) {
      g.style.setProperty("display", "flex", "important");
      g.style.setProperty("visibility", "visible", "important");
      g.style.setProperty("opacity", "1", "important");
      g.style.setProperty("z-index", Z, "important");
    }
  }, 400);
})();
