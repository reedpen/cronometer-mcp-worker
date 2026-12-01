// Cronometer mobile API client, ported from cronometer-api-mcp (Python, MIT)
// by rwestergren: https://github.com/rwestergren/cronometer-api-mcp
//
// Talks to mobile.cronometer.com/api/v2/* (JSON auth block) and /api/v3/*
// (session header), the same endpoints the Android app uses.

import {
	addDays,
	CronometerError,
	cronoDay,
	HttpStatusError,
	isInt,
	isNum,
	isValidTimeZone,
	KeyedMutex,
	MACRO_SPLIT_PREFS,
	type MacroName,
	macroPercentages,
	macroRatios,
	makeOrder,
	Mutex,
	normalizeBarcodes,
	nowIn,
	orderGroup,
	orderIndex,
	round,
	sleep,
	totpCode,
	utcOffsetMinutes,
	ValueError,
	validateMacroSplit,
	type WallClock,
} from "./util";

// biome-ignore lint/suspicious/noExplicitAny: API payloads are untyped JSON
export type Json = Record<string, any>;

export const BASE_URL = "https://mobile.cronometer.com";
const FALLBACK_TIMEZONE = "UTC";
const REQUEST_TIMEOUT_MS = 30_000;

const APP_AUTH_TEMPLATE = { api: 3, os: "Android", build: "2807", flavour: "free" };

export const NUTRIENT_IDS = {
	energy: 208,
	protein: 203,
	fat: 204,
	carbs: 205,
	fiber: 291,
	sugar: 269,
	sodium: 307,
	alcohol: 221,
	net_carbs: -1205,
	saturated_fat: 606,
	cholesterol: 601,
	trans_fat: 605,
	omega_3: 10001,
	omega_6: 10002,
} as const;

const OZ_GRAMS = 28.3495231;
const QUANTITY_LED_NAME = /^\s*(\d+(?:\.\d+)?)\s+(\S.*)$/s;

const RESERVED_CUSTOM_FOOD_NUTRIENT_IDS = new Set<number>([
	NUTRIENT_IDS.energy,
	NUTRIENT_IDS.protein,
	NUTRIENT_IDS.fat,
	NUTRIENT_IDS.carbs,
	NUTRIENT_IDS.fiber,
	NUTRIENT_IDS.sugar,
	NUTRIENT_IDS.sodium,
	NUTRIENT_IDS.saturated_fat,
	NUTRIENT_IDS.net_carbs,
	-203,
	-204,
	-205,
	-221,
]);

export const SUMMARY_MACRO_IDS: Record<string, number> = {
	energy: 208,
	protein: 203,
	carbs: 205,
	net_carbs: -1205,
	fat: 204,
	fiber: 291,
	alcohol: 221,
};

const IMPORT_RECIPE_ENDPOINT = "/api/v2/import_recipe";
const POLL_ASYNC_ENDPOINT = "/api/v2/poll_async_result";
const RECIPE_RESULT_TYPE = "recipe";
const IMPORT_COMPLETE_PROGRESS = 100;

export const FIXED_TARGET_PREFS: Record<string, string> = {
	protein_g: "targets.fixed.protein",
	fat_g: "targets.fixed.fats",
	net_carbs_g: "targets.fixed.net.carbs",
};
export const TARGET_ROW_IDS: Record<string, number> = { protein_g: 203, fat_g: 204, net_carbs_g: -1205 };
export const SODIUM_ID = 307;

const DIARY_GROUP_DEFAULTS: [string, boolean][] = [
	["Uncategorized", true],
	["Breakfast", true],
	["Lunch", true],
	["Dinner", true],
	["Snacks", true],
	["Group 6", false],
	["Group 7", false],
	["Group 8", false],
];
const DIARY_GROUPS_TTL_MS = 300_000;
const KG_PER_LB = 0.45359237;

const DIARY_ENTRY_ID_KEYS: Record<string, string> = {
	Serving: "servingId",
	Exercise: "exerciseId",
	Note: "noteId",
	Biometric: "biometricId",
};

export interface DiaryGroup {
	group: number;
	pref: string;
	name: string;
	enabled: boolean;
}

export interface CachedSession {
	username: string;
	user_id: number;
	token: string;
	timezone: string | null;
}

/** Where the login token is cached between requests and Worker instances. */
export interface SessionStore {
	get(): Promise<CachedSession | null>;
	put(s: CachedSession): Promise<void>;
	delete(): Promise<void>;
}

export interface ClientConfig {
	username?: string;
	password?: string;
	totpSecret?: string;
	accountTz?: string;
	sessionStore?: SessionStore;
	fetch?: typeof fetch;
}

/** (food_id, grams) or (food_id, grams, measure_id). */
export type IngredientTuple = [number, number] | [number, number, number | null];

export interface ClockTime {
	hour: number;
	minute: number;
	second: number;
}

export class CronometerClient {
	private userId: number | null = null;
	private token: string | null = null;
	private timezone: string | null = null;
	private sessionLoaded = false;
	private authLock = new Mutex();
	private foodLocks = new KeyedMutex();
	private servingLocks = new KeyedMutex();
	private macroTargetsLock = new Mutex();
	private macroSplitLock = new Mutex();
	private nutrientDefs: Map<number, Json> | null = null;
	private diaryGroups: DiaryGroup[] | null = null;
	private diaryGroupsAt = 0;
	private fetchImpl: typeof fetch;

	constructor(private cfg: ClientConfig) {
		this.fetchImpl = cfg.fetch ?? ((...a) => fetch(...a));
	}

	// ------------------------------------------------------------------
	// HTTP
	// ------------------------------------------------------------------

	private async http(path: string, init: RequestInit & { json?: unknown }): Promise<Response> {
		const headers = new Headers(init.headers);
		headers.set("user-agent", "Dart/3.9 (dart:io)");
		let body = init.body;
		if (init.json !== undefined) {
			body = JSON.stringify(init.json);
			if (!headers.has("content-type")) headers.set("content-type", "text/plain; charset=utf-8");
		}
		return this.fetchImpl(BASE_URL + path, {
			method: init.method ?? "POST",
			headers,
			body,
			signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
		});
	}

	private static async raiseForStatus(resp: Response): Promise<void> {
		if (resp.status >= 400) {
			const text = await resp.text().catch(() => "");
			throw new HttpStatusError(resp.status, `HTTP ${resp.status}: ${text.slice(0, 300)}`);
		}
	}

	// ------------------------------------------------------------------
	// Authentication
	// ------------------------------------------------------------------

	private cacheKey(): string {
		return this.cfg.username ?? "";
	}

	private async loadCachedSession(): Promise<void> {
		if (this.sessionLoaded) return;
		this.sessionLoaded = true;
		await this.restoreFromStore();
	}

	/** Adopt the stored session if it belongs to this account. */
	private async restoreFromStore(): Promise<boolean> {
		let data: CachedSession | null = null;
		try {
			data = (await this.cfg.sessionStore?.get()) ?? null;
		} catch {
			return false;
		}
		if (!data || data.username !== this.cacheKey()) return false;
		if (!("timezone" in data)) return false;
		if (data.timezone !== null && typeof data.timezone !== "string") return false;
		if (typeof data.token === "string" && isInt(data.user_id)) {
			this.userId = data.user_id;
			this.token = data.token;
			this.timezone = this.resolveTimezone(data.timezone);
			return true;
		}
		return false;
	}

	private async saveCachedSession(): Promise<void> {
		if (this.userId == null || this.token == null) return;
		try {
			await this.cfg.sessionStore?.put({
				username: this.cacheKey(),
				user_id: this.userId,
				token: this.token,
				timezone: this.timezone,
			});
		} catch (e) {
			console.warn("Failed to persist Cronometer session:", e);
		}
	}

	private async invalidateSession(): Promise<void> {
		this.token = null;
		this.timezone = null;
		try {
			await this.cfg.sessionStore?.delete();
		} catch {
			/* best-effort */
		}
	}

	private credentials(): [string, string] {
		const { username, password } = this.cfg;
		if (!username || !password) {
			throw new CronometerError("CRONOMETER_USERNAME and CRONOMETER_PASSWORD secrets must be set");
		}
		return [username, password];
	}

