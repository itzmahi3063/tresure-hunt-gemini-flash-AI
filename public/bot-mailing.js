/*!
 * Bot Mailing (client layer)
 * ---------------------------------------------------------------
 * Adds a new CATEGORY "Bot Mailing" to the Post Task window (next to "Bot Verified" and "Normal Task").
 * Choosing it swaps the task form for a form where a user can write an advertising message (title, text, optional button), choose how many ACTIVE bot users
 * (100 - 5,000, steps of 100) should receive it, see a live preview and pay in TON.
 * The message is delivered ONLY after the server has verified the payment on-chain and the admin approved it.
 * It is NOT a task: nothing is added to the task list and nobody has to "complete" it.
 * This file changes no existing function of the app; it only adds its own elements and styles.
 * All data comes from /api/tasks (actions mailing_*).
 */
(function () {
  "use strict";
  if (window.__bmLoaded) return;
  window.__bmLoaded = true;

  var tg = window.Telegram && window.Telegram.WebApp;
  var initData = (tg && tg.initData) || "";
  if (!initData) return; // outside Telegram there is nothing to show

  /* ------------------------------------------------------------------ texts */
  var TEXT = {
    en: {
      btn: "📨 Bot Mailing", catSub: "Message to bot users", title: "Bot Mailing",
      introHead: "Your message, straight to their inbox",
      intro: "Send your message to 1,000 or even 5,000 active users of our bot. It lands directly in each user's Telegram chat, where it gets noticed.",
      price: "Price", per1000: "1.5 TON per 1,000 messages",
      create: "Create", history: "My Mailings",
      adMsg: "Your advertising message", fTitle: "Title", fTitlePh: "Name of your project",
      fText: "Post text", fTextPh: "Tell about your offer and add a link",
      addBtn: "Add button", optional: "(optional)", btnText: "Button text, e.g. «Open»", btnUrl: "https://t.me/your_bot",
      recipients: "Number of recipients", of: "of", available: "available", total: "Total",
      preview: "Preview", previewTitle: "Name of your project", previewText: "Tell about your offer and add a link", previewBtn: "Button",
      pay: "Pay for the mailing", creating: "Please wait...",
      notEnough: "Not enough active users right now. Please try again later.",
      errTitle: "Please enter a title.", errText: "Please enter the post text.",
      errBtn: "Button needs both a text and a https:// link (or leave both empty).",
      depTitle: "💎 Complete TON Payment", expires: "⏰ Order Expires In:",
      depNote: "Your message is sent only after the payment is confirmed on-chain.",
      payWallet: "💎 Pay with Wallet (Auto Prefill)", chooseWallet: "⚡ Select TON Wallet to Pay:",
      addr: "Deposit Address", memo: "Required Memo / Comment", mustMemo: "MUST INCLUDE", amount: "Exact Amount", copy: "Copy", copied: "✓ Copied",
      memoWarn: "You MUST include the Memo comment so the payment is verified automatically!",
      waiting: "Waiting for on-chain transfer...", checkStatus: "Check Status", checking: "Checking...",
      paidOk: "✅ Payment confirmed! Your mailing is in progress — the admin will approve it within 24 hours.", expired: "⌛ Payment window ended. If you already paid, it will still be detected.",
      lateInfo: "Payment not detected yet.",
      noHist: "No mailings yet.", loadingHist: "Loading...",
      stWaiting: "Waiting for payment", stSending: "Sending", stDone: "Completed", stReview: "In progress", stDeclined: "Declined",
      reviewNote: "The admin will approve your mailing as soon as possible, within 24 hours.",
      refundPending: "Your payment will be refunded to the wallet you paid from.", refundDone: "Refund sent to your wallet.", reason: "Reason",
      delivered: "Delivered", payNow: "Pay now", cancel: "Cancel", users: "users",
      netErr: "Network problem, please try again.", unavailable: "Bot Mailing is temporarily unavailable."
    },
    bn: {
      btn: "📨 বট মেইলিং", catSub: "বটের ইউজারদের মেসেজ", title: "বট মেইলিং",
      introHead: "আপনার মেসেজ, সরাসরি ইউজারের ইনবক্সে",
      intro: "আমাদের বটের ১,০০০ বা ৫,০০০ অ্যাক্টিভ ইউজারের কাছে আপনার মেসেজ পাঠান। মেসেজটি সরাসরি প্রতিটি ইউজারের টেলিগ্রাম ইনবক্সে পৌঁছে যাবে, তাই সহজেই চোখে পড়বে।",
      price: "মূল্য", per1000: "প্রতি ১,০০০ মেসেজে ১.৫ TON",
      create: "তৈরি করুন", history: "আমার মেইলিং",
      adMsg: "আপনার বিজ্ঞাপন মেসেজ", fTitle: "টাইটেল", fTitlePh: "আপনার প্রজেক্টের নাম",
      fText: "পোস্ট টেক্সট", fTextPh: "আপনার অফার সম্পর্কে লিখুন এবং লিংক দিন",
      addBtn: "বাটন যোগ করুন", optional: "(ঐচ্ছিক)", btnText: "বাটনের লেখা, যেমন «Open»", btnUrl: "https://t.me/your_bot",
      recipients: "প্রাপকের সংখ্যা", of: "মোট", available: "উপলব্ধ", total: "মোট খরচ",
      preview: "প্রিভিউ", previewTitle: "আপনার প্রজেক্টের নাম", previewText: "আপনার অফার সম্পর্কে লিখুন এবং লিংক দিন", previewBtn: "বাটন",
      pay: "মেইলিংয়ের জন্য পেমেন্ট করুন", creating: "অপেক্ষা করুন...",
      notEnough: "এই মুহূর্তে পর্যাপ্ত অ্যাক্টিভ ইউজার নেই। পরে আবার চেষ্টা করুন।",
      errTitle: "টাইটেল লিখুন।", errText: "পোস্ট টেক্সট লিখুন।",
      errBtn: "বাটনের জন্য লেখা এবং https:// লিংক দুটোই দিন (অথবা দুটোই খালি রাখুন)।",
      depTitle: "💎 TON পেমেন্ট সম্পন্ন করুন", expires: "⏰ অর্ডার শেষ হবে:",
      depNote: "অনচেইনে পেমেন্ট নিশ্চিত হওয়ার পরেই আপনার মেসেজ পাঠানো হবে।",
      payWallet: "💎 ওয়ালেট দিয়ে পে করুন (অটো ফিল)", chooseWallet: "⚡ পেমেন্টের জন্য TON ওয়ালেট বেছে নিন:",
      addr: "ডিপোজিট অ্যাড্রেস", memo: "আবশ্যক মেমো / কমেন্ট", mustMemo: "অবশ্যই দিন", amount: "সঠিক পরিমাণ", copy: "কপি", copied: "✓ কপি হয়েছে",
      memoWarn: "মেমো কমেন্ট অবশ্যই দিন, নাহলে পেমেন্ট অটো ভেরিফাই হবে না!",
      waiting: "অনচেইন ট্রান্সফারের অপেক্ষায়...", checkStatus: "স্ট্যাটাস দেখুন", checking: "চেক হচ্ছে...",
      paidOk: "✅ পেমেন্ট নিশ্চিত! আপনার মেইলিং ইন প্রোগ্রেসে আছে — অ্যাডমিন ২৪ ঘন্টার মধ্যে অ্যাপ্রুভ করবেন।", expired: "⌛ পেমেন্টের সময় শেষ। আপনি আগে পে করে থাকলে সেটি তবুও ধরা পড়বে।",
      lateInfo: "পেমেন্ট এখনো পাওয়া যায়নি।",
      noHist: "এখনো কোনো মেইলিং নেই।", loadingHist: "লোড হচ্ছে...",
      stWaiting: "পেমেন্টের অপেক্ষায়", stSending: "পাঠানো হচ্ছে", stDone: "সম্পন্ন", stReview: "ইন প্রোগ্রেস", stDeclined: "বাতিল",
      reviewNote: "অ্যাডমিন যত দ্রুত সম্ভব, ২৪ ঘন্টার মধ্যে আপনার মেইলিং অ্যাপ্রুভ করবেন।",
      refundPending: "আপনার পেমেন্ট যে ওয়ালেট থেকে দিয়েছেন সেখানেই রিফান্ড করা হবে।", refundDone: "রিফান্ড আপনার ওয়ালেটে পাঠানো হয়েছে।", reason: "কারণ",
      delivered: "পৌঁছেছে", payNow: "এখনই পে করুন", cancel: "বাতিল", users: "ইউজার",
      netErr: "নেটওয়ার্ক সমস্যা, আবার চেষ্টা করুন।", unavailable: "বট মেইলিং সাময়িকভাবে বন্ধ আছে।"
    }
  };
  function lang() {
    try {
      var activePill = document.querySelector("#languageModal .lang-option-pill.active[data-lang]");
      if (activePill) {
        var pc = String(activePill.getAttribute("data-lang") || "").slice(0, 2).toLowerCase();
        if (TEXT[pc]) return pc;
      }
      var uid = (tg && tg.initDataUnsafe && tg.initDataUnsafe.user && tg.initDataUnsafe.user.id) || "me";
      var saved = localStorage.getItem("hoocooh_lang_" + uid);
      if (saved) {
        var sc = String(saved).slice(0, 2).toLowerCase();
        if (TEXT[sc]) return sc;
      }
    } catch (e) {}
    return "en";
  }
  function t(k) {
    var L = TEXT[lang()] || TEXT.en;
    return L[k] != null ? L[k] : (TEXT.en[k] != null ? TEXT.en[k] : k);
  }

  /* ---------------------------------------------------------------- helpers */
  function $(id) { return document.getElementById(id); }
  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }
  function fmtTon(n) { return String(Number(Number(n).toFixed(2))); }
  function fmtInt(n) { try { return Number(n).toLocaleString("en-US"); } catch (e) { return String(n); } }
  function cpLen(s) { return Array.from(String(s || "")).length; }
  function haptic(kind) { try { tg && tg.HapticFeedback && tg.HapticFeedback.notificationOccurred(kind || "success"); } catch (e) {} }
  function toast(msg) {
    var old = $("bmToast"); if (old) old.remove();
    var d = el("div", "bm-toast", msg); d.id = "bmToast";
    document.body.appendChild(d);
    setTimeout(function () { d.classList.add("show"); }, 10);
    setTimeout(function () { d.classList.remove("show"); setTimeout(function () { d.remove(); }, 300); }, 2600);
  }
  function openWalletUrl(url) {
    if (!url) return;
    try {
      if (tg && tg.openTelegramLink && url.indexOf("t.me/") !== -1) { tg.openTelegramLink(url); return; }
      if (tg && tg.openLink && /^https?:\/\//.test(url)) { tg.openLink(url); return; }
    } catch (e) {}
    try { window.open(url, "_blank"); } catch (e2) { window.location.href = url; }
  }
  function copyText(text, btn) {
    function done() { if (!btn) return; var o = btn.getAttribute("data-o") || btn.textContent; btn.setAttribute("data-o", o); btn.textContent = t("copied"); setTimeout(function () { btn.textContent = o; }, 1600); }
    if (navigator.clipboard && navigator.clipboard.writeText) { navigator.clipboard.writeText(text).then(done).catch(function () { fb(); }); } else { fb(); }
    function fb() {
      var ta = document.createElement("textarea"); ta.value = text; ta.style.position = "fixed"; ta.style.left = "-9999px";
      document.body.appendChild(ta); ta.focus(); ta.select();
      try { document.execCommand("copy"); done(); } catch (e) { toast(text); }
      document.body.removeChild(ta);
    }
  }
  function api(method, action, body) {
    var headers = { "X-Telegram-Init-Data": initData };
    var opts = { method: method, headers: headers };
    var url = "/api/tasks";
    if (method === "GET") url += "?action=" + encodeURIComponent(action);
    else { headers["Content-Type"] = "application/json"; opts.body = JSON.stringify(Object.assign({ action: action }, body || {})); }
    function parse(r) { return r.json().catch(function () { return {}; }).then(function (j) { j.__status = r.status; return j; }); }
    return fetch(url, opts).then(function (r) {
      if (r.status === 404) return fetch(url.replace("/api/tasks", "/api/tasks.js"), opts).then(parse);
      return parse(r);
    });
  }

  /* ----------------------------------------------------------------- styles */
  function injectStyle() {
    if ($("bmStyle")) return;
    var css = [
      "#typeMailingBtn{grid-column:1/-1}",
      "#bmPayOverlay .modal-sheet{max-height:92vh}",
      ".bm-tabs{display:flex;gap:8px;margin-bottom:14px;background:var(--sub-box-bg);padding:4px;border-radius:12px;border:1px solid var(--border)}",
      ".bm-tab{flex:1;padding:9px 12px;border:none;background:transparent;color:var(--text-dim);font-size:12px;font-weight:800;border-radius:9px;cursor:pointer}",
      ".bm-tab.active{background:var(--card-bg);color:var(--text);box-shadow:0 2px 8px rgba(0,0,0,.08)}",
      ".bm-pill{display:inline-flex;align-items:center;gap:6px;padding:6px 12px;border-radius:100px;background:rgba(32,184,163,.15);color:var(--accent);font-size:12px;font-weight:800;margin-bottom:10px}",
      ".bm-intro{background:var(--sub-box-bg);border:1px solid var(--border);border-radius:16px;padding:14px;margin-bottom:14px}",
      ".bm-intro h3{margin:0 0 6px;font-size:15px;font-weight:800;color:var(--text)}",
      ".bm-intro p{margin:0 0 10px;font-size:12.5px;line-height:1.5;color:var(--text-dim)}",
      ".bm-points{display:flex;flex-wrap:wrap;gap:6px;margin-bottom:10px}",
      ".bm-point{font-size:10.5px;font-weight:800;padding:4px 9px;border-radius:100px;background:var(--card-bg);border:1px solid var(--border);color:var(--text)}",
      ".bm-price-row{display:flex;align-items:center;justify-content:space-between;padding:10px 12px;border-radius:12px;background:var(--card-bg);border:1px solid var(--border);font-size:12px;color:var(--text-dim)}",
      ".bm-price-row b{color:var(--text);font-size:12.5px}",
      ".bm-card{background:var(--sub-box-bg);border:1px solid var(--border);border-radius:16px;padding:14px;margin-bottom:14px}",
      ".bm-card h4{margin:0 0 10px;font-size:14px;font-weight:800;color:var(--text)}",
      ".bm-lblrow{display:flex;justify-content:space-between;align-items:center;margin:8px 0 5px;font-size:11.5px;font-weight:800;color:var(--text-dim)}",
      ".bm-input,.bm-textarea{width:100%;box-sizing:border-box;background:var(--card-bg);border:1.5px solid var(--border);color:var(--text);border-radius:12px;padding:11px 12px;font-size:13px;font-family:inherit;outline:none}",
      ".bm-input:focus,.bm-textarea:focus{border-color:var(--accent)}",
      ".bm-textarea{min-height:110px;resize:vertical}",
      ".bm-btn-toggle{display:flex;align-items:center;justify-content:center;gap:6px;width:100%;margin-top:10px;padding:10px;border-radius:12px;border:1.5px dashed var(--border);background:transparent;color:var(--text);font-size:12.5px;font-weight:800;cursor:pointer}",
      ".bm-btn-toggle span{color:var(--text-dim);font-weight:700}",
      ".bm-btn-fields{display:none;margin-top:8px;gap:8px;flex-direction:column}",
      ".bm-btn-fields.open{display:flex}",
      ".bm-recip{background:var(--card-bg);border:1px solid var(--border);border-radius:16px;padding:14px}",
      ".bm-recip-top{display:flex;align-items:baseline;justify-content:space-between;gap:8px}",
      ".bm-big{font-size:30px;font-weight:900;color:var(--text);line-height:1}",
      ".bm-avail{font-size:12px;color:var(--text-dim)} .bm-avail b{color:var(--text)}",
      ".bm-slider-row{display:flex;align-items:center;gap:10px;margin:14px 0 12px}",
      ".bm-step{width:34px;height:34px;border-radius:50%;border:1px solid var(--border);background:var(--sub-box-bg);color:var(--text);font-size:18px;font-weight:800;cursor:pointer;flex-shrink:0}",
      ".bm-range{flex:1;-webkit-appearance:none;appearance:none;height:8px;border-radius:8px;background:var(--border);outline:none}",
      ".bm-range::-webkit-slider-thumb{-webkit-appearance:none;appearance:none;width:26px;height:26px;border-radius:50%;background:#fff;border:3px solid var(--accent);box-shadow:0 2px 8px rgba(0,0,0,.3)}",
      ".bm-range::-moz-range-thumb{width:22px;height:22px;border-radius:50%;background:#fff;border:3px solid var(--accent)}",
      ".bm-total{display:flex;justify-content:space-between;align-items:center;font-size:14px;font-weight:800;color:var(--text)}",
      ".bm-total .v{color:#18c98b;font-size:18px}",
      ".bm-prev{background:rgba(32,184,163,.08);border:1px solid rgba(32,184,163,.28);border-radius:16px;padding:12px}",
      ".bm-prev-title{font-size:14px;font-weight:800;color:var(--text);word-break:break-word;margin-bottom:6px}",
      ".bm-prev-text{font-size:13px;color:var(--text-dim);white-space:pre-wrap;word-break:break-word;margin-bottom:6px}",
      ".bm-prev-tag{font-size:12.5px;color:var(--accent);margin-bottom:8px}",
      ".bm-prev-btn{display:block;text-align:center;padding:10px;border-radius:10px;background:var(--sub-box-bg);border:1px solid var(--border);color:var(--text);font-size:13px;font-weight:800;word-break:break-word}",
      ".bm-pay-btn{width:100%;margin-top:14px;padding:15px;border:none;border-radius:100px;background:linear-gradient(135deg,#4ee0cb 0%,#1db8a2 100%);color:#fff;font-size:15px;font-weight:900;cursor:pointer;box-shadow:0 6px 16px var(--accent-glow)}",
      ".bm-pay-btn:disabled{opacity:.55;cursor:default}",
      ".bm-err{display:none;margin-top:10px;padding:10px 12px;border-radius:12px;background:rgba(239,68,68,.12);color:#ef4444;font-size:12px;font-weight:700}",
      ".bm-err.show{display:block}",
      ".bm-hist{display:flex;flex-direction:column;gap:10px}",
      ".bm-hcard{background:var(--sub-box-bg);border:1.5px solid var(--border);border-radius:14px;padding:12px 14px;display:flex;flex-direction:column;gap:8px}",
      ".bm-hrow{display:flex;justify-content:space-between;align-items:flex-start;gap:8px}",
      ".bm-htitle{font-size:13px;font-weight:800;color:var(--text);word-break:break-word}",
      ".bm-badge{font-size:9.5px;font-weight:800;padding:2px 7px;border-radius:6px;text-transform:uppercase;flex-shrink:0}",
      ".bm-badge.bad{background:rgba(239,68,68,.15);color:#ef4444}.bm-badge.wait{background:rgba(245,158,11,.15);color:#f59e0b}.bm-badge.send{background:rgba(32,184,163,.15);color:var(--accent)}.bm-badge.done{background:rgba(16,185,129,.15);color:#10b981}",
      ".bm-hmeta{font-size:11.5px;color:var(--text-dim);display:flex;justify-content:space-between;gap:8px;align-items:center}",
      ".bm-hbar{height:6px;border-radius:6px;background:var(--border);overflow:hidden}.bm-hbar>div{height:100%;background:linear-gradient(90deg,#4ee0cb,#1db8a2)}",
      ".bm-mini{padding:6px 12px;border-radius:8px;border:none;font-size:11px;font-weight:800;cursor:pointer;background:var(--accent);color:#fff}",
      ".bm-mini.ghost{background:var(--card-bg);color:var(--text-dim);border:1px solid var(--border);margin-left:6px}",
      ".bm-empty{text-align:center;padding:28px 12px;color:var(--text-dim);font-size:12.5px}",
      ".bm-toast{position:fixed;left:50%;bottom:90px;transform:translate(-50%,20px);background:rgba(20,20,24,.95);color:#fff;padding:10px 16px;border-radius:100px;font-size:12.5px;font-weight:700;z-index:100000;opacity:0;transition:all .25s ease;max-width:86vw;text-align:center}",
      ".bm-toast.show{opacity:1;transform:translate(-50%,0)}"
    ].join("\n");
    var st = document.createElement("style"); st.id = "bmStyle"; st.textContent = css; document.head.appendChild(st);
  }

  /* ------------------------------------------------------------------ state */
  var info = null;          // server info
  var count = 1000;
  var hasButton = false;
  var payData = null;       // current deposit data
  var pollTimer = null, cdTimer = null, pollN = 0;
  var busy = false;

  /* -------------------------------------------------------------- main sheet */
  function buildMain() {
    if ($("bmPanel")) return;
    // the panel lives INSIDE the Post Task window (it is a category there, not a separate screen)
    var ov = el("div"); ov.id = "bmPanel"; ov.style.display = "none";
    var sheet = ov;

    var tabs = el("div", "bm-tabs");
    var tc = el("button", "bm-tab active"); tc.type = "button"; tc.id = "bmTabCreate";
    var th = el("button", "bm-tab"); th.type = "button"; th.id = "bmTabHist";
    tabs.appendChild(tc); tabs.appendChild(th); sheet.appendChild(tabs);

    /* ---- create view ---- */
    var cv = el("div"); cv.id = "bmCreateView";
    cv.innerHTML = ""; // built below with DOM calls (no user content here)

    var intro = el("div", "bm-intro");
    var pill = el("div", "bm-pill"); pill.id = "bmPill"; intro.appendChild(pill);
    var h3 = el("h3"); h3.id = "bmIntroHead"; intro.appendChild(h3);
    var p = el("p"); p.id = "bmIntro"; intro.appendChild(p);
    var pr = el("div", "bm-price-row"); pr.id = "bmPriceRow"; intro.appendChild(pr);
    cv.appendChild(intro);

    var form = el("div", "bm-card");
    var fh = el("h4"); fh.id = "bmAdMsg"; form.appendChild(fh);

    var l1 = el("div", "bm-lblrow"); var l1a = el("span"); l1a.id = "bmLblTitle"; var l1b = el("span", null, "0 / 100"); l1b.id = "bmCntTitle"; l1.appendChild(l1a); l1.appendChild(l1b); form.appendChild(l1);
    var inTitle = el("input", "bm-input"); inTitle.id = "bmInTitle"; inTitle.type = "text"; inTitle.maxLength = 100; inTitle.autocomplete = "off"; form.appendChild(inTitle);

    var l2 = el("div", "bm-lblrow"); var l2a = el("span"); l2a.id = "bmLblText"; var l2b = el("span", null, "0 / 3500"); l2b.id = "bmCntText"; l2.appendChild(l2a); l2.appendChild(l2b); form.appendChild(l2);
    var inText = el("textarea", "bm-textarea"); inText.id = "bmInText"; inText.maxLength = 3500; form.appendChild(inText);

    var tog = el("button", "bm-btn-toggle"); tog.type = "button"; tog.id = "bmBtnToggle"; form.appendChild(tog);
    var bf = el("div", "bm-btn-fields"); bf.id = "bmBtnFields";
    var inBt = el("input", "bm-input"); inBt.id = "bmInBtnText"; inBt.type = "text"; inBt.maxLength = 32; inBt.autocomplete = "off";
    var inBu = el("input", "bm-input"); inBu.id = "bmInBtnUrl"; inBu.type = "url"; inBu.maxLength = 512; inBu.autocomplete = "off"; inBu.setAttribute("autocapitalize", "off");
    bf.appendChild(inBt); bf.appendChild(inBu); form.appendChild(bf);
    cv.appendChild(form);

    var rc = el("div", "bm-card");
    var rl = el("div", "bm-lblrow"); rl.style.marginTop = "0"; var rla = el("span"); rla.id = "bmLblRecip"; rl.appendChild(rla); rc.appendChild(rl);
    var recip = el("div", "bm-recip");
    var top = el("div", "bm-recip-top"); var big = el("div", "bm-big", "1,000"); big.id = "bmBig"; var av = el("div", "bm-avail"); av.id = "bmAvail"; top.appendChild(big); top.appendChild(av); recip.appendChild(top);
    var sr = el("div", "bm-slider-row");
    var minus = el("button", "bm-step", "−"); minus.type = "button"; minus.id = "bmMinus";
    var range = el("input", "bm-range"); range.id = "bmRange"; range.type = "range"; range.min = "100"; range.max = "5000"; range.step = "100"; range.value = "1000";
    var plus = el("button", "bm-step", "+"); plus.type = "button"; plus.id = "bmPlus";
    sr.appendChild(minus); sr.appendChild(range); sr.appendChild(plus); recip.appendChild(sr);
    var tot = el("div", "bm-total"); var tl = el("span"); tl.id = "bmLblTotal"; var tv = el("span", "v", "1.5 TON"); tv.id = "bmTotal"; tot.appendChild(tl); tot.appendChild(tv); recip.appendChild(tot);
    rc.appendChild(recip); cv.appendChild(rc);

    var pc = el("div", "bm-card");
    var ph = el("div", "bm-lblrow"); ph.style.marginTop = "0"; var pha = el("span"); pha.id = "bmLblPrev"; ph.appendChild(pha); pc.appendChild(ph);
    var prev = el("div", "bm-prev");
    var pvT = el("div", "bm-prev-title"); pvT.id = "bmPvTitle";
    var pvX = el("div", "bm-prev-text"); pvX.id = "bmPvText";
    var pvG = el("div", "bm-prev-tag", "#ad");
    var pvB = el("div", "bm-prev-btn"); pvB.id = "bmPvBtn"; pvB.style.display = "none";
    prev.appendChild(pvT); prev.appendChild(pvX); prev.appendChild(pvG); prev.appendChild(pvB); pc.appendChild(prev);
    cv.appendChild(pc);

    var err = el("div", "bm-err"); err.id = "bmErr"; cv.appendChild(err);
    var pay = el("button", "bm-pay-btn"); pay.type = "button"; pay.id = "bmPayBtn"; cv.appendChild(pay);
    sheet.appendChild(cv);

    /* ---- history view ---- */
    var hv = el("div"); hv.id = "bmHistView"; hv.style.display = "none";
    var hl = el("div", "bm-hist"); hl.id = "bmHistList"; hv.appendChild(hl); sheet.appendChild(hv);

    var host = $("postTaskCreateView");
    var selector = host && host.querySelector(".post-type-selector");
    if (selector && selector.parentNode) selector.parentNode.insertBefore(ov, selector.nextSibling);
    else (host || document.body).appendChild(ov);

    /* events */
    tc.addEventListener("click", function () { showTab("create"); });
    th.addEventListener("click", function () { showTab("hist"); });
    // Some phone keyboards (IME / Bangla / swipe typing) do not fire a normal "input" event on every change,
    // so the preview listens to every event that can change a field, and a light poller below is the safety net.
    [inTitle, inText, inBt, inBu].forEach(function (f) {
      ["input", "keyup", "keydown", "change", "compositionupdate", "compositionend", "blur", "focus"].forEach(function (ev) {
        f.addEventListener(ev, function () { refresh(); });
      });
      ["paste", "cut", "drop"].forEach(function (ev) {
        f.addEventListener(ev, function () { setTimeout(refresh, 0); setTimeout(refresh, 120); });
      });
    });
    tog.addEventListener("click", function () { hasButton = !hasButton; $("bmBtnFields").classList.toggle("open", hasButton); refresh(); });
    range.addEventListener("input", function () { setCount(parseInt(range.value, 10)); });
    minus.addEventListener("click", function () { setCount(count - 100); });
    plus.addEventListener("click", function () { setCount(count + 100); });
    pay.addEventListener("click", submit);
    applyTexts();
  }

  function applyTexts() {
    if (!$("bmPanel")) return;
    var cat = $("typeMailingBtn");
    if (cat && cat.children.length > 1) { cat.children[0].textContent = t("btn"); cat.children[1].textContent = t("catSub"); }
    $("bmTabCreate").textContent = t("create");
    $("bmTabHist").textContent = "📜 " + t("history");
    $("bmPill").textContent = "📨 " + t("title");
    $("bmIntroHead").textContent = t("introHead");
    $("bmIntro").textContent = t("intro");
    var pr = $("bmPriceRow"); pr.textContent = "";
    pr.appendChild(el("span", null, t("price"))); pr.appendChild(el("b", null, "💎 " + t("per1000")));
    $("bmAdMsg").textContent = t("adMsg");
    $("bmLblTitle").textContent = t("fTitle");
    $("bmLblText").textContent = t("fText");
    $("bmInTitle").placeholder = t("fTitlePh");
    $("bmInText").placeholder = t("fTextPh");
    $("bmInBtnText").placeholder = t("btnText");
    $("bmInBtnUrl").placeholder = t("btnUrl");
    var tg2 = $("bmBtnToggle"); tg2.textContent = "";
    tg2.appendChild(document.createTextNode((hasButton ? "− " : "＋ ") + t("addBtn") + " "));
    tg2.appendChild(el("span", null, t("optional")));
    $("bmLblRecip").textContent = t("recipients");
    $("bmLblTotal").textContent = t("total");
    $("bmLblPrev").textContent = t("preview");
    $("bmPayBtn").textContent = t("pay");
    refresh();
  }

  function setCount(n) {
    var max = info ? info.maxCount : 5000;
    n = Math.round(n / 100) * 100;
    if (n < 100) n = 100;
    if (n > max) n = Math.max(100, max);
    count = n;
    $("bmRange").value = String(n);
    refresh();
  }

  /* live preview: reads the fields directly, so it never depends on one particular event */
  var lastSnap = "";
  function renderPreview() {
    var pt = $("bmPvTitle"), px = $("bmPvText"), pb = $("bmPvBtn");
    if (!pt || !px || !pb) return;
    var title = $("bmInTitle").value, text = $("bmInText").value;
    pt.textContent = title.trim() || t("previewTitle");
    px.textContent = text.trim() || t("previewText");
    if (hasButton) { pb.style.display = "block"; pb.textContent = $("bmInBtnText").value.trim() || t("previewBtn"); }
    else pb.style.display = "none";
  }
  function snapshot() {
    return [$("bmInTitle").value, $("bmInText").value, $("bmInBtnText").value, $("bmInBtnUrl").value, hasButton ? 1 : 0, count].join("\u0001");
  }

  function refresh() {
    if (!$("bmPanel")) return;
    try { renderPreview(); } catch (e) {}            // preview first: it must always update
    try {
      var title = $("bmInTitle").value, text = $("bmInText").value;
      $("bmCntTitle").textContent = cpLen(title) + " / 100";
      $("bmCntText").textContent = cpLen(text) + " / 3500";
      $("bmBig").textContent = fmtInt(count);
      var avail = info ? info.available : 0;
      var av = $("bmAvail"); av.textContent = "";
      av.appendChild(document.createTextNode(t("of") + " ")); av.appendChild(el("b", null, fmtInt(avail))); av.appendChild(document.createTextNode(" " + t("available")));
      $("bmTotal").textContent = fmtTon(count / 1000 * 1.5) + " TON";
      var tog = $("bmBtnToggle"); if (tog && tog.firstChild) tog.firstChild.textContent = (hasButton ? "− " : "＋ ") + t("addBtn") + " ";
      var tooFew = info && info.maxCount < 100;
      $("bmPayBtn").disabled = busy || !!tooFew;
      if (tooFew) showErr(t("notEnough")); else if ($("bmErr").getAttribute("data-k") === "few") showErr("");
    } catch (e2) {}
    try { lastSnap = snapshot(); } catch (e3) {}
  }

  function showErr(msg) {
    var e = $("bmErr"); if (!e) return;
    e.textContent = msg || ""; e.classList.toggle("show", !!msg);
    e.setAttribute("data-k", msg === t("notEnough") ? "few" : "");
  }

  function showTab(which) {
    $("bmTabCreate").classList.toggle("active", which === "create");
    $("bmTabHist").classList.toggle("active", which === "hist");
    $("bmCreateView").style.display = which === "create" ? "" : "none";
    $("bmHistView").style.display = which === "hist" ? "" : "none";
    if (which === "hist") loadHistory();
  }

  function loadInfo() {
    return api("GET", "mailing_info").then(function (j) {
      if (j && j.ok) {
        info = j;
        var r = $("bmRange");
        if (r) { r.max = String(Math.max(100, j.maxCount)); }
        setCount(Math.min(count, Math.max(100, j.maxCount)));
      } else if (j && j.__status === 503) {
        showErr(t("unavailable"));
      }
    }).catch(function () {});
  }

  /* choose the "Bot Mailing" category: hide the task form, show the mailing panel */
  function showMailing() {
    buildMain();
    applyTexts();
    var form = $("postTaskForm"); if (form) form.style.display = "none";
    ["typeVerifiedBtn", "typeNormalBtn"].forEach(function (id) { var b = $(id); if (b) b.classList.remove("active"); });
    $("typeMailingBtn").classList.add("active");
    $("bmPanel").style.display = "";
    showTab("create");
    loadInfo();
  }
  /* any other category chosen: back to the normal task form */
  function hideMailing() {
    var p = $("bmPanel"); if (p) p.style.display = "none";
    var form = $("postTaskForm"); if (form) form.style.display = "";
    var b = $("typeMailingBtn"); if (b) b.classList.remove("active");
  }

  /* ------------------------------------------------------------------ submit */
  function submit() {
    if (busy) return;
    var title = $("bmInTitle").value.trim(), text = $("bmInText").value.trim();
    var bt = hasButton ? $("bmInBtnText").value.trim() : "", bu = hasButton ? $("bmInBtnUrl").value.trim() : "";
    showErr("");
    if (!title) return showErr(t("errTitle"));
    if (!text) return showErr(t("errText"));
    if (hasButton && (!bt || !/^https:\/\//i.test(bu))) return showErr(t("errBtn"));
    busy = true; $("bmPayBtn").disabled = true; $("bmPayBtn").textContent = t("creating");
    api("POST", "mailing_create", { title: title, text: text, buttonText: bt, buttonUrl: bu, count: count }).then(function (j) {
      busy = false; $("bmPayBtn").textContent = t("pay"); refresh();
      if (j && j.ok && j.deposit) { openPay(j.deposit); return; }
      showErr((j && j.error) || t("netErr"));
    }).catch(function () { busy = false; $("bmPayBtn").textContent = t("pay"); refresh(); showErr(t("netErr")); });
  }

  /* ----------------------------------------------------------------- payment */
  function buildPay() {
    if ($("bmPayOverlay")) return;
    var ov = el("div", "modal-overlay"); ov.id = "bmPayOverlay";
    var sheet = el("div", "modal-sheet"); ov.appendChild(sheet);
    var head = el("div", "modal-header");
    var ttl = el("div", "modal-title"); ttl.id = "bmPayTitle"; head.appendChild(ttl);
    var close = el("button", "modal-close-btn", "✕"); close.type = "button"; close.id = "bmPayClose"; head.appendChild(close);
    sheet.appendChild(head);

    var timer = el("div", "deposit-timer-pill"); var ts = el("span"); ts.id = "bmPayExp"; var tv = el("strong", null, "30:00"); tv.id = "bmPayCd"; timer.appendChild(ts); timer.appendChild(tv); sheet.appendChild(timer);
    var note = el("div"); note.id = "bmPayNote"; note.style.cssText = "font-size:10.5px;color:var(--text-dim);text-align:center;margin:-4px 0 12px;line-height:1.4"; sheet.appendChild(note);

    var sum = el("div", "deposit-summary-card");
    var sl = el("div"); var sa = el("div", "deposit-summary-amount"); sa.id = "bmPayAmt"; var sp = el("div", "deposit-summary-package"); sp.id = "bmPayPkg"; sl.appendChild(sa); sl.appendChild(sp); sum.appendChild(sl);
    var ic = el("div", null, "📨"); ic.style.fontSize = "26px"; sum.appendChild(ic); sheet.appendChild(sum);

    var pw = el("button", "deposit-wallet-btn"); pw.type = "button"; pw.id = "bmPayWallet"; sheet.appendChild(pw);
    var wt = el("div", "wallet-selector-title"); var wts = el("span"); wts.id = "bmPayChoose"; wt.appendChild(wts); sheet.appendChild(wt);
    var grid = el("div", "wallet-selector-grid");
    var wallets = [["bmWTg", "👛", "Telegram Wallet", "@wallet in Telegram"], ["bmWTk", "💎", "Tonkeeper", "Mobile / Extension"], ["bmWMy", "⚡", "MyTonWallet", "Web / Mobile"], ["bmWGen", "🛡️", "Trust / Default", "System TON App"]];
    wallets.forEach(function (w) {
      var a = el("a", "wallet-option-card"); a.id = w[0]; a.href = "#";
      a.appendChild(el("div", "wallet-option-icon", w[1]));
      var inf = el("div", "wallet-option-info"); inf.appendChild(el("div", "wallet-option-name", w[2])); inf.appendChild(el("div", "wallet-option-tag", w[3])); a.appendChild(inf);
      grid.appendChild(a);
    });
    sheet.appendChild(grid);

    var man = el("div", "deposit-manual-box");
    function row(labelId, valId, btnId, valStyle) {
      var r = el("div", "deposit-info-row");
      var lb = el("div", "deposit-info-label"); var la = el("span"); la.id = labelId; lb.appendChild(la); r.appendChild(lb);
      var cv = el("div", "deposit-copy-val"); var v = el("span", null, "-"); v.id = valId; v.style.cssText = valStyle || "";
      var b = el("button", "copy-btn-mini"); b.type = "button"; b.id = btnId; cv.appendChild(v); cv.appendChild(b); r.appendChild(cv);
      man.appendChild(r);
    }
    row("bmLAddr", "bmVAddr", "bmCAddr", "overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:210px");
    row("bmLMemo", "bmVMemo", "bmCMemo", "color:var(--accent);font-weight:800");
    row("bmLAmt", "bmVAmt", "bmCAmt", "font-weight:800");
    var warn = el("div", "deposit-memo-alert"); warn.appendChild(el("span", null, "⚠️")); var wm = el("span"); wm.id = "bmMemoWarn"; warn.appendChild(wm); man.appendChild(warn);
    sheet.appendChild(man);

    var tr = el("div", "deposit-status-tracker"); var tl = el("div", "deposit-status-left");
    var dot = el("div", "deposit-pulse-dot"); dot.id = "bmDot"; var st = el("span"); st.id = "bmStatus"; tl.appendChild(dot); tl.appendChild(st); tr.appendChild(tl);
    var cb = el("button", "btn-check-deposit"); cb.type = "button"; cb.id = "bmCheck"; tr.appendChild(cb); sheet.appendChild(tr);

    document.body.appendChild(ov);
    close.addEventListener("click", closePay);
    ov.addEventListener("click", function (e) { if (e.target === ov) closePay(); });
    $("bmCheck").addEventListener("click", function () { checkPay(false); });
    $("bmCAddr").addEventListener("click", function () { if (payData) copyText(payData.depositAddress, $("bmCAddr")); });
    $("bmCMemo").addEventListener("click", function () { if (payData) copyText(payData.memo, $("bmCMemo")); });
    $("bmCAmt").addEventListener("click", function () { if (payData) copyText(String(payData.tonCost), $("bmCAmt")); });
  }

  function openPay(dep) {
    buildPay();
    payData = dep;
    $("bmPayTitle").textContent = t("depTitle");
    $("bmPayExp").textContent = t("expires");
    $("bmPayNote").textContent = t("depNote");
    $("bmPayAmt").textContent = "💎 " + fmtTon(dep.tonCost) + " TON";
    $("bmPayPkg").textContent = fmtInt(dep.count) + " " + t("users");
    $("bmPayWallet").textContent = t("payWallet");
    $("bmPayChoose").textContent = t("chooseWallet");
    $("bmLAddr").textContent = t("addr"); $("bmLMemo").textContent = t("memo"); $("bmLAmt").textContent = t("amount");
    $("bmVAddr").textContent = dep.depositAddress || "-"; $("bmVMemo").textContent = dep.memo || "-"; $("bmVAmt").textContent = fmtTon(dep.tonCost) + " TON";
    ["bmCAddr", "bmCMemo", "bmCAmt"].forEach(function (id) { $(id).textContent = t("copy"); $(id).removeAttribute("data-o"); });
    $("bmMemoWarn").textContent = t("memoWarn");
    $("bmStatus").textContent = t("waiting"); $("bmDot").className = "deposit-pulse-dot";
    $("bmCheck").textContent = t("checkStatus"); $("bmCheck").disabled = false;

    var nano = Math.round((Number(dep.tonCost) || 0) * 1e9), memo = encodeURIComponent(dep.memo || ""), addr = dep.depositAddress || "";
    var urlTg = "https://t.me/wallet?startapp=transfer_" + addr + "_amount_" + nano + "_text_" + memo;
    var urlTk = "https://app.tonkeeper.com/transfer/" + addr + "?amount=" + nano + "&text=" + memo;
    var urlMy = "https://mytonwallet.io/transfer/" + addr + "?amount=" + nano + "&text=" + memo;
    var urlGen = "ton://transfer/" + addr + "?amount=" + nano + "&text=" + memo;
    function bind(id, url) { $(id).onclick = function (e) { e.preventDefault(); openWalletUrl(url); }; }
    bind("bmWTg", urlTg); bind("bmWTk", urlTk); bind("bmWMy", urlMy); bind("bmWGen", urlGen);
    $("bmPayWallet").onclick = function (e) { e.preventDefault(); openWalletUrl(urlTg); };

    $("bmPayOverlay").classList.add("open");
    startCountdown(dep.expiresAt || (Date.now() + 30 * 60 * 1000));
    stopPolling(true);
    pollN = 0;
    pollTimer = setInterval(function () {
      if (document.hidden) return;
      pollN++; if (pollN > 40) { stopPolling(false); return; }
      checkPay(true);
    }, 8000);
  }

  function startCountdown(expiry) {
    if (cdTimer) clearInterval(cdTimer);
    function tick() {
      var diff = expiry - Date.now(), cd = $("bmPayCd");
      if (!cd) return;
      if (diff <= 0) { cd.textContent = "00:00"; return; }
      var s = Math.floor(diff / 1000), m = Math.floor(s / 60); s = s % 60;
      cd.textContent = (m < 10 ? "0" : "") + m + ":" + (s < 10 ? "0" : "") + s;
    }
    tick(); cdTimer = setInterval(tick, 1000);
  }
  function stopPolling(keepCd) {
    if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
    if (!keepCd && cdTimer) { clearInterval(cdTimer); cdTimer = null; }
  }
  function closePay() {
    // closing never cancels or loses anything: the server keeps verifying the payment in the background
    stopPolling(false);
    var o = $("bmPayOverlay"); if (o) o.classList.remove("open");
    payData = null;
  }

  function checkPay(auto) {
    if (!payData || !payData.mailingId) return;
    var cb = $("bmCheck");
    if (!auto && cb) { cb.disabled = true; cb.textContent = t("checking"); }
    var id = payData.mailingId;
    api("POST", "mailing_check", { mailingId: id }).then(function (j) {
      if (cb && !auto) { cb.disabled = false; cb.textContent = t("checkStatus"); }
      if (!payData || payData.mailingId !== id) return;
      if (j && j.ok && j.paid) {
        stopPolling(false);
        $("bmStatus").textContent = t("paidOk"); $("bmDot").className = "deposit-pulse-dot success";
        haptic("success"); toast(t("paidOk"));
        setTimeout(function () { closePay(); showTab("hist"); }, 1800);
      } else if (j && j.ok && j.status === "expired") {
        $("bmStatus").textContent = t("expired");
      } else if (!auto && j && j.ok) {
        $("bmStatus").textContent = (j.message || t("lateInfo"));
      }
    }).catch(function () {
      if (cb && !auto) { cb.disabled = false; cb.textContent = t("checkStatus"); }
    });
  }

  /* ----------------------------------------------------------------- history */
  function loadHistory() {
    var list = $("bmHistList"); if (!list) return;
    list.textContent = ""; list.appendChild(el("div", "bm-empty", t("loadingHist")));
    api("GET", "mailing_history").then(function (j) {
      list.textContent = "";
      var items = (j && j.ok && j.items) || [];
      if (!items.length) { list.appendChild(el("div", "bm-empty", t("noHist"))); return; }
      items.forEach(function (m) {
        var c = el("div", "bm-hcard");
        var r1 = el("div", "bm-hrow");
        r1.appendChild(el("div", "bm-htitle", m.title || ""));
        var st = m.status === "sending" ? ["send", t("stSending")]
          : (m.status === "pending_review" ? ["wait", t("stReview")]
          : (m.status === "pending_payment" ? ["wait", t("stWaiting")]
          : (m.status === "declined" ? ["bad", t("stDeclined")] : ["done", t("stDone")])));
        r1.appendChild(el("span", "bm-badge " + st[0], st[1])); c.appendChild(r1);
        if (m.status === "sending" || m.status === "completed") {
          var pct = m.count ? Math.min(100, Math.round((m.sentCount || 0) / m.count * 100)) : 0;
          var bar = el("div", "bm-hbar"); var fill = el("div"); fill.style.width = pct + "%"; bar.appendChild(fill); c.appendChild(bar);
        }
        var meta = el("div", "bm-hmeta");
        meta.appendChild(el("span", null, (m.status === "pending_payment" || m.status === "pending_review" || m.status === "declined")
          ? fmtInt(m.count) + " " + t("users") + " · 💎 " + fmtTon(m.tonCost) + " TON"
          : t("delivered") + ": " + fmtInt(m.sentCount || 0) + " / " + fmtInt(m.count) + " · 💎 " + fmtTon(m.tonCost) + " TON"));
        if (m.status === "pending_payment" && m.depositAddress && m.memo) {
          var act = el("span");
          var pb = el("button", "bm-mini", t("payNow")); pb.type = "button";
          pb.addEventListener("click", function () {
            openPay({ mailingId: m.id, title: m.title, count: m.count, tonCost: m.tonCost, depositAddress: m.depositAddress, memo: m.memo, expiresAt: m.expiresAt });
          });
          var cb = el("button", "bm-mini ghost", t("cancel")); cb.type = "button";
          cb.addEventListener("click", function () {
            cb.disabled = true;
            api("POST", "mailing_cancel", { mailingId: m.id }).then(function () { loadHistory(); }).catch(function () { cb.disabled = false; });
          });
          act.appendChild(pb); act.appendChild(cb); meta.appendChild(act);
        }
        c.appendChild(meta);
        if (m.status === "pending_review") c.appendChild(el("div", "bm-hmeta", "⏳ " + t("reviewNote")));
        if (m.status === "declined") {
          if (m.declinedReason) c.appendChild(el("div", "bm-hmeta", t("reason") + ": " + m.declinedReason));
          c.appendChild(el("div", "bm-hmeta", (m.refundStatus === "done" ? "✅ " + t("refundDone") : "💎 " + t("refundPending"))));
        }
        list.appendChild(c);
      });
    }).catch(function () { list.textContent = ""; list.appendChild(el("div", "bm-empty", t("netErr"))); });
  }

  /* ---------------------------------------------------- category button */
  function mountCategory() {
    var sel = document.querySelector("#postTaskCreateView .post-type-selector");
    if (!sel) return false;
    if ($("typeMailingBtn")) return true;
    var b = el("button", "post-type-btn"); b.type = "button"; b.id = "typeMailingBtn";
    var l1 = el("div", null, t("btn")); var l2 = el("div", null, t("catSub"));
    l2.style.cssText = "font-size:9.5px;opacity:.8;margin-top:2px"; b.appendChild(l1); b.appendChild(l2);
    sel.appendChild(b);
    b.addEventListener("click", showMailing);
    // choosing "Bot Verified" / "Normal Task" again brings the normal task form back
    sel.querySelectorAll(".post-type-btn").forEach(function (x) {
      if (x !== b) x.addEventListener("click", hideMailing);
    });
    return true;
  }

  function init() {
    injectStyle();
    if (!mountCategory()) {
      var tries = 0, iv = setInterval(function () { tries++; if (mountCategory() || tries > 40) clearInterval(iv); }, 500);
    }
    // safety net: while the mailing panel is open, re-draw the preview as soon as any field differs from what is shown
    setInterval(function () {
      var p = $("bmPanel");
      if (!p || p.style.display === "none") return;
      try { if (snapshot() !== lastSnap) refresh(); } catch (e) {}
    }, 250);
    // keep the labels in sync when the user changes the app language
    setInterval(function () {
      var c = $("typeMailingBtn");
      if (c && c.children[0] && c.children[0].textContent !== t("btn")) { c.children[0].textContent = t("btn"); if (c.children[1]) c.children[1].textContent = t("catSub"); }
      if ($("bmPanel") && $("bmTabCreate").textContent !== t("create")) applyTexts();
    }, 1500);
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init); else init();
})();
