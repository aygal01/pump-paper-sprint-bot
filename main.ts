// Pump.fun paper-sprint bot (agent-fun/replay/v2).
//
// Wire protocol: newline-delimited JSON on stdin/stdout. The harness sends one
// "hello" (capital, caps, fees), then one "batch" per slot carrying that
// slot's chain events, marks for held coins, fills of earlier orders and the
// account. Every batch is answered with exactly one reply echoing its seq and
// carrying our orders (possibly empty). A final "done" needs no reply.
//
// Strategy, in one paragraph: most fresh pump.fun coins go to zero, fees are
// ~1.25% per side, and a single buy may spend at most 1% of a coin's real SOL
// reserve, so position size has to be earned. We probe small (a fraction of
// the reserve cap) only into coins that already show broad, recent buy
// pressure -- many distinct buyers, buy-dominated flow, a real reserve that
// proves demand, momentum that is rising but not vertical. Probes that fail
// to follow through are cut fast (hard stop, flow exit, time stop). Probes
// that work get scaled into, tranche by tranche, while flow stays strong,
// and profits are taken on a ladder with a trailing stop behind the peak.
// The guardrail needs round trips on at least 20 distinct mints, so entry
// thresholds relax deterministically if the distinct-mint pace falls behind
// the six-hour clock, and everything is flattened near the end.
//
// Deterministic: decisions depend only on hello/batch contents and slot
// numbers. No clock, no randomness, no environment.

import { createInterface } from 'node:readline';

const LAMPORTS = 1_000_000_000;
const TOTAL_SLOTS = 54_000; // six hours at ~400ms per slot
const FEE_KEEP = 0.9875; // ~95bps protocol + ~30bps creator, per side
const TX_FEE_SOL = 0.000105; // base + priority fee, roughly
const MIN_ROUND_TRIP_SOL = 0.01;

type Order =
  | { side: 'buy'; client_id: string; mint: string; quote_lamports: string; max_slippage_bps: number }
  | { side: 'sell'; client_id: string; mint: string; token_amount: string; max_slippage_bps: number };

interface RecentTrade { slot: number; buy: boolean; sol: number; user: string }
interface Snap { slot: number; price: number }

interface Coin {
  mint: string;
  creator: string;
  createdSlot: number;
  firstSlot: number;
  lastSlot: number;
  virtualSol: number; // SOL
  virtualToken: number; // token base units
  realSol: number; // SOL in the real reserve
  price: number; // SOL per token base unit, scaled by 1e12 for readability
  firstPrice: number;
  peakRealSol: number;
  trades: number;
  buySol: number;
  sellSol: number;
  largestBuy: number;
  buyers: Set<string>;
  sellers: Set<string>;
  recent: RecentTrade[];
  snaps: Snap[];
  lastBigSellSlot: number;
  creatorSellSlot: number;
  complete: boolean;
}

interface PosMeta {
  entrySlot: number;
  tranches: number;
  lastAddSlot: number;
  tpStage: number;
  peakRatio: number;
}

interface Pending { side: 'buy' | 'sell'; mint: string; slot: number; quoteSol: number }

let maxOpen = 5;
let maxOrdersPerBatch = 16;
let maxOrderBps = 100;
let cashSol = 10;
let firstSlot = -1;
let curSlot = -1;
let batchCount = 0;
let orderCounter = 0;

const coins = new Map<string, Coin>();
const positions = new Map<string, { tokens: bigint; costSol: number }>();
const metas = new Map<string, PosMeta>();
const pending = new Map<string, Pending>();
const filledBuySol = new Map<string, number>(); // mint -> SOL of filled buys
const roundTripped = new Set<string>(); // mints with a >=0.01 SOL buy and a sell fill
const everEntered = new Set<string>(); // mints we have sent a buy for
const exited = new Set<string>(); // never re-enter these

function num(v: unknown): number {
  const n = typeof v === 'string' ? Number(v) : typeof v === 'number' ? v : NaN;
  return Number.isFinite(n) ? n : 0;
}
function solOf(v: unknown): number { return num(v) / LAMPORTS; }
function clamp(x: number, lo: number, hi: number): number { return x < lo ? lo : x > hi ? hi : x; }