	/** Log in and cache the session token. Callers hold authLock. */
	private async loginUnlocked(): Promise<void> {
		const [username, password] = this.credentials();
		const payload = {
			email: username,
			password,
			// Must stay null: a non-null timezone overwrites the account's
			// server-side zone (upstream issue #29).
			timezone: null,
			userCode: this.cfg.totpSecret ? await totpCode(this.cfg.totpSecret) : null,
			build: "4.48.2 b2807-a",
			device: "Android 14 (SDK 34), Google Pixel 6 Pro",
			firebaseToken: "",
			features: {
				food_search_config: '{"newSearch": true, "newSpellcheck": true}',
				use_gpt_autofill: "true",
			},
			auth: { userId: null, token: null, ...APP_AUTH_TEMPLATE },
			lastSeen: 0,
			config: { call_version: 2 },
		};
		const resp = await this.http("/api/v2/login", { json: payload });
		await CronometerClient.raiseForStatus(resp);
		const data = (await resp.json()) as Json;
		if (data.result !== "SUCCESS" && !("sessionKey" in data)) {
			if (data.error === "TOTP_CODE_REQUIRED") {
				throw new CronometerError(
					"Login failed: the account has two-factor authentication enabled; set CRONOMETER_TOTP_SECRET to the base32 key shown when 2FA was set up",
				);
			}
			throw new CronometerError(`Login failed: ${JSON.stringify(data)}`);
		}
		this.userId = data.id;
		this.token = data.sessionKey;
		this.timezone = this.resolveTimezone(data.timezone);
		await this.saveCachedSession();
		console.log(`Cronometer login successful (userId=${this.userId}, tz=${this.timezone})`);
	}

	async login(): Promise<void> {
		await this.authLock.run(() => this.loginUnlocked());
	}

	private async ensureAuth(): Promise<void> {
		await this.loadCachedSession();
		if (this.token == null) {
			await this.authLock.run(async () => {
				if (this.token == null) await this.loginUnlocked();
			});
		}
	}

	async getUserId(): Promise<number> {
		await this.ensureAuth();
		return this.userId as number;
	}

	private authBlock(): Json {
		return { userId: this.userId, token: this.token, ...APP_AUTH_TEMPLATE };
	}

	/**
	 * Re-login, unless someone already replaced `staleToken` -- another
	 * request in this instance, or another instance via the session store.
	 */
	private async reauthenticate(staleToken: string | null): Promise<void> {
		await this.authLock.run(async () => {
			if (this.token != null && this.token !== staleToken) return;
			if ((await this.restoreFromStore()) && this.token !== staleToken) return;
			await this.invalidateSession();
			await this.loginUnlocked();
		});
	}

	// ------------------------------------------------------------------
	// Request helpers
	// ------------------------------------------------------------------

	/** v2 POST with the JSON auth block. Re-authenticates once on failure. */
	async request(endpoint: string, payload: Json, retried = false): Promise<Json> {
		await this.ensureAuth();
		payload.auth = this.authBlock();
		if (!("lastSeen" in payload)) payload.lastSeen = 0;
		const sentToken = payload.auth.token;

		const resp = await this.http(endpoint, { json: payload });
		if ((resp.status === 401 || resp.status === 403) && !retried) {
			console.warn(`Cronometer auth rejected (${resp.status}), re-authenticating`);
			await this.reauthenticate(sentToken);
			return this.request(endpoint, payload, true);
		}
		await CronometerClient.raiseForStatus(resp);
		const data = (await resp.json()) as Json;
		if (data && typeof data === "object" && !Array.isArray(data) && (data.result === "FAIL" || data.result === "FAILURE")) {
			if (!retried) {
				console.warn("Cronometer request failed, re-authenticating:", JSON.stringify(data));
				await this.reauthenticate(sentToken);
				return this.request(endpoint, payload, true);
			}
			throw new CronometerError(`Cronometer API error: ${JSON.stringify(data)}`);
		}
		return data;
	}

	/** v3 REST request (auth via x-crono-session header). Returns the raw response. */
	private async requestV3(method: string, path: string, jsonBody?: Json, retried = false): Promise<Response> {
		await this.ensureAuth();
		const url = `/api/v3/user/${await this.getUserId()}${path}`;
		const sentToken = this.token;
		const resp = await this.http(url, {
			method,
			json: jsonBody,
			headers: {
				"x-crono-session": this.token ?? "",
				"x-crono-app-os": "android",
				"x-crono-app-build-number": "2807",
				"x-crono-app-version": "4.48.2",
				"content-type": "application/json; charset=utf-8",
			},
		});
		if ((resp.status === 401 || resp.status === 403) && !retried) {
			await this.reauthenticate(sentToken);
			return this.requestV3(method, path, jsonBody, true);
		}
		return resp;
	}

	// ------------------------------------------------------------------
	// Date helpers
	// ------------------------------------------------------------------

	private envTimezone(): string | null {
		const name = this.cfg.accountTz;
		if (!name) return null;
		if (!isValidTimeZone(name)) {
			console.warn(`Ignoring invalid CRONOMETER_ACCOUNT_TZ=${name}`);
			return null;
		}
		return name;
	}

	private resolveTimezone(responseTz: unknown): string | null {
		const env = this.envTimezone();
		if (env) return env;
		if (typeof responseTz === "string" && responseTz) {
			if (isValidTimeZone(responseTz)) return responseTz;
			console.warn(`Cronometer reported unknown timezone ${responseTz}; ignoring`);
		}
		return null;
	}

	/** The account's zone, logging in if that's the only way to learn it. */
	async tz(): Promise<string> {
		let name = this.envTimezone();
		if (!name) {
			await this.ensureAuth();
			name = this.timezone;
		}
		if (!name || !isValidTimeZone(name)) {
			console.warn(`No usable account timezone; stamping in ${FALLBACK_TIMEZONE}`);
			return FALLBACK_TIMEZONE;
		}
		return name;
	}

	async now(): Promise<WallClock> {
		return nowIn(await this.tz());
	}

	/** Today's ISO date in the account's timezone. */
	async today(): Promise<string> {
		return (await this.now()).date;
	}

	private async formatDay(day?: string | null): Promise<string> {
		return cronoDay(day ?? (await this.today()));
	}

	// ------------------------------------------------------------------
	// Food search / details
	// ------------------------------------------------------------------

	async searchFood(query: string): Promise<Json[]> {
		const data = await this.request("/api/v2/find_food", {
			query,
			tab: "ALL",
			sources: ["All"],
			config: { newSearch: true, newSpellcheck: true, call_version: 1 },
		});
		return data.foods ?? [];
	}

	async getRecentFoods(): Promise<Json[]> {
		const data = await this.request("/api/v2/get_recent_foods", { config: { call_version: 1 } });
		return [...(data.servings ?? [])].reverse();
	}

	async getFrequentFoods(): Promise<Json[]> {
		return (await this.getRecentFoods()).sort((a, b) => b.count - a.count);
	}

	async getFood(foodId: number): Promise<Json> {
		return this.request("/api/v2/get_food", { id: foodId, config: { call_version: 1 } });
	}

	async getFoods(foodIds: number[]): Promise<Json[]> {
		if (!foodIds.length) return [];
		const data = await this.request("/api/v2/get_foods", { ids: [...foodIds], config: { call_version: 1 } });
		return data && typeof data === "object" ? (data.foods ?? []) : [];
	}

	// ------------------------------------------------------------------
	// Custom foods
	// ------------------------------------------------------------------

	private static checkExtraNutrients(extra?: Record<number, number> | null): void {
		if (!extra) return;
		const overlap = Object.keys(extra)
			.map(Number)
			.filter((id) => RESERVED_CUSTOM_FOOD_NUTRIENT_IDS.has(id))
			.sort((a, b) => a - b);
		if (overlap.length) {
			throw new ValueError(
				`extra_nutrients overlaps IDs already set by the named macro args: [${overlap.join(", ")}]. Use the named args for those instead.`,
			);
		}
	}

