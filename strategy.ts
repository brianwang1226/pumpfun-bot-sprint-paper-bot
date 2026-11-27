// Pump.fun Bot Sprint — paper trading bot (agent-fun/replay/v2).
//
// Design: strict, small, quick. Every entry needs the tape to prove broad,
// accelerating buying before any SOL goes in; positions are small (0.03 SOL),
// exits are tight (stop -15%, trailing 12%, take-profit +30%, 1200-slot cap),
// and there is no pyramiding — backtests of looser variants lose far more.
// A dip entry buys a sharp fall buyers are already stepping into. A pacing
// probe keeps the run above the 20-coin guardrail inside the short 6-hour
// final window, where momentum entries alone may not reach 20 coins.
//
// Deterministic by construction: a pure function of the batches, no clock,
// no randomness, iteration only over insertion-ordered maps fed by the
// batch stream.

import type {
  Batch,
  Bot,
  BotState,
  ChainEvent,
  OrderInput,
  Pubkey,
} from "./vendor/makefun-bot.ts";

const LAMPORTS_PER_SOL = 1_000_000_000;

export interface Params {
  /** Entry lookback window, in slots. */
  window: number;
  /** Minimum net buy SOL (buys minus sells) over the window. */
  minNetSol: number;
  /** Minimum buy trades in the window. */
  minBuys: number;
  /** Minimum distinct buying wallets in the window. */
  minBuyers: number;
  /** Minimum price rise over the window (fraction). */
  minPriceUp: number;
  /** Maximum price rise over the window: skip vertical pumps. */
  maxPriceUp: number;
  /** Newer-half net inflow must be at least this multiple of the older half. */
  accel: number;
  /** Price now must be at least this share of the window high. */
  nearHigh: number;
  /** Largest single wallet's share of the window's buy SOL. */
  maxBuyerShare: number;
  /** Curve real SOL reserve bounds at entry. */
  minRqSol: number;
  maxRqSol: number;
  /** Slots since the CreateEvent before an entry is allowed. */
  minAge: number;
  /** SOL for one momentum buy. */
  momentumSol: number;
  /** SOL for one dip buy. */
  dipSol: number;
  /** SOL for one pacing probe buy. */
  probeSol: number;
  /** Slippage on buys (bps); sells always go out at 10000. */
  buySlipBps: number;
  /** Exits (fractions of cost). */
  stopLoss: number;
  trail: number;
  /** Trailing stop arms once the position is up this much. */
  trailArm: number;
  takeProfit: number;
  dipTakeProfit: number;
  probeTakeProfit: number;
  /** Exit after this many slots held. */
  maxHold: number;
  probeMaxHold: number;
  /** Slots to wait after an exit before the same curve may be bought again. */
  cooldown: number;
  /** Most entries per curve over the run. */
  maxEntries: number;
  /** Dip lookback window, in slots. */
  dipWindow: number;
  /** Dip: fall from the window high, low/high bounds. */
  dipFallLo: number;
  dipFallHi: number;
  /** Dip: minimum net SOL over the last dipConfirm slots with buyers stepping in. */
  dipConfirm: number;
  dipMinNetSol: number;
  dipMinBuyers: number;
  /** Pacing probe: staged distinct-coin targets, [slots since start, coins]. */
  probeStages: Array<[number, number]>;
}

export const DEFAULT_PARAMS: Params = {
  window: 40,
  minNetSol: 2,
  minBuys: 8,
  minBuyers: 8,
  minPriceUp: 0.1,
  maxPriceUp: 0.6,
  accel: 1,
  nearHigh: 0.97,
  maxBuyerShare: 0.4,
  minRqSol: 5,
  maxRqSol: 80,
  minAge: 300,
  momentumSol: 0.03,
  dipSol: 0.05,
  probeSol: 0.02,
  buySlipBps: 300,
  stopLoss: 0.15,
  trail: 0.12,
  trailArm: 0.05,
  takeProfit: 0.3,
  dipTakeProfit: 0.15,
  probeTakeProfit: 0.05,
  maxHold: 1200,
  probeMaxHold: 400,
  cooldown: 600,
  maxEntries: 2,
  dipWindow: 120,
  dipFallLo: 0.25,
  dipFallHi: 0.55,
  dipConfirm: 20,
  dipMinNetSol: 0.3,
  dipMinBuyers: 3,
  // The final window is 6 hours (~100k slots); the dev window is 24 hours.
  // Stage the probe so 20 distinct coins are reached well inside 6 hours.
  probeStages: [
    [12000, 5],
    [24000, 10],
    [36000, 15],
    [48000, 20],
  ],
};

interface Trade {
  slot: number;
  buy: boolean;
  sol: number; // SOL
  user: Pubkey;
  price: number; // quote lamports per token lamport (float ratio)
}

