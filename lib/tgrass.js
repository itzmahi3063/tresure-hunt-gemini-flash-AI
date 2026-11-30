// Tgrass Bot Integration (Node.js / Vercel Serverless & VPS)
// Note: Sending a manually chosen `lang` instead of the user's real Telegram `language_code`
// may violate Tgrass terms of service.

const TGRASS_API_URL = "https://tgrass.space/offers";
const TGRASS_TIMEOUT_MS = 8000; // Max 8 seconds per request
const TGRASS_CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes MongoDB TTL cache
const TGRASS_REWARD = 60; // Pending balance reward per completed check
const REWARD_COOLDOWN_MS = 24 * 60 * 60 * 1000; // 24h double-reward protection

const TGRASS_LANGUAGES = [
  { code: "ru", label: "Русский" },
  { code: "uk", label: "Українська" },
  { code: "uz", label: "O'zbek" },
  { code: "kk", label: "Қазақша" },
  { code: "be", label: "Беларуская" },
  { code: "en", label: "English" },
  { code: "de", label: "Deutsch" },
  { code: "fr", label: "Français" },
  { code: "es", label: "Español" },
  { code: "pt", label: "Português" },
  { code: "tr", label: "Türkçe" },
  { code: "id", label: "Indonesia" },
  { code: "ar", label: "العربية" },
  { code: "fa", label: "فارسی" },
  { code: "hi", label: "हिन्दी" },
  { code: "bn", label: "বাংলা" }
];

let cacheIndexPromise = null;

async function ensureTgrassCacheIndex(db) {
  if (!db) return;
  if (!cacheIndexPromise) {
    cacheIndexPromise = (async () => {
      try {
        const col = db.collection("tgrass_cache");
        await Promise.all([
          col.createIndex({ telegramId: 1 }, { unique: true }),
          col.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 })
        ]);
      } catch (e) {
        console.warn("[Tgrass] Cache index notice:", e && e.message ? e.message : e);
      }
    })();
  }
  return cacheIndexPromise;
}

/**
 * Call POST https://tgrass.space/offers with 8s timeout.
 * Reads TGRASS_API_KEY strictly from process.env (never hardcoded, never logged).
 * Uses only `status`, `offers`, `link`, `type` from Tgrass response.
 */