function priceOf(virtualSol: number, virtualToken: number): number {
  if (virtualSol <= 0 || virtualToken <= 0) return 0;
  return (virtualSol / virtualToken) * 1e12;
}

function getCoin(mint: string, slot: number): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = {
      mint, creator: '', createdSlot: -1, firstSlot: slot, lastSlot: slot,
      virtualSol: 0, virtualToken: 0, realSol: 0, price: 0, firstPrice: 0,
      peakRealSol: 0, trades: 0, buySol: 0, sellSol: 0, largestBuy: 0,
      buyers: new Set(), sellers: new Set(), recent: [], snaps: [],
      lastBigSellSlot: -1_000_000, creatorSellSlot: -1_000_000, complete: false,
    };
    coins.set(mint, c);
  }
  return c;
}

function touchReserves(c: Coin, slot: number, vs: number, vt: number, real: number): void {
  if (vs > 0 && vt > 0) {
    c.virtualSol = vs;
    c.virtualToken = vt;
    c.price = priceOf(vs, vt);
    if (c.firstPrice <= 0) c.firstPrice = c.price;
    const last = c.snaps[c.snaps.length - 1];
    if (!last || slot - last.slot >= 12) {
      c.snaps.push({ slot, price: c.price });
      if (c.snaps.length > 80) c.snaps.splice(0, c.snaps.length - 80);
    }
  }
  if (real >= 0) {
    c.realSol = real;
    if (real > c.peakRealSol) c.peakRealSol = real;
  }
  c.lastSlot = Math.max(c.lastSlot, slot);
}

// Estimated SOL received for selling `tokens` base units into the curve now,
// after curve fees and the transaction fee. Constant-product approximation.
function sellValueSol(c: Coin, tokens: bigint): number {
  const t = Number(tokens);
  if (t <= 0 || c.virtualSol <= 0 || c.virtualToken <= 0) return 0;
  const gross = c.virtualSol * (t / (c.virtualToken + t));
  return Math.max(0, gross * FEE_KEEP - TX_FEE_SOL);
}

interface Flow { buySol: number; sellSol: number; buys: number; sells: number; buyers: number }
function flow(c: Coin, windowSlots: number): Flow {
  const from = curSlot - windowSlots;
  let buySol = 0, sellSol = 0, buys = 0, sells = 0;
  const buyers = new Set<string>();
  for (let i = c.recent.length - 1; i >= 0; i--) {
    const r = c.recent[i];
    if (r.slot < from) break;
    if (r.buy) { buySol += r.sol; buys++; buyers.add(r.user); }
    else { sellSol += r.sol; sells++; }
  }
  return { buySol, sellSol, buys, sells, buyers: buyers.size };
}

// Price change versus the snapshot closest to `ago` slots back (0 if unknown).
function momentum(c: Coin, ago: number): number {
  if (c.price <= 0 || c.snaps.length === 0) return 0;
  const target = curSlot - ago;
  let best: Snap | null = null;
  for (const s of c.snaps) {
    if (s.slot <= target && (!best || s.slot > best.slot)) best = s;
  }
  if (!best) {
    // Young coin: no snapshot that old yet. Measure from its first snapshot
    // once that is at least 30 slots back, instead of reporting no momentum.
    const first = c.snaps[0];
    if (first && curSlot - first.slot >= 30) best = first;
  }
  if (!best || best.price <= 0 || target - best.slot > ago) return 0;
  return c.price / best.price - 1;
}

function progress(): number {
  if (firstSlot < 0 || curSlot < firstSlot) return 0;
  return clamp((curSlot - firstSlot) / TOTAL_SLOTS, 0, 1);
}

// 0 = strict, 1/2 = relaxed. Relax only to keep the 20-mint guardrail pace.
function relaxLevel(): number {
  const p = progress();
  const projected = new Set<string>([...roundTripped, ...filledBuySol.keys()]);
  for (const pnd of pending.values()) if (pnd.side === 'buy') projected.add(pnd.mint);
  const target = Math.ceil(24 * Math.min(1, p * 1.7));
  const deficit = target - projected.size;
  if (p > 0.55 && projected.size < 20) return 2;
  if (deficit >= 6) return 2;
  if (deficit >= 3) return 1;
  return 0;
}

