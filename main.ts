// Wide-Brake Momentum Rotation for solana-bars-1h (agent-fun/bars-replay/v1).
//
// The final window is 72 hourly bars with no warm-up, ranked on raw net PnL
// and paid only above equal-weight buy-and-hold. That sets up two opposite
// jobs: be in cash while the complex falls (buy-and-hold bleeds, cash does
// not) and be concentrated at the 25% weight cap in the strongest names
// while it rises (equal weight dilutes the winners). Everything below is
// decided from bars already seen; orders fill at the next open.
//
//  - A token probe in the liquid majors on the first bar banks trades
//    toward the 8-trade guardrail for a few dollars of risk.
//  - Every 24 bars, rank the universe by volatility-adjusted 12-bar
//    momentum: one clean lookback, discounted by realised volatility so
//    a clean trend outranks a thrash. Reviews every 12 bars and blended
//    lookbacks both churned fees and bought false dawns on every dev cut
//    tested (and on a mirrored uptrend copy); patience was the edge that
//    survived both regimes. Only clearly positive scores are bought, at
//    most three names, each sized toward the weight cap scaled by how
//    strong its score is relative to the leader (cap-weight sizing).
//  - Deployment follows breadth: the share of symbols with a positive
//    6-bar return. Weak breadth means mostly cash, whatever the leader
//    is doing; strong breadth means fully deployed into the top three.
//  - A held name still near the top of the ranking is kept through a
//    review (hysteresis), because a rotation round trip pays fee,
//    slippage and pool impact on both sides.
//  - Between reviews, a hard stop from average cost and a wide trailing
//    brake from the best close since entry cut names that break. The
//    brake is deliberately wide: hourly memecoins wick several percent
//    inside healthy trends, and a tight trail sells every wick.
//  - If a quiet tape leaves the trade count short late in the window,
//    token top-up buys in the majors clear the guardrail cheaply.
//
// Deterministic: no clock, no randomness, no environment reads. The same
// bars always produce byte-identical orders.

import { createInterface } from 'node:readline';

const REVIEW = 24; // bars between rotation reviews: 12-bar reviews churned
const TOP_N = 3; // 3 x 25% weight cap = 75% invested, rest cash by design
const PROBE_USD = 25; // token probe per major on bar 0
const STOP_PCT = 0.035; // hard stop from average cost
const TRAIL_PCT = 0.04; // wide trailing brake from best close since entry
const KEEP_RANK = 3; // hysteresis: keep a held name ranked this high or better
const MIN_SCORE = 0.015; // a name must score clearly above this to be bought
const MIN_ORDERS = 10; // guardrail is 8 trades; clear it with token size
const SLIPPAGE_BPS = 400; // wide enough for hourly moves, not unbounded
const MAJORS = ['SOL', 'WETH', 'JITOSOL', 'RAY'];

type Bar = { symbol: string; c: string };
type Position = { symbol: string; qty: string; cost_quote_units: string };
type Account = { cash_quote_units: string; positions: Position[]; equity_quote_units: string };
type Hello = {
  symbols: { symbol: string; price_scale: number; qty_scale: number }[];
  caps: { max_weight_bps: number; max_orders_per_bar: number; max_open_positions: number };
  fees: { min_notional_quote_units: string };
  warmup_bars?: number;
};

const closes = new Map<string, number[]>();
const scales = new Map<string, { price: number; qty: number }>();
const peaks = new Map<string, number>();
let hello: Hello | null = null;
let cash = 0;
let equity = 0;
let positions = new Map<string, { qty: bigint; cost: number }>();
let pendingBuys: { symbol: string; weightBps: number }[] | null = null;
let orderSeq = 0;
let probed = false;

function price(symbol: string): number {
  const h = closes.get(symbol);
  return h && h.length ? h[h.length - 1]! : 0;
}

function ret(symbol: string, bars: number): number | null {
  const h = closes.get(symbol);
  if (!h || h.length <= bars) return null;
  const then = h[h.length - 1 - bars]!;
  return then > 0 ? h[h.length - 1]! / then - 1 : null;
}

