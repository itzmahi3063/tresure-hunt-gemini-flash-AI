// When payouts are locked, asks for the payout PIN, unlocks, then retries the approval once.
(function () {
  "use strict";
  var realFetch = window.fetch;
  window.fetch = async function (url, opts) {
    var resp = await realFetch.call(this, url, opts);
    try {
      var isApprove = typeof url === "string" && url.indexOf("/api/admin") === 0 && opts && opts.method === "POST" &&
        String(opts.body || "").indexOf('"approve_withdrawal"') !== -1;
      if (isApprove && resp.status === 403) {
        var j = await resp.clone().json().catch(function () { return null; });
        if (j && j.pinRequired) {
          var pin = prompt("🔒 Payouts are locked.\nEnter payout PIN:");
          if (!pin) return resp;
          var u = await realFetch.call(this, "/api/admin", {
            method: "POST", headers: opts.headers, body: JSON.stringify({ action: "unlock_payouts", pin: pin })
          });
          var uj = await u.clone().json().catch(function () { return {}; });
          if (!uj.ok) { alert("❌ " + (uj.error || "Wrong PIN")); return resp; }
          return realFetch.call(this, url, opts);
        }
      }
    } catch (e) {}
    return resp;
  };
})();