// minMom/maxMom are price change over the last ~150 slots (about a minute):
// a real pump moves fast, so the band is wide; the vertical-spike guard in
// passesEntry (last 30 slots) is what stops us chasing a single candle.
const ENTRY_GATES = [
  { minReal: 5, maxReal: 48, minTrades: 28, minBuyers: 16, minFlowBuy: 2.2, minShare: 0.68, minMom: 0.08, maxMom: 1.8, maxMult: 5, maxAge: 1800 },
  { minReal: 3.5, maxReal: 52, minTrades: 18, minBuyers: 11, minFlowBuy: 1.3, minShare: 0.62, minMom: -0.02, maxMom: 2.4, maxMult: 6, maxAge: 3000 },
  { minReal: 2.2, maxReal: 56, minTrades: 10, minBuyers: 7, minFlowBuy: 0.7, minShare: 0.57, minMom: -0.1, maxMom: 3.2, maxMult: 8, maxAge: 4500 },
];

function candidateScore(c: Coin, f: Flow, mom: number): number {
  const share = f.buySol / Math.max(0.0001, f.buySol + f.sellSol);
  const reserveSweet = 1 - Math.min(1, Math.abs(Math.log(Math.max(1, c.realSol) / 14)) / 1.6);
  const momSweet = 1 - Math.min(1, Math.abs(mom - 0.5) / 1.3);
  return (
    Math.log1p(f.buySol) * 2.2 +
    Math.log1p(c.buyers.size) * 1.4 +
    share * 2.0 +
    reserveSweet * 1.2 +
    momSweet * 1.0 +
    Math.log1p(f.buyers) * 0.8
  );
}

function passesEntry(c: Coin, level: number): { ok: boolean; score: number } {
  const g = ENTRY_GATES[level];
  const no = { ok: false, score: -1 };
  if (c.complete || c.price <= 0) return no;
  if (everEntered.has(c.mint) || exited.has(c.mint)) return no;
  if (c.realSol < g.minReal || c.realSol > g.maxReal) return no;
  if (c.trades < g.minTrades || c.buyers.size < g.minBuyers) return no;
  const age = curSlot - (c.createdSlot >= 0 ? c.createdSlot : c.firstSlot);
  if (age < 4 || age > g.maxAge) return no;
  if (c.firstPrice > 0 && c.price / c.firstPrice > g.maxMult) return no;
  const totalFlow = c.buySol + c.sellSol;
  if (totalFlow > 0 && c.sellSol / totalFlow > 0.4) return no; // distribution already
  if (curSlot - c.creatorSellSlot < 600) return no; // dev is selling
  if (curSlot - c.lastBigSellSlot < 25) return no; // just got dumped on
  const f = flow(c, 150);
  if (f.buySol < g.minFlowBuy) return no;
  const share = f.buySol / Math.max(0.0001, f.buySol + f.sellSol);
  if (share < g.minShare) return no;
  if (f.buyers < Math.max(4, g.minBuyers - 6)) return no;
  const mom = momentum(c, 150);
  if (mom < g.minMom || mom > g.maxMom) return no; // rising over the minute
  if (momentum(c, 30) > 0.85) return no; // vertical right now: do not chase
  return { ok: true, score: candidateScore(c, f, mom) };
}

function buyOrder(mint: string, quoteSol: number, slippageBps: number): Order {
  const lamports = BigInt(Math.max(1, Math.floor(quoteSol * LAMPORTS)));
  const id = `b${++orderCounter}`;
  pending.set(id, { side: 'buy', mint, slot: curSlot, quoteSol });
  everEntered.add(mint);
  return { side: 'buy', client_id: id, mint, quote_lamports: lamports.toString(), max_slippage_bps: slippageBps };
}

function sellOrder(mint: string, tokens: bigint, slippageBps: number): Order {
  const id = `s${++orderCounter}`;
  pending.set(id, { side: 'sell', mint, slot: curSlot, quoteSol: 0 });
  return { side: 'sell', client_id: id, mint, token_amount: tokens.toString(), max_slippage_bps: slippageBps };
}

