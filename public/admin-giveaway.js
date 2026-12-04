/*!
 * Admin Giveaway tab (self-contained). Uses the same admin session as admin.html
 * (x-admin-token from sessionStorage + Telegram initData). Nothing else on the page is touched.
 */
(function () {
  "use strict";
  var tgw = window.Telegram && window.Telegram.WebApp;
  var $ = function (id) { return document.getElementById(id); };
  if (!$("tabGiveaway")) return;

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
  function esc(s) { return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) { return ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]; }); }
  function fmt(n) { return (Number(n) || 0).toLocaleString("en-US"); }
  function usd(n) { return ((Number(n) || 0) * 0.00003).toFixed(2); }
  function dt(ms) { return ms ? new Date(ms).toLocaleString() : "-"; }
  function msg(text, ok) { var b = $("gwMsg"); b.style.display = text ? "block" : "none"; b.style.color = ok ? "#10b981" : "#ef4444"; b.textContent = text || ""; }

  var CAT = { referral: "👥 Referral", miner: "⛏️ Top Miner", lottery: "🎰 Lucky Draw", ads: "📺 Watch Ads", deposit: "💎 Deposit" };

  function toggleChannelBox() {
    var cat = $("gwCategory").value;
    var must = cat === "lottery";
    $("gwChanToggleRow").style.display = must ? "none" : "block";
    $("gwAdsBox").style.display = cat === "ads" ? "block" : "none";
    $("gwDepBox").style.display = cat === "deposit" ? "block" : "none";
    var on = must || $("gwChanOn").checked;
    $("gwChanBox").style.display = on ? "block" : "none";
    $("gwCatHint").textContent = ({
      referral: "Top N users who invited the most NEW friends between start and end date win (best → smallest prize).",
      miner: "Top N users who mined the most coins between start and end date win. Counting starts when you create it.",
      lottery: "Only channel/group join is needed. N winners are drawn at random at the end. Channel condition is required.",
      deposit: "Users deposit TON (Post Task payment) during the giveaway and participate automatically. Winners = top depositors, a random draw, or the first N to qualify.",
      ads: "Users must watch the Adsgram / GigaPub ads you set (counted from the moment you create it). Winners = random draw among finishers, or the first N to finish."
    })[cat];
  }

  function params() {
    var chans = [];
    [1, 2, 3].forEach(function (i) {
      var ref = $("gwCh" + i).value.trim(), link = $("gwChLink" + i).value.trim();
      if (ref || link) chans.push({ ref: ref, link: link });
    });
    var cat = $("gwCategory").value;
    return {
      category: cat,
      title: $("gwTitle").value.trim(),
      winnersCount: Number($("gwWinners").value),
      totalReward: Number($("gwTotal").value),
      distribution: $("gwDist").value,
      startAt: $("gwStart").value ? new Date($("gwStart").value).getTime() : NaN,
      endAt: $("gwEnd").value ? new Date($("gwEnd").value).getTime() : NaN,
      adsgramLimit: Number($("gwAdsgram").value) || 0,
      gigapubLimit: Number($("gwGigapub").value) || 0,
      selection: cat === "deposit" ? $("gwDepSelection").value : $("gwSelection").value,
      minDeposit: Number($("gwMinDep").value) || 0,
      channelsRequired: cat === "lottery" ? true : $("gwChanOn").checked,
      channels: chans
    };
  }

  function preview() {
    var p = params();
    api("GET", { action: "giveaway_preview", winnersCount: p.winnersCount, totalReward: p.totalReward, distribution: p.distribution }).then(function (r) {
      var box = $("gwPreview");
      if (!r.ok) { box.innerHTML = '<span style="color:#ef4444">' + esc(r.error || "Error") + "</span>"; return; }
      var shown = r.amounts.slice(0, 12).map(function (a, i) { return "#" + (i + 1) + ": <b>" + fmt(a) + "</b>"; }).join(" &nbsp;•&nbsp; ");
      box.innerHTML = "Auto split (biggest → smallest) of <b>" + fmt(p.totalReward) + "</b> TREASURE coins (~$" + usd(p.totalReward) + ") across <b>" + r.count + "</b> winners:<br>" + shown + (r.count > 12 ? " … #" + r.count + ": <b>" + fmt(r.last) + "</b>" : "");
    });
  }

  function checkChannels() {
    var p = params(); var out = $("gwChanCheck");
    if (!p.channels.length) { out.textContent = "Fill at least one channel/group."; return; }
    out.textContent = "Checking…";
    Promise.all(p.channels.map(function (c) { return api("GET", { action: "giveaway_check_channel", ref: c.ref, link: c.link }); })).then(function (rs) {
      out.innerHTML = rs.map(function (r, i) {
        return r.ok ? '<div style="color:#10b981">✅ ' + esc(r.channel.title) + " (" + esc(r.channel.type) + ") — bot can check members</div>"
                    : '<div style="color:#ef4444">❌ #' + (i + 1) + " " + esc(r.error) + "</div>";
      }).join("");
    });
  }

  function create() {
    msg("");
    var p = params();
    if (!confirm("Create this giveaway?\n\n" + CAT[p.category] + "\nWinners: " + p.winnersCount + "\nTotal reward: " + fmt(p.totalReward) + " coins\nStart: " + new Date(p.startAt).toLocaleString() + "\nEnd: " + new Date(p.endAt).toLocaleString() + "\n\nReward is paid automatically to user balances when it ends.")) return;
    var btn = $("gwCreateBtn"); btn.disabled = true;
    api("POST", null, Object.assign({ action: "giveaway_create" }, p)).then(function (r) {
      btn.disabled = false;
      if (r.ok) { msg("✅ Giveaway created. The round Giveaway button is now live for users.", true); load(); }
      else msg("❌ " + (r.error || r.message || "Failed"), false);
    }).catch(function (e) { btn.disabled = false; msg("❌ " + e.message, false); });
  }

  function load() {
    api("GET", { action: "giveaway_list" }).then(function (r) {
      var box = $("gwList");
      if (!r.ok) { box.textContent = r.error || "Could not load"; return; }
      if (!r.giveaways.length) { box.innerHTML = '<div style="color:var(--text-dim)">No giveaways yet.</div>'; return; }
      var now = r.now;
      box.innerHTML = r.giveaways.map(function (g) {
        var phase = g.status === "scheduled" ? (now < g.startAt ? "⏳ upcoming" : (now < g.endAt ? "🟢 LIVE" : "⌛ ending…")) :
          ({ finalizing: "⚙️ drawing winners", paying: "💸 paying", finished: "✅ finished", cancelled: "🚫 cancelled" })[g.status] || g.status;
        var acts = "";
        if (g.status === "scheduled") acts += '<button class="btn-danger" data-gw="cancel" data-id="' + g.id + '">Cancel</button> <button class="btn-secondary" data-gw="end" data-id="' + g.id + '">End now &amp; pay</button> ';
        if (g.winnersTotal) acts += '<button class="btn-secondary" data-gw="detail" data-id="' + g.id + '">Winners</button>';
        return '<div style="border:1px solid var(--card-border);border-radius:12px;padding:12px;margin-bottom:10px">' +
          "<div><b>" + esc(g.title) + "</b> &nbsp; <span>" + (CAT[g.category] || g.category) + "</span> &nbsp; <b>" + phase + "</b></div>" +
          '<div style="font-size:12.5px;color:var(--text-dim);margin:6px 0">' + dt(g.startAt) + " → " + dt(g.endAt) +
          "<br>Winners: " + g.winnersCount + " • Pool: " + fmt(g.totalReward) + " coins (~$" + usd(g.totalReward) + ") • " + (g.distribution === "equal" ? "equal split" : "big → small") +
          (g.adsRequired ? "<br>Ads needed: " + (g.adsRequired.adsgram ? "Adsgram " + g.adsRequired.adsgram : "") + (g.adsRequired.adsgram && g.adsRequired.gigapub ? " + " : "") + (g.adsRequired.gigapub ? "GigaPub " + g.adsRequired.gigapub : "") + " • " + (g.selection === "first" ? "first N to finish" : "random draw") : "") +
          (g.category === "deposit" ? "<br>Min deposit: " + (g.minDeposit ? g.minDeposit + " TON" : "any") + " • " + ({ top: "top depositors", draw: "random draw", first: "first N to qualify" })[g.selection || "top"] : "") +
          (g.channelsRequired ? "<br>Join condition: " + g.channels.map(esc).join(", ") : "<br>No join condition") +
          "<br>Participants/active: " + fmt(g.participants) + (g.winnersTotal ? " • Paid " + g.winnersPaid + "/" + g.winnersTotal : "") +
          (g.purgeAt ? "<br>Data auto-deletes: " + dt(g.purgeAt) + " (coins stay in balances)" : "") + "</div>" +
          acts + '<div id="gwd_' + g.id + '"></div></div>';
      }).join("");
    });
  }

  function onListClick(e) {
    var b = e.target.closest("button[data-gw]"); if (!b) return;
    var id = b.getAttribute("data-id"), what = b.getAttribute("data-gw");
    if (what === "cancel") {
      if (!confirm("Cancel this giveaway? Nobody gets paid.")) return;
      api("POST", null, { action: "giveaway_cancel", id: id }).then(function (r) { if (!r.ok) alert(r.error || "Failed"); load(); });
    } else if (what === "end") {
      if (!confirm("End now and pay winners immediately?")) return;
      b.disabled = true;
      api("POST", null, { action: "giveaway_end_now", id: id }).then(function (r) { if (!r.ok) alert(r.error || "Failed"); load(); });
    } else if (what === "detail") {
      api("GET", { action: "giveaway_detail", id: id }).then(function (r) {
        var box = $("gwd_" + id);
        if (!r.ok) { box.textContent = r.error || "Error"; return; }
        box.innerHTML = '<div style="margin-top:10px;font-size:12.5px">' + r.winners.map(function (w) {
          return "#" + w.rank + " &nbsp;" + esc(w.name || "") + " " + (w.username ? "@" + esc(w.username) : "") + " <span style='color:var(--text-dim)'>(" + esc(w.userId) + ")</span> — <b>" + fmt(w.reward) + "</b>" +
            (w.score ? " • score " + fmt(w.score) : "") + (w.skipped ? " • skipped (banned/missing)" : (w.credited ? " ✅" : " ⏳"));
        }).join("<br>") + "</div>";
      });
    }
  }

  function updateTotalUsd() {
    var el = $("gwTotalUsd");
    if (el) el.textContent = "~$" + usd($("gwTotal").value);
  }

  function init() {
    var now = new Date(); var later = new Date(Date.now() + 7 * 864e5);
    var loc = function (d) { var z = new Date(d.getTime() - d.getTimezoneOffset() * 60000); return z.toISOString().slice(0, 16); };
    $("gwStart").value = loc(now); $("gwEnd").value = loc(later);
    $("gwTotal").addEventListener("input", updateTotalUsd);
    $("gwTotal").addEventListener("change", updateTotalUsd);
    $("gwTotal").addEventListener("keyup", updateTotalUsd);
    $("gwCategory").addEventListener("change", toggleChannelBox);
    $("gwChanOn").addEventListener("change", toggleChannelBox);
    $("gwPreviewBtn").addEventListener("click", preview);
    $("gwChanCheckBtn").addEventListener("click", checkChannels);
    $("gwCreateBtn").addEventListener("click", create);
    $("gwRefreshBtn").addEventListener("click", load);
    $("gwList").addEventListener("click", onListClick);
    var tab = document.querySelector('[data-tab="tabGiveaway"]');
    if (tab) tab.addEventListener("click", load);
    updateTotalUsd();
    toggleChannelBox();
  }
  init();
})();