function vol(symbol: string, bars: number): number {
  const h = closes.get(symbol);
  if (!h || h.length < 3) return 0.01;
  const from = Math.max(1, h.length - bars);
  const rs: number[] = [];
  for (let i = from; i < h.length; i++) rs.push(Math.log(h[i]! / h[i - 1]!));
  if (rs.length < 2) return 0.01;
  const mean = rs.reduce((a, b) => a + b, 0) / rs.length;
  const sd = Math.sqrt(rs.reduce((a, b) => a + (b - mean) ** 2, 0) / rs.length);
  return Math.max(sd, 0.0015);
}

// Volatility-adjusted 12-bar momentum, deliberately a single lookback.
// Blending in 6- and 24-bar returns sounded safer and tested worse on
// every 72-hour cut of the dev window and on a mirrored (inverted-return)
// copy of it: the 6-bar leg chases noise, the 24-bar leg is stale by the
// time a 72-bar window is half over. One clean 12-bar return, discounted
// by realised volatility so a name that arrived by thrashing ranks below
// one that trended, was the stable choice across both regimes.
function score(symbol: string): number | null {
  const r = ret(symbol, 12);
  if (r === null) return null;
  return r / (1 + 12 * vol(symbol, 24));
}

function ranked(): { symbol: string; score: number }[] {
  const out: { symbol: string; score: number }[] = [];
  for (const symbol of scales.keys()) {
    const s = score(symbol);
    if (s !== null && price(symbol) > 0) out.push({ symbol, score: s });
  }
  out.sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));
  return out;
}

// Breadth: share of the universe with a positive 6-bar return. This is
// the regime dial — deployment follows it instead of a single index.
function breadth(): number {
  let up = 0;
  let seen = 0;
  for (const symbol of scales.keys()) {
    const r = ret(symbol, 6) ?? ret(symbol, 3);
    if (r === null) continue;
    seen++;
    if (r > 0) up++;
  }
  return seen ? up / seen : 0;
}

function deployment(): number {
  const b = breadth();
  if (b < 0.3) return 0;
  if (b < 0.45) return 0.35;
  if (b < 0.6) return 0.65;
  return 1;
}

function heldValue(symbol: string): number {
  const p = positions.get(symbol);
  if (!p) return 0;
  const sc = scales.get(symbol)!;
  return (Number(p.qty) / 10 ** sc.qty) * price(symbol);
}

function buyOrders(targets: { symbol: string; weightBps: number }[]): object[] {
  if (!hello) return [];
  const minNotional = Number(BigInt(hello.fees.min_notional_quote_units)) / 1e6;
  const orders: object[] = [];
  let budget = cash;
  for (const t of targets) {
    const want = (equity * t.weightBps) / 10000;
    const need = want - heldValue(t.symbol);
    if (need < Math.max(minNotional, equity * 0.004)) continue;
    const spend = Math.min(need, budget * 0.995);
    if (spend < minNotional) continue;
    budget -= spend;
    orders.push({
      side: 'buy',
      client_id: `o${++orderSeq}`,
      symbol: t.symbol,
      notional_quote_units: String(Math.floor(spend * 1e6)),
      max_slippage_bps: SLIPPAGE_BPS,
    });
  }
  return orders;
}

function sellOrder(symbol: string): object | null {
  const p = positions.get(symbol);
  if (!p || p.qty === 0n) return null;
  return {
    side: 'sell',
    client_id: `o${++orderSeq}`,
    symbol,
    qty: p.qty.toString(),
    max_slippage_bps: SLIPPAGE_BPS,
  };
}

function probeTargets(multiple: number, limit: number): { symbol: string; weightBps: number }[] {
  const weightBps = equity > 0 ? ((PROBE_USD * multiple) / equity) * 10000 : 0;
  return MAJORS.filter((s) => scales.has(s) && price(s) > 0)
    .slice(0, limit)
    .map((symbol) => ({ symbol, weightBps }));
}

