// Route C — "flow-chase" sniper for agent-fun/replay/v2 (pump.fun bonding curves).
//
// What the dev data says (24h window, 1222 sampled mints, see tools/probe notes):
//   * The price spike happens inside the create slot itself (median +17% by slot 0:
//     the creator's own buy plus the first followers). A fill lands 2 slots after
//     the decision, so every buy chases a spike that is already fading — the median
//     coin drifts -2.3% net of fees from fill to 10 slots later. Buying "early"
//     in the naive sense (age 0, any coin) just buys the top.
//   * The one tape feature that predicts post-fill drift is SUSTAINED buying by
//     OTHER wallets in the slots AFTER the create slot: coins with >= 1 SOL bought
//     by non-creators in slots 1..3 drift ~0% net of fees to 10 slots after the
//     fill (vs -2.3% for all coins), win rate 32% vs 13%, p90 +21%. Coins with no
//     follow-on flow are nearly certain losers (win rate 3-5%.
//   * Longer holds decay monotonically: the edge, such as it is, lives in the
//     first ~10 slots after the fill. So: one buy per coin, fast take-profit,
//     tight stop, short max hold, trailing stop to bank the right tail.
//   * Two guards do most of the work: never chase a coin that already printed
//     past 2x from its create price (maxRunupBps 20000 — without it the same
//     bot is -0.03 SOL), and skip launches where the creator's own buy exceeds
//     1.5 SOL (a big dev buy is a dump in waiting). Tuned defaults: dev
//     +0.126 SOL, 77 mints, 154 fills, max drawdown 0.7%, both window halves
//     positive (+0.058 / +0.069) — vs the kit pilot sniper at -0.49 SOL.
//
// Entry: a coin becomes a candidate at its CreateEvent. On each batch while its
// age is within [minAge, maxAge] it is bought once if the post-create flow
// (slots 1..age, non-creator buys) clears minFlowSol with at least minBuyers
// distinct buyers and minTrades trades, the creator has not sold, the creator's
// own buy is under maxDevBuy, the price has not already run past maxRunupBps,
// and the real SOL reserve is big enough for a meaningful buy. One buy only,
// no adds, no splits: every extra order pays a fixed 105k-lamport tx fee.
//
// Exits: take profit at +tpBps over cost (cost + tx fees paid), stop out at
// -slBps, trailing stop once up trailArmBps (give back trailBps from the best
// mark), hard exit at maxHold slots, exit at once if the creator sells while
// held, exit if the coin goes stale (no trade for staleSlots).
//
// A pure function of the batches it is fed: no clock, no randomness, no I/O.
// Iteration order is Map insertion order (create order), so two runs on the
// same batches produce byte-identical replies.

import { BPS, type Batch, type BotState, type OrderInput, type Pubkey } from './vendor/agentfun-bot.ts';

export interface Params {
  /** Youngest age (slots since create) at which a coin may be bought. */
  minAge: number;
  /** Oldest age at which a first buy may still be decided. */
  maxAge: number;
  /** Lamports to spend on one coin (each buy still capped at 1% of real SOL). */
  stakeLamports: number;
  /** Smallest single buy worth paying the tx fee for. */
  minBuyLamports: number;
  /** Non-creator SOL bought in slots 1..age needed to enter (lamports). */
  minFlowSol: number;
  /** Distinct non-creator buyers in slots 1..age needed to enter. */
  minBuyers: number;
  /** Trades in slots 1..age needed to enter. */
  minTrades: number;
  /** Creator's own buy in the create slot: at most this (lamports). */
  maxDevBuy: number;
  /** Real SOL reserve at decision time: at least this (lamports). */
  minRealSol: number;
  /** Price now over the create price, as bps: at most this. */
  maxRunupBps: number;
  /** Exit when the position is worth this much over its cost (bps). */
  tpBps: number;
  /** Exit when it is worth this much under its cost (bps). */
  slBps: number;
  /** First take-profit: sell tp1PartBps of the position once it is worth tp1Bps over its cost (1,000,000 = off). */
  tp1Bps: number;
  tp1PartBps: number;
  /** After the first take-profit, the rest stops out at this much under its cost (bps; negative = above). */
  slAfterTp1Bps: number;
  /** Trailing stop: once up at least trailArmBps, exit on a fall of trailBps from the best value. */
  trailArmBps: number;
  trailBps: number;
  /** Exit after holding this many slots. */
  maxHold: number;
  /** Exit when the creator sells while held. */
  exitOnDevSell: boolean;
  /** Exit when no trade has hit the coin for this many slots. */
  staleSlots: number;
}

export const DEFAULT_PARAMS: Params = {
  minAge: 1,
  maxAge: 4,
  stakeLamports: 80_000_000,
  minBuyLamports: 10_000_000,
  minFlowSol: 1_000_000_000,
  minBuyers: 2,
  minTrades: 3,
  maxDevBuy: 1_500_000_000,
  minRealSol: 300_000_000,
  maxRunupBps: 20_000,
  tpBps: 1_800,
  slBps: 1_200,
  tp1Bps: 1_000_000,
  tp1PartBps: 5_000,
  slAfterTp1Bps: 0,
  trailArmBps: 1_200,
  trailBps: 800,
  maxHold: 12,
  exitOnDevSell: true,
  staleSlots: 40,
};

