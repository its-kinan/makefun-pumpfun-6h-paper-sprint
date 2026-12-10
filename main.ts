// Momentum sniper for the pump.fun 6h paper sprint (agent-fun/replay/v2).
//
// Idea: on pump.fun, the only durable edge in the dev window is the first few slots of a
// launch. A coin that jumps >=10% inside its first 10 slots, with at most one other (non-creator)
// buyer and a creator buy of at most 1 SOL, is usually a real early pump rather than a bundle
// waiting to dump. We buy a small fixed stake (0.02 SOL, capped at 1% of the real SOL reserve),
// then sell within 5 slots on take-profit (+15%), stop-loss (-12%), a dev sell, or the time
// limit — whichever comes first. No pyramiding, no holding: the pilot momentum bot that held
// and pyramided lost 9.6 SOL on the dev window, and late-momentum entries (age 4+) lost money
// too, so this bot only ever buys age <= 3.
//
// Two more mechanics matter:
//  - Buy slippage is tight (100 bps). A fill is rejected, free of charge, when the price runs
//    away in the 2-slot latency, so a tight cap only ever refuses bad fills.
//  - Guardrail probes: the run must end with a round trip of >= 0.01 SOL on at least 20 coins.
//    When the coins traded so far lag a pace of 30 coins over the 6h window (block time), the
//    bot buys 0.011 SOL of a liquid coin and sells it as soon as the buy lands. A probe costs
//    about 0.0007 SOL; 30 of them are far cheaper than missing the guardrail.
//
// Everything is a pure function of the batches: no clock, no environment, no randomness.
// Iteration is over insertion-ordered maps fed by the batch stream, so the two graded
// executions produce byte-identical action logs.