	async createCustomFood(
		name: string,
		o: {
			calories: number;
			protein_g: number;
			fat_g: number;
			carbs_g: number;
			fiber_g?: number;
			sugar_g?: number;
			sodium_mg?: number;
			saturated_fat_g?: number;
			extra_nutrients?: Record<number, number> | null;
			serving_name?: string;
			serving_grams?: number;
			barcodes?: string[] | null;
		},
	): Promise<{ food_id: number; measure_id: number | null }> {
		const barcodes = normalizeBarcodes(o.barcodes ?? []);
		const fiber = o.fiber_g ?? 0;
		const servingGrams = o.serving_grams ?? 100;
		const scale = servingGrams > 0 ? 100 / servingGrams : 1;
		const netCarbs = Math.max(0, o.carbs_g - fiber);
		const s = (v: number) => round(v * scale, 2);

		const nutrients: Json[] = [
			{ id: NUTRIENT_IDS.energy, amount: s(o.calories) },
			{ id: NUTRIENT_IDS.protein, amount: s(o.protein_g) },
			{ id: NUTRIENT_IDS.fat, amount: s(o.fat_g) },
			{ id: NUTRIENT_IDS.carbs, amount: s(o.carbs_g) },
			{ id: NUTRIENT_IDS.fiber, amount: s(fiber) },
			{ id: NUTRIENT_IDS.sugar, amount: s(o.sugar_g ?? 0) },
			{ id: NUTRIENT_IDS.sodium, amount: s(o.sodium_mg ?? 0) },
			{ id: NUTRIENT_IDS.saturated_fat, amount: s(o.saturated_fat_g ?? 0) },
			{ id: -203, amount: s(o.protein_g) },
			{ id: -204, amount: s(o.fat_g) },
			{ id: -205, amount: s(o.carbs_g) },
			{ id: -221, amount: 0 },
			{ id: NUTRIENT_IDS.net_carbs, amount: s(netCarbs) },
		];
		if (o.extra_nutrients && Object.keys(o.extra_nutrients).length) {
			CronometerClient.checkExtraNutrients(o.extra_nutrients);
			for (const [nid, amount] of Object.entries(o.extra_nutrients)) {
				nutrients.push({ id: Number(nid), amount: s(amount) });
			}
		}

		const data = await this.request("/api/v2/add_food", {
			data: {
				id: 0,
				name,
				category: 0,
				owner: null,
				retired: null,
				source: null,
				defaultMeasureId: 0,
				comments: null,
				alternateId: null,
				measures: [
					{ id: 0, name: o.serving_name ?? "1 serving", value: servingGrams, amount: 1.0, type: "Weight" },
					{ id: 0, name: "g", value: 1.0, amount: 1.0, type: "Weight" },
					{ id: 0, name: "oz", value: OZ_GRAMS, amount: 1.0, type: "Weight" },
				],
				labelType: "AMERICAN_2016",
				nutrients,
				properties: {},
				foodTags: [],
				barcodes,
			},
			config: { call_version: 1 },
		});
		if (!data.id) throw new CronometerError(`Failed to create custom food: ${JSON.stringify(data)}`);
		return { food_id: data.id, measure_id: null };
	}

	/** Re-send a full food object to add_food, which upserts by id. */
	private async saveCustomFood(food: Json): Promise<Json> {
		const data = structuredClone(food);
		delete data.messages;
		const resp = await this.request("/api/v2/add_food", { data, config: { call_version: 1 } });
		if (resp.id !== data.id) {
			throw new CronometerError(`Failed to save custom food ${data.id}: ${JSON.stringify(resp)}`);
		}
		return resp;
	}

	private async getCustomFood(foodId: number): Promise<Json> {
		const food = await this.getFood(foodId);
		if (food.source !== "Custom") {
			throw new CronometerError(
				`Food ${foodId} ('${food.name}') is not a custom food (source='${food.source}'); only custom foods can be edited`,
			);
		}
		if (food.ingredients?.length) {
			throw new CronometerError(
				`Food ${foodId} ('${food.name}') is a recipe; only plain custom foods can be edited or deleted`,
			);
		}
		return food;
	}

	private static defaultMeasure(food: Json): Json | null {
		const measures: Json[] = food.measures ?? [];
		return measures.find((m) => m.id === food.defaultMeasureId) ?? measures[0] ?? null;
	}

	async updateCustomFood(
		foodId: number,
		o: {
			name?: string | null;
			calories?: number | null;
			protein_g?: number | null;
			fat_g?: number | null;
			carbs_g?: number | null;
			fiber_g?: number | null;
			sugar_g?: number | null;
			sodium_mg?: number | null;
			saturated_fat_g?: number | null;
			extra_nutrients?: Record<number, number> | null;
			serving_name?: string | null;
			serving_grams?: number | null;
			serving_quantity?: number | null;
			barcodes?: string[] | null;
		},
	): Promise<{ food_id: number; name: string }> {
		if (o.extra_nutrients && Object.keys(o.extra_nutrients).length) {
			CronometerClient.checkExtraNutrients(o.extra_nutrients);
		}
		let servingName = o.serving_name ?? null;
		let servingQuantity = o.serving_quantity ?? null;
		const servingGrams = o.serving_grams ?? null;
		let quantityLabel = "serving_quantity";
		if (servingName != null) {
			const led = QUANTITY_LED_NAME.exec(servingName);
			if (led && Number(led[1]) > 0) {
				servingName = led[2];
				if (servingQuantity == null) {
					servingQuantity = Number(led[1]);
					quantityLabel = "serving_name quantity";
				}
			}
		}
		for (const [label, v] of [
			["serving_grams", servingGrams],
			[quantityLabel, servingQuantity],
		] as const) {
			if (v != null && !(Number.isFinite(v) && v > 0)) {
				throw new ValueError(`${label} must be a positive number, got ${v}`);
			}
		}
		const barcodes = o.barcodes != null ? normalizeBarcodes(o.barcodes) : null;

		const food = await this.foodLocks.run(foodId, async () => {
			const food = await this.getCustomFood(foodId);
			if (barcodes != null) food.barcodes = barcodes;
			if (o.name != null) {
				const oldName = food.name;
				food.name = o.name;
				for (const t of food.translations ?? []) if (t.name === oldName) t.name = o.name;
			}
			const measure = CronometerClient.defaultMeasure(food);
			if (measure) {
				if (servingName != null) measure.name = servingName;
				if (servingGrams != null) measure.value = servingGrams;
				if (servingGrams != null || servingQuantity != null) {
					measure.amount = servingQuantity ?? 1.0;
					measure.type = "Atomic";
				}
			}
			const grams = measure?.value || 100;
			const scale = grams > 0 ? 100 / grams : 1;

			const perServing: [number, number | null | undefined][] = [
				[NUTRIENT_IDS.energy, o.calories],
				[NUTRIENT_IDS.protein, o.protein_g],
				[NUTRIENT_IDS.fat, o.fat_g],
				[NUTRIENT_IDS.carbs, o.carbs_g],
				[NUTRIENT_IDS.fiber, o.fiber_g],
				[NUTRIENT_IDS.sugar, o.sugar_g],
				[NUTRIENT_IDS.sodium, o.sodium_mg],
				[NUTRIENT_IDS.saturated_fat, o.saturated_fat_g],
			];
			const updates = new Map<number, number>();
			for (const [nid, v] of perServing) if (v != null) updates.set(nid, round(v * scale, 2));
			for (const [nid, v] of Object.entries(o.extra_nutrients ?? {})) updates.set(Number(nid), round(v * scale, 2));

			if (!food.nutrients) food.nutrients = [];
			const nutrients: Json[] = food.nutrients;
			const byId = new Map<number, Json>(nutrients.map((n) => [n.id, n]));
			const setAmount = (nid: number, amount: number) => {
				const entry = byId.get(nid);
				if (!entry) {
					const e = { id: nid, amount };
					nutrients.push(e);
					byId.set(nid, e);
				} else entry.amount = amount;
			};
			for (const [nid, amount] of updates) setAmount(nid, amount);
			for (const [src, mirror] of [
				[203, -203],
				[204, -204],
				[205, -205],
			]) {
				if (updates.has(src)) setAmount(mirror, updates.get(src) as number);
			}
			if (updates.has(NUTRIENT_IDS.carbs) || updates.has(NUTRIENT_IDS.fiber)) {
				const carbs = byId.get(NUTRIENT_IDS.carbs)?.amount ?? 0;
				const fiber = byId.get(NUTRIENT_IDS.fiber)?.amount ?? 0;
				setAmount(NUTRIENT_IDS.net_carbs, round(Math.max(0, carbs - fiber), 2));
			}
			await this.saveCustomFood(food);
			return food;
		});
		return { food_id: foodId, name: food.name };
	}

	async retireCustomFood(foodId: number): Promise<Json> {
		const food = await this.foodLocks.run(foodId, async () => {
			const food = await this.getCustomFood(foodId);
			food.retired = true;
			await this.saveCustomFood(food);
			return food;
		});
		return { food_id: foodId, name: food.name ?? null, retired: true };
	}

	async deleteRecipe(foodId: number, permanent = false): Promise<Json> {
		return this.foodLocks.run(foodId, async () => {
			const food = await this.getFood(foodId);
			if (food.source !== "Custom" || !food.ingredients?.length) {
				throw new CronometerError(
					`Food ${foodId} ('${food.name}') is not a recipe or meal you created; use delete_custom_food for custom foods`,
				);
			}
			const payload: Json = { id: foodId, config: { call_version: 1 } };
			if (!permanent) payload.retire = true;
			const data = await this.request("/api/v2/del_food", payload);
			if (data.result !== "SUCCESS") {
				throw new CronometerError(`Failed to delete recipe ${foodId}: ${JSON.stringify(data)}`);
			}
			const result: Json = { food_id: foodId, name: food.name ?? null, meal: Boolean(food.meal), permanent };
			if (permanent) {
				try {
					await this.request("/api/v2/delete_recent_foods", {
						servingFoodIds: [foodId],
						config: { call_version: 2 },
					});
				} catch (e) {
					console.warn(`Recipe ${foodId} deleted, but recent-foods cleanup failed:`, e);
					result.warning = "Recipe was permanently deleted, but its recent-foods entry could not be cleared.";
				}
			}
			return result;
		});
	}