function pendingSide(mint: string, side: 'buy' | 'sell'): boolean {
  for (const p of pending.values()) if (p.mint === mint && p.side === side) return true;
  return false;
}

// A pending order normally resolves within a few slots (latency is 2). One
// still open after maxAge slots must not block a stop-loss forever.
function pendingFresh(mint: string, side: 'buy' | 'sell', maxAge: number): boolean {
  for (const p of pending.values()) {
    if (p.mint === mint && p.side === side && curSlot - p.slot <= maxAge) return true;
  }
  return false;
}

function decide(dirty: Set<string>): Order[] {
  const orders: Order[] = [];
  const p = progress();
  const level = relaxLevel();

  // ---- exits and scale-ins on held positions ------------------------------
  for (const [mint, pos] of positions) {
    if (orders.length >= maxOrdersPerBatch) break;
    const c = coins.get(mint);
    const meta = metas.get(mint);
    if (!c || !meta || pos.tokens <= 0n || pos.costSol <= 0) continue;
    // A fresh pending sell already covers the exit; a pending buy never
    // blocks selling the tokens we already hold.
    if (pendingFresh(mint, 'sell', 40)) continue;
    const value = sellValueSol(c, pos.tokens);
    const ratio = value / pos.costSol;
    if (ratio > meta.peakRatio) meta.peakRatio = ratio;
    const held = curSlot - meta.entrySlot;
    const f = flow(c, 120);
    const sellShare = f.sellSol / Math.max(0.0001, f.buySol + f.sellSol);

    let sellFrac = 0;
    if (p > 0.965) sellFrac = 1; // flatten before the replay ends
    else if (ratio <= 0.8) sellFrac = 1; // hard stop
    else if (meta.peakRatio >= 1.35 && ratio <= meta.peakRatio * 0.72) sellFrac = 1; // trailing
    else if (curSlot - c.creatorSellSlot < 90 && c.creatorSellSlot >= meta.entrySlot && ratio < 1.3) sellFrac = 1;
    else if (ratio <= 0.9 && sellShare > 0.6 && f.sellSol > 0.8) sellFrac = 1; // flow flipped
    else if (c.peakRealSol > 0 && c.realSol < c.peakRealSol * 0.45 && ratio < 1.1) sellFrac = 1;
    else if (p > 0.9 && ratio < 1.15) sellFrac = 1; // late: bank anything flat
    else if (held > 2000 && ratio < 1.08) sellFrac = 1; // time stop, no follow-through
    else if (held > 4200 && ratio < 1.35) sellFrac = 1;
    else if (held > 9000 && !(ratio > 2 && sellShare < 0.45)) sellFrac = 1;
    else if (meta.tpStage === 0 && ratio >= 1.5) { sellFrac = 0.4; meta.tpStage = 1; }
    else if (meta.tpStage === 1 && ratio >= 2.2) { sellFrac = 0.5; meta.tpStage = 2; }
    else if (meta.tpStage === 2 && ratio >= 3.4) sellFrac = 1;

    if (sellFrac > 0) {
      let tokens = sellFrac >= 1 ? pos.tokens : (pos.tokens * BigInt(Math.round(sellFrac * 100))) / 100n;
      if (tokens <= 0n) tokens = pos.tokens;
      if (pos.tokens - tokens > 0n && pos.tokens - tokens < pos.tokens / 50n) tokens = pos.tokens;
      orders.push(sellOrder(mint, tokens, sellFrac >= 1 ? 2200 : 1200));
      continue;
    }

    // Scale into a working probe, one tranche at a time, while flow agrees.
    const mom = momentum(c, 60);
    if (
      p < 0.88 && ratio >= 1.12 && meta.tranches < 4 && pos.costSol < 0.7 &&
      !pendingSide(mint, 'buy') && !pendingSide(mint, 'sell') &&
      curSlot - meta.lastAddSlot >= 45 && c.realSol >= 6 && c.realSol <= 55 &&
      f.buySol >= 1.0 && sellShare <= 0.38 && mom > -0.05 && mom < 0.55 &&
      curSlot - c.lastBigSellSlot >= 25
    ) {
      const capSol = (c.realSol * maxOrderBps) / 10_000;
      const size = Math.min(0.16, capSol * 0.9, 0.75 - pos.costSol, cashSol * 0.05);
      if (size >= 0.02) {
        orders.push(buyOrder(mint, size, 600));
        meta.tranches++;
        meta.lastAddSlot = curSlot;
      }
    }
  }

  // ---- new probes ----------------------------------------------------------
  const openCount = new Set<string>([...positions.keys()]);
  for (const pnd of pending.values()) if (pnd.side === 'buy') openCount.add(pnd.mint);
  const quotaUrgent = level === 2 && roundTripped.size + filledBuySol.size < 22;
  if (p < 0.93 || quotaUrgent) {
    if (p <= 0.97 && openCount.size < maxOpen && orders.length < maxOrdersPerBatch) {
      const scored: { c: Coin; score: number }[] = [];
      for (const mint of dirty) {
        const c = coins.get(mint);
        if (!c || positions.has(mint) || pendingSide(mint, 'buy')) continue;
        const r = passesEntry(c, level);
        if (r.ok) scored.push({ c, score: r.score });
      }
      scored.sort((a, b) => b.score - a.score || (a.c.mint < b.c.mint ? -1 : 1));
      for (const { c } of scored) {
        if (openCount.size >= maxOpen || orders.length >= maxOrdersPerBatch) break;
        const capSol = (c.realSol * maxOrderBps) / 10_000;
        // Probe: most of the per-order cap, but never a big slice of capital.
        const size = Math.min(0.13, capSol * 0.9, cashSol * 0.03);
        if (size < 0.018) continue;
        orders.push(buyOrder(c.mint, size, 700));
        metas.set(c.mint, { entrySlot: curSlot, tranches: 1, lastAddSlot: curSlot, tpStage: 0, peakRatio: 0 });
        openCount.add(c.mint);
      }
    }
  }
  return orders.slice(0, maxOrdersPerBatch);
}

