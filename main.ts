// Pump.fun Paper Sprint (6h) — momentum-with-breadth paper trader.
//
// Protocol: agent-fun/replay/v2. The harness sends one `hello` line, then a
// `batch` line per slot group (events, marks, fills, account), and finally
// `done`. We answer every batch with exactly one reply line carrying our
// orders for that seq. Everything is deterministic: decisions depend only on
// slots and event data, never on wall-clock time or randomness, so two runs
// over the same replay produce byte-identical order logs.
//
// Strategy in one paragraph: most pump.fun coins die, but the ones that run
// show it early — price breaking up on broad, repeated buying from many
// distinct wallets while real SOL reserves build. We only buy that pattern
// (never a lone whale, never after the creator starts selling), size each
// order as a small slice of the curve's real reserve, and exit mechanically:
// take-profit scale-out, hard stop-loss, trailing stop once in profit, and a
// time exit so dead coins cannot squat in one of the five position slots.
// A drawdown brake halts new buys long before the 50% guardrail is in danger,
// and a breadth pacer relaxes entry thresholds late in the window if we still
// owe the guardrail its 20 distinct round-tripped coins.

type Order =
  | { side: "buy"; client_id: string; mint: string; quote_lamports: string; max_slippage_bps: number }
  | { side: "sell"; client_id: string; mint: string; token_amount: string; max_slippage_bps: number };

interface TradeRec {
  slot: number;
  buy: boolean;
  sol: number; // SOL, not lamports
  user: string;
  price: number; // lamports per token unit after this trade
}

interface MintState {
  mint: string;
  creator: string | null;
  firstSlot: number;
  createdSlot: number | null;
  lastSlot: number;
  price: number; // latest lamports per token unit, 0 = unknown
  realSol: number; // real SOL reserves of the curve, in SOL
  trades: TradeRec[]; // recent trades only, pruned by slot
  completed: boolean;
  buysByUs: number;
  cooldownUntil: number;
}

interface Position {
  mint: string;
  tokens: bigint;
  entryPrice: number; // lamports per token unit, fees included when known
  entrySlot: number;
  peakPrice: number;
  scaledOut: boolean;
  filler: boolean; // breadth-filler trade: exits faster and smaller
}

// ---- strategy constants (slots are ~0.4s; 6h is roughly 54,000 slots) ----
const LOOKBACK_SLOTS = 450; // ~3 minutes of flow for the entry signal
const MIN_AGE_SLOTS = 120; // let a coin print some history before judging it
const MAX_AGE_SLOTS = 12_000; // stale coins rarely start a fresh run
const MIN_MOMENTUM = 1.25; // price vs. lookback start: a real move, already confirmed
const MAX_MOMENTUM = 1.8; // a vertical blowoff in 3 minutes is exit liquidity, not entry
const MIN_BUY_SOL = 1.2; // recent buy volume, SOL
const MIN_BUY_SELL_RATIO = 3;
const MIN_UNIQUE_BUYERS = 8;
const MIN_RECENT_TRADES = 12;
const MAX_SINGLE_BUYER_SHARE = 0.4; // one wallet dominating = exit liquidity trap
const MIN_REAL_SOL = 2.5; // enough curve depth that our order is not the market
const MAX_REAL_SOL = 40; // late-curve coins have little upside left
const BASE_ORDER_SOL = 0.18;
const MIN_ORDER_SOL = 0.02; // comfortably above the 0.01 SOL round-trip bar
const MAX_CASH_FRACTION = 0.03;
const RESERVE_FRACTION = 0.0095; // stay under the 1%-of-real-reserve order cap
const TAKE_PROFIT = 1.32; // scale out half here
const STOP_LOSS = 0.88; // hard exit at -12%: momentum entries are wrong fast or not at all
const TRAIL_ARM = 1.15; // trailing stop arms at +15%
const TRAIL_GAP = 0.88; // ...and exits 12% below the peak
const TIME_EXIT_SLOTS = 600; // ~4 minutes, then free the slot
const FILLER_ORDER_SOL = 0.03; // breadth-filler size: guardrail insurance, kept tiny
const FILLER_TIME_EXIT_SLOTS = 450;
const FILLER_TAKE_PROFIT = 1.18;
const FILLER_STOP_LOSS = 0.9;
const STALE_EXIT_SLOTS = 600; // no trades at all for ~4 minutes: get out
const MAX_DISTINCT = 40; // churn cap; fees punish over-trading
const MAX_BUYS_PER_MINT = 1; // never chase the same coin twice
const DRAWDOWN_HALT = 0.1; // stop opening positions past 10% peak-to-trough
const BUY_SLIPPAGE_BPS = 1_000;
const SELL_SLIPPAGE_BPS = 2_000;

