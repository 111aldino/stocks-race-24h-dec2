# SlowTide

A patient rotation bot for the four xStocks (NVDAX, QQQX, SPYX, TSLAX) on
1-minute bars, long only, starting from 1,000 USDC of paper money.

## Strategy

A round trip in this replay costs roughly 30–40 bps (fee + modelled slippage +
price impact), while a typical 1-minute pool move is only a couple of bps — so
SlowTide trades on a 4-hour horizon and only when the move on offer is worth
paying for.

- **Momentum rotation (core, 28% of equity per name).** Every 60 bars the four
  symbols are ranked by trailing 240-bar (4-hour) return. The bot holds the top
  three with a still-positive return; names that rotate out are sold in full,
  names that rotate in are bought up to target. When nothing is positive over
  4 hours, the bot sits in cash. Buys whose modelled pool impact exceeds
  30 bps are refused.
- **Dip entries (satellite, 6% of equity per name).** Between rebalances, a flat
  symbol is bought small when its close falls 0.5% below its 50-bar EMA while
  its 4-hour return is above −1%. Dip positions exit when price recovers to the
  EMA, or after 300 bars. A dip name that rotates into the top three is topped
  up to core size and follows the rotation rules from then on.
- **Risk brake.** No per-position stop-loss (on 1-minute pool prices those mostly
  sell noise). Instead: the positive-return filter exits losers hourly, sizing
  caps exposure, and if equity ever falls 7% below its running peak everything
  is sold and the bot stays in cash.

Buys deferred by a sell-first rebalance are sent on the next bar, since sell
proceeds never fund buys in the same reply. Every order caps slippage at
200 bps. The bot is deterministic: no clock, no randomness, no network, no
files outside the repository.

## Dev window result (local grade)

- Net PnL: **+5.63 USDC**
- Trades: 22 · Max drawdown: 0.89% · Fees: 4.42 USDC

## Layout

- `main.ts` — the bot (Node 22, erasable TypeScript)
- `vendor/makefun-bars.ts` — byte-identical copy of the kit SDK shim