	// ------------------------------------------------------------------
	// Recipes
	// ------------------------------------------------------------------

	async createRecipe(
		name: string,
		o: { ingredients: IngredientTuple[]; serving_name?: string; serving_grams?: number | null; comments?: string | null },
	): Promise<{ food_id: number; total_grams: number; ingredient_count: number }> {
		if (!o.ingredients.length) throw new ValueError("create_recipe requires at least one ingredient");
		const [rows, nutrients, totalGrams] = await this.recipeIngredients(o.ingredients);
		const measures = [
			{
				id: 0,
				name: o.serving_name ?? "Serving",
				value: o.serving_grams == null ? totalGrams : o.serving_grams,
				amount: 1.0,
				type: "Weight",
			},
			{ id: 0, name: "g", value: 1.0, amount: 1.0, type: "Weight" },
			{ id: 0, name: "oz", value: OZ_GRAMS, amount: 1.0, type: "Weight" },
			{ id: 0, name: "full recipe", value: totalGrams, amount: 1.0, type: "Weight" },
		];
		const data = await this.request("/api/v2/add_food", {
			data: {
				id: 0,
				name,
				category: 0,
				owner: null,
				retired: null,
				source: null,
				defaultMeasureId: 0,
				comments: o.comments ?? null,
				alternateId: null,
				ingredients: rows,
				measures,
				labelType: "AMERICAN_2016",
				nutrients,
				properties: { advancedServingSize: "false" },
				foodTags: [],
			},
			config: { call_version: 1 },
		});
		if (!data.id) throw new CronometerError(`Failed to create recipe: ${JSON.stringify(data)}`);
		return { food_id: data.id, total_grams: totalGrams, ingredient_count: rows.length };
	}

	async updateRecipe(
		foodId: number,
		o: { name?: string | null; ingredients?: IngredientTuple[] | null; serving_grams?: number | null; comments?: string | null },
	): Promise<Json> {
		const { name, ingredients, serving_grams: servingGrams, comments } = o;
		if (name == null && ingredients == null && servingGrams == null && comments == null) {
			throw new ValueError("update_recipe needs name, ingredients, serving_grams or comments");
		}
		if (name != null && !name.trim()) throw new ValueError("name must not be empty");
		if (servingGrams != null && servingGrams <= 0) throw new ValueError(`serving_grams must be positive, got ${servingGrams}`);
		if (ingredients != null && !ingredients.length) throw new ValueError("ingredients must not be empty");

		return this.foodLocks.run(foodId, async () => {
			const food = await this.getFood(foodId);
			if (food.source !== "Custom" || !food.ingredients?.length) {
				throw new CronometerError(`Food ${foodId} ('${food.name}') is not a recipe you created`);
			}
			if (food.meal) {
				throw new CronometerError(`Food ${foodId} ('${food.name}') is a saved meal; only recipes can be edited`);
			}
			const measures: Json[] = food.measures ?? [];
			if ((ingredients != null || servingGrams != null) && measures.some((m) => m.type === "Recipe")) {
				throw new CronometerError(
					`Recipe ${foodId} is serving-based; ingredient and serving-size updates require a weight-based recipe`,
				);
			}
			const full = measures.find((m) => m.name === "full recipe") ?? null;
			const oldTotal = full ? full.value : null;
			const def = measures.find((m) => m.id === food.defaultMeasureId) ?? null;

			let totalGrams = (food.ingredients as Json[]).reduce((a, i) => a + (i.grams || 0), 0);
			if (ingredients != null) {
				const [rows, nutrients, total] = await this.recipeIngredients(ingredients);
				totalGrams = total;
				food.ingredients = rows;
				food.nutrients = nutrients;
				if (full) full.value = totalGrams;
				if (def && def !== full && servingGrams == null && oldTotal != null && def.value === oldTotal) {
					def.value = totalGrams;
				}
			}
			if (servingGrams != null) {
				if (!def) throw new CronometerError(`Recipe ${foodId} has no default serving to resize`);
				if (def === full && servingGrams !== def.value) {
					throw new CronometerError(
						`Recipe ${foodId} uses the full recipe as its default serving; set a separate default serving in Cronometer before resizing it`,
					);
				}
				def.value = servingGrams;
			}
			if (name != null) {
				food.name = name;
				for (const t of food.translations ?? []) t.name = name;
			}
			if (comments != null) food.comments = comments;
			await this.saveCustomFood(food);
			return { food_id: foodId, name: food.name, total_grams: totalGrams, ingredient_count: food.ingredients.length };
		});
	}

	private async recipeIngredients(ingredients: IngredientTuple[]): Promise<[Json[], Json[], number]> {
		const parsed: [number, number, number | null][] = [];
		for (const item of ingredients) {
			if (!Array.isArray(item) || (item.length !== 2 && item.length !== 3)) {
				throw new ValueError(
					`Each ingredient must be (food_id, grams) or (food_id, grams, measure_id); got ${JSON.stringify(item)}`,
				);
			}
			const [foodId, grams, measureId = null] = item;
			if (!(grams > 0)) throw new ValueError(`Ingredient grams must be positive; food ${foodId} got ${grams}`);
			parsed.push([Math.trunc(Number(foodId)), Number(grams), measureId]);
		}
		const totalGrams = parsed.reduce((a, [, g]) => a + g, 0);
		const foods = await this.getFoods(parsed.map(([fid]) => fid));
		const foodById = new Map<number, Json>();
		for (const f of foods) if (f && typeof f === "object") foodById.set(f.id, f);
		const missing = parsed.map(([fid]) => fid).filter((fid) => !foodById.has(fid));
		if (missing.length) throw new CronometerError(`Ingredient food IDs not found: [${missing.join(", ")}]`);

		const rows: Json[] = [];
		const batch = new Map<number, number>();
		for (const [foodId, grams, mId] of parsed) {
			const food = foodById.get(foodId) as Json;
			rows.push({
				id: 0,
				foodId,
				measureId: mId ?? gramMeasureId(food),
				translationId: translationId(food),
				grams,
				value: grams,
			});
			for (const n of food.nutrients ?? []) {
				if (!n || typeof n !== "object" || n.id == null || typeof n.amount !== "number") continue;
				batch.set(n.id, (batch.get(n.id) ?? 0) + (n.amount * grams) / 100);
			}
		}
		const scale = 100 / totalGrams;
		const nutrients = [...batch.entries()]
			.sort(([a], [b]) => a - b)
			.map(([id, amount]) => ({ id, amount: round(amount * scale, 6) }));
		return [rows, nutrients, totalGrams];
	}

	async importRecipe(
		ingredientsText: string,
		o: { name?: string | null; save?: boolean; pollIntervalMs?: number; timeoutMs?: number } = {},
	): Promise<Json> {
		if (!ingredientsText?.trim()) throw new ValueError("import_recipe requires at least one ingredient line");
		const started = await this.request(IMPORT_RECIPE_ENDPOINT, {
			url: "",
			ingredients: ingredientsText,
			enable_async: true,
			config: { call_version: 1 },
		});
		raiseIfJobFailed(started, "start recipe import");
		if (!started.id) throw new CronometerError(`Recipe import returned no job id: ${JSON.stringify(started)}`);
		const result = await this.awaitAsyncResult(started, o.pollIntervalMs ?? 1000, o.timeoutMs ?? 60_000);

		const recipe = result.recipe ?? {};
		const recipeName = o.name || recipe.name || "Imported recipe";
		const [matched, unmatched] = splitImportEntries(result.entries ?? []);
		const out: Json = { recipe_name: recipeName, ingredients: matched, unmatched };
		if (o.save === false) return out;
		if (!matched.length) {
			throw new CronometerError(
				`Recipe import matched no usable ingredients; unresolved lines: ${JSON.stringify(unmatched.map((u) => u.raw_text))}`,
			);
		}
		const created = await this.createRecipe(recipeName, {
			ingredients: matched.map((m) => [m.food_id, m.grams, m.measure_id] as IngredientTuple),
		});
		return { ...out, ...created };
	}

	private async awaitAsyncResult(started: Json, pollIntervalMs: number, timeoutMs: number): Promise<Json> {
		const futureId = started.id;
		let data = started;
		const deadline = Date.now() + timeoutMs;
		while (true) {
			if (data.result) return data.result;
			if (data.progress === IMPORT_COMPLETE_PROGRESS) {
				throw new CronometerError(`Recipe import job ${futureId} finished without a result: ${JSON.stringify(data)}`);
			}
			if (Date.now() >= deadline) {
				throw new CronometerError(
					`Recipe import job ${futureId} did not finish within ${timeoutMs / 1000}s (last progress: ${JSON.stringify(data.progress)}, ${JSON.stringify(data.message)})`,
				);
			}
			await sleep(pollIntervalMs);
			data = await this.request(POLL_ASYNC_ENDPOINT, {
				futureId,
				resultType: RECIPE_RESULT_TYPE,
				config: { call_version: 1 },
			});
			raiseIfJobFailed(data, `poll recipe import job ${futureId}`);
		}
	}

