// Shared helpers: errors, dates/timezones, TOTP, barcodes, macro ratios, locks.

// ---------------------------------------------------------------------------
// Errors (names mirror the Python server's error output)
// ---------------------------------------------------------------------------

export class CronometerError extends Error {
	override name = "CronometerError";
}

export class ValueError extends Error {
	override name = "ValueError";
}

export class HttpStatusError extends Error {
	override name = "HTTPStatusError";
	constructor(
		public status: number,
		message: string,
	) {
		super(message);
	}
}

// ---------------------------------------------------------------------------
// Numbers
// ---------------------------------------------------------------------------

/** Round to `digits` decimals (Python's round() for display/storage values). */
export function round(x: number, digits = 0): number {
	if (!Number.isFinite(x)) return x;
	const f = 10 ** digits;
	return Math.round((x + Number.EPSILON * Math.sign(x)) * f) / f;
}

export const isNum = (v: unknown): v is number =>
	typeof v === "number" && Number.isFinite(v);

export const isInt = (v: unknown): v is number => Number.isInteger(v);

/** Diary group of an `order` value (Python: order >> 16), safe beyond 2^31. */
export const orderGroup = (order: number) => Math.floor(order / 65536);
export const orderIndex = (order: number) => order % 65536;
export const makeOrder = (group: number, index: number) => group * 65536 + index;

// ---------------------------------------------------------------------------
// Calendar dates (ISO "YYYY-MM-DD" strings) and timezones
// ---------------------------------------------------------------------------

const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

export function parseIsoDate(s: string): string {
	const m = ISO_DATE.exec(s.trim());
	if (m) {
		const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
		if (y >= 1 && mo >= 1 && mo <= 12 && d >= 1 && d <= daysInMonth(y, mo)) {
			return `${m[1]}-${m[2]}-${m[3]}`;
		}
	}
	throw new ValueError(`Invalid isoformat string: '${s}'`);
}

function daysInMonth(y: number, m: number): number {
	return m === 2 ? (isLeap(y) ? 29 : 28) : [4, 6, 9, 11].includes(m) ? 30 : 31;
}