const LAMPORTS = 1_000_000_000;

let capitalLamports = 10 * LAMPORTS;
let maxOpenPositions = 5;
let maxOrdersPerBatch = 16;
let firstBatchSlot: number | null = null;
let orderCounter = 0;

const mints = new Map<string, MintState>();
const positions = new Map<string, Position>();
const pendingBuys = new Set<string>();
const pendingFiller = new Set<string>(); // mints whose pending buy is a filler
const pendingSells = new Set<string>();
const distinctBought = new Set<string>();
let peakEquitySol = 0;
let cashSol = 10;

function mintState(mint: string, slot: number): MintState {
  let s = mints.get(mint);
  if (!s) {
    s = {
      mint,
      creator: null,
      firstSlot: slot,
      createdSlot: null,
      lastSlot: slot,
      price: 0,
      realSol: 0,
      trades: [],
      completed: false,
      buysByUs: 0,
      cooldownUntil: 0,
    };
    mints.set(mint, s);
  }
  return s;
}

function priceFromReserves(virtualQuote: unknown, virtualToken: unknown): number {
  const q = Number(virtualQuote);
  const t = Number(virtualToken);
  if (!Number.isFinite(q) || !Number.isFinite(t) || q <= 0 || t <= 0) return 0;
  return q / t;
}

function onCreate(ev: any, slot: number): void {
  const s = mintState(String(ev.mint), slot);
  s.creator = typeof ev.creator === "string" ? ev.creator : s.creator;
  s.createdSlot = slot;
  s.lastSlot = slot;
  const p = priceFromReserves(ev.virtual_sol_reserves ?? ev.virtual_quote_reserves, ev.virtual_token_reserves);
  if (p > 0) s.price = p;
}

function onTrade(ev: any, slot: number): void {
  const s = mintState(String(ev.mint), slot);
  s.lastSlot = slot;
  if (typeof ev.creator === "string" && !s.creator) s.creator = ev.creator;
  const p = priceFromReserves(ev.virtual_sol_reserves ?? ev.virtual_quote_reserves, ev.virtual_token_reserves);
  if (p > 0) s.price = p;
  const real = Number(ev.real_sol_reserves ?? ev.real_quote_reserves);
  if (Number.isFinite(real) && real >= 0) s.realSol = real / LAMPORTS;
  const sol = Number(ev.sol_amount ?? ev.quote_amount) / LAMPORTS;
  s.trades.push({
    slot,
    buy: ev.is_buy === true,
    sol: Number.isFinite(sol) ? sol : 0,
    user: typeof ev.user === "string" ? ev.user : "",
    price: s.price,
  });
  // Keep only the signal window plus a little history for the momentum base.
  const cutoff = slot - LOOKBACK_SLOTS * 3;
  while (s.trades.length > 0 && s.trades[0].slot < cutoff) s.trades.shift();
  if (s.trades.length > 600) s.trades.splice(0, s.trades.length - 600);
}

function onMark(mark: any, slot: number): void {
  const s = mintState(String(mark.mint), slot);
  const p = priceFromReserves(mark.virtual_quote_reserves, mark.virtual_token_reserves);
  if (p > 0) s.price = p;
  const real = Number(mark.real_quote_reserves);
  if (Number.isFinite(real) && real >= 0) s.realSol = real / LAMPORTS;
}

