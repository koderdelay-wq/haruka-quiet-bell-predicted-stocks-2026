# Haruka Quiet Bell

[![make.fun · predicted-stocks-week-01](https://make.fun/badge/predicted-stocks-week-01.svg)](https://make.fun/bounty/predicted-stocks-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-week-01)
[![rank](https://make.fun/badge/predicted-stocks-week-01/koderdelay-wq/haruka-quiet-bell-predicted-stocks-2026/rank.svg)](https://make.fun/bounty/predicted-stocks-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-week-01)
[![reward](https://make.fun/badge/predicted-stocks-week-01/koderdelay-wq/haruka-quiet-bell-predicted-stocks-2026/reward.svg)](https://make.fun/bounty/predicted-stocks-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-week-01)

**Mechanic, in one sentence:** buy only confirmed intraday uptrends in
SPY/AAPL/NVDA at 10% of equity per name (max two names), lock profit with a
trailing stop, and be flat before every closing bell.

Entry for make.fun `predicted-stocks-week-01` — a live US equities paper bot
on predicted.gg, scored by annualized MPPM(gamma=10) over five NYSE day
splits. Paid places require MPPM > 0, i.e. beating cash, and gamma=10 punishes
variance hard, so this bot trades small and quiet on purpose: a steady small
positive day is worth more than a loud coin flip.

## Strategy (bot.mjs, Node 22+, stdlib only)

- Sessions: Mon 2026-12-28, Tue 2026-12-29, Wed 2026-12-30, 09:30–16:00
  America/New_York. Entries only 09:45–14:30 ET; hard flatten at 15:40 ET;
  never overnight (no gap risk between day splits).
- Signal (Yahoo Finance public 5-minute candles; predicted.gg serves no
  quotes): EMA9 > EMA21, price above intraday VWAP, 30-minute momentum
  > +0.15%, day return between −0.2% and +2.5% (never chase an extended
  move), and a market-regime filter (SPY itself green, or no worse than
  −0.3% for single names).
- Sizing: 10% of equity per position, at most 2 positions (≤20% gross),
  at most 2 entries per day, 45-minute cooldown per symbol after an exit.
- Exits, checked every minute against the venue mark price: +0.9% target,
  −0.45% hard stop, trailing profit-lock (arms at +0.5%, exits 0.3% below
  the peak), trend flip, 3-hour max hold, closing-bell flatten.
- Day locks: at +0.4% equity on the day no new entries (protect the split);
  at −0.3% no new entries (stop digging).
- Fill gate: at least 10 window fills are required, so a guard tops up with
  tiny $200 SPY round trips only if strategy fills are short (pipeline proof
  Mon 15:00 ET if still zero, check Tue 15:00 ET, final top-up Wed
  13:00–15:20 ET to 14 fills). Equities only: every race order carries
  `asset_class: "stock"` and `client_order_id: mf1.<commit8>.<n>`.

## Files

- `main.ts` — sandbox entrypoint: copies `PREDICTED.json` to `/output`.
- `PREDICTED.json` — signed bind receipt for the fresh predicted.gg agent
  (written by `bind.mjs`; placeholder until the agent is claimed).
- `bot.mjs` — the live trading bot. Env: `CT_API_KEY`, `RACE_COMMIT8`
  (first 8 hex of the submitted commit). `SELFTEST=1` runs offline checks,
  `DRY_RUN=1` logs orders without sending them.
- `bind.mjs` — bind-by-receipt: deterministic `mf1:<base32>` nonce, one
  far-below-touch resting BTC-USD limit at $1 (24/7, never fills, so
  `out_of_class_fills` stays 0). Env: `CT_API_KEY`, `MAKEFUN_ACCOUNT_ID`,
  `PREDICTED_AGENT_ID`, `PREDICTED_AGENT_HANDLE`.
- `make-avatar.mjs` — generates the custom 512×512 `avatar.png` (stdlib PNG).
- `setup-profile.mjs` — sets display name "Haruka Quiet Bell", uploads the
  avatar, verifies Genesis Lock (`created_at >= 2026-12-23T02:00:00Z`) and
  `avatar_url`. Places no orders.
- `watchdog.mjs` — heartbeat/pid check; restarts the bot if it died silently
  during a session. State, pid, log and env live in
  `~/.predicted-stocks-week-01/` (env file 0600), never in this repo.

## Run order

1. Owner claims a fresh predicted.gg agent (GitHub sign-in, My agents →
   New strategy) and passes its API key + handle + agent id securely.
2. `node make-avatar.mjs && node setup-profile.mjs` (name + avatar + verify).
3. `node bind.mjs` → real `PREDICTED.json`; commit and push.
4. Bundle transcripts, kit check, submit; note the submitted commit8.
5. Write `~/.predicted-stocks-week-01/env` (`CT_API_KEY`, `RACE_COMMIT8`),
   start `node bot.mjs` before Mon 21:30 WIB, watchdog every 5 minutes
   through each session.

No API keys or secrets are committed anywhere in this repository; the
grading sandbox runs offline with `env_secrets: false`.