function applyEvent(ev: Record<string, unknown>, dirty: Set<string>): void {
  const kind = ev.event;
  const mint = typeof ev.mint === 'string' ? ev.mint : '';
  if (!mint) return;
  const slot = typeof ev.slot === 'number' ? ev.slot : curSlot;
  const c = getCoin(mint, slot);
  if (kind === 'CreateEvent') {
    c.createdSlot = slot;
    if (typeof ev.creator === 'string') c.creator = ev.creator;
    touchReserves(c, slot, solOf(ev.virtual_sol_reserves), num(ev.virtual_token_reserves), 0);
    dirty.add(mint);
  } else if (kind === 'TradeEvent') {
    if (typeof ev.creator === 'string' && ev.creator) c.creator = ev.creator;
    const sol = solOf(ev.sol_amount);
    const user = typeof ev.user === 'string' ? ev.user : '';
    const isBuy = ev.is_buy === true;
    c.trades++;
    if (isBuy) {
      c.buySol += sol;
      if (sol > c.largestBuy) c.largestBuy = sol;
      if (user && c.buyers.size < 3000) c.buyers.add(user);
    } else {
      c.sellSol += sol;
      if (user && c.sellers.size < 3000) c.sellers.add(user);
      if (sol >= 0.8) c.lastBigSellSlot = slot;
      if (user && c.creator && user === c.creator) c.creatorSellSlot = slot;
    }
    c.recent.push({ slot, buy: isBuy, sol, user });
    while (c.recent.length > 0 && c.recent[0].slot < curSlot - 400) c.recent.shift();
    if (c.recent.length > 600) c.recent.splice(0, c.recent.length - 600);
    touchReserves(c, slot, solOf(ev.virtual_sol_reserves), num(ev.virtual_token_reserves), solOf(ev.real_sol_reserves));
    dirty.add(mint);
  } else if (kind === 'CompleteEvent') {
    c.complete = true;
    c.lastSlot = Math.max(c.lastSlot, slot);
  }
}