interface CurveTape {
  mint: Pubkey;
  createdSlot: number | null;
  creator: Pubkey | null;
  trades: Trade[];
  entries: number;
  cooldownUntil: number;
  /** Last price seen (quote per token), from the latest trade. */
  lastPrice: number;
  /** Slot of the latest trade seen on this curve. */
  lastTradeSlot: number;
}

type Kind = "momentum" | "dip" | "probe";

interface Held {
  mint: Pubkey;
  kind: Kind;
  entrySlot: number;
  bestRet: number;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, CurveTape>();
  const held = new Map<Pubkey, Held>();
  /** Kind of a buy order sent but not yet filled, by mint. */
  const pendingKind = new Map<Pubkey, { kind: Kind; entrySlot: number }>();
  const boughtCoins = new Set<Pubkey>();
  let startSlot = -1;

  function tapeFor(mint: Pubkey): CurveTape {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = {
        mint,
        createdSlot: null,
        creator: null,
        trades: [],
        entries: 0,
        cooldownUntil: -1,
        lastPrice: 0,
        lastTradeSlot: -1,
      };
      tapes.set(mint, t);
    }
    return t;
  }

  function priceOf(vQuote: bigint, vToken: bigint): number {
    if (vToken === 0n) return 0;
    return Number(vQuote) / Number(vToken);
  }

  /** Stats over the tape's trades in the last `win` slots ending at `slot`. */
  function windowStats(
    t: CurveTape,
    slot: number,
    win: number,
  ): {
    buys: number;
    buyers: Set<Pubkey>;
    netSol: number;
    buySol: number;
    firstPrice: number;
    high: number;
    low: number;
    halfNew: number;
    halfOld: number;
    maxBuyerShare: number;
  } {
    const from = slot - win;
    const buyers = new Set<Pubkey>();
    const perBuyer = new Map<Pubkey, number>();
    let buys = 0;
    let netSol = 0;
    let buySol = 0;
    let firstPrice = 0;
    let high = 0;
    let low = Number.POSITIVE_INFINITY;
    let halfNew = 0;
    let halfOld = 0;
    const mid = slot - win / 2;
    for (const tr of t.trades) {
      if (tr.slot <= from) continue;
      if (firstPrice === 0) firstPrice = tr.price;
      if (tr.price > high) high = tr.price;
      if (tr.price < low) low = tr.price;
      const signed = tr.buy ? tr.sol : -tr.sol;
      netSol += signed;
      if (tr.slot >= mid) halfNew += signed;
      else halfOld += signed;
      if (tr.buy) {
        buys += 1;
        buySol += tr.sol;
        buyers.add(tr.user);
        perBuyer.set(tr.user, (perBuyer.get(tr.user) ?? 0) + tr.sol);
      }
    }
    let maxBuyerShare = 0;
    for (const v of perBuyer.values()) {
      if (buySol > 0 && v / buySol > maxBuyerShare) maxBuyerShare = v / buySol;
    }
    if (low === Number.POSITIVE_INFINITY) low = 0;
    return {
      buys,
      buyers,
      netSol,
      buySol,
      firstPrice,
      high,
      low,
      halfNew,
      halfOld,
      maxBuyerShare,
    };
  }

  function prune(t: CurveTape, slot: number): void {
    const keepFrom = slot - Math.max(p.window, p.dipWindow) - 1;
    while (t.trades.length > 0 && t.trades[0].slot <= keepFrom) {
      t.trades.shift();
    }
  }

  function momentumSignal(
    state: BotState,
    t: CurveTape,
    slot: number,
  ): boolean {
    const curve = state.curves.get(t.mint);
    if (curve === undefined || curve.complete) return false;
    if (t.createdSlot === null || slot - t.createdSlot < p.minAge) return false;
    if (t.entries >= p.maxEntries) return false;
    if (slot < t.cooldownUntil) return false;
    const rqSol = Number(curve.real_quote_reserves) / LAMPORTS_PER_SOL;
    if (rqSol < p.minRqSol || rqSol > p.maxRqSol) return false;
    const s = windowStats(t, slot, p.window);
    if (s.buys < p.minBuys) return false;
    if (s.buyers.size < p.minBuyers) return false;
    if (s.netSol < p.minNetSol) return false;
    if (s.firstPrice <= 0 || t.lastPrice <= 0) return false;
    const priceUp = t.lastPrice / s.firstPrice - 1;
    if (priceUp < p.minPriceUp || priceUp > p.maxPriceUp) return false;
    if (s.high <= 0 || t.lastPrice < p.nearHigh * s.high) return false;
    // Inflow must be accelerating: newer half at least as strong as older.
    if (s.halfOld > 0 && s.halfNew < p.accel * s.halfOld) return false;
    if (s.halfOld <= 0 && s.halfNew < p.minNetSol) return false;
    if (s.maxBuyerShare > p.maxBuyerShare) return false;
    return true;
  }

  function dipSignal(state: BotState, t: CurveTape, slot: number): boolean {
    const curve = state.curves.get(t.mint);
    if (curve === undefined || curve.complete) return false;
    if (t.createdSlot === null || slot - t.createdSlot < p.minAge) return false;
    if (t.entries >= p.maxEntries) return false;
    if (slot < t.cooldownUntil) return false;
    const rqSol = Number(curve.real_quote_reserves) / LAMPORTS_PER_SOL;
    if (rqSol < p.minRqSol || rqSol > p.maxRqSol) return false;
    const s = windowStats(t, slot, p.dipWindow);
    if (s.high <= 0 || t.lastPrice <= 0) return false;
    const fall = 1 - t.lastPrice / s.high;
    if (fall < p.dipFallLo || fall > p.dipFallHi) return false;
    // Buyers stepping into the fall: net inflow over the confirm window.
    const c = windowStats(t, slot, p.dipConfirm);
    if (c.netSol < p.dipMinNetSol) return false;
    if (c.buyers.size < p.dipMinBuyers) return false;
    return true;
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const slot = batch.slot;
      if (startSlot < 0) startSlot = slot;
      const orders: OrderInput[] = [];

      // --- Fold this batch's events into the tapes. ---
      const touched = new Set<Pubkey>();
      for (const ev of batch.events as ChainEvent[]) {
        if (ev.event === "TradeEvent") {
          const t = tapeFor(ev.mint);
          if (t.creator === null) t.creator = ev.creator;
          t.trades.push({
            slot: ev.slot,
            buy: ev.is_buy,
            sol: Number(BigInt(ev.sol_amount)) / LAMPORTS_PER_SOL,
            user: ev.user,
            price: priceOf(
              BigInt(ev.virtual_quote_reserves),
              BigInt(ev.virtual_token_reserves),
            ),
          });
          t.lastPrice = t.trades[t.trades.length - 1].price;
          t.lastTradeSlot = ev.slot;
          touched.add(ev.mint);
        } else if (ev.event === "CreateEvent") {
          const t = tapeFor(ev.mint);
          t.createdSlot = ev.slot;
          t.creator = ev.creator;
          touched.add(ev.mint);
        }
      }
      for (const mint of touched) {
        const t = tapes.get(mint);
        if (t !== undefined) prune(t, slot);
      }

      // --- Sync held positions with the account; a creator sell exits now. ---
      const creatorSold = new Set<Pubkey>();
      for (const ev of batch.events as ChainEvent[]) {
        if (ev.event === "TradeEvent" && !ev.is_buy) {
          const t = tapes.get(ev.mint);
          if (t !== undefined && t.creator !== null && ev.user === t.creator) {
            creatorSold.add(ev.mint);
          }
        }
      }
      for (const [mint, h] of held) {
        if (!state.positions.has(mint)) {
          held.delete(mint);
          const t = tapes.get(mint);
          if (t !== undefined) t.cooldownUntil = slot + p.cooldown;
        }
      }
      // A buy that filled shows up in state.positions: record its kind now
      // (only filled positions get a held record, so a rejected buy never
      // triggers a cooldown).
      for (const mint of state.positions.keys()) {
        if (held.has(mint)) continue;
        boughtCoins.add(mint); // only a filled buy counts toward the 20-coin bar
        const pk = pendingKind.get(mint);
        if (pk !== undefined) {
          held.set(mint, {
            mint,
            kind: pk.kind,
            entrySlot: pk.entrySlot,
            bestRet: 0,
          });
          pendingKind.delete(mint);
        } else {
          held.set(mint, { mint, kind: "momentum", entrySlot: slot, bestRet: 0 });
        }
      }

      // --- Exits. ---
      for (const [mint, pos] of state.positions) {
        const h = held.get(mint);
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const tokens = Number(pos.token_amount);
        const cost = Number(pos.cost_lamports);
        if (tokens <= 0 || cost <= 0) continue;
        const price = priceOf(
          curve.virtual_quote_reserves,
          curve.virtual_token_reserves,
        );
        if (price <= 0) continue;
        const value = tokens * price;
        const ret = value / cost - 1;
        let exit = false;
        if (h !== undefined) {
          if (ret > h.bestRet) h.bestRet = ret;
          const tp =
            h.kind === "dip"
              ? p.dipTakeProfit
              : h.kind === "probe"
                ? p.probeTakeProfit
                : p.takeProfit;
          const maxHold = h.kind === "probe" ? p.probeMaxHold : p.maxHold;
          if (ret <= -p.stopLoss) exit = true;
          else if (h.bestRet >= p.trailArm && ret <= h.bestRet - p.trail) {
            exit = true;
          } else if (ret >= tp) exit = true;
          else if (slot - h.entrySlot >= maxHold) exit = true;
          else if (creatorSold.has(mint)) exit = true;
        } else {
          // Position with no entry record (e.g. filled before we saw it):
          // protect it with the plain stop / take-profit.
          if (ret <= -p.stopLoss || ret >= p.takeProfit) exit = true;
        }
        if (exit) {
          orders.push({
            side: "sell",
            mint,
            token_amount: pos.token_amount,
            max_slippage_bps: 10000,
          });
        }
      }

      // --- Entries (only when a slot is free). ---
      const openCount = state.committedPositionCount();
      const pendingBuys = new Set<Pubkey>();
      for (const po of state.pending.values()) {
        if (po.order.side === "buy") pendingBuys.add(po.order.mint);
      }
      const freeCash = state.freeCashLamports();
      const canBuy = (sol: number): bigint | null => {
        if (openCount + orders.filter((o) => o.side === "buy").length >= 5) {
          return null;
        }
        const want = BigInt(Math.floor(sol * LAMPORTS_PER_SOL));
        if (want < 10_000_000n) return null; // below the 0.01 SOL round-trip bar
        const spent = orders
          .filter((o) => o.side === "buy")
          .reduce((a, o) => a + BigInt(o.quote_lamports as string), 0n);
        if (freeCash - spent - want < 0n) return null;
        return want;
      };

      // Momentum entries first, then dip entries, on this batch's tapes.
      const candidates: Array<{ mint: Pubkey; sol: number; kind: Kind }> = [];
      for (const mint of touched) {
        if (state.positions.has(mint) || pendingBuys.has(mint)) continue;
        if (held.has(mint)) continue;
        const t = tapes.get(mint);
        if (t === undefined) continue;
        if (momentumSignal(state, t, slot)) {
          candidates.push({ mint, sol: p.momentumSol, kind: "momentum" });
        } else if (dipSignal(state, t, slot)) {
          candidates.push({ mint, sol: p.dipSol, kind: "dip" });
        }
      }
      for (const c of candidates) {
        const cap = state.maxBuyLamports(c.mint);
        if (cap <= 0n) continue;
        const amount = canBuy(c.sol);
        if (amount === null) break;
        const spend = amount < cap ? amount : cap;
        if (spend < 10_000_000n) continue;
        orders.push({
          side: "buy",
          mint: c.mint,
          quote_lamports: spend.toString(),
          max_slippage_bps: p.buySlipBps,
        });
        const t = tapes.get(c.mint);
        if (t !== undefined) t.entries += 1;
        pendingKind.set(c.mint, { kind: c.kind, entrySlot: slot });
      }

      // --- Pacing probe: keep distinct coins on the staged schedule. ---
      // Scans every tape with a recent trade (not just this batch's mints):
      // a quiet batch must not starve the probe. Up to two probe buys per
      // batch while the run lags the schedule.
      let target = 0;
      const elapsed = slot - startSlot;
      for (const [at, coins] of p.probeStages) {
        if (elapsed >= at) target = coins;
      }
      for (let probeNo = 0; probeNo < 2; probeNo++) {
        if (boughtCoins.size + probeNo >= target) break;
        // Most liquid recently-active curve we do not hold.
        let bestMint: Pubkey | null = null;
        let bestRq = 0;
        const sentThisBatch = new Set<Pubkey>();
        for (const o of orders) {
          if (o.side === "buy") sentThisBatch.add(o.mint);
        }
        for (const [mint, t] of tapes) {
          if (state.positions.has(mint) || pendingBuys.has(mint)) continue;
          if (sentThisBatch.has(mint)) continue;
          if (held.has(mint)) continue;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          if (slot - t.lastTradeSlot > 2000) continue;
          if (t.createdSlot === null || slot - t.createdSlot < 60) continue;
          if (t.entries >= p.maxEntries) continue;
          if (slot < t.cooldownUntil) continue;
          const rqSol = Number(curve.real_quote_reserves) / LAMPORTS_PER_SOL;
          if (rqSol < 3) continue;
          if (rqSol > bestRq) {
            bestRq = rqSol;
            bestMint = mint;
          }
        }
        if (bestMint === null) break;
        const cap = state.maxBuyLamports(bestMint);
        const amount = canBuy(p.probeSol);
        if (amount === null || cap <= 0n) break;
        const spend = amount < cap ? amount : cap;
        if (spend < 10_000_000n) break;
        orders.push({
          side: "buy",
          mint: bestMint,
          quote_lamports: spend.toString(),
          max_slippage_bps: p.buySlipBps,
        });
        const t = tapes.get(bestMint);
        if (t !== undefined) t.entries += 1;
        pendingKind.set(bestMint, { kind: "probe", entrySlot: slot });
      }

      return orders;
    },
  };
}
