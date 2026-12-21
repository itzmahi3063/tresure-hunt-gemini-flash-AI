// Admin panel section "Users by date" (read-only). Uses the same admin auth as the other sections.
(function () {
  "use strict";
  var page = 0;
  function esc(s) { return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) { return ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]; }); }
  function dt(v) { return v ? new Date(v).toLocaleString() : "-"; }
  function $(id) { return document.getElementById(id); }
  var css = "#ubd{margin:16px auto;max-width:720px;padding:14px;border:1px solid #8884;border-radius:12px;background:#111c26;color:#e8eef2;font:13px system-ui,sans-serif;overflow-wrap:anywhere}" +
    "#ubd input,#ubd select,#ubd button{font:inherit;padding:8px;margin:4px 4px 4px 0;border-radius:8px;border:1px solid #8886;background:#fff;color:#111}" +
    "#ubd .u{border-top:1px solid #8884;padding:10px 0;line-height:1.6}";
  var box = document.createElement("div");
  box.id = "ubd";
  box.innerHTML = '<style>' + css + '</style><b>📅 Users by date</b><br><input type="date" id="ubdDate">' +
    '<select id="ubdMode"><option value="joined">Joined on this date</option><option value="active">Last active on this date</option></select>' +
    '<label> Hide inactive for <input type="number" id="ubdDays" value="7" min="1" max="365" style="width:64px"> days</label>' +
    '<button type="button" id="ubdGo">Show</button><div id="ubdOut"></div>' +
    '<button type="button" id="ubdPrev" hidden>‹ Prev</button><button type="button" id="ubdNext" hidden>Next ›</button>';
  document.body.appendChild(box);

  function load() {
    var v = $("ubdDate").value;
    if (!v) { $("ubdOut").textContent = "Select a date first."; return; }
    var q = new URLSearchParams({ action: "users_by_date", from: new Date(v + "T00:00:00").getTime(), mode: $("ubdMode").value, days: $("ubdDays").value, page: page });
    var headers = {};
    var tok = sessionStorage.getItem("treasure_admin_token") || "";
    var tg = window.Telegram && window.Telegram.WebApp;
    if (tok) headers["x-admin-token"] = tok;
    if (tg && tg.initData) headers["x-telegram-init-data"] = tg.initData;
    $("ubdOut").textContent = "Loading...";
    fetch("/api/admin?" + q, { headers: headers }).then(function (r) { return r.json(); }).then(function (d) {
      if (!d.ok) throw new Error(d.message || d.error || "Failed");
      $("ubdOut").innerHTML = "<p>Total: <b>" + d.total + "</b></p>" + d.users.map(function (u) {
        var w = u.withdrawals.map(function (x) {
          return "<br>💸 " + esc(x.amount) + " coins " + (x.ton ? "(" + esc(x.ton) + " TON) " : "") + esc(x.status) + " · " + dt(x.at) + "<br>" + esc(x.wallet);
        }).join("") || "<br>No withdraw request";
        return '<div class="u"><b>' + esc(u.name) + "</b> " + (u.username ? "@" + esc(u.username) : "") + " · ID " + esc(u.telegramId) +
          (u.banned ? " ⛔ Banned" : "") + (u.suspicious ? " ⚠️ Suspicious" : "") +
          "<br>Balance " + esc(u.balance) + " · Level " + esc(u.level) + " · Referrals " + esc(u.referrals) + " · Ads " + esc(u.ads) + " · Missions " + esc(u.missions) +
          "<br>Referred by " + esc(u.referredBy || "-") + " · Wallet " + esc(u.wallet || "-") +
          "<br>IP " + esc(u.ip || "-") + " · Device " + esc(u.device || "-") +
          "<br>Joined " + dt(u.joined) + " · Active " + dt(u.lastActive) + w + "</div>";
      }).join("");
      $("ubdPrev").hidden = page === 0;
      $("ubdNext").hidden = (page + 1) * 50 >= d.total;
    }).catch(function (e) { $("ubdOut").textContent = "Error: " + e.message; });
  }
  $("ubdGo").onclick = function () { page = 0; load(); };
  $("ubdPrev").onclick = function () { page--; load(); };
  $("ubdNext").onclick = function () { page++; load(); };
})();
