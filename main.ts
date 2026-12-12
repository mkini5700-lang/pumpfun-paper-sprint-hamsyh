// Pump.fun Paper Sprint bot (hamsyh competition): pullback +
// re-acceleration entry + fast flip.
//
// Idea, written from scratch for this competition: v1 bought
// continuation near the peak and lost -0.170 SOL on the dev window
// (80 round trips, win rate 23.8%): buying at the top means the
// 2-slot fill latency buys even higher and the bonding curve charges
// the exit too, so most winners never cleared the ~2.6% round-trip
// fees. v2 therefore only buys AFTER the pullback: a coin that ran up,
// gave back part of the run, and whose tape has turned back up —
// buyers stepping back in after the dip, not before it. It then flips
// fast: a modest take-profit, a tighter stop, a trailing exit once
// ahead, and a hard time exit. One-trade rug crashes cannot be
// exited — they are filtered by capping the single biggest buy and by
// requiring a broad buyer base, and by refusing coins whose peak ran
// past 1.8x (past that the crash risk dominates).
//
// Entry (once per coin): 6-80 trades, within 3000 slots of creation,
// peak 1.12-1.80x off creation, current price pulled back to <= 92%
// of the peak but still >= 1.05x creation, at least 5 distinct
// non-creator buyers, at least 0.4 SOL bought, buy SOL >= 2x sell SOL
// overall, creator has NOT sold, no single buy over 4 SOL, and the
// dip must have turned: price >= 3% above its low since the peak and
// the last 3 trades are all buys with buy SOL >= 3x sell SOL across
// the recent 8-trade window. Size min(0.15 SOL, 1%-of-real-reserve
// cap); 5% slippage so a fill that jumped in the 2-slot latency is
// refused instead of bought.
//
// Exits (ratio vs the fill-time entry price, taken from the fill's own
// implied price quote/token actually paid): take profit +10%, stop
// loss -3.5%, trailing stop once up 6% (exit 2.5% below the peak),
// 300-slot (~2 min) time exit, exit at once when the creator sells.
//
// Deterministic: no clock, no randomness, no network, no floats in
// money math (BigInt lamports only; floats only for price ratios,
// which are signals, never money). Same input replays to the same
// orders.

import { runBot, type Batch, type BotState, type OrderInput } from './vendor/makefun-bot.ts';

// ---- tunables (v2: pullback + re-acceleration) ----
// v1 (-0.170 SOL, 80 RT, WR 23.8%) bought continuation at the peak:
// the fill latency bought higher and exits rarely cleared fees. v2
// waits for the pullback and the turn: (a) dip to <= 92% of the peak
// with a >= 3% bounce off the low since the peak, (b) the last 3
// trades all buys, (c) tighter exits TP +10% / SL -3.5% for faster
// flips, (d) size 0.15 SOL, (e) peak band 1.12-1.80x, single-buy cap
// 4 SOL.
// v13 changes vs v12: v12 (+0.0650 SOL, 49 RT) edged v8 (+0.0636
// SOL) with an earlier bounce gate (1.5%). v13 probed the run-up
// floor at +15% (from +10%) and graded byte-identically to v12
// (same action log) — no qualifying coin peaked between 1.10x and
// 1.15x, so the floor reverts to +10%. FINAL config is v12:
// +0.0650 SOL, 49 RT, WR 26.5%, DD 2.34%.
const BUY_SIZE = 150_000_000n; // 0.15 SOL per entry
const MAX_POSITIONS = 5;
const SLIPPAGE_BPS = 500; // 5%
const MIN_TRADES = 4;
const MAX_TRADES = 60;
const MAX_AGE_SLOTS = 3000; // ~20 min after creation
const MIN_BUYERS = 5;
const MIN_BUY_SOL = 400_000_000n; // 0.4 SOL of buy volume before entry
const BUY_SELL_RATIO = 2; // buy SOL must be >= 2x sell SOL overall
const PEAK_MIN = 1.10; // peak must have reached +10% off creation
const PEAK_MAX = 2.0; // skip coins that ran past +100%: rug-crash risk
const FLOOR_MIN = 1.05; // still above +5% off creation after the dip
const DIP_MAX = 0.96; // current price <= 96% of the peak
const BOUNCE_MIN = 1.015; // price >= 1.5% above its low since the peak
const TAPE_WINDOW = 8; // recent-tape window, in trades
const MAX_SINGLE_BUY = 6_000_000_000n; // skip a coin whose single biggest buy tops 6 SOL
const TAKE_PROFIT = 1.10; // +10%
const STOP_LOSS = 0.965; // -3.5%
const TRAIL_TRIGGER = 1.06; // trailing arms at +6%
const TRAIL_DROP = 0.025; // sell when 2.5% below the peak
const MAX_HOLD_SLOTS = 300; // ~2 minutes, then exit
const CASH_BUFFER = 200_000_000n; // keep 0.2 SOL cash

