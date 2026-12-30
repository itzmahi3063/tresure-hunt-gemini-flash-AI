// Pins a "YouTube" card on top of Tasks > All. Stays hidden unless the server says the feature is enabled.
(function () {
  "use strict";
  var enabled = false;
  var tg = window.Telegram && window.Telegram.WebApp;

  function init() {
    var initData = (tg && tg.initData) || "";
    if (!initData) return;
    fetch("/api/aviso", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-telegram-init-data": initData },
      body: JSON.stringify({ action: "config" })
    }).then(function (r) { return r.json(); }).then(function (d) {
      if (!d || d.enabled !== true) return;
      enabled = true;
      start();
    }).catch(function () {});
  }

  function start() {
    var st = document.createElement("style");
    st.textContent = ".yt-go-btn{border-radius:100px;padding:8px 16px;font-size:12px;font-weight:800;cursor:pointer;background:#e2f6f4;color:#149c85;border:1px solid #99e6d7}";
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
    card.innerHTML = '<div class="task-icon-squircle">▶️</div>' +
      '<div class="task-item-content"><div class="task-item-title">YouTube</div>' +
      '<div class="task-item-meta"><span class="task-item-reward">Watch · Like · Subscribe</span></div></div>' +
      '<button type="button" class="yt-go-btn">Go</button>';
    card.querySelector(".yt-go-btn").addEventListener("click", function () {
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
