export const SATS_PER_BTC = 100_000_000;

export function formatBtcFromSats(sats: number): string {
  const sign = sats < 0 ? '-' : '';
  const abs = Math.abs(Math.trunc(sats));
  const whole = Math.floor(abs / SATS_PER_BTC);
  const frac = String(abs % SATS_PER_BTC).padStart(8, '0');
  return `${sign}₿${whole}.${frac}`;
}

export function formatSats(sats: number): string {
  return `${Math.trunc(sats).toLocaleString('en-US')} sats`;
}

export function formatUsdFromCents(cents: number): string {
  const sign = cents < 0 ? '-' : '';
  const abs = Math.abs(Math.trunc(cents));
  const dollars = Math.floor(abs / 100);
  const rem = String(abs % 100).padStart(2, '0');
  return `${sign}$${dollars.toLocaleString('en-US')}.${rem}`;
}

export function formatPhpFromCentavos(centavos: number): string {
  const sign = centavos < 0 ? '-' : '';
  const abs = Math.abs(Math.trunc(centavos));
  const pesos = Math.floor(abs / 100);
  const rem = String(abs % 100).padStart(2, '0');
  return `${sign}₱${pesos.toLocaleString('en-US')}.${rem}`;
}

export function formatLtvBps(ltvBps: number): string {
  return `${(ltvBps / 100).toFixed(2)}%`;
}

/**
 * Computes integer USD cents for a given satoshi amount at integer btcUsdCents per 1 BTC.
 * Uses BigInt so large satoshi × price products never overflow Number.MAX_SAFE_INTEGER.
 */
export function satsToUsdCents(sats: number, btcUsdCents: number): number {
  const num = BigInt(Math.trunc(sats)) * BigInt(Math.trunc(btcUsdCents));
  const denom = BigInt(SATS_PER_BTC);
  // Half-up rounding
  const rounded = (num + denom / 2n) / denom;
  return Number(rounded);
}

/**
 * Computes integer satoshis required to cover a given USD cents amount at integer btcUsdCents per 1 BTC.
 * Rounds UP to the nearest sat so fiat obligations are never under-funded.
 */
export function usdCentsToSatsCeil(usdCents: number, btcUsdCents: number): number {
  if (usdCents <= 0) return 0;
  if (btcUsdCents <= 0) throw new Error('BTC spot price must be positive.');
  const num = BigInt(Math.trunc(usdCents)) * BigInt(SATS_PER_BTC);
  const denom = BigInt(Math.trunc(btcUsdCents));
  return Number((num + denom - 1n) / denom);
}

/**
 * Computes LTV in basis points (e.g., 7143 = 71.43%) using exact integer BigInt arithmetic.
 */
export function computeLtvBps(principalUsdCents: number, collateralUsdCents: number): number {
  if (principalUsdCents <= 0) return 0;
  if (collateralUsdCents <= 0) return 100_000;
  const num = BigInt(Math.trunc(principalUsdCents)) * 10_000n;
  const denom = BigInt(Math.trunc(collateralUsdCents));
  return Number((num + denom / 2n) / denom);
}