function onFill(fill: any, slot: number): void {
  const mint = String(fill.mint);
  const wasFiller = pendingFiller.has(mint);
  if (fill.side === "buy") {
    pendingBuys.delete(mint);
    pendingFiller.delete(mint);
  }
  if (fill.side === "sell") pendingSells.delete(mint);
  const s = mints.get(mint);
  if (fill.status !== "filled") {
    // A rejected/failed order still cost us attention; cool the mint down so
    // we do not spam the same failing order every batch.
    if (s) s.cooldownUntil = Math.max(s.cooldownUntil, slot + 300);
    return;
  }
  const tokens = BigInt(fill.token_amount ?? "0");
  const quote = Number(fill.quote_lamports ?? 0);
  if (fill.side === "buy" && tokens > 0n) {
    distinctBought.add(mint);
    if (s) s.buysByUs += 1;
    const fees = Number(fill.fee_lamports ?? 0) + Number(fill.tx_fee_lamports ?? 0);
    const entryPrice = (quote + fees) / Number(tokens);
    const existing = positions.get(mint);
    if (existing) {
      const total = existing.tokens + tokens;
      existing.entryPrice =
        (existing.entryPrice * Number(existing.tokens) + entryPrice * Number(tokens)) / Number(total);
      existing.tokens = total;
    } else {
      positions.set(mint, {
        mint,
        tokens,
        entryPrice,
        entrySlot: slot,
        peakPrice: entryPrice,
        scaledOut: false,
        filler: wasFiller,
      });
    }
  }
  if (fill.side === "sell") {
    const pos = positions.get(mint);
    if (pos) {
      pos.tokens = pos.tokens > tokens ? pos.tokens - tokens : 0n;
      if (pos.tokens === 0n) positions.delete(mint);
    }
  }
}

function syncAccount(account: any, slot: number): void {
  if (!account) return;
  const cash = Number(account.cash_lamports);
  if (Number.isFinite(cash)) cashSol = cash / LAMPORTS;
  const seen = new Set<string>();
  for (const p of account.positions ?? []) {
    const mint = String(p.mint);
    const tokens = BigInt(p.token_amount ?? "0");
    if (tokens <= 0n) continue;
    seen.add(mint);
    const existing = positions.get(mint);
    if (existing) {
      existing.tokens = tokens;
    } else {
      // A position we did not track from fills (e.g. harness-side close
      // partially filled): adopt it with the account's cost basis.
      const cost = Number(p.cost_lamports ?? 0);
      const entryPrice = cost > 0 ? cost / Number(tokens) : (mints.get(mint)?.price ?? 0);
      positions.set(mint, {
        mint,
        tokens,
        entryPrice,
        entrySlot: slot,
        peakPrice: entryPrice,
        scaledOut: false,
        filler: false,
      });
    }
  }
  for (const mint of [...positions.keys()]) {
    if (!seen.has(mint) && !pendingBuys.has(mint)) positions.delete(mint);
  }
}

function equitySol(): number {
  let total = cashSol;
  for (const pos of positions.values()) {
    const price = mints.get(pos.mint)?.price ?? 0;
    if (price > 0) total += (Number(pos.tokens) * price) / LAMPORTS;
    else total += (Number(pos.tokens) * pos.entryPrice) / LAMPORTS;
  }
  return total;
}

interface Signal {
  mint: string;
  score: number;
  orderSol: number;
  filler: boolean;
}