	// ------------------------------------------------------------------
	// Diary: servings
	// ------------------------------------------------------------------

	async addServing(o: {
		food_id: number;
		measure_id: number | null;
		grams: number;
		translation_id?: number;
		day?: string | null;
		diary_group?: number | null;
		at?: ClockTime | null;
	}): Promise<Json> {
		const when = o.at ?? (await this.now());
		const dayStr = await this.formatDay(o.day);
		const group = o.diary_group ?? (await this.autoDiaryGroupForHour(when.hour));
		const serving = {
			order: makeOrder(group, 1),
			day: dayStr,
			time: `${when.hour}:${when.minute}:${when.second}`,
			offset: null,
			source: null,
			userId: await this.getUserId(),
			servingId: null,
			type: "Serving",
			foodId: o.food_id,
			measureId: o.measure_id || 0,
			grams: o.grams,
			translationId: o.translation_id ?? 0,
		};
		return this.request("/api/v2/add_serving", { serving, config: { call_version: 2 } });
	}

	async updateServing(
		servingId: string | number,
		day: string | null | undefined,
		o: { grams?: number | null; measure_id?: number | null; diary_group?: number | null },
	): Promise<Json> {
		const { grams, measure_id: measureId, diary_group: diaryGroup } = o;
		if (grams == null && measureId == null && diaryGroup == null) {
			throw new ValueError("update_serving needs grams, measure_id or diary_group");
		}
		if (grams != null && grams <= 0) throw new ValueError(`grams must be positive, got ${grams}`);
		if (diaryGroup != null && !(diaryGroup >= 0 && diaryGroup <= 0xffff)) {
			throw new ValueError(`diary_group must be 0-65535, got ${diaryGroup}`);
		}
		return this.servingLocks.run(servingId, async () => {
			const entries: Json[] = (await this.getDiary(day)).diary ?? [];
			const found = entries.find((e) => String(e.servingId) === String(servingId));
			if (!found) throw new CronometerError(`No serving ${servingId} in the diary for ${await this.formatDay(day)}`);
			const serving = { ...found };
			if (grams != null) {
				const food = await this.getFood(serving.foodId);
				if ((food.measures ?? []).some((m: Json) => m.type === "Recipe")) {
					throw new CronometerError(
						`Serving ${servingId} is a serving-based recipe; grams updates require a weight-based food or recipe. Change this amount in Cronometer instead.`,
					);
				}
				serving.grams = grams;
			}
			if (measureId != null) serving.measureId = measureId;
			if (diaryGroup != null && orderGroup(serving.order ?? 0) !== diaryGroup) {
				let last = 0;
				for (const e of entries) {
					const ord = e.order ?? 0;
					if (orderGroup(ord) === diaryGroup) last = Math.max(last, orderIndex(ord));
				}
				serving.order = makeOrder(diaryGroup, last + 1);
			}
			const data = await this.request("/api/v2/edit_serving", { serving, config: { call_version: 2 } });
			if (String(data.id) !== String(serving.servingId)) {
				throw new CronometerError(`Failed to update serving ${servingId}: ${JSON.stringify(data)}`);
			}
			return serving;
		});
	}

	// ------------------------------------------------------------------
	// Diary: notes
	// ------------------------------------------------------------------

	async addNote(text: string, day?: string | null, diaryGroup?: number | null, at?: ClockTime | null): Promise<Json> {
		const now = await this.now();
		const when = at ?? now;
		const group = diaryGroup ?? (await this.autoDiaryGroupForHour(when.hour));
		const offset = utcOffsetMinutes(await this.tz(), day ?? now.date, when.hour, when.minute, when.second);
		const pad = (n: number) => String(n).padStart(2, "0");
		return this.saveNote(0, text, await this.formatDay(day), makeOrder(group, 1), {
			time: `${pad(when.hour)}:${pad(when.minute)}:${pad(when.second)}`,
			offset: String(offset),
		});
	}

	async updateNote(noteId: number, text: string, day?: string | null): Promise<Json> {
		const entries: Json[] = (await this.getDiary(day)).diary ?? [];
		const note = entries.find((e) => e.type === "Note" && String(e.noteId) === String(noteId));
		if (!note) throw new CronometerError(`No note ${noteId} in the diary for ${await this.formatDay(day)}`);
		const extra: Record<string, string> = {};
		for (const k of ["time", "offset"]) if (note[k] != null) extra[k] = String(note[k]);
		return this.saveNote(note.noteId, text, note.day, note.order, extra);
	}

	/** Create (noteId 0) or overwrite a note via the app's /photoupload form. */
	private async saveNote(
		noteId: number,
		text: string,
		dayStr: string,
		order: number,
		extra: Record<string, string> = {},
		retried = false,
	): Promise<Json> {
		if (!text.trim()) throw new ValueError("note text must not be empty");
		await this.ensureAuth();
		const sentToken = this.token;
		const fields: Record<string, string> = {
			action: "diaryImage",
			sessionKey: sentToken ?? "",
			noteId: String(noteId),
			day: dayStr,
			order: String(order),
			deleteExistingPhoto: noteId === 0 ? "true" : "false",
			noteText: text,
			...extra,
		};
		const form = new FormData();
		for (const [k, v] of Object.entries(fields)) form.append(k, v);
		const resp = await this.http("/photoupload", { body: form });
		if ((resp.status === 401 || resp.status === 403) && !retried) {
			await this.reauthenticate(sentToken);
			return this.saveNote(noteId, text, dayStr, order, extra, true);
		}
		await CronometerClient.raiseForStatus(resp);
		const raw = await resp.text();
		let data: Json;
		try {
			data = JSON.parse(raw);
		} catch {
			throw new CronometerError(`Failed to save note: ${raw.slice(0, 300)}`);
		}
		if (data && typeof data === "object" && (data.result === "FAIL" || data.result === "FAILURE")) {
			if (!retried) {
				await this.reauthenticate(sentToken);
				return this.saveNote(noteId, text, dayStr, order, extra, true);
			}
			throw new CronometerError(`Failed to save note: ${JSON.stringify(data)}`);
		}
		if (!data || typeof data !== "object" || !("noteId" in data)) {
			throw new CronometerError(`Failed to save note: ${JSON.stringify(data)}`);
		}
		return data;
	}

	// ------------------------------------------------------------------
	// Diary: read / delete / manage
	// ------------------------------------------------------------------

	async getDiary(day?: string | null): Promise<Json> {
		return this.request("/api/v2/get_diary", { day: await this.formatDay(day), config: { call_version: 1 } });
	}

	async deleteEntries(entryIds: string[], day?: string | null): Promise<{ removed: string[]; count: number }> {
		const entries: Json[] = (await this.getDiary(day)).diary ?? [];
		const idSet = new Set(entryIds.map(String));
		const toDelete: Json[] = [];
		const removed: string[] = [];
		for (const entry of entries) {
			const id = diaryEntryId(entry);
			if (id != null && idSet.has(String(id))) {
				toDelete.push(v3DiaryEntry(entry));
				removed.push(String(id));
			}
		}
		if (!toDelete.length) return { removed: [], count: 0 };
		const resp = await this.requestV3("DELETE", "/diary-entries", { diaryEntries: toDelete });
		if (resp.status === 204) return { removed, count: removed.length };
		const text = await resp.text().catch(() => "");
		throw new CronometerError(`Delete failed with status ${resp.status}: ${text.slice(0, 300)}`);
	}

	async markDayComplete(day?: string | null, complete = true): Promise<Json> {
		return this.request("/api/v2/set_complete", {
			day: await this.formatDay(day),
			complete,
			config: { call_version: 1 },
		});
	}

	async copyDay(fromDay?: string | null, toDay?: string | null): Promise<Json> {
		const to = toDay ?? (await this.today());
		const from = fromDay ?? addDays(to, -1);
		return this.request("/api/v2/copy", {
			from: cronoDay(from),
			to: cronoDay(to),
			diaryGroupNumber: null,
			config: { call_version: 1 },
		});
	}

	// ------------------------------------------------------------------
	// Nutrition
	// ------------------------------------------------------------------

	async getNutrients(day?: string | null): Promise<Json> {
		return this.request("/api/v2/get_nutrients", { day: await this.formatDay(day), config: { call_version: 1 } });
	}

