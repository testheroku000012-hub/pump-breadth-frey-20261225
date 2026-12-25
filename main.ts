// Two-tier breadth bot for the pump.fun replay harness.
//
// Idea: most bonding-curve coins die, so breadth alone bleeds fees and
// concentration alone misses the guardrail of twenty round-tripped coins.
// This bot splits the book. A selective "core" tier only buys coins whose
// real SOL reserve is already deep, whose recent flow is dominated by buys
// from many distinct wallets, and whose net inflow velocity is high relative
// to that reserve. A tiny "probe" tier buys a much smaller ticket on coins
// with extreme buy-share so the round-trip count stays healthy without
// risking real size on unproven curves. Exits skim a fraction into strength,
// trail the remainder, and cut losers on a fixed loss budget, a sell-flow
// flip, or a holding-time cap. Everything is deterministic: decisions depend
// only on batch contents, never on the clock or randomness.

import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const CFG = {
  reserve: 42,
  vel: 0.8,
  share: 0.9,
  buyers: 15,
  win: 120,
  core: 0.4,
  probe: 0.015,
  probeReserve: 10,
  probeShare: 0.92,
  probeVel: 0.5,
  probeCap: 1,
  skim: 1.35,
  skimFrac: 0.35,
  stop: 0.92,
  hold: 150,
  cool: 600,
  trailArm: 1.2,
  trailGive: 0.82,
  flipShare: 0.65,
  minHold: 30,
  equityFloor: 9.1,
};

const SOL = Number(LAMPORTS_PER_SOL);

interface FlowTick {
  slot: number;
  buy: number;
  sell: number;
  user: string;
}

interface CoinMemory {
  ticks: FlowTick[];
  head: number;
  lastExitSlot: number;
}

interface PositionMemory {
  kind: 'core' | 'probe';
  entrySlot: number;
  skimmed: boolean;
  peakRatio: number;
}

const coins = new Map<string, CoinMemory>();
const held = new Map<string, PositionMemory>();
const tradedCoins = new Set<string>();

function coinMemory(mint: string): CoinMemory {
  let mem = coins.get(mint);
  if (mem === undefined) {
    mem = { ticks: [], head: 0, lastExitSlot: -1_000_000 };
    coins.set(mint, mem);
  }
  return mem;
}

interface FlowStats {
  buySol: number;
  sellSol: number;
  buyShare: number;
  distinctBuyers: number;
  netVelocity: number;
}

function flowStats(mint: string, slot: number, reserveSol: number): FlowStats {
  const mem = coinMemory(mint);
  const cutoff = slot - CFG.win;
  while (mem.head < mem.ticks.length && mem.ticks[mem.head].slot < cutoff) mem.head += 1;
  if (mem.head > 512) {
    mem.ticks.splice(0, mem.head);
    mem.head = 0;
  }
  let buySol = 0;
  let sellSol = 0;
  const buyers = new Set<string>();
  for (let i = mem.head; i < mem.ticks.length; i += 1) {
    const tick = mem.ticks[i];
    buySol += tick.buy;
    sellSol += tick.sell;
    if (tick.buy > 0) buyers.add(tick.user);
  }
  const total = buySol + sellSol;
  return {
    buySol,
    sellSol,
    buyShare: total > 0 ? buySol / total : 0,
    distinctBuyers: buyers.size,
    netVelocity: reserveSol > 0 ? (buySol - sellSol) / reserveSol : 0,
  };
}

function valueRatio(state: BotState, mint: string): number | null {
  const position = state.positions.get(mint);
  const curve = state.curves.get(mint);
  if (position === undefined || curve === undefined) return null;
  if (curve.virtual_token_reserves === 0n || position.cost_lamports === 0n) return null;
  const tokensScaled = Number(position.token_amount / 1_000_000n);
  const quoteScaled = Number(curve.virtual_quote_reserves);
  const tokenReserveScaled = Number(curve.virtual_token_reserves / 1_000_000n);
  if (tokenReserveScaled <= 0) return null;
  const valueLamports = (tokensScaled * quoteScaled) / tokenReserveScaled;
  return valueLamports / Number(position.cost_lamports);
}

function equitySol(state: BotState): number {
  let equity = Number(state.cash) / SOL;
  for (const [mint, position] of state.positions) {
    const ratio = valueRatio(state, mint);
    equity += ratio === null ? Number(position.cost_lamports) / SOL : (ratio * Number(position.cost_lamports)) / SOL;
  }
  return equity;
}

function hasPendingSell(state: BotState, mint: string): boolean {
  for (const pending of state.pending.values()) {
    if (pending.order.side === 'sell' && pending.order.mint === mint) return true;
  }
  return false;
}

