/*!
 * Giveaway (client layer)
 * ---------------------------------------------------------------
 * - Floating round "Giveaway" button on EVERY page (bottom-right, above the nav bar).
 *   It exists only while at least one giveaway is live; when the last one ends it disappears.
 * - Tap -> bottom sheet with each live giveaway: prize pool, winners, countdown, my score,
 *   Top-20 board, and the Participate flow (channel/group join popup with clear rules).
 * - On app open: if the user won a finished giveaway, a celebration popup shows rank + reward.
 * All data comes from /api/giveaway. This file changes no existing function of the app.
 * It makes ONE request on start (plus one when the app returns after a long time / a giveaway
 * starts or ends) - no polling.
 */
(function () {
  "use strict";
  if (window.__gwLoaded) return;
  window.__gwLoaded = true;

  var tg = window.Telegram && window.Telegram.WebApp;
  var initData = (tg && tg.initData) || "";
  if (!initData) return; // outside Telegram there is nothing to show

  /* ------------------------------------------------------------------ texts */
  var TEXT = {
    en: {
      giveaway: "Giveaway", live: "LIVE", upcoming: "Starts soon", endsIn: "Ends in", startsIn: "Starts in",
      pool: "Prize pool", winners: "Winners", coins: "TREASURE coins", prizes: "Prizes",
      cat_referral: "Referral Race", cat_miner: "Top Miner Race", cat_lottery: "Lucky Draw", cat_ads: "Watch Ads",
      cat_deposit: "Deposit", d_deposit_top: "Deposit TON (post a task). The top {n} depositors win!", d_deposit_draw: "Deposit to enter. {n} winners are drawn at random!", d_deposit_first: "Deposit {min} TON. The first {n} to qualify win!", yourDeposits: "Your deposits", depositNow: "💎 Deposit now", depositHint: "Deposit by posting a task (Earn → Post Task). Confirmed on-chain payments count automatically.", depositDone: "Deposit qualified ✔ You are in!", depositMin: "Minimum: {min} TON", depositAny: "Any amount counts",
      d_ads_first: "Watch the required ads. The first {n} to finish win!", d_ads_draw: "Watch the required ads to enter. {n} winners are drawn at random!",
      adsgramAds: "Adsgram ads", gigapubAds: "GigaPub ads", adsDone: "All ads done ✔ You are in!", adsKeep: "Watch ads from Earn / Spin / Missions to fill the bars.",
      d_referral: "Invite the most friends before the giveaway ends. Top {n} win!",
      d_miner: "Mine the most coins before the giveaway ends. Top {n} win!",
      d_lottery: "Join the required channels and stay joined. {n} winners are drawn at random!",
      yourRef: "Your referrals", yourMined: "Your mined coins", yourTicket: "Your ticket", active: "Active",
      rank: "Rank", participate: "JOIN", participating: "JOINED ✔", joinedLbl: "JOINED ✔", later: "Maybe later",
      annTitle: "Giveaway is LIVE!", annSub: "Join now and win TREASURE coins", annOne: "A giveaway is running right now",
      act_referral: "Invite friends to win", act_miner: "Mine the most coins", act_ads: "Watch ads to win", act_deposit: "Deposit TON to win", act_lottery: "Join and get lucky",
      auto: "You are automatically in. Keep going!", top: "Leaderboard", hide: "Hide", empty: "No one yet - be the first!",
      stayWarn: "Stay joined until the end, or you will be removed.",
      joinTitle: "Join to participate", joinRules: "Join ALL the channels / groups below, then tap “Check & JOIN”.",
      rule1: "You must stay joined in every one of them until the giveaway ends.",
      rule2: "If you leave any of them before it ends, you are removed from this giveaway.",
      rule3: "If you participate again after leaving, you start again from zero.",
      join: "Join", check: "Check & JOIN", checking: "Checking…", notJoined: "You have not joined yet:",
      verifyFail: "Could not verify right now. Please try again.", done: "You are in! Good luck 🍀",
      congrats: "Congratulations!", youWon: "You won the giveaway", position: "Your position", of: "of",
      youGot: "YOU GOT", collect: "Awesome!", close: "Close", none: "No active giveaway right now."
    },
    bn: {
      giveaway: "গিভঅ্যাওয়ে", live: "লাইভ", upcoming: "শীঘ্রই শুরু", endsIn: "শেষ হবে", startsIn: "শুরু হবে",
      pool: "মোট পুরস্কার", winners: "বিজয়ী", coins: "TREASURE কয়েন", prizes: "পুরস্কার",
      cat_referral: "রেফার রেস", cat_miner: "টপ মাইনার রেস", cat_lottery: "লাকি ড্র", cat_ads: "অ্যাড দেখুন",
      cat_deposit: "ডিপোজিট", d_deposit_top: "TON ডিপোজিট করুন (টাস্ক পোস্ট)। সবচেয়ে বেশি ডিপোজিটকারী টপ {n} জন জিতবে!", d_deposit_draw: "ডিপোজিট করে অংশ নিন। {n} জন বিজয়ী লটারিতে বাছাই হবে!", d_deposit_first: "{min} TON ডিপোজিট করুন। প্রথম {n} জন জিতবে!", yourDeposits: "আপনার ডিপোজিট", depositNow: "💎 এখনই ডিপোজিট", depositHint: "টাস্ক পোস্ট করে ডিপোজিট করুন (Earn → Post Task)। অন-চেইনে কনফার্ম হলে নিজে থেকেই গণনা হবে।", depositDone: "ডিপোজিট সম্পন্ন ✔ আপনি অংশ নিচ্ছেন!", depositMin: "সর্বনিম্ন: {min} TON", depositAny: "যেকোনো পরিমাণ চলবে",
      d_ads_first: "নির্দিষ্ট অ্যাড দেখুন। প্রথম {n} জন শেষ করলেই জিতবে!", d_ads_draw: "নির্দিষ্ট অ্যাড দেখে অংশ নিন। {n} জন বিজয়ী লটারিতে বাছাই হবে!",
      adsgramAds: "Adsgram অ্যাড", gigapubAds: "GigaPub অ্যাড", adsDone: "সব অ্যাড শেষ ✔ আপনি অংশ নিচ্ছেন!", adsKeep: "Earn / Spin / Mission থেকে অ্যাড দেখে বার ভরুন।",
      d_referral: "গিভঅ্যাওয়ে শেষ হওয়ার আগে সবচেয়ে বেশি বন্ধু আনুন। টপ {n} জন জিতবে!",
      d_miner: "গিভঅ্যাওয়ে শেষ হওয়ার আগে সবচেয়ে বেশি কয়েন মাইন করুন। টপ {n} জন জিতবে!",
      d_lottery: "নির্দিষ্ট চ্যানেল/গ্রুপে জয়েন করে থাকুন। {n} জন বিজয়ী লটারিতে বাছাই হবে!",
      yourRef: "আপনার রেফার", yourMined: "আপনার মাইন করা কয়েন", yourTicket: "আপনার টিকিট", active: "সক্রিয়",
      rank: "অবস্থান", participate: "অংশগ্রহণ করুন", participating: "অংশ নিচ্ছেন ✔", joinedLbl: "অংশ নিচ্ছেন ✔", later: "পরে দেখব",
      annTitle: "গিভঅ্যাওয়ে চলছে!", annSub: "এখনই অংশ নিন এবং TREASURE কয়েন জিতুন", annOne: "এই মুহূর্তে একটি গিভঅ্যাওয়ে চলছে",
      act_referral: "জিততে বন্ধুদের আমন্ত্রণ জানান", act_miner: "সবচেয়ে বেশি কয়েন মাইন করুন", act_ads: "জিততে অ্যাড দেখুন", act_deposit: "জিততে TON ডিপোজিট করুন", act_lottery: "জয়েন করুন এবং ভাগ্য পরীক্ষা করুন",
      auto: "আপনি স্বয়ংক্রিয়ভাবে অংশ নিচ্ছেন। চালিয়ে যান!", top: "লিডারবোর্ড", hide: "লুকান", empty: "এখনো কেউ নেই - প্রথম হোন!",
      stayWarn: "শেষ পর্যন্ত জয়েন থাকুন, নাহলে বাদ পড়বেন।",
      joinTitle: "অংশ নিতে জয়েন করুন", joinRules: "নিচের সব চ্যানেল / গ্রুপে জয়েন করুন, তারপর “চেক ও অংশগ্রহণ” চাপুন।",
      rule1: "গিভঅ্যাওয়ে শেষ না হওয়া পর্যন্ত প্রতিটিতে জয়েন থাকতে হবে।",
      rule2: "শেষ হওয়ার আগে কোনোটি ছেড়ে দিলে আপনি এই গিভঅ্যাওয়ে থেকে বাদ পড়বেন।",
      rule3: "ছাড়ার পর আবার অংশ নিলে আপনি শূন্য থেকে নতুন করে শুরু করবেন।",
      join: "জয়েন", check: "চেক ও অংশগ্রহণ", checking: "চেক হচ্ছে…", notJoined: "আপনি এখনো জয়েন করেননি:",
      verifyFail: "এখন যাচাই করা যায়নি। আবার চেষ্টা করুন।", done: "আপনি অংশ নিয়েছেন! শুভকামনা 🍀",
      congrats: "অভিনন্দন!", youWon: "আপনি গিভঅ্যাওয়ে জিতেছেন", position: "আপনার অবস্থান", of: "/",
      youGot: "আপনি পেয়েছেন", collect: "দারুণ!", close: "বন্ধ", none: "এখন কোনো গিভঅ্যাওয়ে চলছে না।"
    },
    ru: {
      giveaway: "Розыгрыш", live: "LIVE", upcoming: "Скоро", endsIn: "До конца", startsIn: "До старта",
      pool: "Призовой фонд", winners: "Победителей", coins: "монет TREASURE", prizes: "Призы",
      cat_referral: "Гонка рефералов", cat_miner: "Гонка майнеров", cat_lottery: "Лотерея", cat_ads: "Реклама",
      cat_deposit: "Депозит", d_deposit_top: "Внесите TON (создайте задание). Топ {n} вкладчиков побеждают!", d_deposit_draw: "Внесите депозит для участия. {n} победителей выбираются случайно!", d_deposit_first: "Внесите {min} TON. Первые {n} победят!", yourDeposits: "Ваши депозиты", depositNow: "💎 Внести депозит", depositHint: "Внесите депозит через создание задания (Earn → Post Task). Подтверждённые платежи учитываются автоматически.", depositDone: "Депозит засчитан ✔ Вы участвуете!", depositMin: "Минимум: {min} TON", depositAny: "Любая сумма подходит",
      d_ads_first: "Посмотрите нужную рекламу. Первые {n} победят!", d_ads_draw: "Посмотрите нужную рекламу и участвуйте. {n} победителей выбираются случайно!",
      adsgramAds: "Реклама Adsgram", gigapubAds: "Реклама GigaPub", adsDone: "Вся реклама просмотрена ✔ Вы участвуете!", adsKeep: "Смотрите рекламу в Earn / Spin / Missions.",
      d_referral: "Пригласите больше всех друзей. Топ {n} побеждают!",
      d_miner: "Добудьте больше всех монет. Топ {n} побеждают!",
      d_lottery: "Подпишитесь на каналы и оставайтесь. {n} победителей выбираются случайно!",
      yourRef: "Ваши рефералы", yourMined: "Ваша добыча", yourTicket: "Ваш билет", active: "Активен",
      rank: "Место", participate: "Участвовать", participating: "Вы участвуете ✔", joinedLbl: "ВЫ УЧАСТВУЕТЕ ✔", later: "Позже",
      annTitle: "Розыгрыш LIVE!", annSub: "Участвуйте и выигрывайте монеты TREASURE", annOne: "Прямо сейчас идёт розыгрыш",
      act_referral: "Приглашайте друзей и побеждайте", act_miner: "Добудьте больше всех монет", act_ads: "Смотрите рекламу и побеждайте", act_deposit: "Внесите TON для победы", act_lottery: "Участвуйте и испытайте удачу",
      auto: "Вы участвуете автоматически. Продолжайте!", top: "Рейтинг", hide: "Скрыть", empty: "Пока никого — будьте первым!",
      stayWarn: "Оставайтесь подписанными до конца, иначе вылетите.",
      joinTitle: "Подпишитесь для участия", joinRules: "Подпишитесь на ВСЕ каналы / группы ниже и нажмите «Проверить».",
      rule1: "Нужно оставаться подписанным на каждый до конца розыгрыша.",
      rule2: "Если вы выйдете из любого до конца, вы будете исключены.",
      rule3: "Если вы вернётесь и снова примете участие, счёт начнётся с нуля.",
      join: "Вступить", check: "Проверить и участвовать", checking: "Проверка…", notJoined: "Вы ещё не подписаны:",
      verifyFail: "Не удалось проверить. Попробуйте ещё раз.", done: "Вы участвуете! Удачи 🍀",
      congrats: "Поздравляем!", youWon: "Вы выиграли розыгрыш", position: "Ваше место", of: "из",
      youGot: "ВЫ ПОЛУЧИЛИ", collect: "Отлично!", close: "Закрыть", none: "Сейчас нет активных розыгрышей."
    },
    ar: {
      giveaway: "سحب", live: "مباشر", upcoming: "قريباً", endsIn: "ينتهي خلال", startsIn: "يبدأ خلال",
      pool: "مجموع الجوائز", winners: "الفائزون", coins: "عملة TREASURE", prizes: "الجوائز",
      cat_referral: "سباق الإحالات", cat_miner: "سباق التعدين", cat_lottery: "سحب الحظ", cat_ads: "مشاهدة الإعلانات",
      cat_deposit: "إيداع", d_deposit_top: "أودع TON (انشر مهمة). أعلى {n} مودعين يفوزون!", d_deposit_draw: "أودع للمشاركة. يتم اختيار {n} فائزاً عشوائياً!", d_deposit_first: "أودع {min} TON. أول {n} يفوزون!", yourDeposits: "إيداعاتك", depositNow: "💎 أودع الآن", depositHint: "أودع عبر نشر مهمة (Earn → Post Task). المدفوعات المؤكدة تُحتسب تلقائياً.", depositDone: "تم قبول الإيداع ✔ أنت مشارك!", depositMin: "الحد الأدنى: {min} TON", depositAny: "أي مبلغ مقبول",
      d_ads_first: "شاهد الإعلانات المطلوبة. أول {n} ينهون يفوزون!", d_ads_draw: "شاهد الإعلانات المطلوبة للمشاركة. يتم اختيار {n} فائزاً عشوائياً!",
      adsgramAds: "إعلانات Adsgram", gigapubAds: "إعلانات GigaPub", adsDone: "اكتملت كل الإعلانات ✔ أنت مشارك!", adsKeep: "شاهد الإعلانات من Earn / Spin / Missions.",
      d_referral: "ادعُ أكبر عدد من الأصدقاء. أفضل {n} يفوزون!",
      d_miner: "عدّن أكبر عدد من العملات. أفضل {n} يفوزون!",
      d_lottery: "انضم للقنوات المطلوبة وابقَ فيها. يتم اختيار {n} فائزاً عشوائياً!",
      yourRef: "إحالاتك", yourMined: "عملاتك المعدّنة", yourTicket: "تذكرتك", active: "نشطة",
      rank: "المركز", participate: "شارك", participating: "أنت مشارك ✔", joinedLbl: "أنت مشارك ✔", later: "ربما لاحقاً",
      annTitle: "السحب مباشر الآن!", annSub: "شارك الآن واربح عملات TREASURE", annOne: "يوجد سحب جارٍ الآن",
      act_referral: "ادعُ أصدقاءك للفوز", act_miner: "عدّن أكبر عدد من العملات", act_ads: "شاهد الإعلانات للفوز", act_deposit: "أودع TON للفوز", act_lottery: "انضم وجرّب حظك",
      auto: "أنت مشارك تلقائياً. واصل!", top: "لوحة المتصدرين", hide: "إخفاء", empty: "لا أحد بعد - كن الأول!",
      stayWarn: "ابقَ منضماً حتى النهاية وإلا ستُستبعد.",
      joinTitle: "انضم للمشاركة", joinRules: "انضم إلى جميع القنوات / المجموعات أدناه ثم اضغط «تحقق وشارك».",
      rule1: "يجب أن تبقى منضماً لكل منها حتى نهاية السحب.",
      rule2: "إذا غادرت أي منها قبل النهاية فسيتم استبعادك.",
      rule3: "إذا شاركت مرة أخرى بعد المغادرة فستبدأ من الصفر.",
      join: "انضم", check: "تحقق وشارك", checking: "جارٍ التحقق…", notJoined: "لم تنضم بعد إلى:",
      verifyFail: "تعذر التحقق الآن. حاول مرة أخرى.", done: "تمت مشاركتك! حظاً موفقاً 🍀",
      congrats: "مبروك!", youWon: "لقد فزت بالسحب", position: "مركزك", of: "من",
      youGot: "حصلت على", collect: "رائع!", close: "إغلاق", none: "لا يوجد سحب نشط الآن."
    },
    hi: {
      giveaway: "गिवअवे", live: "लाइव", upcoming: "जल्द शुरू होगा", endsIn: "समाप्त होगा", startsIn: "शुरू होगा",
      pool: "इनाम राशि", winners: "विजेता", coins: "TREASURE कॉइन", prizes: "इनाम",
      cat_referral: "रेफरल रेस", cat_miner: "टॉप माइनर रेस", cat_lottery: "लकी ड्रॉ", cat_ads: "विज्ञापन देखें",
      cat_deposit: "डिपॉज़िट", d_deposit_top: "TON डिपॉज़िट करें (टास्क पोस्ट करें)। टॉप {n} डिपॉज़िटर जीतेंगे!", d_deposit_draw: "भाग लेने के लिए डिपॉज़िट करें। {n} विजेता रैंडम चुने जाएंगे!", d_deposit_first: "{min} TON डिपॉज़िट करें। पहले {n} क्वालिफाई करने वाले जीतेंगे!", yourDeposits: "आपके डिपॉज़िट", depositNow: "💎 अभी डिपॉज़िट करें", depositHint: "टास्क पोस्ट करके डिपॉज़िट करें (Earn → Post Task)। ऑन-चेन कन्फर्म पेमेंट अपने आप गिने जाएंगे।", depositDone: "डिपॉज़िट पूरा ✔ आप शामिल हैं!", depositMin: "न्यूनतम: {min} TON", depositAny: "कोई भी राशि मान्य है",
      d_ads_first: "आवश्यक विज्ञापन देखें। पहले {n} पूरा करने वाले जीतेंगे!", d_ads_draw: "भाग लेने के लिए आवश्यक विज्ञापन देखें। {n} विजेता रैंडम चुने जाएंगे!",
      adsgramAds: "Adsgram विज्ञापन", gigapubAds: "GigaPub विज्ञापन", adsDone: "सभी विज्ञापन पूरे ✔ आप शामिल हैं!", adsKeep: "बार भरने के लिए Earn / Spin / Missions से विज्ञापन देखें।",
      d_referral: "गिवअवे समाप्त होने से पहले सबसे ज़्यादा दोस्तों को आमंत्रित करें। टॉप {n} जीतेंगे!",
      d_miner: "गिवअवे समाप्त होने से पहले सबसे ज़्यादा कॉइन माइन करें। टॉप {n} जीतेंगे!",
      d_lottery: "सभी आवश्यक चैनलों से जुड़ें और जुड़े रहें। {n} विजेता रैंडम चुने जाएंगे!",
      yourRef: "आपके रेफरल", yourMined: "आपके माइन किए कॉइन", yourTicket: "आपका टिकट", active: "सक्रिय",
      rank: "रैंक", participate: "शामिल हों", participating: "शामिल हैं ✔", joinedLbl: "शामिल हैं ✔", later: "बाद में",
      annTitle: "गिवअवे लाइव है!", annSub: "अभी जुड़ें और TREASURE कॉइन जीतें", annOne: "अभी एक गिवअवे चल रहा है",
      act_referral: "जीतने के लिए दोस्तों को आमंत्रित करें", act_miner: "सबसे ज़्यादा कॉइन माइन करें", act_ads: "जीतने के लिए विज्ञापन देखें", act_deposit: "जीतने के लिए TON डिपॉज़िट करें", act_lottery: "जुड़ें और अपनी किस्मत आज़माएं",
      auto: "आप अपने आप शामिल हैं। जारी रखें!", top: "लीडरबोर्ड", hide: "छिपाएं", empty: "अभी कोई नहीं - पहले बनें!",
      stayWarn: "अंत तक जुड़े रहें, वरना आपको हटा दिया जाएगा।",
      joinTitle: "भाग लेने के लिए जुड़ें", joinRules: "नीचे दिए गए सभी चैनलों / ग्रुप से जुड़ें, फिर “चेक करें और जुड़ें” दबाएं।",
      rule1: "गिवअवे समाप्त होने तक आपको हर एक में जुड़े रहना होगा।",
      rule2: "यदि आप समाप्त होने से पहले किसी को भी छोड़ते हैं, तो आप गिवअवे से बाहर हो जाएंगे।",
      rule3: "छोड़ने के बाद फिर से जुड़ने पर आपकी गिनती शून्य से शुरू होगी।",
      join: "जुड़ें", check: "चेक करें और जुड़ें", checking: "जांच हो रही है…", notJoined: "आप अभी तक नहीं जुड़े हैं:",
      verifyFail: "अभी सत्यापित नहीं हो सका। कृपया पुनः प्रयास करें।", done: "आप शामिल हो गए हैं! शुभकामनाएं 🍀",
      congrats: "बधाई हो!", youWon: "आपने गिवअवे जीता है", position: "आपकी रैंक", of: "/",
      youGot: "आपको मिले", collect: "शानदार!", close: "बंद करें", none: "अभी कोई सक्रिय गिवअवे नहीं है।"
    }
  };
  var FORCE_ENGLISH = false;
  function lang() {
    if (FORCE_ENGLISH) return "en";
    try {
      var activePill = document.querySelector("#languageModal .lang-option-pill.active[data-lang]");
      if (activePill) {
        var pc = String(activePill.getAttribute("data-lang") || "").slice(0, 2).toLowerCase();
        if (TEXT[pc]) return pc;
      }
      var tgUid = (tg && tg.initDataUnsafe && tg.initDataUnsafe.user && tg.initDataUnsafe.user.id) || "me";
      var saved = localStorage.getItem("hoocooh_lang_" + tgUid);
      if (saved) {
        var sc = String(saved).slice(0, 2).toLowerCase();
        if (TEXT[sc]) return sc;
      }
      var c = document.documentElement.lang || (tg && tg.initDataUnsafe && tg.initDataUnsafe.user && tg.initDataUnsafe.user.language_code) || "en";
      c = String(c).slice(0, 2).toLowerCase();
      return TEXT[c] ? c : "en";
    } catch (e) { return "en"; }
  }
  function t(k, v) {
    var s = (TEXT[lang()] || TEXT.en)[k] || TEXT.en[k] || "";
    v = v || {};
    return s.replace(/\{(\w+)\}/g, function (m, n) { return v[n] !== undefined ? v[n] : m; });
  }

  /* ------------------------------------------------------------------ helpers */
  function h(tag, attrs, kids) {
    var el = document.createElement(tag);
    if (attrs) Object.keys(attrs).forEach(function (k) {
      if (k === "class") el.className = attrs[k];
      else if (k === "text") el.textContent = attrs[k];
      else if (k.indexOf("on") === 0) el.addEventListener(k.slice(2), attrs[k]);
      else el.setAttribute(k, attrs[k]);
    });
    (kids || []).forEach(function (c) { if (c) el.appendChild(typeof c === "string" ? document.createTextNode(c) : c); });
    return el;
  }
  function fmt(n) { return (Number(n) || 0).toLocaleString("en-US"); }
  function usd(n) {
    var rate = (typeof window.COIN_USD === "number" && window.COIN_USD > 0) ? window.COIN_USD : 0.00003;
    return ((Number(n) || 0) * rate).toFixed(2);
  }
  function pad(n) { return (n < 10 ? "0" : "") + n; }
  function clock(ms) {
    var s = Math.max(0, Math.floor(ms / 1000));
    var d = Math.floor(s / 86400), hh = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60), ss = s % 60;
    return (d > 0 ? d + "d " : "") + pad(hh) + ":" + pad(m) + ":" + pad(ss);
  }
  function api(path, opts) {
    opts = opts || {};
    var headers = { "X-Telegram-Init-Data": initData };
    if (opts.body) headers["Content-Type"] = "application/json";
    return fetch("/api/giveaway" + path, { method: opts.method || "GET", headers: headers, body: opts.body ? JSON.stringify(opts.body) : undefined })
      .then(function (r) { return r.json().catch(function () { return {}; }).then(function (j) { j.__status = r.status; return j; }); });
  }
  function openLink(url) {
    try {
      if (/^https?:\/\/t\.me\//i.test(url) && tg && tg.openTelegramLink) return tg.openTelegramLink(url);
      if (tg && tg.openLink) return tg.openLink(url);
    } catch (e) {}
    window.open(url, "_blank");
  }
  function haptic(kind) { try { tg && tg.HapticFeedback && tg.HapticFeedback.notificationOccurred(kind || "success"); } catch (e) {} }

  /* ------------------------------------------------------------------ styles */
  function injectStyle() {
    if (document.getElementById("gwStyle")) return;
    var css = [
      "@keyframes gwFloat{0%,100%{transform:translateY(0)}50%{transform:translateY(-6px)}}",
      "@keyframes gwSpin{to{transform:rotate(360deg)}}",
      "@keyframes gwPulse{0%{transform:scale(1);opacity:.55}100%{transform:scale(1.9);opacity:0}}",
      "@keyframes gwShake{0%,86%,100%{transform:rotate(0)}89%{transform:rotate(-14deg)}92%{transform:rotate(12deg)}95%{transform:rotate(-8deg)}98%{transform:rotate(5deg)}}",
      "@keyframes gwBlink{0%,100%{opacity:1}50%{opacity:.35}}",
      "@keyframes gwUp{from{transform:translateY(40px);opacity:0}to{transform:none;opacity:1}}",
      "@keyframes gwPop{0%{transform:scale(.6);opacity:0}70%{transform:scale(1.06)}100%{transform:scale(1);opacity:1}}",
      "@keyframes gwFall{0%{transform:translateY(-20px) rotate(0);opacity:1}100%{transform:translateY(420px) rotate(540deg);opacity:0}}",
      ".gw-fab{position:fixed;right:12px;bottom:calc(88px + env(safe-area-inset-bottom,0px));z-index:45;display:flex;flex-direction:column;align-items:center;gap:6px;background:none;border:0;padding:0;cursor:pointer;-webkit-tap-highlight-color:transparent;animation:gwFloat 3.2s ease-in-out infinite}",
      ".gw-fab[hidden]{display:none}",
      ".gw-orb{position:relative;width:58px;height:58px;border-radius:50%;display:flex;align-items:center;justify-content:center;background:radial-gradient(circle at 30% 25%,#ffe58a,#ff9a3c 55%,#ff4f81);box-shadow:0 8px 20px rgba(255,90,70,.5),inset 0 -4px 8px rgba(0,0,0,.12)}",
      ".gw-ring{position:absolute;inset:-5px;border-radius:50%;background:conic-gradient(#ff4f81,#ffd24a,#20e3b2,#5b7cff,#ff4f81);animation:gwSpin 3s linear infinite;-webkit-mask:radial-gradient(farthest-side,transparent calc(100% - 3px),#000 calc(100% - 2px));mask:radial-gradient(farthest-side,transparent calc(100% - 3px),#000 calc(100% - 2px))}",
      ".gw-pulse{position:absolute;inset:0;border-radius:50%;border:2px solid #ff9a3c;animation:gwPulse 1.9s ease-out infinite}",
      ".gw-pulse.b{animation-delay:.95s}",
      ".gw-icon{font-size:28px;line-height:1;position:relative;animation:gwShake 3.6s ease-in-out infinite;filter:drop-shadow(0 2px 2px rgba(0,0,0,.25))}",
      ".gw-live{position:absolute;top:-8px;right:-10px;background:#ef233c;color:#fff;font:800 8.5px/1 system-ui,sans-serif;letter-spacing:.4px;padding:3px 5px;border-radius:8px;border:1.5px solid #fff;animation:gwBlink 1.3s infinite}",
      ".gw-label{font:800 10.5px/1 'Plus Jakarta Sans',system-ui,sans-serif;color:#fff;letter-spacing:.2px;padding:4px 9px;border-radius:9px;background:linear-gradient(135deg,#5b2bd8,#ff4f81);box-shadow:0 3px 10px rgba(91,43,216,.45)}",
      ".gw-ov{position:fixed;inset:0;z-index:100000;background:rgba(6,12,18,.62);display:flex;align-items:flex-end;justify-content:center;-webkit-backdrop-filter:blur(3px);backdrop-filter:blur(3px)}",
      ".gw-ov.center{align-items:center}",
      ".gw-sheet{width:100%;max-width:480px;max-height:88vh;overflow:auto;background:var(--card-bg,#fff);color:var(--text,#0e2029);border-radius:22px 22px 0 0;padding:14px 14px calc(18px + env(safe-area-inset-bottom,0px));box-sizing:border-box;animation:gwUp .28s ease-out;font-family:'Plus Jakarta Sans',system-ui,sans-serif}",
      ".gw-head{display:flex;align-items:center;justify-content:space-between;margin-bottom:10px}",
      ".gw-head b{font-size:17px;font-weight:800}",
      ".gw-x{border:0;background:rgba(127,127,127,.15);color:inherit;width:30px;height:30px;border-radius:50%;font-size:14px;cursor:pointer}",
      ".gw-card{border-radius:18px;padding:14px;margin-bottom:12px;background:linear-gradient(160deg,rgba(91,43,216,.10),rgba(255,79,129,.10));border:1px solid rgba(127,127,127,.18)}",
      ".gw-cat{display:inline-block;font-size:10.5px;font-weight:800;letter-spacing:.3px;padding:3px 9px;border-radius:20px;color:#fff;background:linear-gradient(135deg,#5b2bd8,#ff4f81)}",
      ".gw-title{font-size:16px;font-weight:800;margin:8px 0 2px}",
      ".gw-desc{font-size:12px;color:var(--text-dim,#778d99);font-weight:600;line-height:1.4}",
      ".gw-pool{display:flex;gap:8px;margin:12px 0}",
      ".gw-box{flex:1;border-radius:14px;padding:9px 10px;background:var(--card-bg,#fff);border:1px solid rgba(127,127,127,.18);text-align:center}",
      ".gw-box small{display:block;font-size:10px;font-weight:700;color:var(--text-dim,#778d99);text-transform:uppercase;letter-spacing:.3px}",
      ".gw-box b{display:block;font-size:17px;font-weight:800;margin-top:2px}",
      ".gw-usd{font-size:11px;font-weight:700;color:var(--text-dim,#778d99);margin-top:2px}",
      ".gw-prizes{display:flex;gap:6px;flex-wrap:wrap;margin-bottom:10px}",
      ".gw-prize{font-size:11.5px;font-weight:800;padding:4px 9px;border-radius:10px;background:rgba(255,154,60,.18);color:#d9730d}",
      ".gw-timer{text-align:center;font-size:12px;font-weight:700;color:var(--text-dim,#778d99)}",
      ".gw-timer b{display:block;font-size:22px;color:var(--text,#0e2029);font-variant-numeric:tabular-nums;letter-spacing:.5px}",
      ".gw-me{margin:10px 0;padding:10px 12px;border-radius:14px;background:rgba(32,184,163,.13);font-size:13px;font-weight:700;display:flex;justify-content:space-between;align-items:center;gap:8px}",
      ".gw-me b{font-size:16px}",
      ".gw-btn{display:block;width:100%;border:0;border-radius:14px;padding:13px;font:800 14px 'Plus Jakarta Sans',system-ui,sans-serif;color:#fff;cursor:pointer;background:linear-gradient(135deg,#5b2bd8,#ff4f81);box-shadow:0 6px 16px rgba(91,43,216,.35)}",
      ".gw-btn:disabled{opacity:.6;cursor:default}",
      ".gw-btn.ghost{background:rgba(127,127,127,.16);color:inherit;box-shadow:none;font-size:12.5px;padding:9px}",
      ".gw-btn.join{width:auto;display:inline-block;padding:7px 14px;font-size:12px;border-radius:10px;box-shadow:none}",
      ".gw-ok{text-align:center;font-weight:800;font-size:13px;color:#14a37f;padding:6px 0}",
      ".gw-warn{text-align:center;font-size:11px;font-weight:700;color:#d9730d;margin-top:4px}",
      ".gw-lb{margin-top:8px}",
      ".gw-prog{margin:8px 0}",
      ".gw-prog .l{display:flex;justify-content:space-between;font-size:12.5px;font-weight:800;margin-bottom:4px}",
      ".gw-prog .bar{height:10px;border-radius:8px;background:rgba(127,127,127,.2);overflow:hidden}",
      ".gw-prog .bar i{display:block;height:100%;border-radius:8px;background:linear-gradient(90deg,#20e3b2,#5b7cff);transition:width .4s}",
      ".gw-row{display:flex;align-items:center;gap:8px;padding:7px 4px;border-bottom:1px solid rgba(127,127,127,.14);font-size:13px;font-weight:700}",
      ".gw-row i{font-style:normal;width:26px;text-align:center;font-weight:800}",
      ".gw-row span{flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}",
      ".gw-ch{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:10px 12px;margin:6px 0;border-radius:14px;background:rgba(127,127,127,.12);font-size:13px;font-weight:800}",
      ".gw-ch.miss{outline:2px solid #ef233c}",
      ".gw-rules{margin:10px 0;padding:10px 12px;border-radius:14px;background:rgba(239,35,60,.09);font-size:12px;font-weight:700;line-height:1.5}",
      ".gw-rules div{margin:2px 0}",
      ".gw-err{color:#ef233c;font-size:12.5px;font-weight:800;text-align:center;margin:8px 0}",
      ".gw-win{box-sizing:border-box;position:relative;overflow:hidden;width:calc(100% - 36px);max-width:360px;text-align:center;background:var(--card-bg,#fff);color:var(--text,#0e2029);border-radius:24px;padding:26px 20px 20px;animation:gwPop .4s ease-out;font-family:'Plus Jakarta Sans',system-ui,sans-serif}",
      ".gw-win .trophy{font-size:58px;line-height:1;margin-bottom:4px}",
      ".gw-win h2{margin:4px 0 2px;font-size:22px;font-weight:800}",
      ".gw-win p{margin:0;font-size:13px;font-weight:700;color:var(--text-dim,#778d99)}",
      ".gw-rank{margin:14px auto 10px;display:inline-block;padding:8px 20px;border-radius:16px;background:linear-gradient(135deg,#ffd24a,#ff9a3c);color:#4a2a00;font-weight:800;font-size:15px}",
      ".gw-rank b{font-size:26px;margin:0 4px}",
      ".gw-got{font-size:11px;font-weight:800;letter-spacing:.8px;color:var(--text-dim,#778d99);margin-top:6px}",
      ".gw-amt{font-size:34px;font-weight:800;margin:2px 0 14px}",
      ".gw-amt .n{background:linear-gradient(135deg,#5b2bd8,#ff4f81);-webkit-background-clip:text;background-clip:text;color:transparent}",
      ".gw-ann{box-sizing:border-box;position:relative;overflow:hidden;width:calc(100% - 28px);max-width:380px;max-height:86vh;overflow-y:auto;background:var(--card-bg,#fff);color:var(--text,#0e2029);border-radius:24px;padding:22px 16px 14px;animation:gwPop .4s ease-out;font-family:'Plus Jakarta Sans',system-ui,sans-serif;text-align:center}",
      ".gw-ann .big{font-size:50px;line-height:1;animation:gwShake 2.4s ease-in-out infinite}",
      ".gw-ann h2{margin:6px 0 2px;font-size:22px;font-weight:800;background:linear-gradient(135deg,#5b2bd8,#ff4f81);-webkit-background-clip:text;background-clip:text;color:transparent}",
      ".gw-ann .sub{font-size:13px;font-weight:700;color:var(--text-dim,#778d99);margin-bottom:12px}",
      ".gw-arow{display:flex;align-items:center;gap:10px;text-align:left;padding:10px 10px;margin-bottom:8px;border-radius:16px;background:linear-gradient(160deg,rgba(91,43,216,.10),rgba(255,79,129,.10));border:1px solid rgba(127,127,127,.18)}",
      ".gw-arow .i{font-size:26px}",
      ".gw-arow .m{flex:1;min-width:0}",
      ".gw-arow .m b{display:block;font-size:14px;font-weight:800;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}",
      ".gw-arow .m span{display:block;font-size:11.5px;font-weight:700;color:var(--text-dim,#778d99)}",
      ".gw-arow .m em{font-style:normal;font-size:12px;font-weight:800;color:#d9730d}",
      ".gw-btn.sm{width:auto;padding:9px 16px;font-size:13px;border-radius:12px;box-shadow:0 4px 12px rgba(91,43,216,.3)}",
      ".gw-btn.sm.done{background:rgba(20,163,127,.16);color:#14a37f;box-shadow:none}",
      ".gw-later{border:0;background:none;color:var(--text-dim,#778d99);font:800 12.5px 'Plus Jakarta Sans',system-ui,sans-serif;padding:8px;cursor:pointer}",
      ".gw-conf{position:absolute;top:0;width:8px;height:14px;border-radius:2px;animation:gwFall 2.6s ease-in infinite;pointer-events:none}",
      "@media (prefers-reduced-motion:reduce){.gw-fab,.gw-icon,.gw-ring,.gw-pulse,.gw-live,.gw-conf{animation:none}}"
    ].join("\n");
    var st = document.createElement("style");
    st.id = "gwStyle";
    st.textContent = css;
    (document.head || document.documentElement).appendChild(st);
  }

  /* ------------------------------------------------------------------ state */
  var S = { gws: [], announced: {}, nextStart: null, offset: 0, popups: [], balance: null, shown: {}, tick: null, timer: null, lastFetch: 0 };
  var fab = null, sheet = null;
  function nowSrv() { return Date.now() + S.offset; }
  function liveList() { return S.gws.filter(function (g) { return g.phase === "live" && g.endAt > nowSrv(); }); }

  /* ------------------------------------------------------------------ floating button */
  function buildFab() {
    if (fab) return;
    fab = h("button", { class: "gw-fab", type: "button", "aria-label": t("giveaway"), hidden: "" }, [
      h("div", { class: "gw-orb" }, [
        h("div", { class: "gw-ring" }), h("div", { class: "gw-pulse" }), h("div", { class: "gw-pulse b" }),
        h("div", { class: "gw-icon", text: "🎁" }),
        h("div", { class: "gw-live", text: t("live") })
      ]),
      h("div", { class: "gw-label", text: t("giveaway") })
    ]);
    fab.addEventListener("click", function () { openSheet(); });
    document.body.appendChild(fab);
  }
  function refreshLangUi() {
    if (fab) {
      fab.setAttribute("aria-label", t("giveaway"));
      var lv = fab.querySelector(".gw-live"); if (lv) lv.textContent = t("live");
      var lb = fab.querySelector(".gw-label"); if (lb) lb.textContent = t("giveaway");
    }
    if (sheet) openSheet();
  }
  function updateFab() {
    buildFab();
    refreshLangUi();
    if (liveList().length) fab.removeAttribute("hidden"); else { fab.setAttribute("hidden", ""); closeSheet(); }
  }

  /* ------------------------------------------------------------------ sheet */
  function closeSheet() {
    if (S.tick) { clearInterval(S.tick); S.tick = null; }
    if (sheet && sheet.parentNode) sheet.parentNode.removeChild(sheet);
    sheet = null;
  }
  function openSheet() {
    closeSheet();
    var body = h("div", {});
    sheet = h("div", { class: "gw-ov", onclick: function (e) { if (e.target === sheet) closeSheet(); } }, [
      h("div", { class: "gw-sheet", dir: lang() === "ar" ? "rtl" : "ltr" }, [
        h("div", { class: "gw-head" }, [h("b", { text: "🎁 " + t("giveaway") }), h("button", { class: "gw-x", type: "button", text: "✕", onclick: closeSheet })]),
        body
      ])
    ]);
    document.body.appendChild(sheet);
    renderCards(body);
    // refresh my numbers when the sheet is opened (cheap single request)
    refresh(true).then(function () { if (sheet) renderCards(body); });
    S.tick = setInterval(function () {
      var els = sheet ? sheet.querySelectorAll("[data-gw-end]") : [];
      for (var i = 0; i < els.length; i++) {
        var end = Number(els[i].getAttribute("data-gw-end")), start = Number(els[i].getAttribute("data-gw-start"));
        var n = nowSrv();
        els[i].textContent = clock((n < start ? start : end) - n);
      }
      if (liveList().length === 0) updateFab();
    }, 1000);
  }

  function renderCards(body) {
    body.innerHTML = "";
    var list = liveList();
    if (!list.length) { body.appendChild(h("div", { class: "gw-desc", text: t("none"), style: "text-align:center;padding:24px 0" })); return; }
    list.forEach(function (g) { body.appendChild(card(g)); });
  }

  function card(g) {
    var upcoming = g.phase === "upcoming" || g.startAt > nowSrv();
    var kids = [];
    kids.push(h("span", { class: "gw-cat", text: t("cat_" + g.category) }));
    kids.push(h("div", { class: "gw-title", text: g.title }));
    kids.push(h("div", { class: "gw-desc", text: t(g.category === "ads" ? "d_ads_" + (g.selection === "first" ? "first" : "draw") : (g.category === "deposit" ? "d_deposit_" + (g.selection || "top") : "d_" + g.category), { n: g.winnersCount, min: g.minDeposit || 0 }) }));
    kids.push(h("div", { class: "gw-pool" }, [
      h("div", { class: "gw-box" }, [h("small", { text: t("pool") }), h("b", { text: "🪙 " + fmt(g.totalReward) }), h("div", { class: "gw-usd", text: "~$" + usd(g.totalReward) })]),
      h("div", { class: "gw-box" }, [h("small", { text: t("winners") }), h("b", { text: String(g.winnersCount) })])
    ]));
    if (g.prizes && g.prizes.length) {
      var pz = h("div", { class: "gw-prizes" });
      g.prizes.slice(0, 5).forEach(function (a, i) { pz.appendChild(h("span", { class: "gw-prize", text: "#" + (i + 1) + " · " + fmt(a) })); });
      if (g.winnersCount > 5) pz.appendChild(h("span", { class: "gw-prize", text: "…" }));
      kids.push(pz);
    }
    kids.push(h("div", { class: "gw-timer" }, [
      document.createTextNode(upcoming ? t("startsIn") : t("endsIn")),
      h("b", { "data-gw-end": String(g.endAt), "data-gw-start": String(g.startAt), text: clock((upcoming ? g.startAt : g.endAt) - nowSrv()) })
    ]));

    if (!upcoming) {
      // my status line
      if (g.category === "referral") kids.push(meLine(t("yourRef"), g.my.score, g.my.rank));
      else if (g.category === "miner") kids.push(meLine(t("yourMined"), fmt(g.my.score), g.my.rank));
      else if (g.category === "ads" && g.my.ads) {
        var A = g.my.ads;
        [["adsgramAds", A.adsgram, A.needAdsgram], ["gigapubAds", A.gigapub, A.needGigapub]].forEach(function (r) {
          if (!r[2]) return;
          kids.push(h("div", { class: "gw-prog" }, [
            h("div", { class: "l" }, [h("span", { text: t(r[0]) }), h("span", { text: r[1] + " / " + r[2] })]),
            h("div", { class: "bar" }, [h("i", { style: "width:" + Math.min(100, Math.round((r[1] / r[2]) * 100)) + "%" })])
          ]));
        });
        kids.push(h("div", { class: A.completed ? "gw-ok" : "gw-desc", style: A.completed ? "" : "text-align:center;margin:4px 0 8px", text: A.completed ? t("adsDone") : t("adsKeep") }));
        if (A.completed && g.my.rank) kids.push(meLine(t("rank"), "#" + g.my.rank));
      }
      else if (g.category === "deposit" && g.my.dep) {
        var D = g.my.dep;
        kids.push(meLine(t("yourDeposits"), D.total + " TON", g.my.rank));
        if (D.min > 0) {
          kids.push(h("div", { class: "gw-prog" }, [
            h("div", { class: "l" }, [h("span", { text: t("depositMin", { min: D.min }) }), h("span", { text: Math.min(D.total, D.min) + " / " + D.min })]),
            h("div", { class: "bar" }, [h("i", { style: "width:" + Math.min(100, Math.round((D.total / D.min) * 100)) + "%" })])
          ]));
        } else {
          kids.push(h("div", { class: "gw-desc", style: "text-align:center;margin:4px 0", text: t("depositAny") }));
        }
        if (D.qualified) kids.push(h("div", { class: "gw-ok", text: t("depositDone") }));
        else kids.push(h("div", { class: "gw-desc", style: "text-align:center;margin:4px 0 8px", text: t("depositHint") }));
        if (!D.qualified || g.selection === "top") kids.push(h("button", { class: "gw-btn", type: "button", style: "margin-top:6px", text: t("depositNow"), onclick: goDeposit }));
      }
      else kids.push(h("div", { class: "gw-me" }, [h("span", { text: t("yourTicket") }), h("b", { text: g.my.joined ? t("active") : "—" })]));

      if (g.channelsRequired && !g.my.joined) {
        kids.push(h("button", { class: "gw-btn", type: "button", text: "🎟️ " + t("participate"), onclick: function () { openJoin(g); } }));
      } else if (g.channelsRequired) {
        kids.push(h("div", { class: "gw-ok", text: t("participating") }));
        kids.push(h("div", { class: "gw-warn", text: "⚠ " + t("stayWarn") }));
      } else if (g.category !== "ads" && g.category !== "deposit") {
        kids.push(h("div", { class: "gw-ok", text: t("auto") }));
      }
      if (g.category === "referral" || g.category === "miner" || (g.category === "ads" && g.selection === "first") || (g.category === "deposit" && g.selection !== "draw")) {
        var lb = h("div", { class: "gw-lb" });
        var btn = h("button", { class: "gw-btn ghost", type: "button", text: "🏆 " + t("top"), style: "margin-top:8px" });
        var open = false;
        btn.addEventListener("click", function () {
          open = !open;
          lb.innerHTML = "";
          btn.textContent = (open ? "▲ " + t("hide") : "🏆 " + t("top"));
          if (!open) return;
          api("?action=leaderboard&id=" + encodeURIComponent(g.id)).then(function (r) {
            lb.innerHTML = "";
            var rows = (r && r.rows) || [];
            if (!rows.length) { lb.appendChild(h("div", { class: "gw-desc", text: t("empty"), style: "text-align:center;padding:8px" })); return; }
            rows.forEach(function (x) {
              lb.appendChild(h("div", { class: "gw-row" }, [
                h("i", { text: x.rank <= 3 ? ["🥇", "🥈", "🥉"][x.rank - 1] : String(x.rank) }),
                h("span", { text: x.name }),
                h("b", { text: x.score === null ? "✔" : (g.category === "deposit" ? x.score + " TON" : fmt(x.score)) })
              ]));
            });
          });
        });
        kids.push(btn);
        kids.push(lb);
      }
    }
    return h("div", { class: "gw-card" }, kids);
  }
  function goDeposit() {
    // purely navigational: open the app's own Earn tab and its Post Task window (the TON deposit flow)
    closeSheet();
    try {
      var nav = document.querySelector('button[data-tab="tab-earn"]');
      if (nav) nav.click();
      setTimeout(function () { var b = document.getElementById("openPostTaskModalBtn"); if (b) b.click(); }, 450);
    } catch (e) {}
  }
  function meLine(label, value, rank) {
    return h("div", { class: "gw-me" }, [
      h("span", { text: label }),
      h("span", {}, [h("b", { text: String(value) }), rank ? h("span", { text: "  ·  " + t("rank") + " #" + rank }) : null])
    ]);
  }

  /* ------------------------------------------------------------------ join popup */
  function openJoin(g) {
    var ov, msg = h("div", { class: "gw-err", style: "display:none" });
    var chEls = {};
    var list = h("div", {});
    (g.channels || []).forEach(function (c) {
      var row = h("div", { class: "gw-ch" }, [
        h("span", { text: c.title }),
        h("button", { class: "gw-btn join", type: "button", text: t("join"), onclick: function () { openLink(c.link); } })
      ]);
      chEls[c.title] = row;
      list.appendChild(row);
    });
    var go = h("button", { class: "gw-btn", type: "button", text: "✅ " + t("check") });
    go.addEventListener("click", function () {
      go.disabled = true; go.textContent = t("checking"); msg.style.display = "none";
      Object.keys(chEls).forEach(function (k) { chEls[k].classList.remove("miss"); });
      api("?action=participate", { method: "POST", body: { id: g.id } }).then(function (r) {
        go.disabled = false; go.textContent = "✅ " + t("check");
        if (r && r.ok) {
          haptic("success");
          msg.className = "gw-ok"; msg.textContent = t("done"); msg.style.display = "block";
          setTimeout(function () { if (ov && ov.parentNode) ov.parentNode.removeChild(ov); refresh(true).then(function () { openSheet(); }); }, 900);
          return;
        }
        haptic("error");
        msg.className = "gw-err"; msg.style.display = "block";
        if (r && r.missing && r.missing.length) {
          msg.textContent = t("notJoined") + " " + r.missing.map(function (m) { return m.title; }).join(", ");
          r.missing.forEach(function (m) { if (chEls[m.title]) chEls[m.title].classList.add("miss"); });
        } else {
          msg.textContent = (r && r.error) || t("verifyFail");
        }
      }).catch(function () { go.disabled = false; go.textContent = "✅ " + t("check"); msg.className = "gw-err"; msg.style.display = "block"; msg.textContent = t("verifyFail"); });
    });
    ov = h("div", { class: "gw-ov", style: "z-index:100004", onclick: function (e) { if (e.target === ov) ov.parentNode.removeChild(ov); } }, [
      h("div", { class: "gw-sheet" }, [
        h("div", { class: "gw-head" }, [h("b", { text: "🎟️ " + t("joinTitle") }), h("button", { class: "gw-x", type: "button", text: "✕", onclick: function () { ov.parentNode.removeChild(ov); } })]),
        h("div", { class: "gw-desc", text: t("joinRules") }),
        list,
        h("div", { class: "gw-rules" }, [
          h("div", { text: "⚠ " + t("rule1") }), h("div", { text: "⚠ " + t("rule2") }), h("div", { text: "⚠ " + t("rule3") })
        ]),
        msg, go
      ])
    ]);
    document.body.appendChild(ov);
  }

  /* ------------------------------------------------------------------ winner popup */
  function setBalanceDom(b) {
    try {
      var whole = Math.floor(Number(b) || 0), f = whole.toLocaleString();
      var el = document.getElementById("balanceAmount"); if (el) el.innerHTML = f + '<span class="cents">.00</span>';
      el = document.getElementById("liveBalanceTag"); if (el) el.textContent = f;
      Array.prototype.forEach.call(document.querySelectorAll(".ticker-balance"), function (n) { n.textContent = f; });
      el = document.getElementById("walletVaultNum"); if (el) el.innerHTML = f + '<span class="cents">.00</span>';
      var rate = (typeof window.COIN_USD === "number" && window.COIN_USD > 0) ? window.COIN_USD : 0.00003;
      el = document.getElementById("balanceUsd"); if (el) el.textContent = "$" + (whole * rate).toFixed(2);
      el = document.getElementById("walletVaultUsd"); if (el) el.textContent = "≈ $" + (whole * rate).toFixed(2) + " USDT";
    } catch (e) {}
  }
  function showWin(p, next) {
    if (S.shown[p.gid]) return next && next();
    S.shown[p.gid] = true;
    haptic("success");
    var conf = [];
    var colors = ["#ff4f81", "#ffd24a", "#20e3b2", "#5b7cff", "#ff9a3c"];
    for (var i = 0; i < 18; i++) {
      conf.push(h("span", { class: "gw-conf", style: "left:" + (Math.random() * 96) + "%;background:" + colors[i % 5] + ";animation-delay:" + (Math.random() * 2.4).toFixed(2) + "s;animation-duration:" + (2 + Math.random() * 1.6).toFixed(2) + "s" }));
    }
    var ov;
    var btn = h("button", { class: "gw-btn", type: "button", text: t("collect") });
    btn.addEventListener("click", function () {
      api("?action=ack_popup", { method: "POST", body: { gid: p.gid } }).catch(function () {});
      if (S.balance !== null) { setBalanceDom(S.balance); }
      if (ov && ov.parentNode) ov.parentNode.removeChild(ov);
      if (next) next();
    });
    ov = h("div", { class: "gw-ov center", style: "z-index:100002" }, [
      h("div", { class: "gw-win" }, conf.concat([
        h("div", { class: "trophy", text: p.rank <= 3 ? ["🥇", "🥈", "🥉"][p.rank - 1] : "🏆" }),
        h("h2", { text: t("congrats") }),
        h("p", { text: t("youWon") }),
        h("p", { text: p.title, style: "color:var(--text,#0e2029);margin-top:2px" }),
        h("div", { class: "gw-rank" }, [document.createTextNode(t("position")), h("b", { text: "#" + p.rank }), document.createTextNode(t("of") + " " + p.winners)]),
        h("div", { class: "gw-got", text: t("youGot") }),
        h("div", { class: "gw-amt" }, [h("span", { class: "n", text: "+" + fmt(p.reward) }), document.createTextNode(" 🪙")]),
        h("p", { text: t("coins") + " (~$" + usd(p.reward) + ")", style: "margin-bottom:14px" }),
        btn
      ]))
    ]);
    document.body.appendChild(ov);
  }
  function showPopups() {
    var q = (S.popups || []).filter(function (p) { return !S.shown[p.gid]; });
    // winner celebration first, then the "Giveaway is LIVE" announcement
    (function step() { var p = q.shift(); if (p) showWin(p, step); else announce(); })();
  }

  /* ------------------------------------------------------------------ "Giveaway is LIVE" announcement */
  var CAT_ICON = { referral: "👥", miner: "⛏️", lottery: "🎰", ads: "📺", deposit: "💎" };
  var TAB_OF = { referral: "tab-invite", miner: "tab-mining", ads: "tab-earn" };
  function goTab(tab) {
    try { var nav = document.querySelector('button[data-tab="' + tab + '"]'); if (nav) nav.click(); } catch (e) {}
  }
  /** What JOIN does: channel condition not met -> join popup; otherwise take the user to where it is won. */
  function joinAction(g) {
    if (g.channelsRequired && !g.my.joined) return openJoin(g);
    if (g.my.joined && g.channelsRequired && g.category === "lottery") return openSheet();
    if (g.category === "deposit") return goDeposit();
    if (TAB_OF[g.category]) return goTab(TAB_OF[g.category]);
    openSheet();
  }
  var annEl = null;
  function closeAnn() { if (annEl && annEl.parentNode) annEl.parentNode.removeChild(annEl); annEl = null; }
  function announce() {
    var fresh = liveList().filter(function (g) { return !S.announced[g.id]; });
    if (!fresh.length || annEl) return;
    fresh.forEach(function (g) { S.announced[g.id] = true; });
    var rows = fresh.map(function (g) {
      var needs = g.channelsRequired && !g.my.joined;
      var isDone = g.channelsRequired && g.my.joined;
      var btn = h("button", { class: "gw-btn sm" + (isDone ? " done" : ""), type: "button", text: isDone ? t("joinedLbl") : t("participate") });
      if (!isDone) btn.addEventListener("click", function () { closeAnn(); joinAction(g); });
      else btn.addEventListener("click", function () { closeAnn(); openSheet(); });
      return h("div", { class: "gw-arow" }, [
        h("div", { class: "i", text: CAT_ICON[g.category] || "🎁" }),
        h("div", { class: "m" }, [
          h("b", { text: g.title }),
          h("span", { text: t("act_" + g.category) }),
          h("em", { text: "🪙 " + fmt(g.totalReward) + " (~$" + usd(g.totalReward) + ")  ·  " + t("endsIn") + " " + clock(g.endAt - nowSrv()).replace(/:\d\d$/, "") })
        ]),
        btn
      ]);
    });
    annEl = h("div", { class: "gw-ov center", style: "z-index:100001", onclick: function (e) { if (e.target === annEl) closeAnn(); } }, [
      h("div", { class: "gw-ann" }, [
        h("div", { class: "big", text: "🎁" }),
        h("h2", { text: t("annTitle") }),
        h("div", { class: "sub", text: fresh.length > 1 ? t("annSub") : t("annOne") }),
        h("div", {}, rows),
        h("button", { class: "gw-later", type: "button", text: t("later"), onclick: closeAnn })
      ])
    ]);
    document.body.appendChild(annEl);
    haptic("success");
  }

  /* ------------------------------------------------------------------ data */
  function schedule() {
    if (S.timer) { clearTimeout(S.timer); S.timer = null; }
    var n = nowSrv(), next = Infinity;
    S.gws.forEach(function (g) {
      var e = g.startAt > n ? g.startAt : g.endAt;
      if (e > n && e < next) next = e;
    });
    if (S.nextStart && S.nextStart > n && S.nextStart < next) next = S.nextStart; // a giveaway that has not started yet
    if (next === Infinity) return;
    var delay = Math.min(next - n + 1200, 2147000000);
    S.timer = setTimeout(function () { refresh(true).then(showPopups); }, delay);
  }
  function refresh(force) {
    if (!force && Date.now() - S.lastFetch < 20000) return Promise.resolve();
    S.lastFetch = Date.now();
    return api("").then(function (r) {
      if (!r || r.__status !== 200) return;
      S.gws = r.giveaways || [];
      S.offset = (Number(r.serverNow) || Date.now()) - Date.now();
      S.popups = r.popups || [];
      S.nextStart = r.nextStart || null;
      if (typeof r.balance === "number") S.balance = r.balance;
      updateFab();
      schedule();
    }).catch(function () {});
  }

  /* ------------------------------------------------------------------ start */
  function appReady() {
    var el = document.getElementById("appLoadingScreen");
    if (!el) return true;
    var cs = window.getComputedStyle(el);
    return cs.display === "none" || cs.visibility === "hidden" || Number(cs.opacity) < 0.05 || el.offsetParent === null && cs.position !== "fixed";
  }
  function start() {
    injectStyle();
    var lastLang = lang();
    function checkLangChange() {
      var cur = lang();
      if (cur !== lastLang) {
        lastLang = cur;
        refreshLangUi();
      }
    }
    var lm = document.getElementById("languageModal");
    if (lm) {
      lm.addEventListener("click", function (e) {
        if (e.target && e.target.closest && e.target.closest(".lang-option-pill")) {
          setTimeout(checkLangChange, 40);
        }
      });
      if (typeof MutationObserver === "function") {
        try {
          new MutationObserver(function () { setTimeout(checkLangChange, 20); })
            .observe(lm, { subtree: true, attributes: true, attributeFilter: ["class"] });
        } catch (e) {}
      }
    }
    var tries = 0;
    var wait = setInterval(function () {
      tries++;
      checkLangChange();
      if (appReady() || tries > 40) {
        clearInterval(wait);
        refresh(true).then(showPopups);
      }
    }, 500);
    document.addEventListener("visibilitychange", function () {
      if (!document.hidden && Date.now() - S.lastFetch > 120000) refresh(true).then(showPopups);
    });
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start); else start();
})();
