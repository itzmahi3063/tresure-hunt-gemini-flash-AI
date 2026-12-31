// When payouts are locked, asks for the payout PIN once, unlocks, then retries the approval.
// No timer: payouts stay unlocked until "Lock payouts" is pressed or the server restarts.
(function () {
  "use strict";
  var realFetch = window.fetch;
  var lastHeaders = null;
  var unlocking = null;   // one PIN prompt even if many approvals run together
  var badge = null;
  var statusChecked = false;

  function post(body) {
    return realFetch("/api/admin", { method: "POST", headers: lastHeaders, body: JSON.stringify(body) });
  }

  function showBadge(on) {
    if (!badge) {
      badge = document.createElement("button");
      badge.type = "button";
      badge.style.cssText = "position:fixed;right:12px;bottom:12px;z-index:99999;padding:9px 14px;border:0;border-radius:100px;font-weight:800;font-size:12px;background:#166534;color:#fff;box-shadow:0 4px 14px rgba(0,0,0,.35);display:none";
      badge.textContent = "🔓 Payouts unlocked · Lock";
      badge.onclick = function () {
        post({ action: "lock_payouts" }).then(function () { showBadge(false); });
      };
      document.body.appendChild(badge);
    }
    badge.style.display = on ? "block" : "none";
  }

  function checkStatus() {
    if (statusChecked || !lastHeaders || !document.body) return;
    statusChecked = true;
    post({ action: "payout_lock_status" }).then(function (r) { return r.json(); }).then(function (d) {
      if (d && d.pinEnabled && !d.locked) showBadge(true);
    }).catch(function () {});
  }

  function askAndUnlock() {
    if (unlocking) return unlocking;
    unlocking = (async function () {
      var pin = prompt("🔒 Payouts are locked.\nEnter payout PIN:");
      if (!pin) return false;
      var r = await post({ action: "unlock_payouts", pin: pin });
      var j = await r.json().catch(function () { return {}; });
      if (!j.ok) { alert("❌ " + (j.error || "Wrong PIN")); return false; }
      showBadge(true);
      return true;
    })().finally(function () { unlocking = null; });
    return unlocking;
  }

  window.fetch = async function (url, opts) {
    var isAdmin = typeof url === "string" && url.indexOf("/api/admin") === 0 && opts && opts.method === "POST";
    if (isAdmin && opts.headers) lastHeaders = opts.headers;
    var resp = await realFetch.call(this, url, opts);
    if (!isAdmin) return resp;
    try {
      if (String(opts.body || "").indexOf('"approve_withdrawal"') !== -1 && resp.status === 403) {
        var j = await resp.clone().json().catch(function () { return null; });
        if (j && j.pinRequired) {
          var ok = await askAndUnlock();
          if (!ok) return resp;
          return realFetch.call(this, url, opts);
        }
      }
      setTimeout(checkStatus, 0);
    } catch (e) {}
    return resp;
  };
})();