function isLeap(y: number): boolean {
	return (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
}

function isoParts(iso: string): [number, number, number] {
	const [y, m, d] = iso.split("-").map(Number);
	return [y, m, d];
}

function fromUtcDate(dt: Date): string {
	const y = dt.getUTCFullYear();
	if (y < 1 || y > 9999) throw new RangeError("date value out of range");
	return `${String(y).padStart(4, "0")}-${String(dt.getUTCMonth() + 1).padStart(2, "0")}-${String(dt.getUTCDate()).padStart(2, "0")}`;
}

export function addDays(iso: string, n: number): string {
	const [y, m, d] = isoParts(iso);
	const dt = new Date(0);
	dt.setUTCFullYear(y, m - 1, d + n);
	return fromUtcDate(dt);
}

/** Cronometer's day format: non-zero-padded "YYYY-M-D". */
export function cronoDay(iso: string): string {
	const [y, m, d] = isoParts(iso);
	return `${y}-${m}-${d}`;
}

export function isValidTimeZone(name: string): boolean {
	try {
		new Intl.DateTimeFormat("en-US", { timeZone: name });
		return true;
	} catch {
		return false;
	}
}

export interface WallClock {
	date: string; // ISO
	hour: number;
	minute: number;
	second: number;
}

function wallClockAt(utcMs: number, tz: string): WallClock {
	const parts = new Intl.DateTimeFormat("en-US", {
		timeZone: tz,
		hourCycle: "h23",
		year: "numeric",
		month: "2-digit",
		day: "2-digit",
		hour: "2-digit",
		minute: "2-digit",
		second: "2-digit",
	}).formatToParts(new Date(utcMs));
	const get = (t: string) => Number(parts.find((p) => p.type === t)?.value);
	const y = get("year");
	return {
		date: `${String(y).padStart(4, "0")}-${String(get("month")).padStart(2, "0")}-${String(get("day")).padStart(2, "0")}`,
		hour: get("hour") % 24,
		minute: get("minute"),
		second: get("second"),
	};
}

export function nowIn(tz: string): WallClock {
	return wallClockAt(Date.now(), tz);
}

/**
 * UTC offset in minutes (local - UTC) in force at a local wall time in `tz`.
 * For an ambiguous time (DST fall-back) this picks the earlier instant, like
 * Python's fold=0.
 */
export function utcOffsetMinutes(tz: string, isoDate: string, h: number, mi: number, s: number): number {
	const [y, m, d] = isoParts(isoDate);
	const dt = new Date(0);
	dt.setUTCFullYear(y, m - 1, d);
	dt.setUTCHours(h, mi, s, 0);
	const localAsUtc = dt.getTime();
	const offsetAt = (utcMs: number) => {
		const w = wallClockAt(utcMs, tz);
		const [wy, wm, wd] = isoParts(w.date);
		const t = new Date(0);
		t.setUTCFullYear(wy, wm - 1, wd);
		t.setUTCHours(w.hour, w.minute, w.second, 0);
		return Math.round((t.getTime() - utcMs) / 60000);
	};
	// Candidate offsets from the instants either side of the wall time.
	const candidates = new Set([offsetAt(localAsUtc - 86400000), offsetAt(localAsUtc + 86400000), offsetAt(localAsUtc)]);
	const valid = [...candidates]
		.filter((off) => offsetAt(localAsUtc - off * 60000) === off)
		.sort((a, b) => b - a); // larger offset = earlier instant
	if (valid.length) return valid[0];
	// Nonexistent time (spring-forward gap): use the offset before the gap.
	return offsetAt(localAsUtc - 86400000);
}

// ---------------------------------------------------------------------------
// TOTP (RFC 6238: SHA-1, 30 s, 6 digits)
// ---------------------------------------------------------------------------

function base32Decode(input: string): Uint8Array {
	const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
	const clean = input.replace(/\s+/g, "").toUpperCase().replace(/=+$/, "");
	let bits = 0;
	let value = 0;
	const out: number[] = [];
	for (const ch of clean) {
		const idx = alphabet.indexOf(ch);
		if (idx < 0) throw new ValueError("Non-base32 digit found");
		value = (value << 5) | idx;
		bits += 5;
		if (bits >= 8) {
			out.push((value >>> (bits - 8)) & 0xff);
			bits -= 8;
		}
	}
	return new Uint8Array(out);
}

export async function totpCode(secret: string, forTimeSeconds?: number): Promise<string> {
	const key = await crypto.subtle.importKey("raw", base32Decode(secret), { name: "HMAC", hash: "SHA-1" }, false, ["sign"]);
	const counter = Math.floor((forTimeSeconds ?? Date.now() / 1000) / 30);
	const msg = new ArrayBuffer(8);
	const view = new DataView(msg);
	view.setUint32(0, Math.floor(counter / 2 ** 32));
	view.setUint32(4, counter >>> 0);
	const digest = new Uint8Array(await crypto.subtle.sign("HMAC", key, msg));
	const offset = digest[digest.length - 1] & 0x0f;
	const code =
		((digest[offset] & 0x7f) << 24) | (digest[offset + 1] << 16) | (digest[offset + 2] << 8) | digest[offset + 3];
	return String(code % 1_000_000).padStart(6, "0");
}

// ---------------------------------------------------------------------------
// Barcodes (EAN / UPC / GTIN)
// ---------------------------------------------------------------------------

export function normalizeBarcodes(barcodes: string[]): string[] {
	const normalized: string[] = [];
	for (const raw of barcodes) {
		const code = String(raw).replace(/[\s-]/g, "");
		if (!/^[0-9]+$/.test(code) || ![8, 12, 13, 14].includes(code.length)) {
			throw new ValueError(`barcode '${raw}' must be 8, 12, 13 or 14 digits (EAN, UPC or GTIN)`);
		}
		if (!hasValidCheckDigit(code)) {
			throw new ValueError(`barcode '${raw}' has the wrong check digit (last digit); re-check the digits`);
		}
		if (!normalized.includes(code)) normalized.push(code);
	}
	return normalized;
}

function gtinCheckDigit(body: string): number {
	let total = 0;
	[...body].reverse().forEach((d, i) => {
		total += Number(d) * (i % 2 ? 1 : 3);
	});
	return (10 - (total % 10)) % 10;
}

function hasValidCheckDigit(code: string): boolean {
	const check = Number(code[code.length - 1]);
	if (gtinCheckDigit(code.slice(0, -1)) === check) return true;
	return code.length === 8 && "01".includes(code[0]) && gtinCheckDigit(expandUpcE(code)) === check;
}

function expandUpcE(code: string): string {
	const system = code[0];
	const d = code.slice(1, 7);
	if ("012".includes(d[5])) return system + d.slice(0, 2) + d[5] + "0000" + d.slice(2, 5);
	if (d[5] === "3") return system + d.slice(0, 3) + "00000" + d.slice(3, 5);
	if (d[5] === "4") return system + d.slice(0, 4) + "00000" + d[4];
	return system + d.slice(0, 5) + "0000" + d[5];
}

// ---------------------------------------------------------------------------
// Macro ratios
// ---------------------------------------------------------------------------

export const MACRO_SPLIT_PREFS = { protein: "macroProtein", carbs: "macroCarbs", fat: "macroLipids" } as const;
export type MacroName = keyof typeof MACRO_SPLIT_PREFS;
export type MacroRatios = Record<MacroName, number | null>;

export function macroRatios(prefs: Record<string, unknown>): MacroRatios {
	const out = {} as MacroRatios;
	for (const [name, key] of Object.entries(MACRO_SPLIT_PREFS) as [MacroName, string][]) {
		out[name] = prefs[key] != null ? Number(prefs[key]) : null;
	}
	return out;
}

export function macroPercentages(ratios: MacroRatios): MacroRatios {
	const unknown: MacroRatios = { protein: null, carbs: null, fat: null };
	const values = Object.values(ratios);
	if (values.some((v) => v == null || !Number.isFinite(v) || v < 0)) return unknown;
	const total = (values as number[]).reduce((a, b) => a + b, 0);
	if (!total || !Number.isFinite(total)) return unknown;
	const out = {} as MacroRatios;
	for (const [name, v] of Object.entries(ratios) as [MacroName, number][]) out[name] = (v / total) * 100;
	return out;
}

export function validateMacroSplit(split: Record<MacroName, number>): void {
	for (const [name, value] of Object.entries(split)) {
		if (!Number.isFinite(value) || value < 0 || value > 100) {
			throw new ValueError(`${name} must be between 0 and 100, got ${value}`);
		}
	}
	const sum = Object.values(split).reduce((a, b) => a + b, 0);
	if (Math.abs(sum - 100) > 0.01) {
		throw new ValueError(`protein, carbs and fat must add up to 100, got ${sum}`);
	}
}

// ---------------------------------------------------------------------------
// Async locks (the Worker is single-threaded, but awaits interleave)
// ---------------------------------------------------------------------------

export class Mutex {
	private tail: Promise<void> = Promise.resolve();
	async run<T>(fn: () => Promise<T>): Promise<T> {
		const prev = this.tail;
		let release!: () => void;
		this.tail = new Promise((r) => (release = r));
		await prev;
		try {
			return await fn();
		} finally {
			release();
		}
	}
}

export class KeyedMutex {
	private locks = new Map<string, Mutex>();
	run<T>(key: string | number, fn: () => Promise<T>): Promise<T> {
		const k = String(key);
		let m = this.locks.get(k);
		if (!m) this.locks.set(k, (m = new Mutex()));
		return m.run(fn);
	}
}

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