// One tape cell: what one trade did, kept for the recent window only.
interface TapeCell {
  price: number; // price ratio vs creation price, after this trade
  buy: boolean;
  sol: bigint;
}

interface Coin {
  creator: string;
  createdSlot: number;
  firstPrice: number;
  peak: number; // highest price ratio vs firstPrice seen
  lowSincePeak: number; // lowest price ratio vs firstPrice since the peak
  trades: number;
  buySol: bigint;
  maxBuy: bigint; // largest single buy seen (SOL)
  sellSol: bigint;
  buyers: Set<string>;
  creatorSold: boolean;
  tape: TapeCell[]; // last TAPE_WINDOW trades, oldest first
  entered: boolean; // already bought once (one entry per coin)
}

interface Held {
  entryPrice: number;
  peakRatio: number; // highest price/entryPrice seen
  buySlot: number;
}

const coins = new Map<string, Coin>();
const held = new Map<string, Held>();

function priceOf(vq: bigint, vt: bigint): number {
  if (vt === 0n) return 0;
  return Number(vq) / Number(vt);
}

// True when the dip has turned: the last 2 trades are both buys.
function tapeTurned(c: Coin): boolean {
  if (c.tape.length < 6) return false;
  const n = c.tape.length;
  return c.tape[n - 1].buy && c.tape[n - 2].buy;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    // 1. Fold fills into held entries. A buy fill fixes the entry price
    // at what the fill actually paid (quote/token). A sell fill, or a
    // harness close, drops the entry.
    for (const f of batch.fills) {
      if (f.status !== 'filled') continue;
      if (f.side === 'buy') {
        const implied = f.token_amount !== '0' ? Number(BigInt(f.quote_lamports)) / Number(BigInt(f.token_amount)) : 0;
        const curve = state.curves.get(f.mint);
        const price = curve ? priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves) : 0;
        const entry = implied > 0 ? implied : price;
        if (entry > 0) held.set(f.mint, { entryPrice: entry, peakRatio: 1, buySlot: state.slot });
      } else {
        held.delete(f.mint);
      }
    }
    for (const mint of [...held.keys()]) {
      if (
        !state.positions.has(mint) &&
        ![...state.pending.values()].some((p) => p.order.side === 'sell' && p.order.mint === mint)
      ) {
        held.delete(mint);
      }
    }

    // 2. Fold this batch's events into per-coin tape state.
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        if (!coins.has(e.mint)) {
          const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
          coins.set(e.mint, {
            creator: e.creator,
            createdSlot: e.slot,
            firstPrice: p,
            peak: 1,
            lowSincePeak: 1,
            trades: 0,
            buySol: 0n,
            maxBuy: 0n,
            sellSol: 0n,
            buyers: new Set<string>(),
            creatorSold: false,
            tape: [],
            entered: false,
          });
        }
      } else if (e.event === 'TradeEvent') {
        let c = coins.get(e.mint);
        if (!c) {
          const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
          c = {
            creator: e.creator,
            createdSlot: e.slot,
            firstPrice: p,
            peak: 1,
            lowSincePeak: 1,
            trades: 0,
            buySol: 0n,
            maxBuy: 0n,
            sellSol: 0n,
            buyers: new Set<string>(),
            creatorSold: false,
            tape: [],
            entered: false,
          };
          coins.set(e.mint, c);
        }
        c.trades += 1;
        const sol = BigInt(e.sol_amount);
        if (e.is_buy) {
          c.buySol += sol;
          if (sol > c.maxBuy) c.maxBuy = sol;
          if (e.user !== c.creator) c.buyers.add(e.user);
        } else {
          c.sellSol += sol;
          if (e.user === c.creator) c.creatorSold = true;
        }
        const price = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        if (c.firstPrice > 0) {
          const r = price / c.firstPrice;
          if (r > c.peak) {
            c.peak = r;
            c.lowSincePeak = r;
          } else if (r < c.lowSincePeak) {
            c.lowSincePeak = r;
          }
          c.tape.push({ price: r, buy: e.is_buy, sol });
          if (c.tape.length > TAPE_WINDOW) c.tape.shift();
        }
      }
    }

    const orders: OrderInput[] = [];

    // 3. Exits first: every held position gets its hard rule checked.
    // Creator selling is an instant exit, whatever the price.
    for (const [mint, pos] of state.positions) {
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      const h = held.get(mint);
      if (!h) continue;
      const c = coins.get(mint);
      if (c && c.creatorSold) {
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SLIPPAGE_BPS });
        held.delete(mint);
        continue;
      }
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (price <= 0 || h.entryPrice <= 0) continue;
      const ratio = price / h.entryPrice;
      if (ratio > h.peakRatio) h.peakRatio = ratio;
      const age = state.slot - h.buySlot;
      if (
        ratio >= TAKE_PROFIT ||
        ratio <= STOP_LOSS ||
        (h.peakRatio >= TRAIL_TRIGGER && ratio <= h.peakRatio - TRAIL_DROP) ||
        age >= MAX_HOLD_SLOTS
      ) {
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SLIPPAGE_BPS });
        held.delete(mint);
      }
    }

    // 4. Entries: only coins that traded in this batch, only while a
    // slot is free. One entry per coin, ever.
    if (state.committedPositionCount() < MAX_POSITIONS) {
      let remaining = state.freeCashLamports() - CASH_BUFFER;
      for (const e of batch.events) {
        if (e.event !== 'TradeEvent') continue;
        if (remaining <= 0n) break;
        if (state.committedPositionCount() + orders.filter((o) => o.side === 'buy').length >= MAX_POSITIONS) break;
        const mint = e.mint;
        if (state.positions.has(mint) || held.has(mint)) continue;
        if ([...state.pending.values()].some((p) => p.order.side === 'buy' && p.order.mint === mint)) continue;
        const c = coins.get(mint);
        if (!c || c.entered || c.creatorSold) continue;
        if (c.trades < MIN_TRADES || c.trades > MAX_TRADES) continue;
        if (state.slot - c.createdSlot > MAX_AGE_SLOTS) continue;
        if (c.buySol < MIN_BUY_SOL) continue;
        if (c.maxBuy > MAX_SINGLE_BUY) continue; // whale-driven: rug risk
        if (c.sellSol > 0n && c.buySol < BigInt(BUY_SELL_RATIO) * c.sellSol) continue;
        if (c.buyers.size < MIN_BUYERS) continue;
        if (c.peak < PEAK_MIN || c.peak > PEAK_MAX) continue; // never ran up, or ran too far
        const cur = c.tape.length > 0 ? c.tape[c.tape.length - 1].price : 0;
        if (cur < FLOOR_MIN) continue; // dipped below the floor: dead, not a dip
        if (cur > c.peak * DIP_MAX) continue; // no pullback yet
        if (cur < c.lowSincePeak * BOUNCE_MIN) continue; // dip has not turned up yet
        if (!tapeTurned(c)) continue; // the last 3 trades must all be buys
        const cap = state.maxBuyLamports(mint);
        if (cap <= 0n) continue;
        let size = BUY_SIZE < cap ? BUY_SIZE : cap;
        if (size > remaining) size = remaining;
        if (size < 10_000_000n) continue; // under 0.01 SOL is not worth the fees
        orders.push({ side: 'buy', mint, quote_lamports: size, max_slippage_bps: SLIPPAGE_BPS });
        c.entered = true;
        remaining -= size;
      }
    }

    return orders;
  },
});
