/**
 * HOOCOOH Miner Constants
 * Modeled after NEWTUBE-TON architecture for Velocity Gates & TTL Auto-Cleanup.
 */

// --------------------------------------------------------------------------
// 1. SIGNUP & REFERRAL VELOCITY CONSTANTS
// --------------------------------------------------------------------------

// Raw-IP signup velocity lock (direct defense against automated multi-account farms).
// 6+ new accounts from one IP inside 3 minutes flags accounts and alerts the admin.
const IP_SIGNUP_VELOCITY_WINDOW_MS = 3 * 60 * 1000; // 3 minutes
const IP_SIGNUP_VELOCITY_THRESHOLD = 6;              // 6+ new accounts inside window

// Referral signup velocity lock.
// 20+ referral signups under one referrer within 2 minutes flags referrer for review.
const REFERRAL_VELOCITY_WINDOW_MS = 2 * 60 * 1000;   // 2 minutes
const REFERRAL_VELOCITY_THRESHOLD = 20;              // 20+ signups inside window

// Device / IP account switch cooldown (closing rapid-loop account switching)
const SWITCH_COOLDOWN_HOURS = 24;                    // 24 hours cooldown

// Ad and task anti-spam cooldowns (NEWTUBE-TON architecture)
const AD_COOLDOWN_SECONDS = 10;                      // 10s cooldown
const TASK_COOLDOWN_SECONDS = 8;                     // 8s cooldown

// --------------------------------------------------------------------------
// 2. MONGODB TTL (TIME-TO-LIVE) SECONDS
// --------------------------------------------------------------------------

// Inactive dead accounts: 90 days without opening the app auto-cleans user doc
const USER_INACTIVITY_TTL_SECONDS = 90 * 24 * 60 * 60; // only used as the "ghost inactive" window by lib/ttlManager.js (never deletes users with value)

// Confirmed banned accounts: Suspensions are permanent and NEVER deleted so hackers can never return
const USER_BANNED_TTL_SECONDS = null; // No TTL deletion for banned records

// 100% Completed tasks auto-cleanup: exactly 24 hours after reaching 100% completion
const TASK_COMPLETION_PURGE_MS = 24 * 60 * 60 * 1000; // 24 hours (86,400,000ms)
const TASK_COMPLETION_PURGE_SECONDS = 24 * 60 * 60;   // 86,400s
const USER_TASK_COMPLETED_TTL_DAYS = 1; // 24 hours legacy alias

// Tasks created by USERS (creatorId !== "admin"): after 100% completion the task stays as history for 2 days, then TTL removes it.
// Admin-created tasks keep the original 24 hour window.
const USER_TASK_COMPLETION_PURGE_MS = 2 * 24 * 60 * 60 * 1000; // 2 days
function getTaskPurgeWindowMs(task) {
  const c = task && task.creatorId;
  const isUserTask = c !== undefined && c !== null && c !== "" && String(c) !== "admin";
  return isUserTask ? USER_TASK_COMPLETION_PURGE_MS : TASK_COMPLETION_PURGE_MS;
}

// Withdrawals beyond the latest MAX_USER_WITHDRAWAL_HISTORY are NOT deleted instantly any more:
// they get purgeAt = now + this window and MongoDB TTL removes them (default 24h, env WITHDRAWAL_EXCESS_TTL_HOURS).
const WITHDRAWAL_EXCESS_PURGE_MS = Math.max(1, Number(process.env.WITHDRAWAL_EXCESS_TTL_HOURS) || 24) * 60 * 60 * 1000;

// Maximum withdrawal history records kept per user: 5 records (oldest records beyond 5 are purged)
const MAX_USER_WITHDRAWAL_HISTORY = 5;

// Rejected withdrawals: 90 days audit window, then cleaned. Completed/Pending are NEVER deleted.
const WITHDRAWAL_REJECTED_TTL_SECONDS = 90 * 24 * 60 * 60; // 7,776,000s (90 days)

// Device / IP Registry: 120 days rolling TTL based on lastSeenAt
const IP_REGISTRY_TTL_SECONDS = 120 * 24 * 60 * 60;   // 10,368,000s (120 days)

// IP signup velocity rolling history: 24 hours TTL
const IP_VELOCITY_TTL_SECONDS = 24 * 60 * 60;          // 86,400s (1 day)

// Captcha tokens & challenges: 10 minutes TTL
const CAPTCHA_TTL_SECONDS = 600;                       // 600s (10 minutes)

// User verification codes: 1 hour TTL
const VERIFICATION_CODES_TTL_SECONDS = 3600;           // 3,600s (1 hour)

// Broadcast deliveries: 30 days TTL
const BROADCAST_DELIVERIES_TTL_SECONDS = 30 * 24 * 60 * 60; // 2,592,000s (30 days)

// Admin session / transient states: 1 hour TTL
const ADMIN_STATE_TTL_SECONDS = 3600;                  // 3,600s (1 hour)

module.exports = {
  IP_SIGNUP_VELOCITY_WINDOW_MS,
  IP_SIGNUP_VELOCITY_THRESHOLD,
  REFERRAL_VELOCITY_WINDOW_MS,
  REFERRAL_VELOCITY_THRESHOLD,
  SWITCH_COOLDOWN_HOURS,
  AD_COOLDOWN_SECONDS,
  TASK_COOLDOWN_SECONDS,
  USER_INACTIVITY_TTL_SECONDS,
  USER_BANNED_TTL_SECONDS,
  USER_TASK_COMPLETED_TTL_DAYS,
  TASK_COMPLETION_PURGE_MS,
  TASK_COMPLETION_PURGE_SECONDS,
  USER_TASK_COMPLETION_PURGE_MS,
  getTaskPurgeWindowMs,
  WITHDRAWAL_EXCESS_PURGE_MS,
  MAX_USER_WITHDRAWAL_HISTORY,
  WITHDRAWAL_REJECTED_TTL_SECONDS,
  IP_REGISTRY_TTL_SECONDS,
  IP_VELOCITY_TTL_SECONDS,
  CAPTCHA_TTL_SECONDS,
  VERIFICATION_CODES_TTL_SECONDS,
  BROADCAST_DELIVERIES_TTL_SECONDS,
  ADMIN_STATE_TTL_SECONDS
};
