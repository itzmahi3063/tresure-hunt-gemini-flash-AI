const { WalletContractV4, WalletContractV5R1, Address } = require("@ton/ton");

// Picks the hot wallet contract: TON_WALLET_VERSION (v4r2 | v5r1) wins, otherwise the version whose
// address equals TON_WALLET_ADDRESS is used, otherwise V4R2 (the old behaviour).
function createHotWallet(publicKey, workchain = 0) {
  const v4 = WalletContractV4.create({ workchain, publicKey });
  const v5 = WalletContractV5R1.create({ workchain, publicKey });
  const want = String(process.env.TON_WALLET_VERSION || "").trim().toLowerCase();
  if (want === "v5r1" || want === "w5" || want === "v5") return { wallet: v5, type: "V5R1" };
  if (want === "v4r2" || want === "v4") return { wallet: v4, type: "V4R2" };
  const addr = String(process.env.TON_WALLET_ADDRESS || "").trim();
  if (addr) {
    try {
      const a = Address.parse(addr);
      if (a.equals(v5.address) && !a.equals(v4.address)) return { wallet: v5, type: "V5R1" };
    } catch (_) {}
  }
  return { wallet: v4, type: "V4R2" };
}

module.exports = { createHotWallet };
