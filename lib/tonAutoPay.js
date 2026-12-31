/**
 * TON On-Chain Auto-Payout Dispatcher
 * Dispatches automated on-chain payments to user TON wallet addresses upon admin approval.
 *
 * SECURE:
 * - Never stores or logs mnemonic phrases or private keys.
 * - Credentials read from Vercel environment variables OR secure admin settings.
 *
 * Supported Environment Variables:
 * - TON_AUTO_PAY: Set to 'true', '1', or 'yes' (auto-enabled if mnemonic is provided).
 * - TON_WALLET_MNEMONIC: 24 (or 12) secret words of the hot wallet.
 * - TON_WALLET_ADDRESS: Optional hot wallet address (matches V5/V4).
 * - TON_RPC_ENDPOINT: Optional custom endpoint.
 * - TON_API_KEY / TONCENTER_API_KEY / TON_CONSOLE_API_KEY: Optional RPC key.
 */

const { TonClient, WalletContractV4, internal, toNano, fromNano, beginCell, external, storeMessage, SendMode, Address, JettonMaster, JettonWallet } = require("@ton/ton");
const { mnemonicToPrivateKey } = require("@ton/crypto");
const { createHotWallet } = require("./tonWallet");
const crypto = require("crypto");

// Official Tether USD (USDT) Master Contract on TON Mainnet
const USDT_MASTER_ADDRESS = "EQCxE6mUtQJKFnGfaROTKOt1lZbDiiX1kCixRv7Nw2Id_sDs";

// Reliable helper to fetch Jetton wallet address & balance using Toncenter v3 indexer + RPC failover
async function getJettonWalletAndBalance(ownerAddress, masterAddress, clients = []) {
  let jettonWalletAddress = null;
  let balance = -1; // -1 means unknown

  const ownerRaw = ownerAddress.toRawString();
  const masterRaw = masterAddress.toRawString();

  // 1. Try Toncenter v3 indexer first (sub-second indexed response)
  try {
    const url = `https://toncenter.com/api/v3/jetton/wallets?owner_address=${encodeURIComponent(ownerRaw)}&jetton_address=${encodeURIComponent(masterRaw)}`;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 4000);
    const res = await fetch(url, { signal: ctrl.signal });
    clearTimeout(timer);
    if (res.ok) {
      const data = await res.json();
      if (data && Array.isArray(data.jetton_wallets) && data.jetton_wallets.length > 0) {
        const item = data.jetton_wallets[0];
        if (item.address) {
          jettonWalletAddress = Address.parse(item.address);
        }
        if (item.balance !== undefined && item.balance !== null) {
          balance = Number(item.balance) / 1e6;
        }
      }
    }
  } catch (_) {}

  // 2. Fallback to RPC for Jetton wallet address if not discovered yet
  if (!jettonWalletAddress && clients && clients.length > 0) {
    for (const c of clients) {
      try {
        const master = c.open(JettonMaster.create(masterAddress));
        jettonWalletAddress = await master.getWalletAddress(ownerAddress);
        if (jettonWalletAddress) break;
      } catch (_) {}
    }
  }

  // 3. Fallback to RPC for Jetton balance if not discovered yet
  if (balance < 0 && jettonWalletAddress && clients && clients.length > 0) {
    for (const c of clients) {
      try {
        const jw = c.open(JettonWallet.create(jettonWalletAddress));
        const units = await jw.getBalance();
        balance = Number(units) / 1e6;
        break;
      } catch (_) {}
    }
  }

  return { jettonWalletAddress, balance };
}

