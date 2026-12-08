// Flow-chase sniper for agent-fun/replay/v2 (pump.fun bonding curves), route C rebuild.
//
// Idea: the launch spike happens inside the create slot, so buying "early" in the
// naive sense just buys the top. What predicts post-fill drift is sustained buying
// by other wallets in the slots right after creation. This bot therefore waits
// 1-4 slots, demands at least 1 SOL of non-creator buying from at least two
// wallets across at least three trades, refuses coins the creator has sold or
// bought too much of, refuses anything already past twice its create price, and
// then takes one small position with fast, mechanical exits.
//
// The strategy is a pure function of the batches it is fed: no clock, no
// randomness, no network, no I/O, so two runs reply byte for byte alike.

import {
  BPS,
  LAMPORTS_PER_SOL,
  type Batch,
  type BotState,
  type OrderInput,
  type Pubkey,
} from './vendor/agentfun-bot.ts';

export interface Params {
  /** Youngest age (slots since create) at which a coin may be bought. */
  minAge: number;
  /** Oldest age at which the single buy may still be decided. */
  maxAge: number;
  /** Lamports aimed at per coin (each reply is still capped by the harness). */
  stakeLamports: number;
  /** Smallest buy worth paying the transaction fee for. */
  minBuyLamports: number;
  /** Most positions held (or pending) at once. */
  maxOpen: number;
  /** Non-creator buying after the create slot required before entry, lamports. */
  minFlowLamports: number;
  /** Distinct non-creator buyers required in that flow. */
  minFlowBuyers: number;
  /** Non-creator buy trades required in that flow. */
  minFlowTrades: number;
  /** Creator's own buys may total at most this many lamports. */
  maxCreatorBuyLamports: number;
  /** Price now over create price, bps, at most (20_000 = 2x). */
  maxRunupBps: number;
  /** Real SOL reserve required at decision time, lamports. */
  minRealSolLamports: number;
  /** Slippage tolerated on buys, bps. */
  buySlippageBps: number;
  /** Exit when the position is worth this many bps over its cost. */
  takeProfitBps: number;
  /** Exit when it is worth this many bps under its cost. */
  stopLossBps: number;
  /** Trailing stop arms once the best mark is this many bps over cost. */
  trailArmBps: number;
  /** ...and fires on a fall of this many bps from that best mark. */
  trailGivebackBps: number;
  /** Hard exit after holding this many slots. */
  maxHoldSlots: number;
  /** Exit when no trade has hit the coin for this many slots. */
  staleSlots: number;
}

export const DEFAULT_PARAMS: Params = {
  minAge: 1,
  maxAge: 4,
  stakeLamports: 80_000_000,
  minBuyLamports: 2_000_000,
  maxOpen: 5,
  minFlowLamports: 1_000_000_000,
  minFlowBuyers: 2,
  minFlowTrades: 3,
  maxCreatorBuyLamports: 1_500_000_000,
  maxRunupBps: 20_000,
  minRealSolLamports: 300_000_000,
  buySlippageBps: 10_000,
  takeProfitBps: 1_800,
  stopLossBps: 1_200,
  trailArmBps: 1_200,
  trailGivebackBps: 800,
  maxHoldSlots: 12,
  staleSlots: 40,
};

export interface Strategy {
  onBatch(state: BotState, batch: Batch): OrderInput[];
}

/** Everything remembered about one mint's opening tape. */
interface Watch {
  mint: Pubkey;
  bornSlot: number;
  creator: Pubkey;
  /** Create-time virtual reserves; the run-up guard measures against them. */
  startQuote: bigint;
  startToken: bigint;
  /** Creator's buys so far, lamports. */
  creatorBought: bigint;
  /** Creator has sold at least once. */
  creatorSold: boolean;
  /** Slot of the creator's most recent sell (-1 when never). */
  creatorSoldSlot: number;
  /** Non-creator buys strictly after the create slot, lamports. */
  flowLamports: bigint;
  flowBuyers: Set<Pubkey>;
  flowTrades: number;
  /** Slot of the latest trade seen on this mint. */
  lastTradeSlot: number;
  /** The one buy has been sent (or the coin is otherwise finished for us). */
  attempted: boolean;
  complete: boolean;
}

