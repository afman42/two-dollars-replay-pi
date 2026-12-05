import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/agentfun-bot.ts';

// These settings describe the already calibrated policy. Refactoring must not tune them.
export interface Params {
  minAge: number;
  maxAge: number;
  stakeLamports: number;
  minBuyLamports: number;
  maxAdds: number;
  addStepBps: number;
  addDelay: number;
  addLamports: number;
  addMinFlowLamports: number;
  minRealSol: number;
  maxRealSol: number;
  minDevBuy: number;
  maxDevBuy: number;
  minTrades: number;
  minBuyers: number;
  maxBuyers: number;
  maxSellRatioBps: number;
  maxBigSellBps: number;
  minRunupBps: number;
  maxRunupBps: number;
  flowWindow: number;
  minFlowLamports: number;
  minRecentBuyers: number;
  skipDevSold: boolean;
  buySlippageBps: number;
  tp1Bps: number;
  tp1PartBps: number;
  slAfterTp1Bps: number;
  tpBps: number;
  slBps: number;
  trailArmBps: number;
  trailBps: number;
  maxHold: number;
  exitOnDevSell: boolean;
  staleSlots: number;
  exitFlowLamports: number;
  fillTarget: number;
  windowSeconds: number;
  baseSplit: number;
  maxSplit: number;
  minPieceLamports: number;
}

export const DEFAULT_PARAMS: Params = {
  minAge: 10,
  maxAge: 30,
  stakeLamports: 15_000_000,
  minBuyLamports: 12_000_000,
  maxAdds: 0,
  addStepBps: 0,
  addDelay: 2,
  addLamports: 100_000_000,
  addMinFlowLamports: 0,
  minRealSol: 1_300_000_000,
  maxRealSol: 30_000_000_000,
  minDevBuy: 0,
  maxDevBuy: 100_000_000,
  minTrades: 0,
  minBuyers: 0,
  maxBuyers: 3,
  maxSellRatioBps: 10_000,
  maxBigSellBps: 10_000,
  minRunupBps: 0,
  maxRunupBps: 1_000_000,
  flowWindow: 10,
  minFlowLamports: -1_000_000_000_000,
  minRecentBuyers: 0,
  skipDevSold: true,
  buySlippageBps: 10_000,
  tp1Bps: 1_000_000,
  tp1PartBps: 5_000,
  slAfterTp1Bps: 0,
  tpBps: 1_500,
  slBps: 1_200,
  trailArmBps: 1_000_000,
  trailBps: 1_000,
  maxHold: 0,
  exitOnDevSell: true,
  staleSlots: 1_000_000,
  exitFlowLamports: 1_000_000_000_000,
  fillTarget: 0,
  windowSeconds: 21_600,
  baseSplit: 1,
  maxSplit: 1,
  minPieceLamports: 2_000_000,
};

const SCALE = 10_000n;
const smaller = (a: bigint, b: bigint): bigint => a < b ? a : b;
const roundedFee = (amount: bigint, rate: bigint): bigint => (amount * rate + SCALE - 1n) / SCALE;

type Observation = { at: number; buyer: Pubkey; buying: boolean; amount: bigint };
type LaunchRecord = {
  mint: Pubkey;
  owner: Pubkey;
  born: number;
  initialQuote: bigint;
  initialTokens: bigint;
  ownerPurchases: bigint;
  ownerHasSold: boolean;
  purchasers: Set<Pubkey>;
  purchaseVolume: bigint;
  outsideSales: bigint;
  largestSaleRatio: bigint;
  tradeCount: number;
  latestTrade: number;
  recent: Observation[];
  requests: number;
  requestedSpend: bigint;
  requestSlot: number;
  requestQuote: bigint;
  requestTokens: bigint;
  retired: boolean;
  migrated: boolean;
};

type PositionRecord = {
  entered: number;
  fees: bigint;
  peakProceeds: bigint;
  creatorAlreadySold: boolean;
  partialTaken: boolean;
};

type LiquidationMark = { quote: bigint; tokens: bigint };

