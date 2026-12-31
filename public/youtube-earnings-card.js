// Pins a "YouTube tasks" card on top of Tasks > All. Stays hidden unless the server says the feature is enabled.
(function () {
  "use strict";
  var enabled = false;
  var tries = 0;

  function getInitData() {
    var tg = window.Telegram && window.Telegram.WebApp;
    var d = (tg && tg.initData) || "";
    if (!d) { try { d = sessionStorage.getItem("tgd") || ""; } catch (e) {} }
    return d;
  }

  function init() {
    var initData = getInitData();
    if (!initData) {
      if (++tries < 20) setTimeout(init, 500); // Telegram data can arrive a moment late
      return;
    }
    fetch("/api/aviso", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-telegram-init-data": initData },
      body: JSON.stringify({ action: "config" })
    }).then(function (r) { return r.json(); }).then(function (d) {
      if (!d || d.enabled !== true) { console.log("[YouTube] disabled on server"); return; }
      enabled = true;
      start();
    }).catch(function (e) { console.log("[YouTube] config failed", e); });
  }

  function start() {
    var st = document.createElement("style");
    st.textContent =
      ".yt-earn-card .yt-icon{background:linear-gradient(135deg,#ff4d4d,#d10000);display:flex;align-items:center;justify-content:center;font-size:22px;color:#fff}" +
      ".yt-open-btn{border-radius:100px;padding:9px 18px;font-size:12px;font-weight:800;cursor:pointer;border:none;color:#fff;" +
      "background:linear-gradient(135deg,#4ee0cb 0%,#1db8a2 100%);box-shadow:0 4px 12px rgba(29,184,162,.35)}";
    document.head.appendChild(st);
    var box = document.getElementById("tasksListContainer");
    if (!box) return;
    new MutationObserver(ensure).observe(box, { childList: true });
    ensure();
  }

  function ensure() {
    var box = document.getElementById("tasksListContainer");
    if (!enabled || !box) return;
    var chip = document.querySelector(".tasks-filter-bar .filter-chip.active");
    var isAll = !chip || chip.getAttribute("data-filter") === "all";
    var first = box.firstElementChild;
    if (!isAll || (first && first.classList.contains("yt-earn-card"))) return;
    var card = document.createElement("div");
    card.className = "task-item-card yt-earn-card";
    card.innerHTML = '<div class="task-icon-squircle yt-icon">▶</div>' +
      '<div class="task-item-content"><div class="task-item-title">YouTube tasks</div>' +
      '<div class="task-item-meta"><span class="task-item-reward">Watch, like and subscribe for coins</span></div></div>' +
      '<button type="button" class="yt-open-btn">OPEN ➔</button>';
    card.querySelector(".yt-open-btn").addEventListener("click", function () {
      window.location.href = "/youtube-earnings.html";
    });
    box.insertBefore(card, box.firstChild);
  }

  document.addEventListener("click", function (e) {
    if (e.target && e.target.closest && e.target.closest(".tasks-filter-bar .filter-chip")) setTimeout(ensure, 0);
  }, true);

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
  else init();
})();