async function fetchTgrassOffers(tgUser, lang) {
  const apiKey = (process.env.TGRASS_API_KEY || "").trim();
  if (!apiKey) {
    console.warn("[Tgrass] TGRASS_API_KEY is not set in environment.");
    return { ok: false, httpStatus: 0, error: "Service configuration missing." };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TGRASS_TIMEOUT_MS);

  try {
    const payload = {
      tg_user_id: Number(tgUser && tgUser.id),
      tg_login: (tgUser && tgUser.username) ? String(tgUser.username) : undefined,
      lang: String(lang || "en"),
      is_premium: Boolean(tgUser && tgUser.is_premium)
    };

    const res = await fetch(TGRASS_API_URL, {
      method: "POST",
      headers: {
        "Accept": "application/json",
        "Content-Type": "application/json",
        "Auth": apiKey
      },
      body: JSON.stringify(payload),
      signal: controller.signal
    });

    const rawText = await res.text();
    let data = null;
    try {
      data = JSON.parse(rawText);
    } catch (parseErr) {
      console.warn("[Tgrass] Non-JSON response:", { lang, httpStatus: res.status });
      return { ok: false, httpStatus: res.status, error: "Invalid response from task provider." };
    }

    // Log status code and response JSON (API key is never logged)
    console.log("[Tgrass]", { lang, httpStatus: res.status, data });

    if (!res.ok) {
      return { ok: false, httpStatus: res.status, data, error: "Task provider returned an error." };
    }

    const status = data && typeof data.status === "string" ? data.status : "";
    const offers = (data && Array.isArray(data.offers))
      ? data.offers
          .filter((o) => o && typeof o.link === "string" && o.link)
          .map((o) => ({
            offer_id: o.offer_id !== undefined ? o.offer_id : null,
            link: o.link,
            type: o.type ? String(o.type) : "task"
          }))
      : [];

    return { ok: true, httpStatus: res.status, status, offers };
  } catch (err) {
    const isTimeout = err && err.name === "AbortError";
    console.warn("[Tgrass] Request error:", { lang, timeout: isTimeout, message: err && err.message ? err.message : String(err) });
    return {
      ok: false,
      httpStatus: 0,
      error: isTimeout ? "Task check timed out. Please try again." : "Network error while checking tasks."
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Probe all 10 languages in parallel via Promise.all.
 * Uses MongoDB `tgrass_cache` (5-minute TTL) unless `bypassCache` is true.
 */
async function probeAllLanguages(db, tgUser, { bypassCache = false } = {}) {
  const tid = String(tgUser.id);

  if (db && !bypassCache) {
    try {
      await ensureTgrassCacheIndex(db);
      const cached = await db.collection("tgrass_cache").findOne({
        telegramId: tid,
        expiresAt: { $gt: new Date() }
      });
      if (cached && Array.isArray(cached.results)) {
        return { fromCache: true, results: cached.results };
      }
    } catch (e) {}
  }

  const results = await Promise.all(
    TGRASS_LANGUAGES.map(async (langObj) => {
      const res = await fetchTgrassOffers(tgUser, langObj.code);
      const available = Boolean(res.ok && res.status === "not_ok" && res.offers.length > 0);
      return {
        code: langObj.code,
        label: langObj.label,
        ok: res.ok,
        status: res.status || "",
        available,
        count: available ? res.offers.length : 0,
        offers: available ? res.offers : [],
        error: res.error || null
      };
    })
  );

  // Put languages with available tasks FIRST (highest count first)
  results.sort((a, b) => {
    if (a.available !== b.available) return a.available ? -1 : 1;
    return (b.count || 0) - (a.count || 0);
  });

  if (db && !bypassCache) {
    try {
      await ensureTgrassCacheIndex(db);
      await db.collection("tgrass_cache").updateOne(
        { telegramId: tid },
        {
          $set: {
            telegramId: tid,
            results,
            updatedAt: new Date(),
            expiresAt: new Date(Date.now() + TGRASS_CACHE_TTL_MS)
          }
        },
        { upsert: true }
      );
    } catch (e) {}
  }

  return { fromCache: false, results };
}

function buildLanguageMenuKeyboard(results) {
  const rows = [];
  for (let i = 0; i < results.length; i += 2) {
    const pair = results.slice(i, i + 2).map((r) => ({
      text: r.available ? `${r.label} ✅ (${r.count} task)` : `${r.label} ❌`,
      callback_data: `tgrass_lang:${r.code}`
    }));
    rows.push(pair);
  }
  return rows;
}

function buildOffersKeyboard(offers) {
  const rows = offers.map((o, idx) => {
    const typeLabel = o.type ? o.type.charAt(0).toUpperCase() + o.type.slice(1) : "Task";
    return [{ text: `🔗 ${idx + 1}. Open ${typeLabel}`, url: o.link }];
  });
  rows.push([{ text: "Check ✅", callback_data: "tgrass_check" }]);
  rows.push([{ text: "⬅️ Back to Languages", callback_data: "tgrass_menu" }]);
  return rows;
}

async function handleTasksCommand(botToken, chatId, tgUser, db, sendTelegramMsg) {
  try {
    const { results } = await probeAllLanguages(db, tgUser, { bypassCache: false });
    const menuText =
      `🎯 <b>Available Tasks by Language</b>\n\n` +
      `Select a language below to view tasks and earn <b>+${TGRASS_REWARD} TREASURE</b> (pending balance):`;

    await sendTelegramMsg(botToken, chatId, menuText, {
      reply_markup: { inline_keyboard: buildLanguageMenuKeyboard(results) }
    });
  } catch (err) {
    console.error("[Tgrass] /tasks error:", err && err.message ? err.message : err);
    await sendTelegramMsg(botToken, chatId, "⚠️ Unable to load tasks right now. Please try again shortly.");
  }
}

async function handleLangCheckCommand(botToken, chatId, tgUser, db, sendTelegramMsg, isAdmin) {
  if (!isAdmin) {
    await sendTelegramMsg(botToken, chatId, "⛔ Access denied. Admin only.");
    return;
  }

  try {
    const { results } = await probeAllLanguages(db, tgUser, { bypassCache: true });
    const lines = results.map((r) => {
      if (!r.ok) return `• <b>${r.label}</b> (<code>${r.code}</code>): ⚠️ ${r.error || "Error"}`;
      if (r.available) return `• <b>${r.label}</b> (<code>${r.code}</code>): ✅ ${r.count} task(s) [status: <code>${r.status}</code>]`;
      return `• <b>${r.label}</b> (<code>${r.code}</code>): ❌ 0 tasks [status: <code>${r.status}</code>]`;
    });

    await sendTelegramMsg(
      botToken,
      chatId,
      `🔍 <b>Tgrass Live Language Check</b>\n\n${lines.join("\n")}`
    );
  } catch (err) {
    console.error("[Tgrass] /langcheck error:", err && err.message ? err.message : err);
    await sendTelegramMsg(botToken, chatId, "⚠️ Language check failed. Please try again.");
  }
}

async function handleTgrassCallback(botToken, cb, db, sendTelegramMsg, answerCallbackQuery) {
  const cbData = cb.data || "";
  const cbChatId = cb.message && cb.message.chat && cb.message.chat.id;
  const tgUser = cb.from;
  const tid = tgUser && tgUser.id ? String(tgUser.id) : "";

  if (!cbChatId || !tid) {
    await answerCallbackQuery(botToken, cb.id);
    return;
  }

  try {
    if (cbData === "tgrass_menu") {
      await answerCallbackQuery(botToken, cb.id);
      await handleTasksCommand(botToken, cbChatId, tgUser, db, sendTelegramMsg);
      return;
    }

    if (cbData.startsWith("tgrass_lang:")) {
      const langCode = cbData.slice("tgrass_lang:".length).trim();
      const langMeta = TGRASS_LANGUAGES.find((l) => l.code === langCode) || TGRASS_LANGUAGES[0];

      // Save selected language in existing users collection (field: tgrass_lang)
      if (db) {
        await db.collection("users").updateOne(
          { telegramId: tid },
          { $set: { tgrass_lang: langMeta.code } }
        ).catch(() => {});
      }

      const res = await fetchTgrassOffers(tgUser, langMeta.code);
      await answerCallbackQuery(botToken, cb.id);

      if (!res.ok) {
        await sendTelegramMsg(botToken, cbChatId, `⚠️ ${res.error || "Could not load tasks. Please try again."}`);
        return;
      }

      if (res.status === "ok" || res.offers.length === 0) {
        await sendTelegramMsg(
          botToken,
          cbChatId,
          `✅ No pending tasks found for <b>${langMeta.label}</b> right now. Try another language!`,
          { reply_markup: { inline_keyboard: [[{ text: "⬅️ Back to Languages", callback_data: "tgrass_menu" }]] } }
        );
        return;
      }

      const msg =
        `📋 <b>${langMeta.label} Tasks (${res.offers.length})</b>\n\n` +
        `Complete all tasks below, then tap <b>Check ✅</b> to receive <b>+${TGRASS_REWARD} TREASURE</b> in your pending balance:`;

      await sendTelegramMsg(botToken, cbChatId, msg, {
        reply_markup: { inline_keyboard: buildOffersKeyboard(res.offers) }
      });
      return;
    }

    if (cbData === "tgrass_check") {
      if (!db) {
        await answerCallbackQuery(botToken, cb.id, "Database unavailable. Try again.", true);
        return;
      }

      const usersCol = db.collection("users");
      const userDoc = await usersCol.findOne({ telegramId: tid });
      const savedLang = (userDoc && userDoc.tgrass_lang) ? String(userDoc.tgrass_lang) : "en";

      const res = await fetchTgrassOffers(tgUser, savedLang);
      if (!res.ok) {
        await answerCallbackQuery(botToken, cb.id);
        await sendTelegramMsg(botToken, cbChatId, `⚠️ ${res.error || "Verification failed. Please try again."}`);
        return;
      }

      if (res.status === "ok") {
        const now = Date.now();
        const cutoff = now - REWARD_COOLDOWN_MS;

        // Atomic double-reward protection: only credits once per 24h even on concurrent clicks
        const rewardUpdate = await usersCol.findOneAndUpdate(
          {
            telegramId: tid,
            $or: [
              { tgrass_rewarded_at: { $exists: false } },
              { tgrass_rewarded_at: null },
              { tgrass_rewarded_at: { $lte: cutoff } }
            ]
          },
          {
            $inc: { pending_balance: TGRASS_REWARD },
            $set: { tgrass_rewarded_at: now }
          },
          { returnDocument: "after" }
        );

        const updatedUser = rewardUpdate && (rewardUpdate.value !== undefined ? rewardUpdate.value : rewardUpdate);
        if (!updatedUser) {
          await answerCallbackQuery(botToken, cb.id, "Reward already claimed!", true);
          await sendTelegramMsg(
            botToken,
            cbChatId,
            `ℹ️ You have already claimed your task reward within the last 24 hours.`
          );
          return;
        }

        // Clear cached language probe for this user after completion
        await db.collection("tgrass_cache").deleteOne({ telegramId: tid }).catch(() => {});

        await answerCallbackQuery(botToken, cb.id, `+${TGRASS_REWARD} Pending Balance!`, false);
        await sendTelegramMsg(
          botToken,
          cbChatId,
          `🎉 <b>Tasks Completed!</b>\n\n` +
          `<b>+${TGRASS_REWARD} TREASURE Coins</b> added to your <b>Pending Balance</b>!\n` +
          `💰 Pending Balance: <b>${Number(updatedUser.pending_balance || TGRASS_REWARD).toLocaleString()} TREASURE</b>`
        );
        return;
      }

      // status === "not_ok" -> tasks not finished yet
      await answerCallbackQuery(botToken, cb.id, "Tasks not completed yet!", true);
      if (res.offers.length > 0) {
        await sendTelegramMsg(
          botToken,
          cbChatId,
          `⏳ Tasks are not completed yet. Please complete all links below and tap <b>Check ✅</b> again:`,
          { reply_markup: { inline_keyboard: buildOffersKeyboard(res.offers) } }
        );
      } else {
        await sendTelegramMsg(
          botToken,
          cbChatId,
          `⏳ Tasks are not completed yet. Please complete all tasks and tap <b>Check ✅</b> again.`
        );
      }
    }
  } catch (err) {
    console.error("[Tgrass] Callback error:", err && err.message ? err.message : err);
    await answerCallbackQuery(botToken, cb.id, "Something went wrong.", true).catch(() => {});
    await sendTelegramMsg(botToken, cbChatId, "⚠️ Something went wrong. Please try again.").catch(() => {});
  }
}

module.exports = {
  TGRASS_REWARD,
  TGRASS_LANGUAGES,
  fetchTgrassOffers,
  probeAllLanguages,
  handleTasksCommand,
  handleLangCheckCommand,
  handleTgrassCallback
};