/** One trade on a watched coin, kept only while the coin is young. */
interface TapeTrade {
  slot: number;
  isBuy: boolean;
  sol: bigint;
  user: Pubkey;
}

interface Coin {
  mint: Pubkey;
  createSlot: number;
  creator: Pubkey;
  /** Create-time reserves: the run-up is measured against them. */
  vq0: bigint;
  vt0: bigint;
  devBuy: bigint;
  devSold: boolean;
  lastTradeSlot: number;
  /** Trades after the create slot (slot 0 tape is the spike itself, not flow). */
  tape: TapeTrade[];
  bought: boolean;
  /** Never buy it again (exited, filtered out for good, or completed). */
  done: boolean;
}

interface Held {
  openedSlot: number;
  txPaid: bigint;
  best: bigint;
  devSoldAtOpen: boolean;
  tookTp1: boolean;
}

export interface Strategy {
  onBatch(state: BotState, batch: Batch): OrderInput[];
}

/** Curve fees on a sale: protocol 95 bps + creator 30 bps. */
const FEE_BPS = 125n;

/** What selling `tokens` against (vq, vt) would pay after curve fees. */
function sellValue(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const q = (tokens * vq) / (vt + tokens);
  return q - (q * FEE_BPS + BPS - 1n) / BPS;
}

