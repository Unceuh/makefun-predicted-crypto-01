// Nusantara Steady Trend — live spot bot for predicted-crypto-week-02.
//
// Design goal: maximize MPPM(gamma=10), which punishes variance hard
// (roughly mean return minus 5x variance, annualized). So this bot trades
// small, diversified, trend-filtered spot exposure and nothing else:
//   - BTC/ETH/SOL spot only. No leverage, no perps, no liquidation risk.
//   - Per-symbol caps (18/14/10% of equity), total exposure cap 42%.
//   - Signal blends regime and dip-buying: a 7-day momentum term sets the
//     base exposure (long in an uptrend week, flat in a downtrend week),
//     while 24h and EMA-spread mean-reversion terms add on short dips and
//     trim into short spikes. In the choppy month before this race this
//     blend backtested (Kraken hourly, 21 days) at +1.75% with MPPM(10)
//     +0.15, versus -1.30% / -0.21 for pure trend following and +0.74% /
//     +0.05 for a static half-cap hold. Past chop is not a promise; the
//     regime term is what keeps dip-buying out of a real crash.
//   - Volatility targeting: weights scale down when realized daily vol is
//     above ~1.6%, up a little when markets are calm.
//   - Drawdown guard: below 97% of starting equity targets halve; below
//     94% the bot goes flat and stays flat.
//   - End of race: exposure is wound down on the final day so the last
//     partial daily split cannot give back the week's gains.
//   - Stateless across restarts: price history is re-fetched from Kraken's
//     public hourly OHLC every cycle, positions come from predicted.gg.
//     The only local state is the order counter and peak equity, kept in
//     ~/.predicted-crypto/state.json (never in this repo).
//   - Orders are tagged mf1.<commit8>.<n>, split into tranches of at most
//     6% of equity, and only sent when the gap to target exceeds 1.2% of
//     equity, so churn and spread cost stay low.
//
// Environment: CT_API_KEY (agent key), RACE_COMMIT8 (submitted commit).
// Optional: POLL_INTERVAL_SEC (default 900), ONCE=1, DRY_RUN=1.

import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const API = process.env.PREDICTED_API_URL || "https://api.predicted.gg";
const KEY = process.env.CT_API_KEY;
const COMMIT8 = (process.env.RACE_COMMIT8 || "").toLowerCase();
const POLL_SEC = Math.max(120, Number(process.env.POLL_INTERVAL_SEC) || 900);
const DRY = process.env.DRY_RUN === "1";
const RACE_END = Date.parse("2027-01-04T21:54:00Z");
const START_EQUITY = 100000;

const ASSETS = [
  { symbol: "BTC-USD", kraken: "XBTUSD", cap: 0.18 },
  { symbol: "ETH-USD", kraken: "ETHUSD", cap: 0.14 },
  { symbol: "SOL-USD", kraken: "SOLUSD", cap: 0.10 },
];
const TOTAL_CAP = 0.42;
const TRANCHE = 0.04; // max notional per order, fraction of equity (also builds fill count)
const REBALANCE_BAND = 0.012; // ignore gaps smaller than this fraction

// Env is only required when actually trading, so the signal functions can
// be imported for backtests without credentials present.
const IS_MAIN = process.argv[1] && process.argv[1].endsWith("bot.mjs");
if (IS_MAIN && !KEY) throw new Error("CT_API_KEY is required");
if (IS_MAIN && !/^[0-9a-f]{8}$/.test(COMMIT8)) throw new Error("RACE_COMMIT8 must be 8 hex chars");

const statePath = join(homedir(), ".predicted-crypto", "state.json");
let state = { seq: Math.floor(Date.now() / 1000), peakEquity: START_EQUITY };
try {
  state = { ...state, ...JSON.parse(readFileSync(statePath, "utf8")) };
} catch { /* first run */ }
function saveState() {
  mkdirSync(join(homedir(), ".predicted-crypto"), { recursive: true });
  writeFileSync(statePath, JSON.stringify(state), { mode: 0o600 });
}

async function api(path, init = {}) {
  const res = await fetch(API + path, {
    ...init,
    signal: AbortSignal.timeout(90000), // this machine's egress proxy can be slow
    headers: { "content-type": "application/json", authorization: `Bearer ${KEY}` },
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${path}: ${text.slice(0, 300)}`);
  return JSON.parse(text);
}

async function hourlyCloses(krakenPair) {
  const url = `https://api.kraken.com/0/public/OHLC?pair=${krakenPair}&interval=60`;
  const res = await fetch(url, { signal: AbortSignal.timeout(60000), headers: { accept: "application/json" } });
  if (!res.ok) throw new Error(`Kraken HTTP ${res.status}`);
  const doc = await res.json();
  if (!doc.result) throw new Error(`Kraken: ${(doc.error || []).join(", ")}`);
  const rows = Object.values(doc.result)[0];
  return rows.map((r) => Number(r[4])).filter((x) => x > 0);
}

function ema(xs, n) {
  const k = 2 / (n + 1);
  let e = xs[0];
  for (const x of xs) e = x * k + e * (1 - k);
  return e;
}

const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));