function exitOrders(state: BotState, batch: Batch): OrderInput[] {
  const orders: OrderInput[] = [];
  for (const [mint, position] of state.positions) {
    const mem = held.get(mint);
    if (mem === undefined) {
      held.set(mint, { kind: 'core', entrySlot: batch.slot, skimmed: false, peakRatio: 1 });
      continue;
    }
    if (hasPendingSell(state, mint)) continue;
    const ratio = valueRatio(state, mint);
    if (ratio === null) continue;
    if (ratio > mem.peakRatio) mem.peakRatio = ratio;
    const age = batch.slot - mem.entrySlot;
    const curve = state.curves.get(mint);
    const reserveSol = curve === undefined ? 0 : Number(curve.real_quote_reserves) / SOL;
    const flow = flowStats(mint, batch.slot, reserveSol);
    const sellShare = flow.buySol + flow.sellSol > 0 ? flow.sellSol / (flow.buySol + flow.sellSol) : 0;

    let sellAll = false;
    if (age < CFG.minHold) sellAll = false;
    else if (ratio <= CFG.stop) sellAll = true;
    else if (age >= CFG.hold) sellAll = true;
    else if (mem.peakRatio >= CFG.trailArm && ratio <= mem.peakRatio * CFG.trailGive) sellAll = true;
    else if (age >= 60 && sellShare >= CFG.flipShare && ratio < 1.02) sellAll = true;

    if (sellAll) {
      orders.push({ side: 'sell', mint, token_amount: position.token_amount, max_slippage_bps: 1500 });
      coinMemory(mint).lastExitSlot = batch.slot;
      held.delete(mint);
    } else if (age >= CFG.minHold && !mem.skimmed && ratio >= CFG.skim) {
      const skimTokens = (position.token_amount * BigInt(Math.round(CFG.skimFrac * 1000))) / 1000n;
      if (skimTokens > 0n) {
        orders.push({ side: 'sell', mint, token_amount: skimTokens, max_slippage_bps: 1000 });
        mem.skimmed = true;
      }
    }
    if (orders.length >= 12) break;
  }
  for (const mint of [...held.keys()]) {
    if (state.positions.has(mint)) continue;
    let pendingBuy = false;
    for (const pending of state.pending.values()) {
      if (pending.order.side === 'buy' && pending.order.mint === mint) pendingBuy = true;
    }
    if (!pendingBuy) held.delete(mint);
  }
  return orders;
}

interface Candidate {
  mint: string;
  kind: 'core' | 'probe';
  score: number;
  reserveSol: number;
}

function entryOrders(state: BotState, batch: Batch, slotsFree: number): OrderInput[] {
  if (slotsFree <= 0) return [];
  if (equitySol(state) < CFG.equityFloor) return [];
  const touched = new Set<string>();
  for (const event of batch.events) {
    if (event.event === 'TradeEvent') touched.add(event.mint);
  }
  let probeHeld = 0;
  for (const mem of held.values()) if (mem.kind === 'probe') probeHeld += 1;

  const candidates: Candidate[] = [];
  for (const mint of touched) {
    if (state.positions.has(mint) || held.has(mint)) continue;
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) continue;
    const mem = coinMemory(mint);
    if (batch.slot - mem.lastExitSlot < CFG.cool) continue;
    const reserveSol = Number(curve.real_quote_reserves) / SOL;
    const flow = flowStats(mint, batch.slot, reserveSol);
    const coreOk =
      reserveSol >= CFG.reserve &&
      flow.buyShare >= CFG.share &&
      flow.distinctBuyers >= CFG.buyers &&
      flow.netVelocity >= CFG.vel;
    if (coreOk) {
      candidates.push({ mint, kind: 'core', score: flow.netVelocity * flow.buyShare * Math.log1p(flow.distinctBuyers), reserveSol });
      continue;
    }
    const probeOk =
      tradedCoins.size < 40 &&
      reserveSol >= CFG.probeReserve &&
      flow.buyShare >= CFG.probeShare &&
      flow.distinctBuyers >= 5 &&
      flow.netVelocity >= CFG.probeVel;
    if (probeOk) {
      candidates.push({ mint, kind: 'probe', score: 0.5 * flow.netVelocity * flow.buyShare, reserveSol });
    }
  }
  candidates.sort((a, b) => b.score - a.score);

  const orders: OrderInput[] = [];
  for (const candidate of candidates) {
    if (orders.length >= slotsFree || orders.length >= 4) break;
    if (candidate.kind === 'probe' && probeHeld >= CFG.probeCap) continue;
    const capLamports = state.maxBuyLamports(candidate.mint);
    if (capLamports <= 0n) continue;
    const wantedSol = candidate.kind === 'core' ? CFG.core : CFG.probe;
    const wanted = BigInt(Math.round(wantedSol * SOL));
    const capped = (capLamports * 98n) / 100n;
    const amount = wanted < capped ? wanted : capped;
    if (amount < 12_000_000n) continue;
    if (amount > state.freeCashLamports()) continue;
    orders.push({ side: 'buy', mint: candidate.mint, quote_lamports: amount, max_slippage_bps: 800 });
    held.set(candidate.mint, { kind: candidate.kind, entrySlot: batch.slot, skimmed: false, peakRatio: 1 });
    tradedCoins.add(candidate.mint);
    if (candidate.kind === 'probe') probeHeld += 1;
  }
  return orders;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    for (const event of batch.events) {
      if (event.event !== 'TradeEvent') continue;
      const amountSol = Number(BigInt(event.quote_amount)) / SOL;
      coinMemory(event.mint).ticks.push({
        slot: event.slot,
        buy: event.is_buy ? amountSol : 0,
        sell: event.is_buy ? 0 : amountSol,
        user: event.user,
      });
    }
    const exits = exitOrders(state, batch);
    const committed = state.committedPositionCount();
    const slotsFree = Math.max(0, state.hello.caps.max_open_positions - committed);
    const entries = entryOrders(state, batch, slotsFree);
    return [...exits, ...entries].slice(0, state.hello.caps.max_orders_per_batch);
  },
});