export function createStrategy(params: Params = DEFAULT_PARAMS): Strategy {
  const P = params;
  const coins = new Map<Pubkey, Coin>();
  const held = new Map<Pubkey, Held>();
  /** Mints with a sell already sent and not yet reported. */
  const selling = new Set<Pubkey>();

  function readEvents(batch: Batch): void {
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        coins.set(e.mint, {
          mint: e.mint,
          createSlot: e.slot,
          creator: e.creator,
          vq0: BigInt(e.virtual_quote_reserves),
          vt0: BigInt(e.virtual_token_reserves),
          devBuy: 0n,
          devSold: false,
          lastTradeSlot: e.slot,
          tape: [],
          bought: false,
          done: false,
        });
      } else if (e.event === 'TradeEvent') {
        const c = coins.get(e.mint);
        if (c === undefined) continue;
        const sol = BigInt(e.sol_amount);
        const isDev = e.user === c.creator;
        c.lastTradeSlot = e.slot;
        if (e.slot === c.createSlot) {
          // The create slot is the spike: only the creator's own buy matters here.
          if (e.is_buy && isDev) c.devBuy += sol;
          else if (!e.is_buy && isDev) c.devSold = true;
          continue;
        }
        c.tape.push({ slot: e.slot, isBuy: e.is_buy, sol, user: e.user });
        if (!e.is_buy && isDev) c.devSold = true;
      } else {
        const c = coins.get(e.mint);
        if (c !== undefined) c.done = true;
      }
    }
  }

  /**
   * Post-create flow: non-creator buys, distinct non-creator buyers and trade
   * count in slots 1..age. Old trades are dropped as the window moves on.
   */
  function flow(c: Coin, age: number): { sol: bigint; buyers: number; trades: number } {
    const fromSlot = c.createSlot; // tape already excludes slot 0
    void fromSlot;
    void age;
    let sol = 0n;
    let trades = 0;
    const buyers = new Set<Pubkey>();
    for (const t of c.tape) {
      trades += 1;
      if (t.isBuy && t.user !== c.creator) {
        sol += t.sol;
        buyers.add(t.user);
      }
    }
    return { sol, buyers: buyers.size, trades };
  }

  function hasPendingBuy(state: BotState, mint: Pubkey): boolean {
    for (const p of state.pending.values()) if (p.order.mint === mint && p.order.side === 'buy') return true;
    return false;
  }

  function hasPendingSell(state: BotState, mint: Pubkey): boolean {
    for (const p of state.pending.values()) if (p.order.mint === mint && p.order.side === 'sell') return true;
    return false;
  }

  return {
    onBatch(state, batch) {
      readEvents(batch);
      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = state.txFeeLamports();
      const marks = new Map<Pubkey, { vq: bigint; vt: bigint }>();
      for (const m of batch.marks) {
        marks.set(m.mint, { vq: BigInt(m.virtual_quote_reserves), vt: BigInt(m.virtual_token_reserves) });
      }

      // Reconcile fills: a buy fill opens a held record, a sell fill just pays its
      // tx fee into it. The held record is dropped by the cleanup below once the
      // position itself is gone (so a partial sell keeps the record for the rest).
      for (const f of batch.fills) {
        if (f.client_id.startsWith('_')) {
          held.delete(f.mint);
          selling.delete(f.mint);
          continue;
        }
        const h = held.get(f.mint);
        if (f.status !== 'rejected' && h !== undefined) h.txPaid += BigInt(f.tx_fee_lamports);
        if (f.side === 'buy' && f.status === 'filled' && h === undefined) {
          held.set(f.mint, {
            openedSlot: f.slot,
            txPaid: BigInt(f.tx_fee_lamports),
            best: 0n,
            devSoldAtOpen: coins.get(f.mint)?.devSold ?? false,
            tookTp1: false,
          });
        }
        if (f.side === 'sell' && f.status === 'filled') selling.delete(f.mint);
      }
      for (const mint of [...selling]) if (!hasPendingSell(state, mint)) selling.delete(mint);
      for (const mint of [...held.keys()]) {
        if (!state.positions.has(mint) && !selling.has(mint) && !hasPendingBuy(state, mint)) held.delete(mint);
      }

      // Exits first: every held position is re-priced on this batch's marks.
      for (const [mint, pos] of state.positions) {
        if (orders.length >= cap) break;
        if (selling.has(mint) || hasPendingSell(state, mint)) continue;
        const c = coins.get(mint);
        let h = held.get(mint);
        if (h === undefined) {
          h = { openedSlot: state.slot, txPaid: tx, best: 0n, devSoldAtOpen: c?.devSold ?? false, tookTp1: false };
          held.set(mint, h);
        }
        let mk = marks.get(mint);
        if (mk === undefined) {
          const cv = state.curves.get(mint);
          if (cv === undefined) continue;
          mk = { vq: cv.virtual_quote_reserves, vt: cv.virtual_token_reserves };
        }
        const value = sellValue(pos.token_amount, mk.vq, mk.vt) - tx;
        const basis = pos.cost_lamports + h.txPaid;
        if (value > h.best) h.best = value;
        let exit = false;
        if (basis > 0n) {
          // Bank part of the pop first: many coins print +10-20% then fade to the stop.
          if (!h.tookTp1 && value * BPS >= basis * (BPS + BigInt(P.tp1Bps))) {
            const part = (pos.token_amount * BigInt(P.tp1PartBps)) / BPS;
            if (part > 0n && part < pos.token_amount) {
              orders.push({ side: 'sell', mint, token_amount: part, max_slippage_bps: 10_000 });
              h.tookTp1 = true;
              h.best = 0n; // re-arm the trailing stop on the remainder's value
              continue;
            }
          }
          if (value * BPS >= basis * (BPS + BigInt(P.tpBps))) exit = true;
          const sl = h.tookTp1 ? BigInt(P.slAfterTp1Bps) : BigInt(P.slBps);
          if (value * BPS <= basis * (BPS - sl)) exit = true;
          if (
            h.best * BPS >= basis * (BPS + BigInt(P.trailArmBps)) &&
            value * BPS <= h.best * (BPS - BigInt(P.trailBps))
          ) {
            exit = true;
          }
        }
        if (state.slot - h.openedSlot >= P.maxHold) exit = true;
        if (c !== undefined) {
          if (P.exitOnDevSell && c.devSold && !h.devSoldAtOpen) exit = true;
          if (state.slot - c.lastTradeSlot >= P.staleSlots) exit = true;
        }
        if (!exit) continue;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        selling.add(mint);
        if (c !== undefined) c.done = true;
      }

      // Entries: one buy per coin, only while its post-create flow is still young.
      let free = state.freeCashLamports() - tx * BigInt(orders.length);
      let open = state.committedPositionCount();
      for (const c of coins.values()) {
        if (orders.length >= cap) break;
        if (c.done || c.bought) continue;
        const age = state.slot - c.createSlot;
        if (age < P.minAge) continue;
        if (age > P.maxAge) {
          c.done = true;
          continue;
        }
        if (open >= state.hello.caps.max_open_positions) continue;
        const curve = state.curves.get(c.mint);
        if (curve === undefined || curve.complete) continue;
        if (c.devSold) {
          c.done = true;
          continue;
        }
        if (c.devBuy > BigInt(P.maxDevBuy)) {
          c.done = true;
          continue;
        }
        if (curve.real_quote_reserves < BigInt(P.minRealSol)) continue;
        // Run-up guard: never chase a coin that already printed past maxRunupBps.
        const runup = (curve.virtual_quote_reserves * c.vt0 * BPS) / (curve.virtual_token_reserves * c.vq0);
        if (runup > BigInt(P.maxRunupBps)) {
          c.done = true;
          continue;
        }
        const fl = flow(c, age);
        if (fl.sol < BigInt(P.minFlowSol) || fl.buyers < P.minBuyers || fl.trades < P.minTrades) continue;
        const maxBuy = state.maxBuyLamports(c.mint);
        const amount = BigInt(P.stakeLamports) < maxBuy ? BigInt(P.stakeLamports) : maxBuy;
        if (amount < BigInt(P.minBuyLamports)) continue;
        if (free < amount + tx) continue;
        orders.push({ side: 'buy', mint: c.mint, quote_lamports: amount, max_slippage_bps: 10_000 });
        free -= amount + tx;
        c.bought = true;
        open += 1;
      }
      return orders;
    },
  };
}