	async getNutritionScores(day?: string | null, includeSupplements = true): Promise<Json> {
		const entries: Json[] = (await this.getDiary(day)).diary ?? [];
		const servingIds = entries.filter((e) => e.type === "Serving" && "servingId" in e).map((e) => e.servingId);
		return this.request("/api/v2/get_nutrition_scores", {
			startDay: "1900-1-1",
			endDay: "1900-1-1",
			servingIds,
			supplements: includeSupplements ? "true" : "false",
			config: { call_version: 1 },
		});
	}

	async getNutrientDefinitions(): Promise<Map<number, Json>> {
		if (!this.nutrientDefs) {
			const data = await this.getNutrients();
			const defs = new Map<number, Json>();
			for (const n of data.nutrients ?? []) {
				if (n.id == null) continue;
				defs.set(n.id, { name: n.name ?? null, unit: n.unit ?? null, category: n.category ?? null });
			}
			this.nutrientDefs = defs;
		}
		return this.nutrientDefs;
	}

	async getConsumedNutrients(day?: string | null): Promise<{ macros: Json; nutrients: Json[] }> {
		const scores = await this.getNutritionScores(day);
		const allTargets = (scores.scores ?? []).find((c: Json) => c.title === "All Targets");
		const components: Json[] = allTargets?.components ?? [];
		const defs = await this.getNutrientDefinitions();
		const nutrients: Json[] = [];
		const amounts = new Map<number, unknown>();
		for (const comp of components) {
			const nid = comp.nutrientId;
			if (nid == null) continue;
			const amount = comp.amount ?? null;
			amounts.set(nid, amount);
			const meta = defs.get(nid) ?? {};
			nutrients.push({
				id: nid,
				name: meta.name ?? null,
				amount,
				unit: meta.unit ?? null,
				category: meta.category ?? null,
				confidence: comp.confidence ?? null,
			});
		}
		const macros: Json = {};
		for (const [key, nid] of Object.entries(SUMMARY_MACRO_IDS)) macros[key] = amounts.get(nid) ?? null;
		return { macros, nutrients };
	}

	/** Add each diary entry's group (meal slot) name, best-effort. */
	async labelDiaryGroups(diary: Json): Promise<Json> {
		if (!diary || typeof diary !== "object") return diary;
		const entries = diary.diary;
		if (!Array.isArray(entries)) return diary;
		const entryGroup = (e: unknown): number | null => {
			const order = e && typeof e === "object" ? (e as Json).order : null;
			return isInt(order) && order >= 0 ? orderGroup(order) : null;
		};
		if (entries.every((e) => entryGroup(e) == null)) return diary;
		let groups: DiaryGroup[];
		try {
			[groups] = await this.diaryGroupsForLookup();
		} catch (e) {
			console.warn("Diary group labels skipped (profile read failed):", e);
			return diary;
		}
		const names = new Map(groups.map((g) => [g.group, g.name]));
		for (const entry of entries) {
			const group = entryGroup(entry);
			if (group != null) entry.diary_group = { group, name: names.get(group) ?? null };
		}
		return diary;
	}

	/** Merge food names, serving sizes and scaled nutrients into diary servings, best-effort. */
	async enrichDiaryServings(diary: Json): Promise<Json> {
		if (!diary || typeof diary !== "object") return diary;
		const entries = diary.diary;
		if (!Array.isArray(entries)) return diary;
		const foodIds = [
			...new Set(
				entries
					.filter((e) => e && typeof e === "object" && e.type === "Serving" && isInt(e.foodId))
					.map((e) => e.foodId as number),
			),
		].sort((a, b) => a - b);
		if (!foodIds.length) return diary;

		let foods: Json[];
		try {
			foods = await this.getFoods(foodIds);
		} catch (e) {
			console.warn("Diary enrichment skipped (get_foods failed):", e);
			return diary;
		}
		const foodById = new Map<number, Json>();
		for (const f of foods) if (f && typeof f === "object") foodById.set(f.id, f);
		let defs: Map<number, Json>;
		try {
			defs = await this.getNutrientDefinitions();
		} catch {
			defs = new Map();
		}

		for (const entry of entries) {
			if (!entry || typeof entry !== "object" || entry.type !== "Serving") continue;
			const food = foodById.get(entry.foodId);
			if (!food) continue;
			entry.name = food.name ?? null;
			entry.source = food.source ?? null;
			if (food.category != null) entry.category = food.category;

			const measures = new Map<unknown, Json>();
			for (const m of food.measures ?? []) if (m && typeof m === "object") measures.set(m.id, m);
			const measure = measures.get(entry.measureId) || measures.get(food.defaultMeasureId);
			const grams = entry.grams;
			if (measure) {
				const portion = measure.value;
				let quantity = measure.amount ?? 1;
				if (!(isNum(quantity) && quantity > 0)) quantity = null;
				entry.serving_size = {
					measure_id: measure.id ?? null,
					quantity,
					unit: measure.name ?? null,
					grams: measure.type === "Recipe" ? null : (portion ?? null),
				};
				if (typeof grams === "number" && typeof portion === "number" && portion) {
					entry.servings = round(grams / portion, 4);
				}
			}
			if (typeof grams === "number") {
				const scale = measure && measure.type === "Recipe" ? grams : grams / 100;
				const scaled: Json[] = [];
				for (const n of food.nutrients ?? []) {
					if (!n || typeof n !== "object" || n.id == null || typeof n.amount !== "number") continue;
					const meta = defs.get(n.id) ?? {};
					scaled.push({
						id: n.id,
						name: meta.name ?? null,
						amount: round(n.amount * scale, 4),
						unit: meta.unit ?? null,
						category: meta.category ?? null,
					});
				}
				entry.nutrients = scaled;
			}
		}
		return diary;
	}

	// ------------------------------------------------------------------
	// Macro targets
	// ------------------------------------------------------------------

	async getMacroSchedules(): Promise<Json> {
		return this.request("/api/v2/get_macro_schedules", { config: { call_version: 1 } });
	}

	async getMacroTargetTemplates(): Promise<Json> {
		return this.request("/api/v2/get_macro_target_templates", { config: { call_version: 1 } });
	}

	async getTargetRows(): Promise<Map<number, Json>> {
		const data = await this.request("/api/v2/get_targets", { config: { call_version: 1 } });
		const rows = new Map<number, Json>();
		for (const row of data.targets ?? []) if ("id" in row) rows.set(row.id, row);
		return rows;
	}

	private async editTargetRow(current: Json, nutrientId: number, changes: Json): Promise<Json> {
		const body = {
			id: nutrientId,
			min: current.min ?? null,
			max: current.max ?? null,
			vis: current.vis ?? true,
			cus: current.custom ?? false,
			...changes,
		};
		const data = await this.request("/api/v2/edit_target", { ...body });
		if (data.result !== "SUCCESS") throw new CronometerError(`edit_target ${nutrientId} failed: ${JSON.stringify(data)}`);
		return body;
	}

	async getFixedMacroTargets(): Promise<Json> {
		const prefs = await this.getProfilePrefs();
		const num = (key: string): number | null => {
			const v = prefs[key];
			if (v == null || typeof v === "object" || typeof v === "boolean") return null;
			const n = Number(v);
			return Number.isNaN(n) || (typeof v === "string" && !v.trim()) ? null : n;
		};
		const out: Json = {};
		for (const [name, key] of Object.entries(FIXED_TARGET_PREFS)) out[name] = num(key);
		out.weight_goal_per_week = num("weightGoal");
		out.weight_unit = prefs.weightUnit ?? null;
		const rows = await this.getTargetRows();
		const sodium = rows.get(SODIUM_ID) ?? {};
		out.sodium_mg_min = sodium.min ?? null;
		out.sodium_mg_max = sodium.max ?? null;
		out.rows = {};
		for (const [name, nid] of Object.entries(TARGET_ROW_IDS)) {
			out.rows[name] = { min: rows.get(nid)?.min ?? null, max: rows.get(nid)?.max ?? null };
		}
		return out;
	}

