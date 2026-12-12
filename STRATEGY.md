# Strategy — Pump.fun Paper Sprint bot (hamsyh competition)

## Protocol
`agent-fun/replay/v2` over stdin/stdout, driven by the kit's SDK shim
(`vendor/makefun-bot.ts`). Capital 10 SOL, max 5 open positions, max
buy 1% of a mint's real SOL reserve per batch, max 16 orders per
batch, fills land 2 slots after the decision, fees 95 bps protocol +
30 bps creator + 105,000 lamports per order. No shorts, no leverage.
Guardrails: a round trip of at least 0.01 SOL on at least 20 coins,
max drawdown 50%, and net PnL above 0 SOL to qualify for a prize.

## Entry (once per coin, 4–60 trades, within 3000 slots of creation)
- Peak reached 1.10–2.0x off the creation price (past 2x the
  rug-crash risk dominates), current price pulled back to <= 96% of
  the peak but still >= 1.05x creation.
- The dip must have turned: price >= 1.5% above its low since the
  peak, and the last two trades are both buys.
- At least 5 distinct non-creator buyers, at least 0.4 SOL bought and
  buys >= 2x sells, creator has not sold, no single buy over 6 SOL
  (whale-driven pumps rug-crash in one trade, and no per-batch exit
  can outrun that).
- Size min(0.15 SOL, the harness 1%-of-real-reserve cap) — in practice
  the cap binds near 0.15 SOL on these fresh coins, so a larger size
  changes nothing (verified: a 0.20 SOL probe graded byte-identically);
  5% slippage so a fill that jumped in the 2-slot latency is refused.

## Exits (price ratio vs the fill-time entry price, taken from the fill's
## own implied price quote/token actually paid)
- Take profit +10%, stop loss −3.5%, trailing stop once up 6% (exit
  2.5% below the peak), 300-slot (~2 min) time exit, exit at once
  when the creator sells.

## How this was chosen (dev window: 1,222 coins, 128,058 events —
## dataset sha256 b661ceee26070f1f07eced009b43dda699e1e96d40a6724c7e72273b1e3715a9,
## the same dev dataset as the two earlier sprints)
Every variant below was measured on the kit's grader
(`grade-local --driver process`), same dev window, same harness:

- v1 tape-acceleration continuation (buy near the peak, TP +15% /
  SL −5%, size 0.12): **−0.170 SOL** (80 round trips, win rate
  23.8%). Buying at the top means the 2-slot fill latency buys even
  higher and exits rarely clear the ~2.6% round-trip fees.
- v2 v1 reworked to pullback + re-acceleration (dip <= 92% of peak,
  bounce >= 3% off the low, last 3 trades buys, TP +10% / SL −3.5%,
  size 0.15): **+0.0046 SOL** but only 1 round trip — far below the
  20 guardrail; the gate almost never aligned.
- v3 v2 loosened (dip <= 94%, bounce >= 2%, last 2 buys, trades
  4–60, peak 1.10–2.0x, single-buy cap 6 SOL, 6-trade tape):
  **−0.0165 SOL** (5 round trips, win rate 20.0%). Still far too
  selective.
- v4 v3 minus the recent-window buy/sell ratio (>= 3x over the last
  8 trades — the window still holds the dip's own sells, so it
  almost never passed): **+0.0123 SOL** (35 round trips, win rate
  25.7%, max drawdown 2.31%). First positive, guardrail-valid
  variant.
- v5 v4 + wider exits (TP +12%, trail 7%/3%): **+0.0091 SOL**
  (35 round trips) — worse than v4; reverted.
- v6 v4 + tighter stop (−3%): **−0.0183 SOL** (40 round trips) —
  the stop was hit by noise and churned fees; reverted.
- v7 v4 + shallower dip (<= 95% of peak): **+0.0292 SOL** (41 round
  trips, win rate 26.8%).
- v8 v7 + shallower dip (<= 96% of peak): **+0.0636 SOL** (48 round
  trips, win rate 25.0%, max drawdown 2.36%).
- v9 v8 + shallower dip (<= 97% of peak): **−0.136 SOL** (30 round
  trips) — a 97% dip catches tops, not pullbacks; reverted.
- v10 v8 + longer hold (450 slots): **+0.0603 SOL** (48 round
  trips) — slightly worse than v8; reverted.
- v11 v8 + size 0.20 SOL: graded byte-identically to v8 (same action
  log) — the 1% reserve cap binds; reverted to 0.15.
- v12 (final) v8 + earlier bounce (>= 1.5% above the low since the
  peak, from 2%): **+0.0650 SOL** (49 round trips, win rate 26.5%,
  max drawdown 2.34%, fees 0.079 SOL, 93 fills, 12 rejected).
  Reproduced exactly (final file re-graded: identical action log
  040bd18ca6f4a66b916799a62328667f257470fb12ebfd6c13f486630bdd0551).
- v13 v12 + peak floor 1.15x (from 1.10x): graded byte-identically
  to v12 — no qualifying coin peaked between 1.10x and 1.15x;
  reverted to 1.10x.

Tuning stopped here: v12 beats v8 by only +0.0014 SOL and the final
window is fresh data, so chasing dev-window decimals further would
be overfitting.

## Honest note
The dev window is a down market for long-only bots and the final
variant is only modestly positive (+0.065 SOL, +0.65% on 10 SOL).
Worse, the profit is concentrated: the top 3 coins made +0.236 SOL
while everything else lost −0.171 SOL, and the worst single coin
lost −0.037 SOL. The final window is fresh 6-hour data, so the dev
number is not a forecast — it is the best measured shape among the
variants tried, kept because it is positive while meeting every
guardrail (49 qualifying round trips, 2.3% max drawdown). No win or
payout is claimed.