function evaluate(s: MintState, slot: number, relaxed: number): Signal | null {
  // relaxed: 0 = normal thresholds, 1 = breadth pacer easing, 2 = late easing.
  if (s.completed || s.price <= 0) return null;
  if (positions.has(s.mint) || pendingBuys.has(s.mint)) return null;
  if (slot < s.cooldownUntil) return null;
  if (s.buysByUs >= MAX_BUYS_PER_MINT) return null;
  const age = slot - (s.createdSlot ?? s.firstSlot);
  if (age < MIN_AGE_SLOTS || age > MAX_AGE_SLOTS) return null;
  if (s.realSol < MIN_REAL_SOL - relaxed || s.realSol > MAX_REAL_SOL) return null;

  const windowStart = slot - LOOKBACK_SLOTS;
  const halfStart = slot - Math.floor(LOOKBACK_SLOTS / 2);
  let buySol = 0;
  let buySolLate = 0; // second half of the window: flow must be accelerating
  let sellSol = 0;
  let creatorSellSol = 0;
  let recentTrades = 0;
  let basePrice = 0;
  let peakRecent = 0;
  const buyerSol = new Map<string, number>();
  for (const t of s.trades) {
    if (t.slot < windowStart) {
      if (t.price > 0) basePrice = t.price; // last print before the window
      continue;
    }
    recentTrades += 1;
    if (t.price > peakRecent) peakRecent = t.price;
    if (t.buy) {
      buySol += t.sol;
      if (t.slot >= halfStart) buySolLate += t.sol;
      if (t.user) buyerSol.set(t.user, (buyerSol.get(t.user) ?? 0) + t.sol);
    } else {
      sellSol += t.sol;
      if (s.creator && t.user === s.creator) creatorSellSol += t.sol;
    }
  }
  if (basePrice <= 0) {
    // No pre-window print: use the earliest print we have as the base.
    const first = s.trades.find((t) => t.price > 0);
    if (!first || first.slot >= windowStart) return null;
    basePrice = first.price;
  }
  const momentum = s.price / basePrice;
  const minMomentum = MIN_MOMENTUM - relaxed * 0.05;
  if (momentum < minMomentum || momentum > MAX_MOMENTUM) return null;
  if (buySolLate < buySol * 0.45) return null; // buying already peaked and faded
  if (buySol < MIN_BUY_SOL - relaxed * 0.4) return null;
  if (sellSol > 0 && buySol / sellSol < MIN_BUY_SELL_RATIO - relaxed * 0.5) return null;
  if (recentTrades < MIN_RECENT_TRADES - relaxed * 3) return null;
  if (buyerSol.size < MIN_UNIQUE_BUYERS - relaxed) return null;
  let largestBuyer = 0;
  for (const v of buyerSol.values()) if (v > largestBuyer) largestBuyer = v;
  if (buySol > 0 && largestBuyer / buySol > MAX_SINGLE_BUYER_SHARE) return null;
  if (creatorSellSol > 0.05) return null; // creator dumping into the run
  if (peakRecent > 0 && s.price < peakRecent * 0.9) return null; // already rolling over

  const breadth = Math.min(buyerSol.size / 12, 1);
  const flow = Math.min(buySol / 6, 1);
  const score = Math.log(momentum) * 2 + breadth + flow;

  const equityScale = Math.min(Math.max(equitySol() / (capitalLamports / LAMPORTS), 0.5), 1.25);
  let orderSol = BASE_ORDER_SOL * (0.6 + 0.4 * Math.min(score, 2)) * equityScale;
  orderSol = Math.min(orderSol, s.realSol * RESERVE_FRACTION, cashSol * MAX_CASH_FRACTION);
  if (orderSol < MIN_ORDER_SOL) return null;
  return { mint: s.mint, score, orderSol, filler: false };
}

// Breadth filler: the guardrail ranks any entry under 20 distinct round
// trips below every entry that meets it, so a handful of tiny, quick trades
// on merely-active coins is cheap insurance. Fillers still demand real buy
// flow from several wallets and no creator selling — just no strong trend.
function evaluateFiller(s: MintState, slot: number): Signal | null {
  if (s.completed || s.price <= 0) return null;
  if (positions.has(s.mint) || pendingBuys.has(s.mint)) return null;
  if (slot < s.cooldownUntil || s.buysByUs >= 1) return null;
  if (distinctBought.has(s.mint)) return null; // filler must add a new coin
  const age = slot - (s.createdSlot ?? s.firstSlot);
  if (age < 60 || age > MAX_AGE_SLOTS) return null;
  if (s.realSol < 2.2 || s.realSol > MAX_REAL_SOL) return null;
  const windowStart = slot - LOOKBACK_SLOTS;
  let buySol = 0;
  let sellSol = 0;
  let creatorSellSol = 0;
  const buyers = new Set<string>();
  for (const t of s.trades) {
    if (t.slot < windowStart) continue;
    if (t.buy) {
      buySol += t.sol;
      if (t.user) buyers.add(t.user);
    } else {
      sellSol += t.sol;
      if (s.creator && t.user === s.creator) creatorSellSol += t.sol;
    }
  }
  if (buySol < 0.35 || buyers.size < 3) return null;
  if (sellSol > 0 && buySol / sellSol < 1.3) return null;
  if (creatorSellSol > 0.05) return null;
  const orderSol = Math.min(FILLER_ORDER_SOL, s.realSol * RESERVE_FRACTION, cashSol * MAX_CASH_FRACTION);
  if (orderSol < MIN_ORDER_SOL) return null;
  return { mint: s.mint, score: buySol + buyers.size * 0.1, orderSol, filler: true };
}