/** Bookkeeping for a position we hold. */
interface Holding {
  /** Slot the buy fill resolved at. */
  openedSlot: number;
  /** Best sell value marked so far, lamports. */
  bestValue: bigint;
}

/** Curve fees (protocol + creator) taken out of a sell, bps. */
const SELL_FEE_BPS = 125n;

/** What selling `tokens` against virtual reserves (vq, vt) pays after curve fees. */
function exitValue(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n || vq <= 0n) return 0n;
  const gross = (tokens * vq) / (vt + tokens);
  return gross - (gross * SELL_FEE_BPS + BPS - 1n) / BPS;
}

export function createStrategy(params: Params = DEFAULT_PARAMS): Strategy {
  const P = params;
  const watch = new Map<Pubkey, Watch>();
  const held = new Map<Pubkey, Holding>();
  const stake = BigInt(P.stakeLamports);
  const minBuy = BigInt(P.minBuyLamports);
  const minFlow = BigInt(P.minFlowLamports);
  const maxCreatorBuy = BigInt(P.maxCreatorBuyLamports);
  const minRealSol = BigInt(P.minRealSolLamports);

  /** Fold this batch's events into the per-mint tape records. */
  function observe(batch: Batch): void {
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        if (!watch.has(e.mint)) {
          watch.set(e.mint, {
            mint: e.mint,
            bornSlot: e.slot,
            creator: e.creator,
            startQuote: BigInt(e.virtual_quote_reserves),
            startToken: BigInt(e.virtual_token_reserves),
            creatorBought: 0n,
            creatorSold: false,
            creatorSoldSlot: -1,
            flowLamports: 0n,
            flowBuyers: new Set<Pubkey>(),
            flowTrades: 0,
            lastTradeSlot: e.slot,
            attempted: false,
            complete: false,
          });
        }
      } else if (e.event === 'TradeEvent') {
        const w = watch.get(e.mint);
        if (w === undefined) continue;
        w.lastTradeSlot = e.slot;
        const amount = BigInt(e.quote_amount);
        if (e.user === w.creator) {
          if (e.is_buy) {
            w.creatorBought += amount;
          } else {
            w.creatorSold = true;
            w.creatorSoldSlot = e.slot;
          }
        } else if (e.is_buy && e.slot > w.bornSlot) {
          w.flowLamports += amount;
          w.flowBuyers.add(e.user);
          w.flowTrades += 1;
        }
      } else {
        const w = watch.get(e.mint);
        if (w !== undefined) w.complete = true;
      }
    }
  }

  /** Note buy fills so holding age is measured from the fill, not the decision. */
  function noteFills(batch: Batch): void {
    for (const f of batch.fills) {
      if (f.side === 'buy' && f.status === 'filled' && !held.has(f.mint)) {
        held.set(f.mint, { openedSlot: f.slot, bestValue: 0n });
      }
      if (f.side === 'sell' && f.status === 'filled') held.delete(f.mint);
    }
  }

  /** Mints with a sell already in flight must not be sold twice. */
  function sellingMints(state: BotState): Set<Pubkey> {
    const out = new Set<Pubkey>();
    for (const p of state.pending.values()) {
      if (p.order.side === 'sell') out.add(p.order.mint);
    }
    return out;
  }

  /** Decide exits for everything currently held. */
  function exits(state: BotState, batch: Batch): OrderInput[] {
    const orders: OrderInput[] = [];
    const selling = sellingMints(state);
    for (const [mint, pos] of state.positions) {
      if (selling.has(mint)) continue;
      const curve = state.curves.get(mint);
      const w = watch.get(mint);
      const h = held.get(mint) ?? { openedSlot: batch.slot, bestValue: 0n };
      held.set(mint, h);
      const value =
        curve === undefined
          ? 0n
          : exitValue(pos.token_amount, curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (value > h.bestValue) h.bestValue = value;
      const cost = pos.cost_lamports;
      let leave = false;
      if (w !== undefined && w.creatorSoldSlot >= h.openedSlot) leave = true;
      if (batch.slot - h.openedSlot >= P.maxHoldSlots) leave = true;
      if (w !== undefined && batch.slot - w.lastTradeSlot >= P.staleSlots) leave = true;
      if (cost > 0n) {
        const gainBps = ((value - cost) * BPS) / cost;
        if (gainBps >= BigInt(P.takeProfitBps)) leave = true;
        if (gainBps <= -BigInt(P.stopLossBps)) leave = true;
        const armed = h.bestValue * BPS >= cost * (BPS + BigInt(P.trailArmBps));
        const gaveBack = value * BPS <= h.bestValue * (BPS - BigInt(P.trailGivebackBps));
        if (armed && gaveBack) leave = true;
      }
      if (leave) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: pos.token_amount,
          max_slippage_bps: 10_000,
        });
      }
    }
    return orders;
  }

  /** The entry filter: every condition from the spec, checked in one place. */
  function qualifies(state: BotState, w: Watch, slot: number): boolean {
    const age = slot - w.bornSlot;
    if (age < P.minAge || age > P.maxAge) return false;
    if (w.attempted || w.complete || w.creatorSold) return false;
    if (w.creatorBought > maxCreatorBuy) return false;
    if (w.flowLamports < minFlow) return false;
    if (w.flowBuyers.size < P.minFlowBuyers) return false;
    if (w.flowTrades < P.minFlowTrades) return false;
    const curve = state.curves.get(w.mint);
    if (curve === undefined || curve.complete) return false;
    if (curve.real_quote_reserves < minRealSol) return false;
    if (w.startQuote <= 0n || w.startToken <= 0n) return false;
    // price now / create price <= maxRunupBps, cross-multiplied to stay exact:
    // (vq/vt) / (startQuote/startToken) <= maxRunupBps / BPS
    const lhs = curve.virtual_quote_reserves * w.startToken * BPS;
    const rhs = BigInt(P.maxRunupBps) * w.startQuote * curve.virtual_token_reserves;
    if (lhs > rhs) return false;
    return true;
  }

  /** Decide the (single) buys for this batch, strongest flow first. */
  function entries(state: BotState, batch: Batch, room: number): OrderInput[] {
    if (room <= 0) return [];
    const candidates: Watch[] = [];
    for (const w of watch.values()) {
      if (qualifies(state, w, batch.slot)) candidates.push(w);
    }
    candidates.sort((a, b) => {
      if (a.flowLamports !== b.flowLamports) return a.flowLamports > b.flowLamports ? -1 : 1;
      return a.mint < b.mint ? -1 : a.mint > b.mint ? 1 : 0;
    });
    const orders: OrderInput[] = [];
    let free = state.freeCashLamports();
    const tx = state.txFeeLamports();
    for (const w of candidates) {
      if (orders.length >= room) break;
      const cap = state.maxBuyLamports(w.mint);
      const amount = stake < cap ? stake : cap;
      if (amount < minBuy) continue;
      if (free < amount + tx) continue;
      free -= amount + tx;
      w.attempted = true;
      orders.push({
        side: 'buy',
        mint: w.mint,
        quote_lamports: amount,
        max_slippage_bps: P.buySlippageBps,
      });
    }
    return orders;
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      observe(batch);
      noteFills(batch);
      const sellOrders = exits(state, batch);
      const committed = state.committedPositionCount();
      const room = Math.min(P.maxOpen, state.hello.caps.max_open_positions) - committed;
      const buyOrders = entries(state, batch, room);
      const cap = state.hello.caps.max_orders_per_batch;
      return [...sellOrders, ...buyOrders].slice(0, cap);
    },
  };
}

export { LAMPORTS_PER_SOL };