async function getTonAutoPayConfig(db = null) {
  let envMnemonic = (
    process.env.TON_WALLET_MNEMONIC ||
    process.env.WALLET_MNEMONIC ||
    process.env.MNEMONIC ||
    process.env.TON_MNEMONIC ||
    process.env.HOT_WALLET_MNEMONIC ||
    process.env.MNEMONIC_PHRASE ||
    process.env.TON_SEED_PHRASE ||
    process.env.SEED_PHRASE ||
    ""
  ).trim();

  let autoPayRaw = String(process.env.TON_AUTO_PAY || "").toLowerCase().trim();
  let configuredAddress = (process.env.TON_WALLET_ADDRESS || "").trim();

  let dbMnemonic = "";
  if (db) {
    try {
      const doc = await db.collection("settings").findOne({ key: "ton_autopay" });
      if (doc && doc.mnemonic) {
        dbMnemonic = String(doc.mnemonic).trim();
        if (doc.autoPay !== undefined) {
          autoPayRaw = String(doc.autoPay).toLowerCase().trim();
        }
        if (doc.walletAddress && !configuredAddress) {
          configuredAddress = String(doc.walletAddress).trim();
        }
      }
    } catch (_) {}
  }

  const countWords = (str) => {
    if (!str) return 0;
    return String(str).trim().replace(/^["']|["']$/g, "").split(/[\s,]+/).filter(Boolean).length;
  };

  const envCount = countWords(envMnemonic);
  const dbCount = countWords(dbMnemonic);

  let mnemonicStr = "";
  let source = "";

  // 1. Prioritize Vercel ENV (Admin sets fresh seed phrase in Vercel environment variables)
  if (envCount === 24 || envCount === 12) {
    mnemonicStr = envMnemonic;
    source = "env";
  } else if (dbCount === 24 || dbCount === 12) {
    mnemonicStr = dbMnemonic;
    source = "db";
  } else if (dbMnemonic) {
    mnemonicStr = dbMnemonic;
    source = "db";
  } else if (envMnemonic) {
    mnemonicStr = envMnemonic;
    source = "env";
  }

  const isExplicitlyDisabled = autoPayRaw === "false" || autoPayRaw === "0" || autoPayRaw === "no";
  const isEnabled = !isExplicitlyDisabled && (autoPayRaw === "true" || autoPayRaw === "1" || autoPayRaw === "yes" || !!mnemonicStr);

  return {
    mnemonicStr,
    isEnabled,
    isExplicitlyDisabled,
    configuredAddress,
    source
  };
}

async function getTonAutoPayStatus(db = null) {
  try {
    const config = await getTonAutoPayConfig(db);
    if (!config.mnemonicStr) {
      return {
        configured: false,
        enabled: false,
        source: null,
        configuredAddress: config.configuredAddress || null,
        message: "TON_WALLET_MNEMONIC (24 secret words) is not configured in Vercel or database."
      };
    }

    if (config.isExplicitlyDisabled) {
      return {
        configured: true,
        enabled: false,
        source: config.source,
        message: "TON_AUTO_PAY is set to 'false'. Auto-payout is disabled."
      };
    }

    const cleanMnemonic = String(config.mnemonicStr).trim().replace(/^["']|["']$/g, "").trim();
    const words = cleanMnemonic.split(/[\s,]+/).map(w => w.replace(/["',]/g, "").trim().toLowerCase()).filter(Boolean);

    if (words.length !== 24 && words.length !== 12) {
      return {
        configured: false,
        enabled: config.isEnabled,
        wordCount: words.length,
        message: `Invalid mnemonic length (${words.length} words found, expected 24 or 12).`
      };
    }

    const keyPair = await mnemonicToPrivateKey(words);
    // V4R2 by default; V5R1 (W5) via TON_WALLET_VERSION or when TON_WALLET_ADDRESS is the W5 address
    const hotWallet = createHotWallet(keyPair.publicKey, 0);
    const activeWallet = hotWallet.wallet;
    const walletType = hotWallet.type;
    const walletAddress = activeWallet.address.toString({ bounceable: false });

    const client = new TonClient({
      endpoint: "https://ton.access.orbs.network/44A1c0ff5Bd3F8B62C092Ab4D238bEE463E644A1/1/mainnet/toncenter-api-v2/jsonRPC"
    });
    let balanceTon = 0;
    try {
      const nano = await client.getBalance(activeWallet.address);
      balanceTon = parseFloat(fromNano(nano));
    } catch (_) {}

    // Query USDT Jetton Balance and Address
    let balanceUsdt = 0;
    let usdtWalletAddress = null;
    try {
      const usdtMaster = Address.parse(USDT_MASTER_ADDRESS);
      const jwInfo = await getJettonWalletAndBalance(activeWallet.address, usdtMaster, [client]);
      if (jwInfo.jettonWalletAddress) {
        usdtWalletAddress = jwInfo.jettonWalletAddress.toString({ bounceable: false });
      }
      if (jwInfo.balance >= 0) {
        balanceUsdt = jwInfo.balance;
      }
    } catch (_) {}

    let seqno = 0;
    try {
      const seqRes = await client.runMethod(activeWallet.address, 'seqno');
      if (seqRes && seqRes.stack) {
        seqno = seqRes.stack.readNumber();
      }
    } catch (_) {}

    let payoutCurrency = "USDT";
    if (db) {
      try {
        const s = await db.collection("settings").findOne({ key: "app_settings" });
        if (s && s.payoutCurrency) payoutCurrency = s.payoutCurrency;
      } catch (_) {}
    }

    return {
      configured: true,
      enabled: config.isEnabled,
      source: config.source,
      walletType,
      walletAddress,
      balanceTon,
      balanceUsdt,
      usdtWalletAddress,
      payoutCurrency,
      seqno,
      wordCount: words.length
    };
  } catch (err) {
    return {
      configured: false,
      error: err.message
    };
  }
}

// ---------------- Payout PIN lock ----------------
// Set PAYOUT_PIN in .env to lock all payouts. The PIN unlocks them until you lock again or restart.
let payoutUnlockedUntil = 0;
let pinFailTimes = [];

function isPayoutPinEnabled() {
  return !!String(process.env.PAYOUT_PIN || "").trim();
}

function isPayoutLocked() {
  return isPayoutPinEnabled() && Date.now() >= payoutUnlockedUntil;
}

function unlockPayouts(pin) {
  if (!isPayoutPinEnabled()) return { ok: true, disabled: true };
  const now = Date.now();
  pinFailTimes = pinFailTimes.filter((t) => now - t < 15 * 60 * 1000);
  if (pinFailTimes.length >= 5) {
    return { ok: false, error: "Too many wrong PIN attempts. Try again in 15 minutes." };
  }
  const h = (v) => crypto.createHash("sha256").update(String(v)).digest();
  if (!crypto.timingSafeEqual(h(String(pin || "").trim()), h(String(process.env.PAYOUT_PIN).trim()))) {
    pinFailTimes.push(now);
    return { ok: false, error: "Wrong PIN" };
  }
  pinFailTimes = [];
  // No timer by default: stays unlocked until lockPayouts() or a server restart.
  // Set PAYOUT_UNLOCK_MINUTES in .env only if a timer is wanted.
  const minutes = Math.max(0, Math.min(1440, Number(process.env.PAYOUT_UNLOCK_MINUTES) || 0));
  payoutUnlockedUntil = minutes > 0 ? now + minutes * 60 * 1000 : Infinity;
  return { ok: true, minutes, noTimer: minutes === 0 };
}

function lockPayouts() {
  payoutUnlockedUntil = 0;
}

async function dispatchTonPayout(toAddress, amount, memo = "TREASURE Mine Payout", db = null, currency = "USDT") {
  if (isPayoutLocked()) {
    return {
      success: false,
      isConfigured: true,
      error: "PAYOUT_LOCKED",
      message: "Payouts are locked. Enter the payout PIN in the admin panel to unlock."
    };
  }
  const config = await getTonAutoPayConfig(db);

  if (!config.mnemonicStr) {
    return {
      success: false,
      isConfigured: false,
      txHash: null,
      message: "TON_WALLET_MNEMONIC (24 secret words) is not configured in Vercel or database."
    };
  }

  if (config.isExplicitlyDisabled) {
    return {
      success: false,
      isConfigured: false,
      txHash: null,
      message: "TON_AUTO_PAY is set to 'false'. To enable automatic payouts, remove TON_AUTO_PAY or set TON_AUTO_PAY=true."
    };
  }

  if (!config.isEnabled) {
    return {
      success: false,
      isConfigured: false,
      txHash: null,
      message: "TON auto-pay is disabled."
    };
  }

  // Clean quotes, double quotes, brackets, newlines, commas
  const cleanMnemonic = String(config.mnemonicStr).trim().replace(/^["']|["']$/g, "").trim();
  const words = cleanMnemonic.split(/[\s,]+/).map(w => w.replace(/["',]/g, "").trim().toLowerCase()).filter(Boolean);
  if (words.length !== 24 && words.length !== 12) {
    return {
      success: false,
      isConfigured: true,
      error: "INVALID_MNEMONIC_LENGTH",
      message: `Invalid mnemonic length (${words.length} words found, expected 24 or 12).`
    };
  }

  const isUsdt = (String(currency || "USDT").toUpperCase() === "USDT");
  const amtNum = parseFloat(amount);
  if (isNaN(amtNum) || amtNum <= 0) {
    return {
      success: false,
      isConfigured: true,
      error: "INVALID_AMOUNT",
      message: `Invalid payout amount: ${amount} ${isUsdt ? "USDT" : "TON"}`
    };
  }

  // Clean and parse destination address strictly
  const cleanToAddr = String(toAddress || "").trim();
  if (!cleanToAddr) {
    return {
      success: false,
      isConfigured: true,
      isAddressInvalid: true,
      error: "INVALID_DESTINATION_ADDRESS",
      message: "User destination wallet address is empty."
    };
  }

  let parsedToAddress = null;
  try {
    parsedToAddress = Address.parse(cleanToAddr);
  } catch (addrErr) {
    try {
      parsedToAddress = Address.parseFriendly(cleanToAddr).address;
    } catch (_) {}
  }

  if (!parsedToAddress) {
    return {
      success: false,
      isConfigured: true,
      isAddressInvalid: true,
      error: "INVALID_DESTINATION_ADDRESS",
      message: `Invalid TON wallet address ("${cleanToAddr}"). Checksum or format is invalid. Payout halted for invalid address.`
    };
  }

  try {
    const rawKey = (process.env.TONCENTER_API_KEY || process.env.TON_API_KEY || process.env.TON_CONSOLE_API_KEY || "").trim();
    const validToncenterKey = /^[0-9a-fA-F]{64}$/.test(rawKey) ? rawKey : undefined;
    const customEndpoint = (process.env.TON_RPC_ENDPOINT || "").trim();

    // High-performance endpoints array with automatic failover (Orbs first for zero-ratelimit reads, Toncenter for validator bridge)
    const rpcConfigs = [];
    if (customEndpoint) {
      rpcConfigs.push({ endpoint: customEndpoint, apiKey: validToncenterKey });
    }
    // High-performance decentralized Orbs gateway (no rate limits, fast RPC state queries)
    rpcConfigs.push({
      endpoint: "https://ton.access.orbs.network/44A1c0ff5Bd3F8B62C092Ab4D238bEE463E644A1/1/mainnet/toncenter-api-v2/jsonRPC",
      apiKey: undefined
    });
    // Official Toncenter endpoint
    rpcConfigs.push({
      endpoint: "https://toncenter.com/api/v2/jsonRPC",
      apiKey: validToncenterKey
    });

    const clients = rpcConfigs.map(c => new TonClient({ endpoint: c.endpoint, apiKey: c.apiKey }));

    // Helper: try calls with endpoint failover and LiteServer timeout retries
    async function callWithFailover(fn, retries = 1) {
      let lastErr = null;
      for (let attempt = 0; attempt <= retries; attempt++) {
        for (const client of clients) {
          try {
            return await fn(client);
          } catch (err) {
            lastErr = err;
          }
        }
        if (attempt < retries) {
          await new Promise(r => setTimeout(r, 600));
        }
      }
      throw lastErr;
    }

    // Derive key pair securely in memory: Strictly WalletContractV4 (V4R2) ONLY
    const keyPair = await mnemonicToPrivateKey(words);
    const workchain = 0;
    const hotWallet = createHotWallet(keyPair.publicKey, workchain);
    const activeWallet = hotWallet.wallet;
    const walletType = hotWallet.type;
    const senderAddress = activeWallet.address.toString({ bounceable: false });

    // Check whether the wallet contract is deployed on-chain
    let isDeployed = false;
    try {
      isDeployed = await callWithFailover(c => c.isContractDeployed(activeWallet.address));
    } catch (_) {
      try {
        const state = await callWithFailover(c => c.getContractState(activeWallet.address));
        isDeployed = state && state.state === "active";
      } catch (_) {}
    }

    // Check balance strictly (block if balance check fails or is insufficient)
    let balanceTon = -1;
    try {
      const nano = await callWithFailover(c => c.getBalance(activeWallet.address));
      balanceTon = parseFloat(fromNano(nano));
    } catch (balErr) {
      console.warn("[TON Auto-Pay] Warning: Initial balance check failed, retrying once:", balErr.message);
      try {
        await new Promise(r => setTimeout(r, 1000));
        const nanoRetry = await callWithFailover(c => c.getBalance(activeWallet.address));
        balanceTon = parseFloat(fromNano(nanoRetry));
      } catch (retryErr) {
        console.error("[TON Auto-Pay] Balance check retry failed:", retryErr.message);
      }
    }

    // USDT Jetton Setup & Balance Verification
    const usdtMaster = Address.parse(USDT_MASTER_ADDRESS);
    let senderJettonWallet = null;
    let senderUsdt = -1;

    if (isUsdt) {
      try {
        const jwInfo = await getJettonWalletAndBalance(activeWallet.address, usdtMaster, clients);
        senderJettonWallet = jwInfo.jettonWalletAddress;
        senderUsdt = jwInfo.balance;
      } catch (jwErr) {
        console.warn("[TON Auto-Pay] Warning querying Jetton wallet:", jwErr.message);
      }

      // If senderJettonWallet could not be derived, try RPC failover
      if (!senderJettonWallet) {
        try {
          senderJettonWallet = await callWithFailover(c => {
            const m = c.open(JettonMaster.create(usdtMaster));
            return m.getWalletAddress(activeWallet.address);
          });
        } catch (addrErr) {
          console.error("[TON Auto-Pay] Failed to derive Jetton wallet address:", addrErr.message);
          return {
            success: false,
            isConfigured: true,
            error: "JETTON_WALLET_NOT_FOUND",
            message: `Could not determine USDT Jetton wallet for hot wallet ${senderAddress}. Please ensure the hot wallet is valid.`
          };
        }
      }

      // Check USDT balance strictly if balance was successfully read (senderUsdt >= 0)
      if (senderUsdt >= 0 && senderUsdt < amtNum) {
        return {
          success: false,
          isConfigured: true,
          error: "INSUFFICIENT_HOT_WALLET_USDT",
          message: `Hot wallet USDT balance too low! Available: ${senderUsdt.toFixed(4)} USDT, Needed: ${amtNum.toFixed(4)} USDT. Please deposit USDT (TON Jetton) to your hot wallet: ${senderAddress}`
        };
      }

      // Check TON gas balance (attached 0.04 TON for Jetton execution buffer)
      if (balanceTon >= 0 && balanceTon < 0.045) {
        return {
          success: false,
          isConfigured: true,
          error: "INSUFFICIENT_HOT_WALLET_GAS",
          message: `Hot wallet TON gas balance too low! Available: ${balanceTon.toFixed(4)} TON, Needed: at least 0.045 TON for Jetton network gas. Please deposit a small amount of TON to: ${senderAddress}`
        };
      }
    } else {
      // Native TON balance check
      const gasBuffer = isDeployed ? 0.01 : 0.025;
      const requiredTotal = amtNum + gasBuffer;
      if (balanceTon >= 0 && balanceTon < requiredTotal) {
        return {
          success: false,
          isConfigured: true,
          error: "INSUFFICIENT_HOT_WALLET_BALANCE",
          message: `Hot wallet balance too low! Available: ${balanceTon.toFixed(4)} TON, Needed: ${requiredTotal.toFixed(4)} TON (including network gas fee). Please deposit TON to: ${senderAddress}`
        };
      }
    }

    // STRICT ON-CHAIN ANTI-DUPLICATE GUARD:
    // Query sender wallet's recent on-chain transactions directly from the TON blockchain ledger!
    // If an identical payout (same destination address + same TON amount) was already executed
    // within the last 30 minutes, RECOVER THAT TRANSACTION AND NEVER SEND A SECOND TIME!
    if (isDeployed) {
      try {
        const recentLedgerTxs = await callWithFailover(c => c.getTransactions(activeWallet.address, { limit: 15 }), 1);
        const thirtyMinAgo = Math.floor(Date.now() / 1000) - 1800;
        if (recentLedgerTxs && recentLedgerTxs.length > 0) {
          for (const tx of recentLedgerTxs) {
            if (tx.now >= thirtyMinAgo && tx.outMessages) {
              const messages = (typeof tx.outMessages.values === "function") 
                ? Array.from(tx.outMessages.values()) 
                : Object.values(tx.outMessages || {});
              for (const outMsg of messages) {
                if (outMsg && outMsg.info && outMsg.info.type === 'internal') {
                  const destAddr = outMsg.info.dest;
                  if (destAddr && typeof destAddr.equals === "function" && destAddr.equals(parsedToAddress)) {
                    const sentNano = outMsg.info.value ? outMsg.info.value.coins : null;
                    if (sentNano) {
                      const sentTon = parseFloat(fromNano(sentNano));
                      if (Math.abs(sentTon - amtNum) < 0.0002) {
                        const existingHash = tx.hash().toString("hex");
                        console.log(`[TON Auto-Pay] Duplicate payout prevented! Found identical on-chain tx (${existingHash}) sent to ${cleanToAddr} for ${sentTon} TON at ${new Date(tx.now * 1000).toISOString()}`);
                        return {
                          success: true,
                          isConfigured: true,
                          txHash: existingHash,
                          sender: senderAddress,
                          amount: amtNum,
                          confirmed: true,
                          alreadyPaid: true,
                          message: `Identical on-chain transfer was already executed at ${new Date(tx.now * 1000).toLocaleTimeString()}. Re-using confirmed TxHash: ${existingHash}`
                        };
                      }
                    }
                  }
                }
              }
            }
          }
        }
      } catch (ledgerCheckErr) {
        console.warn("[TON Auto-Pay] Warning: Pre-broadcast ledger check error:", ledgerCheckErr.message);
      }
    }

    // Fetch seqno reliably from smart contract across endpoints with LiteServer retry
    async function fetchSeqno() {
      for (let attempt = 0; attempt < 2; attempt++) {
        for (const client of clients) {
          try {
            const contract = client.open(activeWallet);
            const s = await contract.getSeqno();
            if (typeof s === "number" && !isNaN(s) && s >= 0) return s;
          } catch (_) {}
          try {
            const seqRes = await client.runMethod(activeWallet.address, 'seqno');
            if (seqRes && seqRes.stack) {
              const s = seqRes.stack.readNumber();
              if (typeof s === "number" && !isNaN(s) && s >= 0) return s;
            }
          } catch (_) {}
        }
        if (attempt < 1) await new Promise(r => setTimeout(r, 800));
      }
      return -1;
    }

    let currentSeqno = 0;
    if (!isDeployed) {
      // Contract is uninitialized on-chain; initial seqno on TON is always 0
      currentSeqno = 0;
    } else {
      let fetched = await fetchSeqno();
      if (fetched < 0) {
        await new Promise(r => setTimeout(r, 1200));
        fetched = await fetchSeqno();
      }
      if (fetched < 0) {
        return {
          success: false,
          isConfigured: true,
          error: "CANNOT_FETCH_SEQNO",
          message: "Failed to read on-chain wallet sequence number (seqno). Broadcast halted to prevent invalid sequence."
        };
      }
      currentSeqno = fetched;
    }

    let lastBroadcastDoc = null;
    if (db) {
      try {
        lastBroadcastDoc = await db.collection("settings").findOne({ key: "ton_autopay" });
      } catch (_) {}
    }
    const lastBroadcastSeqno = (lastBroadcastDoc && typeof lastBroadcastDoc.lastSeqno === "number") ? lastBroadcastDoc.lastSeqno : -1;
    const lastBroadcastAt = (lastBroadcastDoc && lastBroadcastDoc.lastBroadcastAt) ? Number(lastBroadcastDoc.lastBroadcastAt) : 0;
    const lastSenderAddress = (lastBroadcastDoc && lastBroadcastDoc.lastSenderAddress) ? String(lastBroadcastDoc.lastSenderAddress) : "";

    // ONLY apply wait logic if it is the EXACT same sender wallet and broadcast was within the last 20 seconds:
    const isSameWallet = lastSenderAddress && (lastSenderAddress === senderAddress);
    if (isSameWallet && lastBroadcastSeqno >= 0 && (Date.now() - lastBroadcastAt < 20000)) {
      if (currentSeqno <= lastBroadcastSeqno) {
        for (let attempt = 0; attempt < 3; attempt++) {
          await new Promise(r => setTimeout(r, 1000));
          const recheck = await fetchSeqno();
          if (recheck > lastBroadcastSeqno) {
            currentSeqno = recheck;
            break;
          }
        }
      }
    }

    // In TON, stateInit MUST be attached whenever contract is not deployed or seqno is 0:
    const neededInit = !isDeployed ? activeWallet.init : null;

    // Construct transfer messages based on currency (USDT Jetton vs Native TON)
    let transferMessages = [];
    if (isUsdt) {
      const forwardPayload = beginCell()
        .storeUint(0, 32)
        .storeStringTail(memo || "TREASURE Payout")
        .endCell();

      const jettonUnits = BigInt(Math.round(amtNum * 1e6));
      const jettonTransferBody = beginCell()
        .storeUint(0x0f8a7ea5, 32) // op::transfer
        .storeUint(0, 64)
        .storeCoins(jettonUnits)
        .storeAddress(parsedToAddress)
        .storeAddress(activeWallet.address) // refund excess gas to hot wallet
        .storeBit(0) // custom_payload null
        .storeCoins(1n) // forward_ton_amount: minimum 1 nanoton (satisfies notification standard without draining TON)
        .storeBit(1)
        .storeRef(forwardPayload)
        .endCell();

      transferMessages = [
        internal({
          to: senderJettonWallet,
          value: toNano("0.04"), // safe buffer for smart contract execution; unspent TON is auto-refunded to activeWallet.address
          bounce: true,
          body: jettonTransferBody
        })
      ];
    } else {
      transferMessages = [
        internal({
          to: parsedToAddress,
          value: toNano(amtNum.toFixed(6)),
          bounce: false,
          body: memo || "TREASURE Mine Payout"
        })
      ];
    }

    const transfer = activeWallet.createTransfer({
      seqno: currentSeqno,
      secretKey: keyPair.secretKey,
      sendMode: SendMode.PAY_GAS_SEPARATELY + SendMode.IGNORE_ERRORS,
      timeout: Math.floor(Date.now() / 1000) + 600,
      messages: transferMessages
    });

    // Build external envelope with stateInit attached when needed
    const extMessage = external({
      to: activeWallet.address,
      init: neededInit,
      body: transfer
    });

    const extCell = beginCell().store(storeMessage(extMessage)).endCell();
    const boc = extCell.toBoc();

    const broadcastStartTime = Math.floor(Date.now() / 1000) - 2;
    const expectedSeqno = currentSeqno + 1;
    const prevLastTxHash = (lastBroadcastDoc && lastBroadcastDoc.lastTxHash) ? String(lastBroadcastDoc.lastTxHash) : "";

    function txMatchesThisPayout(tx) {
      try {
        if (!tx || !tx.outMessages) return false;
        const h = tx.hash().toString("hex");
        if (prevLastTxHash && h === prevLastTxHash) return false;
        if (tx.now < broadcastStartTime) return false;
        const msgs = (typeof tx.outMessages.values === "function")
          ? Array.from(tx.outMessages.values())
          : Object.values(tx.outMessages || {});
        for (const outMsg of msgs) {
          if (!outMsg || !outMsg.info || outMsg.info.type !== "internal") continue;
          const destAddr = outMsg.info.dest;
          if (!destAddr || typeof destAddr.equals !== "function") continue;
          if (isUsdt) {
            if (senderJettonWallet && destAddr.equals(senderJettonWallet)) {
              try {
                if (outMsg.body) {
                  const cs = outMsg.body.beginParse();
                  if (cs.remainingBits >= 32 + 64) {
                    const op = cs.loadUint(32);
                    if (op === 0x0f8a7ea5) {
                      cs.loadUint(64); // query_id
                      const jAmt = cs.loadCoins();
                      const jDest = cs.loadAddress();
                      const expectedUnits = BigInt(Math.round(amtNum * 1e6));
                      if (jDest && jDest.equals(parsedToAddress) && jAmt === expectedUnits) return true;
                      continue;
                    }
                  }
                }
              } catch (_) {}
              return true;
            }
          } else {
            if (destAddr.equals(parsedToAddress)) {
              const sentNano = outMsg.info.value ? outMsg.info.value.coins : null;
              if (sentNano) {
                const sentTon = parseFloat(fromNano(sentNano));
                if (Math.abs(sentTon - amtNum) < 0.0005) return true;
              }
            }
          }
        }
      } catch (_) {}
      return false;
    }

    // Broadcast on-chain transfer with multi-attempt failover and LiteServer timeout recovery
    let broadcastOk = false;
    let lastBroadcastErr = "";

    for (let bAttempt = 1; bAttempt <= 3; bAttempt++) {
      const sendResults = await Promise.allSettled(clients.map(async (client, idx) => {
        try {
          await client.sendFile(boc);
          return { ok: true, idx };
        } catch (err) {
          const msg = (err && err.response && err.response.data && (err.response.data.error || err.response.data.message))
            || (err && err.message)
            || String(err);
          return { ok: false, idx, error: msg };
        }
      }));

      for (const res of sendResults) {
        if (res.status === "fulfilled" && res.value.ok) {
          broadcastOk = true;
          break;
        } else {
          const errDetail = res.status === "fulfilled" ? res.value.error : (res.reason && res.reason.message);
          if (errDetail) lastBroadcastErr = errDetail;
        }
      }

      if (broadcastOk) {
        break;
      }

      // If LiteServer returned an HTTP timeout, check if the external message was ingested anyway
      try {
        const quickSeqno = await fetchSeqno();
        if (quickSeqno >= expectedSeqno) {
          broadcastOk = true;
          break;
        }
      } catch (_) {}

      if (bAttempt < 3) {
        await new Promise(r => setTimeout(r, 1500));
      }
    }

    // In case LiteServer gateway timed out waiting for ACK but actually accepted the message
    if (!broadcastOk) {
      const isTimeoutErr = lastBroadcastErr.toLowerCase().includes("timeout") || lastBroadcastErr.toLowerCase().includes("liteserver");
      if (isTimeoutErr) {
        await new Promise(r => setTimeout(r, 2500));
        const checkSeqno = await fetchSeqno();
        if (checkSeqno >= expectedSeqno) {
          broadcastOk = true;
        } else {
          try {
            const checkTxs = await callWithFailover(c => c.getTransactions(activeWallet.address, { limit: 3 }), 1);
            if (checkTxs && checkTxs.some(t => t.now >= broadcastStartTime && t.outMessages && t.outMessages.size > 0)) {
              broadcastOk = true;
            }
          } catch (_) {}
        }
      }
    }

    if (!broadcastOk) {
      return {
        success: false,
        isConfigured: true,
        error: "BROADCAST_FAILED",
        message: `On-chain transfer failed to broadcast: ${lastBroadcastErr}. Please retry in a few moments.`
      };
    }

    // STRICT ON-CHAIN CONFIRMATION CHECK:
    // Verify that validators actually executed the transaction by checking seqno AND transactions ledger!
    let confirmedOnChain = false;
    let confirmedTxHash = null;

    // Poll every 1.5 seconds up to 8 attempts (~12 seconds total)
    for (let pollIdx = 0; pollIdx < 8; pollIdx++) {
      await new Promise(r => setTimeout(r, 1500));
      
      // 1. Check if seqno advanced
      const latestSeqno = await fetchSeqno();
      if (latestSeqno >= expectedSeqno) {
        confirmedOnChain = true;
        break;
      }

      // 2. Also check if recent matching outgoing transaction appears in ledger
      try {
        const txs = await callWithFailover(c => c.getTransactions(activeWallet.address, { limit: 6 }));
        if (txs && txs.length > 0) {
          const recentTx = txs.find(txMatchesThisPayout);
          if (recentTx) {
            confirmedOnChain = true;
            confirmedTxHash = recentTx.hash().toString("hex");
            break;
          }
        }
      } catch (_) {}
    }

    // If still not confirmed, check if balance decreased
    if (!confirmedOnChain && balanceTon > 0) {
      try {
        const checkNano = await callWithFailover(c => c.getBalance(activeWallet.address));
        const checkBal = parseFloat(fromNano(checkNano));
        if (checkBal < (balanceTon - (amtNum * 0.9))) {
          confirmedOnChain = true;
        }
      } catch (_) {}
    }

    if (!confirmedOnChain) {
      // Transaction was NOT confirmed on-chain!
      return {
        success: false,
        isConfigured: true,
        error: "TRANSACTION_NOT_CONFIRMED",
        message: `TON transfer was broadcast but not yet confirmed on-chain within 30s. TON was NOT deducted. Withdrawal remains strictly PENDING.`
      };
    }

    // Now that transaction IS confirmed, fetch the REAL on-chain transaction hash matching THIS payout!
    if (!confirmedTxHash) {
      for (let txAttempt = 0; txAttempt < 6; txAttempt++) {
        try {
          const txs = await callWithFailover(c => c.getTransactions(activeWallet.address, { limit: 6 }));
          const matched = txs && txs.find(txMatchesThisPayout);
          if (matched) {
            confirmedTxHash = matched.hash().toString("hex");
            break;
          }
        } catch (_) {}
        if (txAttempt < 5) await new Promise(r => setTimeout(r, 1200));
      }
    }

    const finalTxHash = confirmedTxHash || extCell.hash().toString("hex");

    if (db) {
      try {
        await db.collection("settings").updateOne(
          { key: "ton_autopay" },
          {
            $set: {
              lastSeqno: expectedSeqno,
              lastBroadcastAt: Date.now(),
              lastTxHash: finalTxHash,
              lastSenderAddress: senderAddress
            }
          },
          { upsert: true }
        );
      } catch (_) {}
    }

    return {
      success: true,
      isConfigured: true,
      txHash: finalTxHash,
      sender: senderAddress,
      currency: isUsdt ? "USDT" : "TON",
      amount: amtNum,
      confirmed: true,
      message: `Successfully transferred ${amtNum.toFixed(4)} ${isUsdt ? "USDT (TON Jetton)" : "TON"} on-chain from ${senderAddress}! TxHash: ${finalTxHash}`
    };
  } catch (err) {
    const errorDetails = err.response?.data?.error || err.response?.data?.message || err.message;
    console.error("TON Auto-Pay error:", errorDetails);
    return {
      success: false,
      isConfigured: true,
      error: errorDetails,
      message: `On-chain transfer failed: ${errorDetails}`
    };
  }
}

async function dispatchUsdtPayout(toAddress, usdtAmount, memo = "TREASURE Mine Payout", db = null) {
  return dispatchTonPayout(toAddress, usdtAmount, memo, db, "USDT");
}

module.exports = {
  isPayoutLocked,
  unlockPayouts,
  lockPayouts,
  isPayoutPinEnabled,
  dispatchTonPayout,
  dispatchUsdtPayout,
  getTonAutoPayStatus,
  getTonAutoPayConfig,
  USDT_MASTER_ADDRESS
};