	async setMacroTargets(o: {
		protein_g?: number | null;
		fat_g?: number | null;
		net_carbs_g?: number | null;
		weight_goal_per_week?: number | null;
		sodium_mg_min?: number | null;
		sodium_mg_max?: number | null;
	}): Promise<Json> {
		const grams: Record<string, number | null | undefined> = {
			protein_g: o.protein_g,
			fat_g: o.fat_g,
			net_carbs_g: o.net_carbs_g,
		};
		for (const [name, val] of Object.entries(grams)) {
			if (val != null && !(val >= 0 && val <= 1000)) throw new CronometerError(`${name} must be between 0 and 1000, got ${val}`);
		}
		const wg = o.weight_goal_per_week;
		if (wg != null && !(wg >= -2 && wg <= 2)) throw new CronometerError(`weight_goal_per_week must be between -2 and 2, got ${wg}`);
		for (const [name, val] of [
			["sodium_mg_min", o.sodium_mg_min],
			["sodium_mg_max", o.sodium_mg_max],
		] as const) {
			if (val != null && !(val >= 0 && val <= 20000)) throw new CronometerError(`${name} must be between 0 and 20000, got ${val}`);
		}
		if (o.sodium_mg_min != null && o.sodium_mg_max != null && o.sodium_mg_min > o.sodium_mg_max) {
			throw new CronometerError("sodium_mg_min must not be above sodium_mg_max");
		}

		const writes = new Map<string, string>();
		for (const [name, val] of Object.entries(grams)) {
			if (val != null) {
				const key = FIXED_TARGET_PREFS[name];
				writes.set(key, val.toFixed(1));
				writes.set(`${key}.max`, val.toFixed(1));
			}
		}
		if (wg != null) writes.set("weightGoal", wg.toFixed(1));
		const rowChanges = new Map<number, Json>();
		for (const [name, v] of Object.entries(grams)) {
			if (v != null) rowChanges.set(TARGET_ROW_IDS[name], { min: v, max: v, cus: true });
		}
		const touchSodium = o.sodium_mg_min != null || o.sodium_mg_max != null;
		if (!writes.size && !touchSodium) throw new CronometerError("Pass at least one target to change");

		return this.macroTargetsLock.run(async () => {
			if (rowChanges.size) {
				const mi = (await this.getProfilePrefs()).macroIndex;
				if (mi !== 0 && mi !== "0") {
					throw new CronometerError(
						"Gram targets require Fixed Targets mode. Select Fixed Targets in Cronometer's Macro & Energy Targets before retrying; no targets were changed.",
					);
				}
			}
			const rows = rowChanges.size || touchSodium ? await this.getTargetRows() : new Map<number, Json>();
			if (touchSodium) {
				const cur = rows.get(SODIUM_ID) ?? {};
				const lo = o.sodium_mg_min ?? cur.min ?? null;
				const hi = o.sodium_mg_max ?? cur.max ?? null;
				if (lo != null && hi != null && lo > hi) {
					throw new CronometerError(`sodium min ${lo} would be above max ${hi}; pass both bounds`);
				}
				rowChanges.set(SODIUM_ID, { min: lo, max: hi, cus: true });
			}
			// 1) profile prefs
			for (const [key, val] of writes) {
				const data = await this.request("/api/v2/set_pref", { key, val, config: { call_version: 1 } });
				if (data.result !== "SUCCESS") throw new CronometerError(`set_pref ${key} failed: ${JSON.stringify(data)}`);
			}
			if (writes.size) {
				const prefs = await this.getProfilePrefs();
				const wrong: Json = {};
				for (const [k, v] of writes) if (!sameNumberish(prefs[k], v)) wrong[k] = prefs[k] ?? null;
				if (Object.keys(wrong).length) {
					throw new CronometerError(`Targets did not read back as written: ${JSON.stringify(wrong)}`);
				}
			}
			// 2) per-nutrient target rows
			if (rowChanges.size) {
				for (const [nid, changes] of rowChanges) await this.editTargetRow(rows.get(nid) ?? {}, nid, changes);
				const after = await this.getTargetRows();
				const wrongRows: Json = {};
				for (const [nid, ch] of rowChanges) {
					const a = after.get(nid) ?? {};
					if (a.min !== ch.min || a.max !== ch.max) wrongRows[nid] = after.get(nid) ?? null;
				}
				if (Object.keys(wrongRows).length) {
					throw new CronometerError(`Target rows did not read back as written: ${JSON.stringify(wrongRows)}`);
				}
			}
			return this.getFixedMacroTargets();
		});
	}

	private async getProfilePrefs(): Promise<Json> {
		const profile = await this.request("/api/v2/get_profile", { config: { call_version: 1 } });
		const prefs: Json = {};
		for (const p of profile.prefs ?? []) if (p && typeof p === "object" && !Array.isArray(p)) Object.assign(prefs, p);
		return prefs;
	}

	async getDiaryGroups(): Promise<DiaryGroup[]> {
		const prefs = await this.getProfilePrefs();
		const groups = DIARY_GROUP_DEFAULTS.map(([defName, defEnabled], group) => {
			const key = `DG${String(group + 1).padStart(2, "0")}`;
			const value = key in prefs ? prefs[key] : defName;
			const on = `${key}ON` in prefs ? prefs[`${key}ON`] : defEnabled;
			return {
				group,
				pref: key,
				name: value ? String(value) : `Group ${group + 1}`,
				enabled: String(on).toLowerCase() === "true",
			};
		});
		this.diaryGroups = groups;
		this.diaryGroupsAt = Date.now();
		return groups;
	}

	private async diaryGroupsForLookup(): Promise<[DiaryGroup[], boolean]> {
		if (this.diaryGroups && Date.now() - this.diaryGroupsAt < DIARY_GROUPS_TTL_MS) return [this.diaryGroups, false];
		return [await this.getDiaryGroups(), true];
	}

	/** Diary group name -> group number. "auto" gives group null. */
	async resolveDiaryGroup(diaryGroup: string): Promise<{ group: number | null; name: string }> {
		const key = diaryGroupKey(diaryGroup);
		if (key === "auto") return { group: null, name: "auto" };
		const find = (gs: DiaryGroup[]) => gs.filter((g) => diaryGroupKey(g.name) === key);
		let [groups, fetched] = await this.diaryGroupsForLookup();
		let matches = find(groups);
		if (!matches.length && !fetched) {
			groups = await this.getDiaryGroups();
			matches = find(groups);
		}
		const writable = matches.filter((g) => g.enabled);
		if (writable.length > 1) {
			throw new ValueError(
				`Ambiguous diary_group '${diaryGroup}': matches groups ${writable.map((g) => g.group).join(", ")}. Give these groups distinct names in Cronometer before retrying.`,
			);
		}
		if (writable.length) return { group: writable[0].group, name: writable[0].name };
		if (!matches.length) {
			const names = ["auto", ...groups.filter((g) => g.enabled).map((g) => g.name)];
			throw new ValueError(`Invalid diary_group '${diaryGroup}'. Must be one of: ${names.join(", ")}.`);
		}
		throw new ValueError(`Diary group '${matches[0].name}' is disabled in the account.`);
	}

	private async autoDiaryGroupForHour(hour: number): Promise<number> {
		const find = (gs: DiaryGroup[]) => {
			const meals: Record<string, number[]> = { breakfast: [], lunch: [], dinner: [], snacks: [] };
			for (const g of gs) {
				const k = diaryGroupKey(g.name);
				if (g.enabled && k in meals) meals[k].push(g.group);
			}
			return meals;
		};
		let [groups, fetched] = await this.diaryGroupsForLookup();
		let meals = find(groups);
		const bad = () => Object.values(meals).some((m) => m.length !== 1);
		if (bad() && !fetched) {
			groups = await this.getDiaryGroups();
			meals = find(groups);
		}
		if (bad()) {
			const names =
				groups
					.filter((g) => g.enabled)
					.map((g) => g.name)
					.join(", ") || "(none)";
			throw new ValueError(
				`Cannot resolve diary_group 'auto': requires unique enabled Breakfast, Lunch, Dinner and Snacks groups. Available groups: ${names}. Choose an explicit diary_group from get_diary_groups.`,
			);
		}
		return meals[mealNameForHour(hour)][0];
	}

	async getMacroSplit(): Promise<Json> {
		return this.macroSplitLock.run(async () => macroPercentages(macroRatios(await this.getProfilePrefs())));
	}

	private async setMacroPref(key: string, value: string | number): Promise<void> {
		const data = await this.request("/api/v2/set_pref", { key, val: pyStr(value), config: { call_version: 1 } });
		if (data.result !== "SUCCESS") throw new CronometerError(`Failed to set ${key}: ${JSON.stringify(data)}`);
	}

	private async restoreMacroSplit(original: Json, attempted: string[]): Promise<string> {
		const issues: string[] = [];
		for (const key of attempted) {
			if (original[key] == null) {
				issues.push(`cannot restore unset ${key}`);
				continue;
			}
			try {
				await this.setMacroPref(key, original[key]);
			} catch (e) {
				issues.push(`restoring ${key} failed: ${(e as Error).message}`);
			}
		}
		const details = issues.length ? ` Recovery issues: ${issues.join("; ")}.` : "";
		let current: Json;
		let restored: boolean;
		let pct: Json;
		try {
			const c = macroRatios(await this.getProfilePrefs());
			current = c;
			restored = JSON.stringify(c) === JSON.stringify(macroRatios(original));
			pct = macroPercentages(c);
		} catch (e) {
			return `Current macro split is unknown; changes may remain (readback failed: ${(e as Error).message}).${details}`;
		}
		const outcome = restored ? "Previous macro split restored." : "Partial macro update remains.";
		return `${outcome} Current raw ratios: ${JSON.stringify(current)}; current split (%): ${JSON.stringify(pct)}.${details}`;
	}