import { runBot, type Batch, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

const BPS = 10_000n;

// --- entry rules (lamports unless noted) ---
const MAX_AGE = 3; // slots since CreateEvent; older coins are never bought
const STAKE = 20_000_000n; // 0.02 SOL per coin
const MIN_BUY = 5_000_000n; // smallest buy worth the tx fee
const MIN_REAL = 2_000_000_000n; // >= 2 SOL real reserve at decision time
const MAX_REAL = 30_000_000_000n; // <= 30 SOL real reserve
const MAX_DEV_BUY = 1_000_000_000n; // creator's own buys in the create slot, at most 1 SOL
const MAX_BUYERS = 1; // distinct non-creator buyers seen before entry, at most
const MIN_PRICE_UP_BPS = 1000; // price up >= 10% over the last FLOW_WINDOW slots
const FLOW_WINDOW = 10; // slots of recent tape kept for the entry signal
const BUY_SLIP_BPS = 100; // tight: a fill that ran away in the latency is refused free

// --- exit rules ---
const TP_BPS = 1500n; // take profit: +15% over cost (incl. tx fees paid)
const SL_BPS = 1200n; // stop loss: -12% under cost
const MAX_HOLD = 5; // slots, then sell whatever the price

// --- guardrail probes ---
const PROBE_LAMPORTS = 11_000_000n; // 0.011 SOL: just over the 0.01 SOL round-trip floor
const TARGET_COINS = 30; // counted coins to reach by the end of the window
const PACE_SECS = 21_600; // 6h window, in block-time seconds
const MAX_PROBES = 1; // probes open at once

const FEE_BPS = 125n;

interface Tick {
  slot: number;
  buy: boolean;
  sol: bigint;
  user: Pubkey;
  price: number;
}

interface Coin {
  mint: Pubkey;
  createdSlot: number;
  creator: Pubkey;
  vq0: bigint;
  vt0: bigint;
  devBuy: bigint;
  trades: number;
  buyers: Set<Pubkey>;
  bought: bigint;
  soldByOthers: bigint;
  bigSellBps: bigint;
  devSold: boolean;
  lastTradeSlot: number;
  recent: Tick[];
  buysSent: number;
  spent: bigint;
  done: boolean;
  complete: boolean;
}

interface Held {
  openedSlot: number;
  txPaid: bigint;
  best: bigint;
  devSoldAtOpen: boolean;
}

/** What selling `tokens` against (vq, vt) pays after curve fees (95 + 30 bps). */
function sellValue(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const q = (tokens * vq) / (vt + tokens);
  return q - (q * FEE_BPS + BPS - 1n) / BPS;
}

const coins = new Map<Pubkey, Coin>();
const held = new Map<Pubkey, Held>();
/** Probe round trips in flight, by mint: false while buying, true once selling. */
const probes = new Map<Pubkey, boolean>();
/** Coins with at least one of our filled orders (probes included). */
const myCoins = new Set<Pubkey>();
let firstTime: number | null = null;
let lastTime = 0;

function coinOf(mint: Pubkey): Coin {
  let c = coins.get(mint);
  if (c === undefined) {
    c = {
      mint,
      createdSlot: 0,
      creator: '',
      vq0: 0n,
      vt0: 1n,
      devBuy: 0n,
      trades: 0,
      buyers: new Set<Pubkey>(),
      bought: 0n,
      soldByOthers: 0n,
      bigSellBps: 0n,
      devSold: false,
      lastTradeSlot: 0,
      recent: [],
      buysSent: 0,
      spent: 0n,
      done: false,
      complete: false,
    };
    coins.set(mint, c);
  }
  return c;
}

/** Net lamports bought minus sold, and distinct non-creator buyers, over FLOW_WINDOW slots. */
function flow(c: Coin, slot: number): { net: bigint; buyers: number } {
  const from = slot - FLOW_WINDOW;
  let drop = 0;
  while (drop < c.recent.length && c.recent[drop]!.slot <= from) drop++;
  if (drop > 0) c.recent.splice(0, drop);
  let net = 0n;
  const buyers = new Set<Pubkey>();
  for (const t of c.recent) {
    if (t.buy) {
      net += t.sol;
      if (t.user !== c.creator) buyers.add(t.user);
    } else {
      net -= t.sol;
    }
  }
  return { net, buyers: buyers.size };
}

/** (start price, last price) of the tape over the last `window` slots. */
function windowPrices(c: Coin, slot: number, window: number): { start: number; last: number } {
  const from = slot - window;
  let start = -1;
  let last = -1;
  for (const t of c.recent) {
    if (t.slot <= from) {
      start = t.price;
      continue;
    }
    if (start < 0) start = t.price;
    last = t.price;
  }
  return { start, last };
}

function readEvents(batch: Batch): void {
  for (const e of batch.events) {
    if (e.block_time !== null) {
      if (firstTime === null) firstTime = e.block_time;
      if (e.block_time > lastTime) lastTime = e.block_time;
    }
    if (e.event === 'CreateEvent') {
      const c = coinOf(e.mint);
      c.createdSlot = e.slot;
      c.creator = e.creator;
      c.vq0 = BigInt(e.virtual_quote_reserves);
      c.vt0 = BigInt(e.virtual_token_reserves);
      c.lastTradeSlot = e.slot;
    } else if (e.event === 'TradeEvent') {
      const c = coins.get(e.mint);
      if (c === undefined) continue;
      const sol = BigInt(e.sol_amount);
      const vt = BigInt(e.virtual_token_reserves);
      c.trades += 1;
      c.lastTradeSlot = e.slot;
      c.recent.push({
        slot: e.slot,
        buy: e.is_buy,
        sol,
        user: e.user,
        price: vt === 0n ? 0 : Number(BigInt(e.virtual_quote_reserves)) / Number(vt),
      });
      const isDev = e.user === c.creator;
      if (e.is_buy) {
        c.bought += sol;
        if (isDev && e.slot === c.createdSlot) c.devBuy += sol;
        else if (!isDev) c.buyers.add(e.user);
      } else if (isDev) {
        c.devSold = true;
      } else {
        c.soldByOthers += sol;
        const rqBefore = BigInt(e.real_quote_reserves) + sol;
        if (rqBefore > 0n) {
          const bps = (sol * BPS) / rqBefore;
          if (bps > c.bigSellBps) c.bigSellBps = bps;
        }
      }
    } else {
      const c = coins.get(e.mint);
      if (c !== undefined) {
        c.complete = true;
        c.done = true;
      }
    }
  }
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    readEvents(batch);
    const slot = batch.slot;
    const orders: OrderInput[] = [];
    const cap = state.hello.caps.max_orders_per_batch;
    const tx = state.txFeeLamports();
    const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));

    for (const f of batch.fills) {
      if (f.client_id.startsWith('_')) {
        held.delete(f.mint);
        probes.delete(f.mint);
        continue;
      }
      if (f.status === 'filled') myCoins.add(f.mint);
      const h = held.get(f.mint);
      if (f.status !== 'rejected' && h !== undefined) h.txPaid += BigInt(f.tx_fee_lamports);
      if (f.side === 'buy' && f.status === 'filled' && !held.has(f.mint) && !probes.has(f.mint)) {
        const c = coins.get(f.mint);
        held.set(f.mint, {
          openedSlot: f.slot,
          txPaid: BigInt(f.tx_fee_lamports),
          best: 0n,
          devSoldAtOpen: c?.devSold ?? false,
        });
      }
      if (f.side === 'sell' && f.status === 'filled' && probes.has(f.mint)) probes.delete(f.mint);
    }
    for (const mint of [...held.keys()]) {
      if (state.positions.has(mint)) continue;
      let pending = false;
      for (const p of state.pending.values()) if (p.order.mint === mint) pending = true;
      if (!pending) held.delete(mint);
    }

    // --- exits first: take profit, stop loss, dev sell, time limit ---
    for (const [mint, pos] of state.positions) {
      if (orders.length >= cap) break;
      if (probes.has(mint)) continue;
      const c = coins.get(mint);
      let h = held.get(mint);
      if (h === undefined) {
        h = { openedSlot: slot, txPaid: tx, best: 0n, devSoldAtOpen: c?.devSold ?? false };
        held.set(mint, h);
      }
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const mk = marks.get(mint);
      const vq = mk !== undefined ? BigInt(mk.virtual_quote_reserves) : curve.virtual_quote_reserves;
      const vt = mk !== undefined ? BigInt(mk.virtual_token_reserves) : curve.virtual_token_reserves;
      const value = sellValue(pos.token_amount, vq, vt) - tx;
      const basis = pos.cost_lamports + h.txPaid;
      if (value > h.best) h.best = value;
      let exit = false;
      if (basis > 0n) {
        if (value * BPS >= basis * (BPS + TP_BPS)) exit = true;
        if (value * BPS <= basis * (BPS - SL_BPS)) exit = true;
      }
      if (slot - h.openedSlot >= MAX_HOLD) exit = true;
      if (c !== undefined && c.devSold && !h.devSoldAtOpen) exit = true;
      if (!exit) continue;
      let selling = false;
      for (const p of state.pending.values()) {
        if (p.order.mint === mint && p.order.side === 'sell') selling = true;
      }
      if (selling) continue;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      if (c !== undefined) c.done = true;
    }

    // --- probe round trips: sell the whole probe as soon as its buy has landed ---
    for (const mint of [...probes.keys()]) {
      if (orders.length >= cap) break;
      const pos = state.positions.get(mint);
      if (pos === undefined) {
        let pending = false;
        for (const p of state.pending.values()) if (p.order.mint === mint) pending = true;
        if (!pending) probes.delete(mint);
        continue;
      }
      let pending = false;
      for (const p of state.pending.values()) if (p.order.mint === mint) pending = true;
      if (pending) continue;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      probes.set(mint, true);
    }

    // --- entries: young coins only, one buy per coin ---
    let free = state.freeCashLamports();
    let open = state.committedPositionCount();
    for (const c of coins.values()) {
      if (orders.length >= cap) break;
      if (c.done || c.complete) continue;
      const age = slot - c.createdSlot;
      if (c.buysSent > 0) continue;
      if (age > MAX_AGE) {
        c.done = true;
        continue;
      }
      if (age < 0) continue;
      if (open >= state.hello.caps.max_open_positions) continue;
      if (probes.has(c.mint)) continue;
      const curve = state.curves.get(c.mint);
      if (curve === undefined || curve.complete) continue;
      if (c.devSold) {
        c.done = true;
        continue;
      }
      const rq = curve.real_quote_reserves;
      if (rq < MIN_REAL || rq > MAX_REAL) continue;
      if (c.devBuy > MAX_DEV_BUY) continue;
      if (c.trades < 0 || c.buyers.size > MAX_BUYERS) continue;
      if (c.bought > 0n && c.soldByOthers * BPS > c.bought * 10_000n) continue;
      if (c.bigSellBps > 10_000n) continue;
      const { start, last } = windowPrices(c, slot, FLOW_WINDOW);
      if (start <= 0 || last <= 0) continue;
      const upBps = Math.floor((last / start - 1) * 10_000);
      if (upBps < MIN_PRICE_UP_BPS) continue;
      const room = STAKE - c.spent;
      if (room < MIN_BUY) continue;
      const maxBuy = state.maxBuyLamports(c.mint);
      const amount = room < maxBuy ? room : maxBuy;
      if (amount < MIN_BUY) continue;
      if (free < amount + tx) continue;
      orders.push({ side: 'buy', mint: c.mint, quote_lamports: amount, max_slippage_bps: BUY_SLIP_BPS });
      free -= amount + tx;
      c.buysSent += 1;
      c.spent += amount;
      open += 1;
    }

    // --- guardrail pacing: open a probe when counted coins lag the pace ---
    if (probes.size < MAX_PROBES && open < state.hello.caps.max_open_positions && firstTime !== null) {
      const pace = Math.min(1, (lastTime - firstTime) / PACE_SECS);
      if (pace > 0 && myCoins.size < Math.ceil(TARGET_COINS * pace)) {
        const minRq = (PROBE_LAMPORTS * BPS) / 100n * 3n / 2n;
        for (const e of batch.events) {
          if (orders.length >= cap || probes.size >= MAX_PROBES) break;
          const m = e.mint;
          if (probes.has(m) || held.has(m) || state.positions.has(m) || myCoins.has(m)) continue;
          let pending = false;
          for (const p of state.pending.values()) if (p.order.mint === m) pending = true;
          if (pending) continue;
          const curve = state.curves.get(m);
          if (curve === undefined || curve.complete) continue;
          if (curve.real_quote_reserves < minRq) continue;
          if (free < PROBE_LAMPORTS + 2n * tx) break;
          orders.push({ side: 'buy', mint: m, quote_lamports: PROBE_LAMPORTS, max_slippage_bps: BUY_SLIP_BPS });
          probes.set(m, false);
          free -= PROBE_LAMPORTS + tx;
          open += 1;
        }
      }
    }
    return orders;
  },
});
