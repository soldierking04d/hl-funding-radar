// Shared by the static page, the snapshot CLI and the local X drafts.
const INFO = 'https://api.hyperliquid.xyz/info';
export const TRADE = 'https://app.hyperliquid.xyz/trade';
const REFERRAL_URL = '';
export function tradeUrl(search = '', preset = REFERRAL_URL) {
  const url = new URLSearchParams(search).get('ref') ?? preset;
  return /^https:\/\/app\.hyperliquid\.xyz\/join\/[A-Za-z0-9_-]+\/?$/.test(url) ? url : TRADE;
}

export function fundingToAprPct(rate, hours = 1) {
  return Number(rate) * (24 / hours) * 365 * 100;
}

export function estimate(apr, size = 1000, bps = 10) {
  if (![apr, size, bps].every(Number.isFinite) || apr < 0 || size <= 0 || bps < 0)
    throw new RangeError('Check position size and costs.');
  const hourly = size * apr / 876000;
  const cost = size * bps / 10000;
  return { hourly, cost, hours: cost === 0 ? 0 : hourly ? cost / hourly : null };
}

const numeric = n => (typeof n === 'number' || typeof n === 'string' && n.trim() !== '') && Number.isFinite(+n);
export function computeRadarRows([meta, contexts], predictions, minVolUsd = 500000) {
  const funding = new Map(predictions);
  const rows = [];
  for (const [i, asset] of meta.universe.entries()) {
    const coin = asset.name;
    const ctx = contexts[i];
    if (asset.isDelisted || !(ctx?.markPx > 0) || !(ctx.dayNtlVlm >= minVolUsd) || !numeric(ctx.funding)) continue;
    const rates = new Map(funding.get(coin));
    function apr(key) {
      const item = rates.get(key);
      const interval = item?.fundingIntervalHours ?? 1;
      return numeric(item?.fundingRate) && numeric(interval) && interval > 0
        ? fundingToAprPct(item.fundingRate, interval) : null;
    }
    const hlAprPct = fundingToAprPct(ctx.funding);
    const predHlAprPct = apr('HlPerp') ?? hlAprPct;
    const binAprPct = apr('BinPerp'), bybitAprPct = apr('BybitPerp');
    const peers = [['Binance', binAprPct], ['Bybit', bybitAprPct]].filter(([,rate]) => rate !== null);
    peers.sort((a,b) => Math.abs(predHlAprPct - b[1]) - Math.abs(predHlAprPct - a[1]));
    // Without a perp quote, model spot carry at zero before borrowing costs.
    const [bestCounterVenue, peerAprPct] = peers[0] ?? ['Spot', 0];
    const baseAprPct = peers.length ? predHlAprPct : hlAprPct;
    const netSpreadAprPct = Math.abs(baseAprPct - peerAprPct);
    const strategy = baseAprPct >= peerAprPct ? 'SHORT HL / LONG ' : 'LONG HL / SHORT ';
    rows.push({coin, hlAprPct, predHlAprPct, baseAprPct, binAprPct, bybitAprPct,
      bestCounterVenue, peerAprPct, netSpreadAprPct, dayVolUsd: +ctx.dayNtlVlm,
      strategy: strategy + bestCounterVenue.toUpperCase(),
      breakevenHours: estimate(netSpreadAprPct).hours});
  }
  return rows.sort((a,b) => b.netSpreadAprPct - a.netSpreadAprPct);
}

export function validate(data) {
  if (!Number.isFinite(Date.parse(data.fetchedAt)) || !Array.isArray(data.rows) ||
      !data.rows.length || data.activeCount !== data.rows.length ||
      !Number.isInteger(data.totalUniverse) || data.totalUniverse < data.activeCount ||
      !data.rows.every(r => typeof r.coin === 'string' && r.coin && typeof r.strategy === 'string'
        && ['Bybit','Binance','Spot'].includes(r.bestCounterVenue)
        && [r.baseAprPct,r.peerAprPct,r.dayVolUsd,r.netSpreadAprPct].every(Number.isFinite)
        && r.netSpreadAprPct >= 0)) throw Error('Invalid or empty radar sample');
  return data;
}

async function json(fetcher, url, options = {}) {
  const response = await fetcher(url, {cache:'no-store', credentials:'omit',
    signal:AbortSignal.timeout(8000), ...options});
  if (!response.ok) throw Error('Radar HTTP ' + response.status);
  return response.json();
}

export async function fetchLive(minVolUsd = 500000, fetcher = fetch) {
  const [meta, predicted] = await Promise.all(['metaAndAssetCtxs','predictedFundings'].map(type =>
    json(fetcher, INFO, {method:'POST', headers:{'Content-Type':'application/json'},body:JSON.stringify({type})})));
  if (!Array.isArray(predicted) || !predicted.length) throw Error('No venue predictions');
  const rows = computeRadarRows(meta, predicted, minVolUsd);
  return validate({fetchedAt:new Date().toISOString(), totalUniverse:meta[0].universe.length,
    activeCount:rows.length, rows});
}

export async function loadRadar(fetcher = fetch) {
  try { return {source:'Live API', data:await fetchLive(500000, fetcher)}; }
  catch { return {source:'Snapshot fallback', data:validate(await json(fetcher,'./data.json'))}; }
}

if (import.meta.main) {
  const fs = await import('node:fs/promises');
  const data = await fetchLive();
  const file = new URL('./data.json', import.meta.url);
  const tmp = new URL('./data.' + process.pid + '.tmp', import.meta.url);
  try {
    await fs.writeFile(tmp, JSON.stringify(data, null, 2) + '\n');
    await fs.rename(tmp, file);
  } finally { await fs.rm(tmp, {force:true}); }
  console.log(data.fetchedAt, data.activeCount, 'active /', data.totalUniverse, file.pathname);
}
