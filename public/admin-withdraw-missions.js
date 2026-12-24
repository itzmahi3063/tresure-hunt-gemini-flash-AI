// Withdraw page: show only requests from users with exactly N Ad Missions. Empty box = everyone.
(function () {
  "use strict";
  var value = "";
  var mines = "";
  var watch = "";
  var joined = "";
  var realFetch = window.fetch;
  window.fetch = function (url, opts) {
    try {
      if (value !== "" && typeof url === "string" && url.indexOf("/api/admin?") === 0 && url.indexOf("action=withdrawals") !== -1) {
        url += "&missions=" + encodeURIComponent(value);
      }
      if (typeof url === "string" && url.indexOf("/api/admin?") === 0 && url.indexOf("action=withdrawals") !== -1) {
        if (mines !== "") url += "&mines=" + encodeURIComponent(mines);
        if (watch !== "") url += "&watch=" + encodeURIComponent(watch);
        if (joined !== "") url += "&joined=" + encodeURIComponent(joined);
      }
    } catch (_) {}
    return realFetch.call(this, url, opts);
  };
  function start() {
    var pill = document.querySelector(".pill-filter");
    if (!pill || !pill.parentNode) return;
    var bar = document.createElement("div");
    bar.style.cssText = "display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin:0 0 10px";
    bar.innerHTML = '<span style="font-size:12px;font-weight:700">🎯 Ad Missions =</span>' +
      '<input id="wdMissionsBox" type="number" min="0" inputmode="numeric" placeholder="e.g. 425" style="width:110px;padding:6px 8px;border-radius:8px;border:1px solid #8886;background:#fff;color:#111">' +
      '<span style="font-size:12px;font-weight:700">⛏️ Mines =</span>' +
      '<input id="wdMinesBox" type="number" min="0" inputmode="numeric" placeholder="mines" style="width:90px;padding:6px 8px;border-radius:8px;border:1px solid #8886;background:#fff;color:#111">' +
      '<span style="font-size:12px;font-weight:700">📺 Watch &amp; Earn =</span>' +
      '<input id="wdWatchBox" type="number" min="0" inputmode="numeric" placeholder="ads" style="width:90px;padding:6px 8px;border-radius:8px;border:1px solid #8886;background:#fff;color:#111">' +
      '<span style="font-size:12px;font-weight:700">📅 Joined on</span>' +
      '<input id="wdJoinedBox" type="date" style="padding:6px 8px;border-radius:8px;border:1px solid #8886;background:#fff;color:#111">' +
      '<button type="button" id="wdMissionsGo" class="btn-success" style="font-size:12px;padding:6px 12px">Show</button>' +
      '<button type="button" id="wdMissionsClear" style="font-size:12px;padding:6px 12px;border-radius:8px">Clear</button>';
    pill.parentNode.insertBefore(bar, pill);
    function reload() { var a = document.querySelector(".pill-filter.active") || pill; a.click(); }
    document.getElementById("wdMissionsGo").onclick = function () {
      value = document.getElementById("wdMissionsBox").value.trim();
      mines = document.getElementById("wdMinesBox").value.trim();
      watch = document.getElementById("wdWatchBox").value.trim();
      var d = document.getElementById("wdJoinedBox").value;
      joined = d ? String(new Date(d + "T00:00:00").getTime()) : "";
      reload();
    };
    document.getElementById("wdMissionsClear").onclick = function () {
      document.getElementById("wdMissionsBox").value = "";
      document.getElementById("wdMinesBox").value = "";
      document.getElementById("wdWatchBox").value = "";
      document.getElementById("wdJoinedBox").value = "";
      value = ""; mines = ""; watch = ""; joined = "";
      reload();
    };
    document.getElementById("wdMissionsBox").addEventListener("keydown", function (e) {
      if (e.key === "Enter") document.getElementById("wdMissionsGo").click();
    });
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start);
  else start();
})();