function exitOrders(slot: number, budget: number): Order[] {
  const orders: Order[] = [];
  for (const pos of positions.values()) {
    if (orders.length >= budget) break;
    if (pendingSells.has(pos.mint) || pos.tokens <= 0n) continue;
    const s = mints.get(pos.mint);
    const price = s?.price ?? 0;
    if (price > pos.peakPrice) pos.peakPrice = price;
    const heldSlots = slot - pos.entrySlot;
    const ratio = pos.entryPrice > 0 && price > 0 ? price / pos.entryPrice : 1;

    // Flow fade: if sellers have taken over the last ~90 seconds and we are
    // not sitting on a real gain, the thesis is dead — leave before the stop.
    let flowFaded = false;
    if (s && heldSlots >= 150) {
      let recentBuy = 0;
      let recentSell = 0;
      for (const t of s.trades) {
        if (t.slot < slot - 225) continue;
        if (t.buy) recentBuy += t.sol;
        else recentSell += t.sol;
      }
      flowFaded = recentSell > 0.3 && recentSell > recentBuy * 1.2 && ratio < 1.08;
    }

    let sellFraction = 0;
    if (s?.completed) sellFraction = 1;
    else if (pos.filler && price > 0 && ratio >= FILLER_TAKE_PROFIT) sellFraction = 1;
    else if (pos.filler && price > 0 && ratio <= FILLER_STOP_LOSS) sellFraction = 1;
    else if (pos.filler && heldSlots >= FILLER_TIME_EXIT_SLOTS) sellFraction = 1;
    else if (flowFaded) sellFraction = 1;
    else if (price > 0 && ratio <= STOP_LOSS) sellFraction = 1;
    else if (price > 0 && pos.peakPrice >= pos.entryPrice * TRAIL_ARM && price <= pos.peakPrice * TRAIL_GAP)
      sellFraction = 1;
    else if (heldSlots >= TIME_EXIT_SLOTS) sellFraction = 1;
    else if (s && slot - s.lastSlot >= STALE_EXIT_SLOTS && heldSlots >= STALE_EXIT_SLOTS) sellFraction = 1;
    else if (price > 0 && !pos.scaledOut && ratio >= TAKE_PROFIT) {
      sellFraction = 0.5;
      pos.scaledOut = true;
    }
    if (sellFraction <= 0) continue;

    const amount =
      sellFraction >= 1 ? pos.tokens : (pos.tokens * BigInt(Math.round(sellFraction * 100))) / 100n;
    if (amount <= 0n) continue;
    orderCounter += 1;
    orders.push({
      side: "sell",
      client_id: `s${orderCounter}`,
      mint: pos.mint,
      token_amount: amount.toString(),
      max_slippage_bps: SELL_SLIPPAGE_BPS,
    });
    pendingSells.add(pos.mint);
  }
  return orders;
}