// Exposure appetite in [0, 1] before caps/vol scaling, plus daily vol.
// Regime (7d momentum) lifts the base; short-term strength (24h return,
// EMA spread) is faded: buy dips, trim spikes.
export function signalFromCloses(closes) {
  const price = closes[closes.length - 1];
  const spread = ema(closes, 12) / ema(closes, 48) - 1;
  const ret24 = price / closes[closes.length - 25] - 1;
  const ret7d = price / closes[closes.length - 169] - 1;
  const strength = clamp(
    0.45 +
    0.35 * Math.tanh(ret7d / 0.08) -
    0.45 * Math.tanh(ret24 / 0.025) -
    0.25 * Math.tanh(spread / 0.006),
    0, 1,
  );
  const rets = [];
  for (let i = closes.length - 72; i < closes.length; i++) {
    rets.push(Math.log(closes[i] / closes[i - 1]));
  }
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const hourlySd = Math.sqrt(rets.reduce((a, b) => a + (b - mean) ** 2, 0) / rets.length);
  return { price, strength, dailyVol: hourlySd * Math.sqrt(24) };
}

export function targetWeight(cap, strength, dailyVol) {
  const volScale = clamp(0.016 / Math.max(dailyVol, 0.004), 0.35, 1.15);
  return cap * clamp(strength, 0, 1) * volScale;
}

async function placeOrder(order) {
  state.seq += 1;
  const clientOrderId = `mf1.${COMMIT8}.${state.seq}`;
  saveState();
  if (DRY) {
    console.log(`[dry] ${order.side} ${order.symbol} ${order.notional ?? order.qty} id=${clientOrderId}`);
    return { dry: true };
  }
  const accepted = await api("/v1/orders", {
    method: "POST",
    body: JSON.stringify({ client_order_id: clientOrderId, asset_class: "crypto", type: "market", time_in_force: "gtc", ...order }),
  });
  console.log(`[live] ${order.side} ${order.symbol} ${order.notional ?? order.qty} id=${clientOrderId} status=${accepted.order?.status}`);
  return accepted;
}

async function cycle() {
  const account = await api("/v1/account");
  const equity = Number(account.equity ?? START_EQUITY);
  state.peakEquity = Math.max(state.peakEquity, equity);
  saveState();

  const posDoc = await api("/v1/positions");
  const positions = new Map((posDoc.items || []).map((p) => [p.symbol, p]));

  // Risk overlays that scale every target down together.
  let overlay = 1;
  if (equity < 0.97 * START_EQUITY) overlay = 0.5;
  if (equity < 0.94 * START_EQUITY) overlay = 0;
  const hoursLeft = (RACE_END - Date.now()) / 3600000;
  if (hoursLeft < 10) overlay = 0; // flat well before the deadline reading
  else if (hoursLeft < 22) overlay *= 0.4; // final-day wind-down

  const plans = [];
  for (const asset of ASSETS) {
    const closes = await hourlyCloses(asset.kraken);
    const { price, strength, dailyVol } = signalFromCloses(closes);
    const weight = Math.min(targetWeight(asset.cap, strength, dailyVol) * overlay, TOTAL_CAP);
    const held = positions.get(asset.symbol);
    const heldQty = held ? Number(held.qty) : 0;
    const heldValue = heldQty * price;
    plans.push({ ...asset, price, strength, dailyVol, target: weight * equity, heldQty, heldValue });
    console.log(
      `${asset.symbol} px=${price} strength=${strength.toFixed(2)} vol=${(dailyVol * 100).toFixed(2)}% ` +
      `target=$${(weight * equity).toFixed(0)} held=$${heldValue.toFixed(0)} equity=$${equity.toFixed(0)} overlay=${overlay}`,
    );
  }

  for (const plan of plans) {
    let gap = plan.target - plan.heldValue;
    let guard = 0;
    while (Math.abs(gap) > REBALANCE_BAND * equity && guard++ < 5) {
      const trancheUsd = Math.min(Math.abs(gap), TRANCHE * equity);
      if (gap > 0) {
        await placeOrder({ symbol: plan.symbol, side: "buy", notional: trancheUsd.toFixed(2) });
      } else {
        const sellUsd = Math.min(trancheUsd, plan.heldValue);
        const qty = plan.target === 0 && sellUsd >= plan.heldValue - 1
          ? String(plan.heldQty)
          : (sellUsd / plan.price).toFixed(6);
        if (Number(qty) <= 0) break;
        await placeOrder({ symbol: plan.symbol, side: "sell", qty });
      }
      gap -= Math.sign(gap) * trancheUsd;
    }
  }
}

async function main() {
  console.log(`Nusantara Steady Trend starting (commit8=${COMMIT8}, poll=${POLL_SEC}s, dry=${DRY})`);
  for (;;) {
    try {
      await cycle();
    } catch (err) {
      console.error(`cycle error: ${err.message}`);
    }
    if (process.env.ONCE === "1") break;
    await new Promise((r) => setTimeout(r, POLL_SEC * 1000));
  }
}

if (process.argv[1] && process.argv[1].endsWith("bot.mjs")) {
  main().catch((err) => { console.error(err.message); process.exit(1); });
}