// A strategy instance owns its observations; a second replay starts with empty maps.
export function createStrategy(settings: Params = DEFAULT_PARAMS): Bot {
  const launches = new Map<Pubkey, LaunchRecord>();
  const inventory = new Map<Pubkey, PositionRecord>();
  const exitsInFlight = new Set<Pubkey>();
  const latestMarks = new Map<Pubkey, LiquidationMark>();
  let firstTimestamp: number | undefined;
  let lastTimestamp = 0;
  let executedOrders = 0;

  function pending(state: BotState, mint: Pubkey, side: 'buy' | 'sell'): boolean {
    for (const request of state.pending.values()) {
      if (request.order.mint === mint && request.order.side === side) return true;
    }
    return false;
  }

  function recentActivity(launch: LaunchRecord, now: number): { net: bigint; buyers: number } {
    let total = 0n;
    const participants = new Set<Pubkey>();
    for (const observation of launch.recent) {
      if (observation.at < now - settings.flowWindow) continue;
      total += observation.buying ? observation.amount : -observation.amount;
      if (observation.buying) participants.add(observation.buyer);
    }
    return { net: total, buyers: participants.size };
  }

  function observe(batch: Batch): void {
    for (const event of batch.events) {
      const seconds = Number(event.timestamp);
      if (firstTimestamp === undefined) firstTimestamp = seconds;
      lastTimestamp = seconds;
      if (event.event === 'CreateEvent') {
        if (launches.has(event.mint)) continue;
        launches.set(event.mint, {
          mint: event.mint,
          owner: event.creator,
          born: event.slot,
          initialQuote: BigInt(event.virtual_quote_reserves),
          initialTokens: BigInt(event.virtual_token_reserves),
          ownerPurchases: 0n,
          ownerHasSold: false,
          purchasers: new Set(),
          purchaseVolume: 0n,
          outsideSales: 0n,
          largestSaleRatio: 0n,
          tradeCount: 0,
          latestTrade: event.slot,
          recent: [],
          requests: 0,
          requestedSpend: 0n,
          requestSlot: event.slot,
          requestQuote: 0n,
          requestTokens: 0n,
          retired: false,
          migrated: false,
        });
        continue;
      }
      const launch = launches.get(event.mint);
      if (launch === undefined) continue;
      if (event.event === 'CompleteEvent') {
        launch.migrated = true;
        continue;
      }
      const amount = BigInt(event.quote_amount);
      const creatorTrade = event.user === launch.owner;
      launch.tradeCount += 1;
      launch.latestTrade = event.slot;
      if (event.is_buy) {
        launch.purchaseVolume += amount;
        if (creatorTrade) launch.ownerPurchases += amount;
        else launch.purchasers.add(event.user);
      } else if (creatorTrade) {
        launch.ownerHasSold = true;
      } else {
        launch.outsideSales += amount;
        const quoteReserve = BigInt(event.real_quote_reserves) + amount;
        const ratio = quoteReserve > 0n ? amount * SCALE / quoteReserve : 0n;
        if (ratio > launch.largestSaleRatio) launch.largestSaleRatio = ratio;
      }
      launch.recent.push({ at: event.slot, buyer: event.user, buying: event.is_buy, amount });
      while (launch.recent.length > 0 && launch.recent[0].at < event.slot - settings.flowWindow) {
        launch.recent.shift();
      }
    }
    for (const mark of batch.marks) {
      latestMarks.set(mark.mint, {
        quote: BigInt(mark.virtual_quote_reserves),
        tokens: BigInt(mark.virtual_token_reserves),
      });
    }
  }

  function reconcile(state: BotState, batch: Batch): void {
    for (const fill of batch.fills) {
      if (fill.status === 'filled') executedOrders += 1;
      const known = inventory.get(fill.mint);
      if (known !== undefined && fill.status !== 'rejected') known.fees += BigInt(fill.tx_fee_lamports);
      if (fill.side === 'buy' && fill.status === 'filled' && known === undefined) {
        inventory.set(fill.mint, {
          entered: fill.slot,
          fees: BigInt(fill.tx_fee_lamports),
          peakProceeds: 0n,
          creatorAlreadySold: launches.get(fill.mint)?.ownerHasSold ?? false,
          partialTaken: false,
        });
      }
    }
    for (const mint of exitsInFlight) {
      if (!pending(state, mint, 'sell')) exitsInFlight.delete(mint);
    }
    for (const mint of inventory.keys()) {
      if (!state.positions.has(mint) && !exitsInFlight.has(mint) && !pending(state, mint, 'buy')) {
        inventory.delete(mint);
      }
    }
  }

  function pieceCount(): number {
    if (settings.fillTarget <= 0 || firstTimestamp === undefined) return settings.baseSplit;
    const elapsed = Math.max(0, lastTimestamp - firstTimestamp);
    const target = settings.fillTarget * Math.min(1, elapsed / settings.windowSeconds);
    return executedOrders < target ? settings.maxSplit : settings.baseSplit;
  }

  function partition(amount: bigint, requested: number, limit: number, floor: bigint): bigint[] {
    let pieces = Math.max(1, Math.min(requested, limit));
    while (pieces > 1 && amount / BigInt(pieces) < floor) pieces -= 1;
    const quotient = amount / BigInt(pieces);
    const remainder = amount % BigInt(pieces);
    const quantities: bigint[] = [];
    for (let index = 0; index < pieces; index += 1) {
      quantities.push(quotient + (BigInt(index) < remainder ? 1n : 0n));
    }
    return quantities;
  }

  function appendBuy(out: OrderInput[], mint: Pubkey, amount: bigint, pieces: number, cap: number): number {
    const amounts = partition(amount, pieces, cap - out.length, BigInt(settings.minPieceLamports));
    for (const quantity of amounts) {
      out.push({ side: 'buy', mint, quote_lamports: quantity, max_slippage_bps: settings.buySlippageBps });
    }
    return amounts.length;
  }

  function appendSell(out: OrderInput[], mint: Pubkey, amount: bigint, pieces: number, cap: number): void {
    for (const quantity of partition(amount, pieces, cap - out.length, 1n)) {
      out.push({ side: 'sell', mint, token_amount: quantity, max_slippage_bps: 10_000 });
    }
  }

  function liquidate(state: BotState, out: OrderInput[], pieces: number): void {
    const cap = state.hello.caps.max_orders_per_batch;
    const transactionFee = state.txFeeLamports();
    for (const [mint, position] of state.positions) {
      if (out.length >= cap) break;
      if (exitsInFlight.has(mint)) continue;
      const launch = launches.get(mint);
      let tracking = inventory.get(mint);
      if (tracking === undefined) {
        tracking = {
          entered: state.slot,
          fees: transactionFee,
          peakProceeds: 0n,
          creatorAlreadySold: launch?.ownerHasSold ?? false,
          partialTaken: false,
        };
        inventory.set(mint, tracking);
      }
      let mark = latestMarks.get(mint);
      if (mark === undefined) {
        const curve = state.curves.get(mint);
        if (curve === undefined) continue;
        mark = { quote: curve.virtual_quote_reserves, tokens: curve.virtual_token_reserves };
      }
      const gross = position.token_amount * mark.quote / (mark.tokens + position.token_amount);
      const fees = state.hello.fees;
      const proceeds = gross
        - roundedFee(gross, BigInt(fees.protocol_bps_fallback))
        - roundedFee(gross, BigInt(fees.creator_bps_fallback))
        - transactionFee;
      const cost = position.cost_lamports + tracking.fees;
      if (proceeds > tracking.peakProceeds) tracking.peakProceeds = proceeds;
      let shouldClose = false;
      if (cost > 0n) {
        if (!tracking.partialTaken && proceeds * SCALE >= cost * (SCALE + BigInt(settings.tp1Bps))) {
          const partial = position.token_amount * BigInt(settings.tp1PartBps) / SCALE;
          if (partial > 0n && partial < position.token_amount) {
            out.push({ side: 'sell', mint, token_amount: partial, max_slippage_bps: 10_000 });
            exitsInFlight.add(mint);
            tracking.partialTaken = true;
            tracking.peakProceeds = 0n;
            if (launch !== undefined) launch.retired = true;
            continue;
          }
        }
        const stop = BigInt(tracking.partialTaken ? settings.slAfterTp1Bps : settings.slBps);
        shouldClose = proceeds * SCALE >= cost * (SCALE + BigInt(settings.tpBps))
          || proceeds * SCALE <= cost * (SCALE - stop)
          || (tracking.peakProceeds * SCALE >= cost * (SCALE + BigInt(settings.trailArmBps))
            && proceeds * SCALE <= tracking.peakProceeds * (SCALE - BigInt(settings.trailBps)));
      }
      if (state.slot - tracking.entered >= settings.maxHold) shouldClose = true;
      if (launch !== undefined) {
        if (settings.exitOnDevSell && launch.ownerHasSold && !tracking.creatorAlreadySold) shouldClose = true;
        if (state.slot - launch.latestTrade >= settings.staleSlots) shouldClose = true;
        if (recentActivity(launch, state.slot).net < -BigInt(settings.exitFlowLamports)) shouldClose = true;
      }
      if (!shouldClose) continue;
      appendSell(out, mint, position.token_amount, pieces, cap);
      exitsInFlight.add(mint);
      if (launch !== undefined) launch.retired = true;
    }
  }

  function acquire(state: BotState, out: OrderInput[], pieces: number): void {
    const cap = state.hello.caps.max_orders_per_batch;
    const transactionFee = state.txFeeLamports();
    const minimum = BigInt(settings.minBuyLamports);
    let available = state.freeCashLamports() - transactionFee * BigInt(out.length);
    let committed = state.committedPositionCount();
    for (const launch of launches.values()) {
      if (out.length >= cap) break;
      if (launch.retired || launch.migrated) continue;
      const age = state.slot - launch.born;
      const adding = launch.requests > 0;
      if (!adding && age > settings.maxAge) {
        launch.retired = true;
        continue;
      }
      if (age < settings.minAge) continue;
      if (adding) {
        if (launch.requests > settings.maxAdds) continue;
        if (!state.positions.has(launch.mint) || exitsInFlight.has(launch.mint) || pending(state, launch.mint, 'buy')) continue;
      } else if (committed >= state.hello.caps.max_open_positions) continue;
      const curve = state.curves.get(launch.mint);
      if (curve === undefined || curve.complete) continue;
      if (launch.ownerHasSold && (settings.skipDevSold || adding)) {
        if (!adding) launch.retired = true;
        continue;
      }
      const quote = curve.virtual_quote_reserves;
      const tokens = curve.virtual_token_reserves;
      if (adding) {
        if (state.slot - launch.requestSlot < settings.addDelay) continue;
        if (quote * launch.requestTokens * SCALE < launch.requestQuote * tokens * BigInt(10_000 + settings.addStepBps)) continue;
        if (recentActivity(launch, state.slot).net < BigInt(settings.addMinFlowLamports)) continue;
        const amount = smaller(BigInt(settings.addLamports), state.maxBuyLamports(launch.mint));
        if (amount < minimum || available < amount + transactionFee * 6n) continue;
        const sent = appendBuy(out, launch.mint, amount, pieces, cap);
        available -= amount + transactionFee * BigInt(sent);
        launch.requests += 1;
        launch.requestedSpend += amount;
        launch.requestQuote = quote;
        launch.requestTokens = tokens;
        launch.requestSlot = state.slot;
        continue;
      }
      const reserve = curve.real_quote_reserves;
      if (reserve < BigInt(settings.minRealSol) || reserve > BigInt(settings.maxRealSol)) continue;
      if (launch.ownerPurchases < BigInt(settings.minDevBuy) || launch.ownerPurchases > BigInt(settings.maxDevBuy)) continue;
      if (launch.tradeCount < settings.minTrades || launch.purchasers.size < settings.minBuyers || launch.purchasers.size > settings.maxBuyers) continue;
      if (launch.purchaseVolume > 0n && launch.outsideSales * SCALE > launch.purchaseVolume * BigInt(settings.maxSellRatioBps)) continue;
      if (launch.largestSaleRatio > BigInt(settings.maxBigSellBps)) continue;
      const priceRatio = quote * launch.initialTokens * SCALE / (tokens * launch.initialQuote);
      if (priceRatio > BigInt(settings.maxRunupBps) || priceRatio < BigInt(settings.minRunupBps)) continue;
      const flow = recentActivity(launch, state.slot);
      if (flow.net < BigInt(settings.minFlowLamports) || flow.buyers < settings.minRecentBuyers) continue;
      const remaining = BigInt(settings.stakeLamports) - launch.requestedSpend;
      if (remaining < minimum) continue;
      const amount = smaller(remaining, state.maxBuyLamports(launch.mint));
      if (amount < minimum || available < amount + transactionFee * 6n) continue;
      const sent = appendBuy(out, launch.mint, amount, pieces, cap);
      available -= amount + transactionFee * BigInt(sent);
      launch.requests += 1;
      launch.requestedSpend += amount;
      launch.requestQuote = quote;
      launch.requestTokens = tokens;
      launch.requestSlot = state.slot;
      committed += 1;
    }
  }

  return {
    onBatch(state, batch) {
      observe(batch);
      reconcile(state, batch);
      const reply: OrderInput[] = [];
      const pieces = pieceCount();
      // Liquidations reserve reply space and fees before scanning launches in arrival order.
      liquidate(state, reply, pieces);
      acquire(state, reply, pieces);
      return reply;
    },
  };
}