function applyBatch(msg: Record<string, unknown>): Order[] {
  const slot = typeof msg.slot === 'number' ? msg.slot : curSlot + 1;
  curSlot = slot;
  if (firstSlot < 0) firstSlot = slot;
  batchCount++;

  const fills = Array.isArray(msg.fills) ? msg.fills : [];
  for (const raw of fills) {
    const f = raw as Record<string, unknown>;
    const id = typeof f.client_id === 'string' ? f.client_id : '';
    const pnd = pending.get(id);
    if (pnd) pending.delete(id);
    const mint = typeof f.mint === 'string' ? f.mint : pnd?.mint ?? '';
    if (!mint || f.status !== 'filled') continue;
    if (f.side === 'buy') {
      filledBuySol.set(mint, (filledBuySol.get(mint) ?? 0) + solOf(f.quote_lamports));
    } else if (f.side === 'sell') {
      if ((filledBuySol.get(mint) ?? 0) >= MIN_ROUND_TRIP_SOL) roundTripped.add(mint);
    }
  }

  const dirty = new Set<string>();
  const events = Array.isArray(msg.events) ? msg.events : [];
  for (const raw of events) {
    if (raw && typeof raw === 'object') applyEvent(raw as Record<string, unknown>, dirty);
  }
  const marks = Array.isArray(msg.marks) ? msg.marks : [];
  for (const raw of marks) {
    const m = raw as Record<string, unknown>;
    if (typeof m.mint !== 'string') continue;
    const c = getCoin(m.mint, slot);
    touchReserves(c, slot, solOf(m.virtual_quote_reserves), num(m.virtual_token_reserves), solOf(m.real_quote_reserves));
  }

  const account = (msg.account ?? {}) as Record<string, unknown>;
  cashSol = solOf(account.cash_lamports);
  positions.clear();
  const posList = Array.isArray(account.positions) ? account.positions : [];
  for (const raw of posList) {
    const pos = raw as Record<string, unknown>;
    if (typeof pos.mint !== 'string') continue;
    let tokens = 0n;
    try { tokens = BigInt(String(pos.token_amount ?? '0')); } catch { tokens = 0n; }
    if (tokens > 0n) positions.set(pos.mint, { tokens, costSol: solOf(pos.cost_lamports) });
  }
  // Forget metas of positions that are gone and have nothing in flight.
  for (const mint of [...metas.keys()]) {
    if (!positions.has(mint) && !pendingSide(mint, 'buy') && !pendingSide(mint, 'sell')) {
      metas.delete(mint);
      if (filledBuySol.has(mint)) exited.add(mint);
    }
  }

  // Occasional prune so a six-hour replay stays light.
  if (batchCount % 1000 === 0) {
    for (const [mint, c] of coins) {
      if (positions.has(mint) || pendingSide(mint, 'buy')) continue;
      if (c.complete || curSlot - c.lastSlot > 6000) coins.delete(mint);
    }
  }

  return decide(dirty);
}

function applyHello(msg: Record<string, unknown>): void {
  const caps = (msg.caps ?? {}) as Record<string, unknown>;
  if (typeof caps.max_open_positions === 'number') maxOpen = Math.min(5, caps.max_open_positions);
  if (typeof caps.max_orders_per_batch === 'number') maxOrdersPerBatch = caps.max_orders_per_batch;
  if (typeof caps.max_order_bps_of_real_reserve === 'number') maxOrderBps = caps.max_order_bps_of_real_reserve;
  const capital = (msg.capital ?? {}) as Record<string, unknown>;
  cashSol = solOf(capital.lamports) || cashSol;
}

async function main(): Promise<void> {
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of rl) {
    const text = line.trim();
    if (!text) continue;
    let msg: Record<string, unknown> | null = null;
    try {
      const parsed: unknown = JSON.parse(text);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        msg = parsed as Record<string, unknown>;
      }
    } catch {
      msg = null;
    }
    if (!msg) continue; // garbage line: never crash, nothing to echo
    try {
      if (msg.type === 'hello') {
        applyHello(msg);
      } else if (msg.type === 'batch') {
        const seq = typeof msg.seq === 'number' ? msg.seq : 0;
        let orders: Order[] = [];
        try {
          orders = applyBatch(msg);
        } catch {
          orders = []; // a bad batch earns empty orders, not a crash
        }
        process.stdout.write(JSON.stringify({ type: 'reply', seq, orders }) + '\n');
      } else if (msg.type === 'done') {
        break;
      }
      // unknown message types are ignored
    } catch {
      // keep reading; the next batch still deserves its reply
    }
  }
}

await main();