	async setMacroSplit(protein: number, carbs: number, fat: number): Promise<Json> {
		const split = { protein, carbs, fat };
		validateMacroSplit(split);
		return this.macroSplitLock.run(async () => {
			const original = await this.getProfilePrefs();
			if (original.macroIndex !== 6 && original.macroIndex !== "6") {
				throw new CronometerError(
					"Macro split requires Macro Ratios mode. Select Ratios in Cronometer's Macro & Energy Targets before retrying; no preferences were changed.",
				);
			}
			const attempted: string[] = [];
			for (const [name, key] of Object.entries(MACRO_SPLIT_PREFS) as [MacroName, string][]) {
				attempted.push(key);
				try {
					await this.setMacroPref(key, pyFloatStr(split[name]));
				} catch (e) {
					const outcome = await this.restoreMacroSplit(original, attempted);
					throw new CronometerError(`Failed to set ${key} (${(e as Error).name}: ${(e as Error).message}). ${outcome}`);
				}
			}
			return split;
		});
	}

	// ------------------------------------------------------------------
	// Fasting
	// ------------------------------------------------------------------

	async getFastingWithDateRange(start?: string | null, end?: string | null): Promise<Json> {
		const e = end ?? (await this.today());
		const s = start ?? addDays(e, -30);
		return this.request("/api/v2/get_fasting_with_date_range", {
			start: cronoDay(s),
			end: cronoDay(e),
			config: { call_version: 1 },
		});
	}

	async getFastingStats(): Promise<Json> {
		return this.request("/api/v2/get_fasting_stats", { config: { call_version: 1 } });
	}

	// ------------------------------------------------------------------
	// Biometrics
	// ------------------------------------------------------------------

	async getMetrics(): Promise<Json[]> {
		const data = await this.request("/api/v2/get_metrics", { config: { call_version: 1 } });
		return data.metrics ?? [];
	}

	async getBiometrics(metricId: number, unitId: number, start?: string | null, end?: string | null): Promise<Json> {
		const e = end ?? (await this.today());
		const s = start ?? addDays(e, -30);
		return this.request("/api/v2/get_biometrics", {
			metricId,
			unitId,
			start: cronoDay(s),
			end: cronoDay(e),
			config: { call_version: 1 },
		});
	}

	async addBiometric(metricId: number, unitId: number, amount: number, day?: string | null): Promise<Json> {
		if (!Number.isFinite(amount) || amount < 0) throw new ValueError(`amount must be a non-negative number, got ${amount}`);
		const iso = day ?? (await this.today());
		const biometric = {
			biometricId: 0,
			type: "Biometric",
			metricId,
			unitId,
			amount,
			day: cronoDay(iso),
			order: 1,
			meta: null,
			externalId: null,
			source: null,
			userId: await this.getUserId(),
		};
		const data = await this.request("/api/v2/add_biometric", { biometric, config: { call_version: 1 } });
		if (!data.id) throw new CronometerError(`Failed to add biometric: ${JSON.stringify(data)}`);
		return { biometricId: data.id, metricId, unitId, amount, day: iso };
	}

	// ------------------------------------------------------------------
	// Exercise
	// ------------------------------------------------------------------

	async getActivities(): Promise<{ id: number; name: string; legacy: boolean }[]> {
		const forest = await this.request("/api/v2/get_activity_forest", { config: { call_version: 1 } });
		const legacy = await this.request("/api/v2/all_legacy_activities", { config: { call_version: 1 } });
		return [
			...Object.values((forest.activitiesMap ?? {}) as Record<string, Json>).map((a) => ({
				id: a.id,
				name: a.name,
				legacy: false,
			})),
			...((legacy.activities ?? []) as Json[]).map((a) => ({ id: a.id, name: a.name, legacy: true })),
		];
	}

	async addExercise(
		activityId: number,
		minutes: number,
		calories: number,
		day?: string | null,
		diaryGroup?: number | null,
	): Promise<Json> {
		if (!Number.isFinite(minutes) || minutes <= 0) throw new ValueError(`minutes must be positive, got ${minutes}`);
		if (!Number.isFinite(calories) || calories < 0) throw new ValueError(`calories must be zero or positive, got ${calories}`);
		const group = diaryGroup ?? (await this.autoDiaryGroupForHour((await this.now()).hour));
		const iso = day ?? (await this.today());
		const exercise = {
			exerciseId: null,
			type: "Exercise",
			activityId,
			activitySpecId: null,
			minutes,
			calories: -calories,
			calorieOverride: true,
			weight: round((await this.profileWeightKg()) / KG_PER_LB, 1),
			day: cronoDay(iso),
			order: makeOrder(group, 1),
			name: null,
			meta: null,
			externalId: null,
			source: null,
			userId: await this.getUserId(),
		};
		const data = await this.request("/api/v2/add_exercise", { exercise, config: { call_version: 1 } });
		if (!data.id) throw new CronometerError(`Failed to add exercise: ${JSON.stringify(data)}`);
		return { exerciseId: data.id, activityId, minutes, calories, day: iso };
	}

	private async profileWeightKg(): Promise<number> {
		const profile = await this.request("/api/v2/get_profile", { config: { call_version: 1 } });
		for (const pref of profile.prefs ?? []) {
			if (pref && typeof pref === "object" && "weightInKG" in pref) return Number(pref.weightInKG);
		}
		throw new CronometerError("The profile has no weight; set one in Cronometer before logging exercise");
	}
}

// ======================================================================
// Helpers
// ======================================================================

/** Python str() of a float pref value: always has a decimal point. */
function pyFloatStr(v: number): string {
	return Number.isInteger(v) ? v.toFixed(1) : String(v);
}

function pyStr(v: unknown): string {
	return typeof v === "string" ? v : String(v);
}

/** Readback check: same string, or both parse to the same number. */
function sameNumberish(actual: unknown, written: string): boolean {
	if (actual == null) return false;
	if (String(actual) === written) return true;
	const a = Number(actual);
	return Number.isFinite(a) && a === Number(written);
}

function raiseIfJobFailed(data: Json, action: string): void {
	if (data.isError) {
		const message = data.message || data.messages || data;
		throw new CronometerError(`Failed to ${action}: ${typeof message === "string" ? message : JSON.stringify(message)}`);
	}
}

function splitImportEntries(entries: unknown[]): [Json[], Json[]] {
	const matched: Json[] = [];
	const unmatched: Json[] = [];
	for (const entry of entries) {
		if (!entry || typeof entry !== "object") continue;
		const e = entry as Json;
		const ing = e.ingredient || {};
		const row = {
			raw_text: e.rawIngredientImport ?? null,
			description: e.description ?? null,
			food_id: ing.foodId ?? null,
			measure_id: ing.measureId ?? null,
			grams: ing.grams ?? null,
			serving_size_match: e.servingSizeMatchFound ?? null,
			alternate_food_ids: e.topKFoodIds || [],
		};
		if (row.food_id && typeof row.grams === "number" && row.grams > 0) matched.push(row);
		else unmatched.push(row);
	}
	return [matched, unmatched];
}

function gramMeasureId(food: Json): number {
	for (const m of food.measures ?? []) {
		if (m && typeof m === "object" && m.name === "g" && m.value === 1) return m.id;
	}
	return food.defaultMeasureId || 0;
}

function translationId(food: Json): number {
	const t = food.translations;
	if (Array.isArray(t) && t.length && t[0] && typeof t[0] === "object") return t[0].translationId || 0;
	return 0;
}

function diaryEntryId(entry: Json): unknown {
	const key = DIARY_ENTRY_ID_KEYS[entry.type ?? "Serving"] ?? "servingId";
	return entry[key];
}

/** Reshape a get_diary entry into what the v3 delete accepts. */
export function v3DiaryEntry(entry: Json): Json {
	const out: Json = { ...entry };
	if (out.type === "Note" || out.type === "Biometric") {
		const key = DIARY_ENTRY_ID_KEYS[out.type];
		out.id = out[key];
		delete out[key];
	}
	if (out.meta && typeof out.meta === "object" && !Array.isArray(out.meta)) out.meta = JSON.stringify(out.meta);
	return out;
}

export function diaryGroupKey(name: string): string {
	return name.normalize("NFC").toLowerCase().replace(/\s+/gu, "");
}

export function mealNameForHour(hour: number): string {
	if (hour >= 4 && hour < 10) return "breakfast";
	if (hour >= 10 && hour < 14) return "lunch";
	if (hour >= 14 && hour < 21) return "dinner";
	return "snacks";
}
