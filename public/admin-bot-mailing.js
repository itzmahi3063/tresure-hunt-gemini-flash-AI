/*!
 * Admin "Pending Review" tab for Bot Mailing (self-contained).
 * Uses the same admin session as admin.html (x-admin-token + Telegram initData).
 * Adds one tab button + one panel; nothing else on the page is touched.
 *   - Paid mailings wait here. Approve = the broadcast starts. Decline = refund is listed below.
 *   - Refunds due: shows the wallet address that paid, amount, a Tonkeeper link and "Mark refunded".
 */
(function () {
  "use strict";
  var tgw = window.Telegram && window.Telegram.WebApp;
  var nav = document.querySelector(".nav-tabs");
  if (!nav || document.getElementById("tabPendingReview")) return;

  function $(id) { return document.getElementById(id); }
  function esc(s) { return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) { return ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]; }); }
  function dt(ms) { return ms ? new Date(ms).toLocaleString() : "-"; }
  function fmt(n) { return (Number(n) || 0).toLocaleString("en-US"); }

  function api(method, params, body) {
    var url = "/api/admin";
    if (params) url += "?" + new URLSearchParams(params).toString();
    var headers = { "Content-Type": "application/json" };
    var tok = sessionStorage.getItem("treasure_admin_token") || "";
    if (tok) headers["x-admin-token"] = tok;
    if (tgw && tgw.initData) headers["x-telegram-init-data"] = tgw.initData;
    return fetch(url, { method: method, headers: headers, body: body ? JSON.stringify(body) : undefined })
      .then(function (r) { return r.json().catch(function () { return {}; }); });
  }

  /* ---- tab button + panel ---- */
  var btn = document.createElement("button");
  btn.className = "tab-btn";
  btn.setAttribute("data-tab", "tabPendingReview");
  btn.innerHTML = '📝 Pending Review <span class="badge" id="bmPendBadge" style="display:none;">0</span>';
  var after = nav.querySelector('[data-tab="tabTasks"]');
  if (after && after.nextSibling) nav.insertBefore(btn, after.nextSibling); else nav.appendChild(btn);

  var panel = document.createElement("section");
  panel.className = "view-panel";
  panel.id = "tabPendingReview";
  panel.innerHTML =
    '<div class="panel-card">' +
      '<div class="panel-title"><span>📝 Bot Mailing — Pending Review</span>' +
      '<button class="btn-secondary" id="bmPendRefresh" style="margin-left:auto;font-size:12px;padding:6px 12px;">🔄 Refresh</button></div>' +
      '<div id="bmPendMsg" style="display:none;margin:8px 0;font-size:13px;font-weight:600;"></div>' +
      '<div id="bmPendList"></div>' +
    '</div>' +
    '<div class="panel-card">' +
      '<div class="panel-title"><span>💸 Refunds due (declined mailings)</span></div>' +
      '<div id="bmRefList"></div>' +
    '</div>';
  var host = document.querySelector(".view-panel") && document.querySelector(".view-panel").parentNode;
  (host || document.body).appendChild(panel);

  /* the page's own tab handler only knows the tabs that existed at load: keep ours in sync */
  function activate() {
    document.querySelectorAll(".tab-btn").forEach(function (b) { b.classList.remove("active"); });
    document.querySelectorAll(".view-panel").forEach(function (p) { p.classList.remove("active"); });
    btn.classList.add("active");
    panel.classList.add("active");
    load();
  }
  btn.addEventListener("click", activate);
  document.querySelectorAll(".tab-btn").forEach(function (b) {
    if (b === btn) return;
    b.addEventListener("click", function () { btn.classList.remove("active"); panel.classList.remove("active"); });
  });

  function msg(text, ok) {
    var b = $("bmPendMsg");
    b.style.display = text ? "block" : "none";
    b.style.color = ok ? "#10b981" : "#ef4444";
    b.textContent = text || "";
  }

  function row(label, valueHtml) {
    return '<div style="display:flex;gap:8px;justify-content:space-between;font-size:12.5px;padding:3px 0;"><span style="opacity:.7;">' + label + '</span><span style="text-align:right;word-break:break-all;">' + valueHtml + '</span></div>';
  }

  function pendingCard(m) {
    var btnHtml = m.buttonText
      ? row("Button", "<b>" + esc(m.buttonText) + "</b>") + row("Link", '<a href="' + esc(m.buttonUrl) + '" target="_blank" rel="noopener noreferrer">' + esc(m.buttonUrl) + "</a>")
      : row("Button", "none");
    return '<div class="panel-card" style="margin-bottom:12px;border:1.5px solid rgba(245,158,11,.5);">' +
      '<div style="font-size:15px;font-weight:800;margin-bottom:6px;word-break:break-word;">' + esc(m.title) + "</div>" +
      '<div style="white-space:pre-wrap;word-break:break-word;font-size:13px;opacity:.9;background:rgba(127,127,127,.1);padding:10px;border-radius:10px;margin-bottom:8px;">' + esc(m.text) + "</div>" +
      btnHtml +
      row("User ID", "<code>" + esc(m.creatorId) + "</code>") +
      row("Recipients bought", "<b>" + fmt(m.count) + "</b>") +
      row("Paid", "<b>" + esc(m.tonReceived) + " TON</b>") +
      row("Paid from wallet", "<code>" + esc(m.refundAddress || "unknown") + "</code>") +
      row("Memo", "<code>" + esc(m.memo) + "</code>") +
      row("Tx", "<code>" + esc(m.txHash || "-") + "</code>") +
      row("Paid at", esc(dt(m.paidAt))) +
      '<div style="display:flex;gap:8px;margin-top:10px;flex-wrap:wrap;">' +
        '<button class="btn-success" data-act="ok" data-id="' + esc(m.id) + '" style="flex:1;min-width:120px;">✅ Approve & send</button>' +
        '<button class="btn-danger" data-act="no" data-id="' + esc(m.id) + '" style="flex:1;min-width:120px;">❌ Decline (refund)</button>' +
      "</div>" +
      '<div data-reason-box="' + esc(m.id) + '" style="display:none;margin-top:8px;">' +
        '<input type="text" class="form-input" maxlength="300" placeholder="Reason shown to the user (optional)" style="width:100%;box-sizing:border-box;">' +
        '<button class="btn-danger" data-act="no-confirm" data-id="' + esc(m.id) + '" style="margin-top:6px;width:100%;">Confirm decline</button>' +
      "</div>" +
    "</div>";
  }

  function refundCard(m) {
    var links = m.refundLinks
      ? '<a class="btn-secondary" href="' + esc(m.refundLinks.tonkeeper) + '" target="_blank" rel="noopener noreferrer" style="text-decoration:none;display:inline-block;padding:7px 12px;font-size:12px;">💎 Refund in Tonkeeper</a> ' +
        '<a class="btn-secondary" href="' + esc(m.refundLinks.tonhub) + '" style="text-decoration:none;display:inline-block;padding:7px 12px;font-size:12px;">ton:// link</a>'
      : "";
    return '<div class="panel-card" style="margin-bottom:12px;border:1.5px solid rgba(239,68,68,.45);">' +
      '<div style="font-size:14px;font-weight:800;margin-bottom:4px;word-break:break-word;">' + esc(m.title) + "</div>" +
      row("User ID", "<code>" + esc(m.creatorId) + "</code>") +
      row("Refund amount", "<b>" + esc(m.refundAmount) + " TON</b>") +
      row("Send to (wallet that paid)", "<code>" + esc(m.refundAddress || "unknown - find it from the Tx") + "</code>") +
      row("Memo of payment", "<code>" + esc(m.memo) + "</code>") +
      row("Tx", "<code>" + esc(m.txHash || "-") + "</code>") +
      row("Decline reason", esc(m.declinedReason || "-")) +
      row("Declined at", esc(dt(m.declinedAt))) +
      '<div style="margin:8px 0;display:flex;gap:6px;flex-wrap:wrap;">' + links +
        (m.refundAddress ? '<button class="btn-secondary" data-act="copy" data-v="' + esc(m.refundAddress) + '" style="padding:7px 12px;font-size:12px;">📋 Copy address</button>' : "") +
      "</div>" +
      '<input type="text" class="form-input" data-refund-tx="' + esc(m.id) + '" placeholder="Refund transaction hash (optional)" style="width:100%;box-sizing:border-box;margin-bottom:6px;">' +
      '<button class="btn-success" data-act="refunded" data-id="' + esc(m.id) + '" style="width:100%;">✅ Mark refunded</button>' +
    "</div>";
  }

  function load() {
    $("bmPendList").innerHTML = '<div style="opacity:.6;padding:12px;">Loading...</div>';
    return api("GET", { action: "mailing_pending" }).then(function (j) {
      var p = (j && j.pending) || [], r = (j && j.refunds) || [];
      $("bmPendList").innerHTML = p.length ? p.map(pendingCard).join("") : '<div style="opacity:.6;padding:16px;text-align:center;">✅ No paid mailings are waiting for review.</div>';
      $("bmRefList").innerHTML = r.length ? r.map(refundCard).join("") : '<div style="opacity:.6;padding:16px;text-align:center;">No refunds waiting.</div>';
      var b = $("bmPendBadge"); var n = p.length + r.length;
      b.style.display = n ? "inline-block" : "none"; b.textContent = String(n);
    }).catch(function () {
      $("bmPendList").innerHTML = '<div style="color:#ef4444;padding:12px;">Could not load. Try Refresh.</div>';
    });
  }

  function run(button, body, okText) {
    button.disabled = true;
    return api("POST", null, body).then(function (j) {
      msg((j && j.message) || (j && j.error) || "Done", !!(j && j.ok));
      return load();
    }).catch(function () { msg("Network error", false); button.disabled = false; });
  }

  panel.addEventListener("click", function (e) {
    var t = e.target.closest("[data-act]");
    if (!t) return;
    var act = t.getAttribute("data-act"), id = t.getAttribute("data-id");
    if (act === "ok") {
      if (!window.confirm("Approve and start the broadcast now?")) return;
      run(t, { action: "mailing_approve", mailingId: id });
    } else if (act === "no") {
      var box = panel.querySelector('[data-reason-box="' + id + '"]');
      if (box) box.style.display = box.style.display === "none" ? "block" : "none";
    } else if (act === "no-confirm") {
      var rb = panel.querySelector('[data-reason-box="' + id + '"] input');
      run(t, { action: "mailing_decline", mailingId: id, reason: rb ? rb.value : "" });
    } else if (act === "refunded") {
      var tx = panel.querySelector('[data-refund-tx="' + id + '"]');
      if (!window.confirm("Confirm that you already sent the refund?")) return;
      run(t, { action: "mailing_refunded", mailingId: id, refundTx: tx ? tx.value : "" });
    } else if (act === "copy") {
      var v = t.getAttribute("data-v");
      try { navigator.clipboard.writeText(v); t.textContent = "✓ Copied"; } catch (x) { window.prompt("Copy address", v); }
    }
  });
  $("bmPendRefresh").addEventListener("click", load);

  // badge on page load (cheap) + every 60s
  function badge() { api("GET", { action: "mailing_pending" }).then(function (j) { var n = ((j && j.pending) || []).length + ((j && j.refunds) || []).length; var b = $("bmPendBadge"); if (b) { b.style.display = n ? "inline-block" : "none"; b.textContent = String(n); } }).catch(function () {}); }
  setTimeout(badge, 2500);
  setInterval(function () { if (!document.hidden) badge(); }, 60000);
})();
