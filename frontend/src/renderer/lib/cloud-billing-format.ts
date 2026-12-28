/**
 * Stripe's zero-decimal currencies, whose amounts are whole units rather than hundredths
 * (Stripe's "Zero-decimal currencies" list). ISK and UGX are left out: Stripe still writes
 * their amounts in hundredths.
 */
const ZERO_DECIMAL_CURRENCIES = new Set(["bif", "clp", "djf", "gnf", "jpy", "kmf", "krw", "mga", "pyg", "rwf", "vnd", "vuv", "xaf", "xof", "xpf"]);

/** A Stripe amount, in the currency's smallest unit, as money: 2000 usd is $20, 3000 jpy is ¥3,000. */
export function formatMoney(minorUnits: number, currency: string): string {
	const scale = ZERO_DECIMAL_CURRENCIES.has(currency.toLowerCase()) ? 1 : 100;
	const units = minorUnits / scale;
	try {
		return new Intl.NumberFormat(undefined, { style: "currency", currency: currency.toUpperCase(), maximumFractionDigits: minorUnits % scale === 0 ? 0 : 2 }).format(units);
	} catch {
		return `${scale === 1 ? String(units) : units.toFixed(2)} ${currency.toUpperCase()}`;
	}
}
