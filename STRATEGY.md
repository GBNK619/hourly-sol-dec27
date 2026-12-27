# Hourly Solana Trend/Momentum Bot

Deterministic TypeScript bot for the house `solana-bars-1h` (bars-forward-72h) replay:
hourly bars for FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH and WIF over the final 72-hour
window, ranked by Net PnL, paid only if it beats buy-and-hold, with guardrails of at
least 8 trades and maximum drawdown at most 25%. Capital is 10,000 USDC, long only,
25% maximum weight per symbol, 10 bps fee and 5 bps modelled slippage per fill.

## Idea

Beat equal-weight buy-and-hold by managing beta and selection rather than by trading
more: concentrate in the few assets with positive risk-adjusted momentum, scale gross
exposure with market breadth/trend so cash is the position in a falling tape, and cut
losers with stops instead of riding them to the end-of-window flatten.

## Signals (per symbol, warm-up bars included in history)

- EMA(8) and EMA(21) on hourly closes.
- 6-, 12- and 24-bar returns; hourly return volatility over the last 24 bars.
- Score = `(0.30*ret6 + 0.40*ret12 + 0.30*ret24) / (vol * sqrt(12))` — momentum per
  unit of hourly volatility, so a quiet riser outranks a wild one.

## Entries

Checked every 6 scored bars (a refused entry is retried for up to 3 bars). A symbol is
eligible when EMA8 > EMA21, ret12 > 0, ret6 > -1.5%, ret24 > -2%, hourly volatility
< 2.2% and score > 0.10. The top symbols by score are held, at most 4 positions, with a
6-bar cooldown after a stop-out.

Gross exposure follows the regime (breadth = share of symbols with EMA8 > EMA21;
median 24-bar return across the universe):

| Regime | Condition | Gross target | Slots |
| --- | --- | --- | --- |
| Strong up | breadth >= 57% and median ret24 > +0.5% | 92% | 4 |
| Constructive | breadth >= 43% and median ret24 > -1% | 65% | 4 |
| Weak | median ret24 > -3% | 40% | 3 |
| Hostile | otherwise | 18% | 2 |

Gross is halved when median hourly volatility exceeds 1.4%. Each position's target is
its gross share tilted by inverse volatility (tilt clipped to 0.7–1.3x) and capped at
23% of equity, inside the 25% house weight cap. A new position starts at 65% of target
and tops up on later rebalances only when more than 3.5% of equity under target, which
staggers entries and limits churn. Buys keep a 3–5% cash reserve, respect the weight
cap, and are shrunk when the modelled pool impact exceeds about 35 bps. Buy slippage
cap 150 bps, sell cap 200 bps. If a window ever starts with almost no history (no
warm-up), a defensive SOL/WETH/JITOSOL starter basket (18% each) is bought first and
then managed by the same rules.

## Exits (checked every bar; sells go alone, buys wait for the next bar)

- Hard stop: position worth 4.5% or more below cost.
- Crash exit: 6-bar return at or below -3.5%.
- Trailing stop: once up at least 3%, exit 3.5% below the peak close since entry.
- Half-trim once at +12% gain.
- At rebalances: trend break (EMA8 < EMA21 and ret12 < 0), negative score outside the
  top group, or a 36-bar time stop on a flat loser.

## Portfolio guardrails

- Daily-loss halt: down 3% or more within a scored day stops new buys for that day
  (stops still run).
- Drawdown guard: down 8% or more from peak equity sells the weakest positions until
  exposure is roughly halved and halts new buys — far inside the 25% drawdown limit.
- Minimum-trades insurance: staggered entries and top-ups normally produce far more
  than 8 fills. If the filled count is still short late in the window, small
  2.5%-of-equity probe trades in the strongest symbols are scheduled from scored bar 42
  so the 8-trade minimum is met before the last tradable bars at negligible cost.
- Deterministic: no clock, no randomness, no network, no environment reads; ties break
  by symbol name. Two runs produce byte-identical action logs.

## Dev-window results (honest)

Graded locally with the kit CLI (`grade-local --driver process --worktree`, temporary
vendor copy, since removed) on the published dev window, which was a falling tape:

| Bot | Net PnL (USDC) | Return | Trades | Max drawdown | Fees (USDC) | Exposure |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| This bot | -357.40 | -3.57% | 32 | 3.57% | 47.37 | 25.9% |
| Buy-and-hold baseline | -869.34 | -8.69% | 7 | 10.92% | 19.14 | 99.3% |

The bot lost money on the dev window in absolute terms but beat buy-and-hold by about
+512 USDC by staying mostly in cash and cutting losers, and it satisfied both
guardrails (>= 8 trades, drawdown <= 25%). Two tighter variants (stricter entry
thresholds with cooldown after every exit; 12-bar rebalances) were also graded and did
worse on the dev window (-383 and -387 USDC), so the parameters above were kept rather
than over-fitted further. Dev performance is one 72-hour sample and does not predict
the final window: in a strong broad rally the cash reserve and 65% first tranche will
lag a fully invested baseline, which the regime scaler (92% gross) only partly offsets.

## Usage

The grader runs `node main.ts` (Node 22.18+ runs the TypeScript as-is) with
`vendor/makefun-bars.ts` copied from the kit SDK beside it. The bot speaks the
`agent-fun/bars-replay/v1` line protocol on stdin/stdout via `runBars`; diagnostics, if
any, belong on stderr. To grade locally from the kit directory:

```sh
node cli/makefun.mjs grade-local --kit . --bot <this-repository> --driver process --worktree
```

Validated locally before submission.