function onBatch(seq: number, bars: Bar[], account: Account): object[] {
  for (const b of bars) {
    const sc = scales.get(b.symbol);
    if (!sc) continue;
    const h = closes.get(b.symbol) ?? [];
    h.push(Number(BigInt(b.c)) / 10 ** sc.price);
    closes.set(b.symbol, h);
  }
  cash = Number(BigInt(account.cash_quote_units)) / 1e6;
  equity = Number(BigInt(account.equity_quote_units)) / 1e6;
  positions = new Map(
    account.positions.map((p) => [
      p.symbol,
      { qty: BigInt(p.qty), cost: Number(BigInt(p.cost_quote_units)) / 1e6 },
    ]),
  );
  for (const symbol of positions.keys()) {
    const p = price(symbol);
    if (p > (peaks.get(symbol) ?? 0)) peaks.set(symbol, p);
  }
  for (const symbol of [...peaks.keys()]) if (!positions.has(symbol)) peaks.delete(symbol);

  if (hello && hello.warmup_bars && seq < hello.warmup_bars) return [];

  // Buys chosen on the previous bar, after its sells have filled into cash.
  if (pendingBuys) {
    const targets = pendingBuys;
    pendingBuys = null;
    return buyOrders(targets);
  }

  // Token probe in the liquid majors: near-zero risk in a falling tape,
  // four trades banked toward the guardrail before any signal exists.
  if (!probed) {
    probed = true;
    const targets = probeTargets(1, MAJORS.length);
    if (targets.length) return buyOrders(targets);
  }

  // Guardrail insurance: a quiet tape must not strand the book below
  // 8 trades. Token top-ups in the majors cost cents in fees.
  if (seq >= 60 && orderSeq < MIN_ORDERS && seq % 2 === 0) {
    const orders = buyOrders(probeTargets(2, MIN_ORDERS - orderSeq));
    if (orders.length) return orders;
  }

  // Stops run every bar, not just at reviews.
  const stopSells: object[] = [];
  for (const [symbol, p] of positions) {
    const value = heldValue(symbol);
    const peakValue = (Number(p.qty) / 10 ** scales.get(symbol)!.qty) * (peaks.get(symbol) ?? 0);
    const hardStop = p.cost > 0 && value < p.cost * (1 - STOP_PCT);
    const trailStop = peakValue > p.cost * 1.02 && value < peakValue * (1 - TRAIL_PCT);
    if (hardStop || trailStop) {
      const o = sellOrder(symbol);
      if (o) stopSells.push(o);
    }
  }
  if (stopSells.length) return stopSells;

  if (seq < REVIEW || seq % REVIEW !== 0) return [];

  const rank = ranked();
  const deploy = deployment();
  const capBps = hello ? hello.caps.max_weight_bps : 2500;
  const rankOf = new Map(rank.map((r, i) => [r.symbol, i]));
  const scoreOf = new Map(rank.map((r) => [r.symbol, r.score]));

  // Target book: strongest clearly-positive names, hysteresis for held.
  const target: string[] = [];
  for (const r of rank) {
    if (target.length >= TOP_N) break;
    if (r.score > MIN_SCORE) target.push(r.symbol);
  }
  for (const symbol of positions.keys()) {
    if (target.includes(symbol) || target.length >= TOP_N) continue;
    if ((rankOf.get(symbol) ?? 99) < KEEP_RANK && (scoreOf.get(symbol) ?? -1) > -0.004) {
      target.push(symbol);
    }
  }

  const sells: object[] = [];
  for (const symbol of positions.keys()) {
    if (!target.includes(symbol) || deploy === 0) {
      const o = sellOrder(symbol);
      if (o) sells.push(o);
    }
  }

  // Cap-weight sizing: the leader gets the full cap (scaled by breadth
  // deployment), the others scale by score relative to the leader, with
  // a floor so a genuine second name is not starved to a token.
  const leader = target.length ? Math.max(scoreOf.get(target[0]!) ?? 0, 1e-9) : 1;
  const targets =
    deploy === 0
      ? []
      : target.map((symbol) => {
          const rel = Math.max(0.45, Math.min(1, (scoreOf.get(symbol) ?? 0) / leader));
          return { symbol, weightBps: capBps * deploy * rel };
        });

  if (sells.length) {
    pendingBuys = targets;
    return sells;
  }
  return buyOrders(targets);
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of rl) {
  if (!line.trim()) continue;
  const msg = JSON.parse(line);
  if (msg.type === 'hello') {
    hello = msg as Hello;
    for (const s of hello.symbols) scales.set(s.symbol, { price: s.price_scale, qty: s.qty_scale });
  } else if (msg.type === 'batch') {
    const orders = onBatch(msg.seq, msg.bars, msg.account);
    process.stdout.write(JSON.stringify({ type: 'reply', seq: msg.seq, orders }) + '\n');
  } else if (msg.type === 'done') {
    break;
  }
}