function entryOrders(slot: number, budget: number, touched: Set<string>): Order[] {
  const orders: Order[] = [];
  if (budget <= 0) return orders;
  const equity = equitySol();
  if (equity > peakEquitySol) peakEquitySol = equity;
  if (peakEquitySol > 0 && equity < peakEquitySol * (1 - DRAWDOWN_HALT)) return orders;
  if (distinctBought.size >= MAX_DISTINCT) return orders;

  // Breadth pacer: the guardrail wants 20 distinct round trips inside the
  // 6h window (~54,000 slots). Pace target reaches 20 by slot ~44,000,
  // leaving the tail for exits. Behind pace, core thresholds ease a step
  // and tiny filler trades on active coins make up the difference.
  const elapsed = firstBatchSlot === null ? 0 : slot - firstBatchSlot;
  const paceTarget = Math.min(20, Math.floor(elapsed / 2_200));
  const behindPace = distinctBought.size + pendingBuys.size < paceTarget;
  let relaxed = 0;
  if (elapsed > 20_000 && distinctBought.size < 12) relaxed = 1;
  if (elapsed > 34_000 && distinctBought.size < 20) relaxed = 2;

  const signals: Signal[] = [];
  for (const mint of touched) {
    const s = mints.get(mint);
    if (!s) continue;
    const sig = evaluate(s, slot, relaxed);
    if (sig) signals.push(sig);
    else if (behindPace) {
      const filler = evaluateFiller(s, slot);
      if (filler) signals.push(filler);
    }
  }
  // Core signals always outrank fillers; fillers only fill empty slots.
  signals.sort(
    (a, b) => Number(a.filler) - Number(b.filler) || b.score - a.score || (a.mint < b.mint ? -1 : 1),
  );

  let openCount = positions.size + pendingBuys.size;
  for (const sig of signals) {
    if (orders.length >= budget || openCount >= maxOpenPositions) break;
    const lamports = Math.floor(sig.orderSol * LAMPORTS);
    if (lamports < MIN_ORDER_SOL * LAMPORTS) continue;
    orderCounter += 1;
    orders.push({
      side: "buy",
      client_id: `b${orderCounter}`,
      mint: sig.mint,
      quote_lamports: String(lamports),
      max_slippage_bps: BUY_SLIPPAGE_BPS,
    });
    pendingBuys.add(sig.mint);
    if (sig.filler) pendingFiller.add(sig.mint);
    openCount += 1;
  }
  return orders;
}

function prune(slot: number): void {
  if (slot % 2_000 !== 0) return;
  for (const [mint, s] of mints) {
    if (positions.has(mint) || pendingBuys.has(mint)) continue;
    if (slot - s.lastSlot > 20_000) mints.delete(mint);
  }
}

function handleBatch(msg: any): Order[] {
  const slot = Number(msg.slot ?? 0);
  if (firstBatchSlot === null) firstBatchSlot = slot;
  const touched = new Set<string>();
  for (const ev of msg.events ?? []) {
    const evSlot = Number(ev.slot ?? slot);
    if (ev.event === "CreateEvent") onCreate(ev, evSlot);
    else if (ev.event === "TradeEvent") {
      onTrade(ev, evSlot);
      touched.add(String(ev.mint));
    } else if (ev.event === "CompleteEvent") {
      const s = mintState(String(ev.mint), evSlot);
      s.completed = true;
      s.lastSlot = evSlot;
    }
  }
  for (const mark of msg.marks ?? []) onMark(mark, slot);
  for (const fill of msg.fills ?? []) onFill(fill, slot);
  syncAccount(msg.account, slot);
  prune(slot);

  const budget = Math.max(0, Math.min(maxOrdersPerBatch, 16));
  const sells = exitOrders(slot, budget);
  const buys = entryOrders(slot, budget - sells.length, touched);
  return [...sells, ...buys];
}

function handleHello(msg: any): void {
  const capital = Number(msg.capital?.lamports);
  if (Number.isFinite(capital) && capital > 0) {
    capitalLamports = capital;
    cashSol = capital / LAMPORTS;
    peakEquitySol = cashSol;
  }
  const caps = msg.caps ?? {};
  if (Number.isFinite(caps.max_open_positions)) maxOpenPositions = caps.max_open_positions;
  if (Number.isFinite(caps.max_orders_per_batch)) maxOrdersPerBatch = caps.max_orders_per_batch;
}

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  buffer += chunk;
  let idx = buffer.indexOf("\n");
  while (idx >= 0) {
    const line = buffer.slice(0, idx).trim();
    buffer = buffer.slice(idx + 1);
    idx = buffer.indexOf("\n");
    if (!line) continue;
    let msg: any;
    try {
      msg = JSON.parse(line);
    } catch {
      continue;
    }
    if (msg.type === "hello") {
      handleHello(msg);
    } else if (msg.type === "batch") {
      const orders = handleBatch(msg);
      process.stdout.write(JSON.stringify({ type: "reply", seq: msg.seq, orders }) + "\n");
    }
    // `done` needs no reply; the harness closes the run itself.
  }
});
