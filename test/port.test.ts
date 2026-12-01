import { describe, expect, it } from "vitest";
import { type CachedSession, CronometerClient, type Json, v3DiaryEntry } from "../src/client";
import { parseTime, resolveReadDays } from "../src/tools";
import { addDays, cronoDay, normalizeBarcodes, parseIsoDate, totpCode, utcOffsetMinutes } from "../src/util";

// ---------------------------------------------------------------------------
// A fake mobile.cronometer.com that records every request.
// ---------------------------------------------------------------------------

type Handler = (body: Json, req: { method: string; path: string; headers: Headers; form?: FormData }) => unknown;

function fakeCronometer(routes: Record<string, Handler>, opts: { tz?: string } = {}) {
	const calls: { path: string; method: string; body: Json | null; headers: Headers; form?: FormData }[] = [];
	let logins = 0;
	const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = new URL(String(input));
		const method = init?.method ?? "GET";
		const headers = new Headers(init?.headers);
		let body: Json | null = null;
		let form: FormData | undefined;
		if (init?.body instanceof FormData) form = init.body;
		else if (typeof init?.body === "string") body = JSON.parse(init.body);
		calls.push({ path: url.pathname, method, body, headers, form });
		if (url.pathname === "/api/v2/login" && !routes[url.pathname]) {
			logins++;
			return Response.json({ result: "SUCCESS", id: 42, sessionKey: `TOKEN${logins}`, timezone: opts.tz ?? "America/Denver" });
		}
		const key = `${method} ${url.pathname}` in routes ? `${method} ${url.pathname}` : url.pathname;
		const h = routes[key];
		if (!h) return new Response("no route " + url.pathname, { status: 404 });
		const out = h(body ?? {}, { method, path: url.pathname, headers, form });
		return out instanceof Response ? out : Response.json(out);
	}) as typeof fetch;
	return { fetchImpl, calls, logins: () => logins };
}

function memoryStore(initial: CachedSession | null = null) {
	let v = initial;
	return { get: async () => v, put: async (s: CachedSession) => void (v = s), delete: async () => void (v = null), peek: () => v };
}

const PROFILE = {
	prefs: [
		{ DG01: "Uncategorized" },
		{ DG02: "Breakfast" },
		{ DG03: "Lunch" },
		{ DG04: "Dinner" },
		{ DG05: "Snacks" },
		{ weightInKG: "80" },
		{ macroIndex: "0" },
	],
};

function makeClient(routes: Record<string, Handler>, store = memoryStore(), opts: { tz?: string; accountTz?: string; totp?: string } = {}) {
	const fake = fakeCronometer({ "/api/v2/get_profile": () => PROFILE, ...routes }, opts);
	const client = new CronometerClient({
		username: "me@example.com",
		password: "pw",
		totpSecret: opts.totp,
		accountTz: opts.accountTz,
		sessionStore: store,
		fetch: fake.fetchImpl,
	});
	return { client, ...fake, store };
}

// ---------------------------------------------------------------------------
// util
// ---------------------------------------------------------------------------

describe("util", () => {
	it("TOTP matches RFC 6238 vectors", async () => {
		const secret = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
		for (const [t, code] of [
			[59, "287082"],
			[1111111109, "081804"],
			[1234567890, "005924"],
			[2000000000, "279037"],
		] as const) {
			expect(await totpCode(secret, t)).toBe(code);
		}
		expect(await totpCode("gezd gnbv gy3t qojq gezd gnbv gy3t qojq", 59)).toBe("287082");
	});

	it("validates barcodes like upstream", () => {
		expect(normalizeBarcodes(["4006381333931", "602652270284", "0 49000 05010 3", "9638-5074"])).toEqual([
			"4006381333931",
			"602652270284",
			"049000050103",
			"96385074",
		]);
		expect(normalizeBarcodes(["04252614", "01234531", "01234543", "01234565", "10012345678902"])).toHaveLength(5);
		for (const bad of ["4006381333932", "602652270285", "04252615", "24252618", "01234566", "", "12345"]) {
			expect(() => normalizeBarcodes([bad])).toThrow();
		}
		expect(normalizeBarcodes(["4006381333931", "4006 3813 3393 1"])).toEqual(["4006381333931"]);
	});

	it("handles dates", () => {
		expect(cronoDay("2026-03-05")).toBe("2026-3-5");
		expect(addDays("2026-03-01", -1)).toBe("2026-02-28");
		expect(addDays("2024-03-01", -1)).toBe("2024-02-29");
		expect(addDays("2026-12-31", 1)).toBe("2027-01-01");
		expect(() => parseIsoDate("2026-02-30")).toThrow();
		expect(() => addDays("0001-01-01", -1)).toThrow(RangeError);
	});

	it("computes UTC offsets across DST", () => {
		expect(utcOffsetMinutes("America/Denver", "2026-01-15", 12, 0, 0)).toBe(-420);
		expect(utcOffsetMinutes("America/Denver", "2026-07-15", 12, 0, 0)).toBe(-360);
		expect(utcOffsetMinutes("Asia/Kolkata", "2026-07-15", 0, 0, 0)).toBe(330);
		// Fall back 2026-11-01 01:30 is ambiguous: fold=0 picks MDT.
		expect(utcOffsetMinutes("America/Denver", "2026-11-01", 1, 30, 0)).toBe(-360);
	});

	it("parses times", () => {
		expect(parseTime("08:30")).toEqual({ hour: 8, minute: 30, second: 0 });
		expect(parseTime(" 23:59:59 ")).toEqual({ hour: 23, minute: 59, second: 59 });
		for (const bad of ["8:30", "24:00", "12:60", "noon"]) expect(() => parseTime(bad)).toThrow(/Invalid time/);
	});
});

// ---------------------------------------------------------------------------
// client
// ---------------------------------------------------------------------------

describe("auth", () => {
	it("logs in once, sends null timezone, caches the session", async () => {
		const { client, calls, store, logins } = makeClient({ "/api/v2/find_food": () => ({ foods: [{ id: 1 }] }) });
		await client.searchFood("egg");
		await client.searchFood("egg");
		expect(logins()).toBe(1);
		const login = calls.find((c) => c.path === "/api/v2/login")!;
		expect(login.body!.timezone).toBeNull();
		expect(login.body!.userCode).toBeNull();
		expect(login.headers.get("content-type")).toBe("text/plain; charset=utf-8");
		const search = calls.filter((c) => c.path === "/api/v2/find_food")[1];
		expect(search.body!.auth).toEqual({ userId: 42, token: "TOKEN1", api: 3, os: "Android", build: "2807", flavour: "free" });
		expect(store.peek()).toEqual({ username: "me@example.com", user_id: 42, token: "TOKEN1", timezone: "America/Denver" });
	});

	it("reuses a stored session without logging in", async () => {
		const store = memoryStore({ username: "me@example.com", user_id: 7, token: "CACHED", timezone: "Europe/Paris" });
		const { client, logins, calls } = makeClient({ "/api/v2/find_food": () => ({ foods: [] }) }, store);
		await client.searchFood("x");
		expect(logins()).toBe(0);
		expect(calls[0].body!.auth.token).toBe("CACHED");
		expect(await client.tz()).toBe("Europe/Paris");
	});

	it("ignores a session stored for another account", async () => {
		const store = memoryStore({ username: "other@example.com", user_id: 7, token: "X", timezone: null });
		const { client, logins } = makeClient({ "/api/v2/find_food": () => ({ foods: [] }) }, store);
		await client.searchFood("x");
		expect(logins()).toBe(1);
	});

	it("re-authenticates once on FAIL and on 401", async () => {
		let n = 0;
		const { client, logins } = makeClient({
			"/api/v2/find_food": () => (n++ === 0 ? { result: "FAIL", error: "expired" } : { foods: [{ id: 9 }] }),
			"/api/v2/get_food": (b) => (b.auth.token === "TOKEN1" ? new Response("", { status: 401 }) : { id: 5 }),
		});
		expect(await client.searchFood("x")).toEqual([{ id: 9 }]);
		expect(logins()).toBe(2);
		expect((await client.getFood(5)).id).toBe(5);
	});

	it("collapses concurrent 401s into one re-login", async () => {
		const { client, logins } = makeClient({
			"/api/v2/get_food": (b) => (b.auth.token === "TOKEN1" ? new Response("", { status: 401 }) : { id: b.id }),
		});
		await client.getFood(1);
		const results = await Promise.all([client.getFood(2), client.getFood(3), client.getFood(4)]);
		expect(results.map((r) => r.id)).toEqual([2, 3, 4]);
		expect(logins()).toBe(2);
	});

	it("sends a TOTP code when configured and explains 2FA failures", async () => {
		const { client, calls } = makeClient({}, memoryStore(), { totp: "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ" });
		await client.login();
		expect(calls[0].body!.userCode).toMatch(/^\d{6}$/);

		const f = fakeCronometer({ "/api/v2/login": () => ({ result: "FAIL", error: "TOTP_CODE_REQUIRED" }) });
		const c2 = new CronometerClient({ username: "a", password: "b", fetch: f.fetchImpl });
		await expect(c2.login()).rejects.toThrow(/CRONOMETER_TOTP_SECRET/);
	});

	it("honours CRONOMETER_ACCOUNT_TZ over the account zone", async () => {
		const { client } = makeClient({}, memoryStore(), { accountTz: "Asia/Tokyo" });
		expect(await client.tz()).toBe("Asia/Tokyo");
	});
});

describe("diary writes", () => {
	it("add_serving stamps day/time/order in the account zone", async () => {
		const { client, calls } = makeClient({ "/api/v2/add_serving": () => ({ id: "S1" }) }, memoryStore(), { tz: "UTC" });
		const group = await client.resolveDiaryGroup("Dinner");
		expect(group).toEqual({ group: 3, name: "Dinner" });
		await client.addServing({ food_id: 100, measure_id: 0, grams: 50, day: "2026-03-05", diary_group: group.group, at: { hour: 7, minute: 5, second: 9 } });
		const s = calls.find((c) => c.path === "/api/v2/add_serving")!.body!.serving;
		expect(s).toMatchObject({ order: 3 * 65536 + 1, day: "2026-3-5", time: "7:5:9", foodId: 100, measureId: 0, grams: 50, userId: 42, type: "Serving" });
	});

	it("auto diary group picks the meal by hour", async () => {
		const { client, calls } = makeClient({ "/api/v2/add_serving": () => ({ id: "S1" }) });
		for (const [hour, group] of [
			[8, 1],
			[12, 2],
			[18, 3],
			[23, 4],
		]) {
			await client.addServing({ food_id: 1, measure_id: 1, grams: 1, at: { hour, minute: 0, second: 0 } });
			expect(calls.at(-1)!.body!.serving.order).toBe(group * 65536 + 1);
		}
	});

	it("rejects unknown, ambiguous and disabled groups", async () => {
		const { client } = makeClient({
			"/api/v2/get_profile": () => ({ prefs: [{ DG02: "Meal" }, { DG03: "meal" }, { DG06: "Late" }] }),
		});
		await expect(client.resolveDiaryGroup("nope")).rejects.toThrow(/Invalid diary_group 'nope'/);
		await expect(client.resolveDiaryGroup("MEAL")).rejects.toThrow(/Ambiguous/);
		await expect(client.resolveDiaryGroup("late")).rejects.toThrow(/disabled/);
		expect(await client.resolveDiaryGroup(" Uncategorized ")).toEqual({ group: 0, name: "Uncategorized" });
	});

	it("update_serving moves an entry to the end of another group", async () => {
		const diary = {
			diary: [
				{ type: "Serving", servingId: "A", foodId: 1, order: 65536 + 1, grams: 10 },
				{ type: "Serving", servingId: "B", foodId: 2, order: 3 * 65536 + 4, grams: 10 },
			],
		};
		const { client, calls } = makeClient({
			"/api/v2/get_diary": () => structuredClone(diary),
			"/api/v2/get_food": () => ({ measures: [{ type: "Weight" }] }),
			"/api/v2/edit_serving": (b) => ({ id: b.serving.servingId }),
		});
		const out = await client.updateServing("A", "2026-01-01", { diary_group: 3, grams: 25 });
		expect(out.order).toBe(3 * 65536 + 5);
		expect(out.grams).toBe(25);
		expect(calls.find((c) => c.path === "/api/v2/edit_serving")!.body!.serving.servingId).toBe("A");
	});

	it("delete reshapes notes/biometrics and stringifies meta for v3", async () => {
		expect(v3DiaryEntry({ type: "Note", noteId: 5, meta: { a: 1 } })).toEqual({ type: "Note", id: 5, meta: '{"a":1}' });
		const { client, calls } = makeClient({
			"/api/v2/get_diary": () => ({
				diary: [
					{ type: "Serving", servingId: "S1" },
					{ type: "Biometric", biometricId: 77 },
					{ type: "Exercise", exerciseId: 3 },
				],
			}),
			"DELETE /api/v3/user/42/diary-entries": () => new Response(null, { status: 204 }),
		});
		expect(await client.deleteEntries(["S1", "77"], "2026-01-01")).toEqual({ removed: ["S1", "77"], count: 2 });
		const del = calls.find((c) => c.method === "DELETE")!;
		expect(del.headers.get("x-crono-session")).toBe("TOKEN1");
		expect(del.body!.diaryEntries).toEqual([{ type: "Serving", servingId: "S1" }, { type: "Biometric", id: 77 }]);
	});

	it("notes post a multipart form with the session key and offset", async () => {
		const { client, calls } = makeClient({ "/photoupload": () => ({ noteId: 9 }) }, memoryStore(), { tz: "America/Denver" });
		await client.addNote("hello", "2026-07-04", 2, { hour: 13, minute: 2, second: 3 });
		const form = calls.find((c) => c.path === "/photoupload")!.form!;
		expect(Object.fromEntries(form.entries())).toEqual({
			action: "diaryImage",
			sessionKey: "TOKEN1",
			noteId: "0",
			day: "2026-7-4",
			order: String(2 * 65536 + 1),
			deleteExistingPhoto: "true",
			noteText: "hello",
			time: "13:02:03",
			offset: "-360",
		});
	});

	it("exercise is stored negative with weight in lb", async () => {
		const { client, calls } = makeClient({ "/api/v2/add_exercise": () => ({ id: 11 }) });
		const r = await client.addExercise(1200, 30, 250, "2026-02-02", 1);
		const ex = calls.find((c) => c.path === "/api/v2/add_exercise")!.body!.exercise;
		expect(ex).toMatchObject({ calories: -250, calorieOverride: true, weight: 176.4, day: "2026-2-2", order: 65537 });
		expect(r).toEqual({ exerciseId: 11, activityId: 1200, minutes: 30, calories: 250, day: "2026-02-02" });
	});
});

describe("foods and recipes", () => {
	it("custom food nutrients are normalized to per-100g", async () => {
		const { client, calls } = makeClient({ "/api/v2/add_food": () => ({ id: 500 }) });
		await client.createCustomFood("Bar", { calories: 200, protein_g: 10, fat_g: 8, carbs_g: 25, fiber_g: 5, serving_grams: 50, extra_nutrients: { 301: 100 } });
		const n = Object.fromEntries(calls.at(-1)!.body!.data.nutrients.map((x: Json) => [x.id, x.amount]));
		expect(n).toMatchObject({ 208: 400, 203: 20, 204: 16, 205: 50, 291: 10, [-1205]: 40, [-203]: 20, 301: 200 });
		await expect(client.createCustomFood("X", { calories: 1, protein_g: 1, fat_g: 1, carbs_g: 1, extra_nutrients: { 208: 1 } })).rejects.toThrow(/overlaps/);
	});

	it("update_custom_food splits a leading quantity and mirrors macros", async () => {
		const food = {
			id: 500,
			source: "Custom",
			name: "Cookie",
			defaultMeasureId: 1,
			measures: [{ id: 1, name: "serving", value: 30, amount: 1, type: "Weight" }],
			nutrients: [{ id: 205, amount: 60 }, { id: 291, amount: 10 }],
			messages: ["FOOD_CHANGED"],
		};
		const { client, calls } = makeClient({
			"/api/v2/get_food": () => structuredClone(food),
			"/api/v2/add_food": (b) => ({ id: b.data.id }),
		});
		await client.updateCustomFood(500, { serving_name: "2 cookies", carbs_g: 15 });
		const sent = calls.at(-1)!.body!.data;
		expect(sent.messages).toBeUndefined();
		expect(sent.measures[0]).toEqual({ id: 1, name: "cookies", value: 30, amount: 2, type: "Atomic" });
		const n = Object.fromEntries(sent.nutrients.map((x: Json) => [x.id, x.amount]));
		expect(n).toMatchObject({ 205: 50, [-205]: 50, [-1205]: 40 });
	});

	it("recipe nutrients are batch-weighted per 100 g", async () => {
		const { client, calls } = makeClient({
			"/api/v2/get_foods": () => ({
				foods: [
					{ id: 1, measures: [{ id: 11, name: "g", value: 1 }], translations: [{ translationId: 3 }], nutrients: [{ id: 208, amount: 100 }] },
					{ id: 2, defaultMeasureId: 22, nutrients: [{ id: 208, amount: 400 }, { id: 203, amount: 10 }] },
				],
			}),
			"/api/v2/add_food": () => ({ id: 900 }),
		});
		const r = await client.createRecipe("Mix", { ingredients: [[1, 300], [2, 100, null]] });
		expect(r).toEqual({ food_id: 900, total_grams: 400, ingredient_count: 2 });
		const data = calls.at(-1)!.body!.data;
		expect(data.ingredients[0]).toMatchObject({ foodId: 1, measureId: 11, translationId: 3, grams: 300 });
		expect(data.ingredients[1]).toMatchObject({ foodId: 2, measureId: 22, translationId: 0 });
		expect(data.nutrients).toEqual([{ id: 203, amount: 2.5 }, { id: 208, amount: 175 }]);
		expect(data.measures[0].value).toBe(400);
	});

	it("import_recipe polls until a result arrives", async () => {
		let polls = 0;
		const { client } = makeClient({
			"/api/v2/import_recipe": () => ({ id: "F1", progress: 10 }),
			"/api/v2/poll_async_result": () =>
				++polls < 2
					? { progress: 50 }
					: { result: { recipe: { name: "Soup" }, entries: [{ ingredient: { foodId: 1, grams: 50 }, rawIngredientImport: "50g x" }, { rawIngredientImport: "??" }] } },
		});
		const r = await client.importRecipe("50g x\n??", { save: false, pollIntervalMs: 1 });
		expect(r.recipe_name).toBe("Soup");
		expect(r.ingredients).toHaveLength(1);
		expect(r.unmatched[0].raw_text).toBe("??");
	});

	it("enriches diary servings and labels groups", async () => {
		const { client } = makeClient({
			"/api/v2/get_foods": () => ({
				foods: [{ id: 1, name: "Egg", source: "NCCDB", measures: [{ id: 5, name: "large", value: 50, amount: 1, type: "Atomic" }], nutrients: [{ id: 208, amount: 140 }] }],
			}),
			"/api/v2/get_nutrients": () => ({ nutrients: [{ id: 208, name: "Energy", unit: "kcal", category: "General" }] }),
		});
		const d = await client.enrichDiaryServings({ diary: [{ type: "Serving", foodId: 1, measureId: 5, grams: 100, order: 65537 }] });
		await client.labelDiaryGroups(d);
		expect(d.diary[0]).toMatchObject({
			name: "Egg",
			serving_size: { measure_id: 5, quantity: 1, unit: "large", grams: 50 },
			servings: 2,
			nutrients: [{ id: 208, name: "Energy", amount: 140, unit: "kcal", category: "General" }],
			diary_group: { group: 1, name: "Breakfast" },
		});
	});
});

describe("targets", () => {
	it("set_macro_targets writes prefs and rows, then verifies", async () => {
		const prefs: Json = { macroIndex: "0" };
		const rows = new Map<number, Json>([[307, { id: 307, min: 1500, max: 2300, vis: true, custom: false }]]);
		const { client, calls } = makeClient({
			"/api/v2/get_profile": () => ({ prefs: Object.entries(prefs).map(([k, v]) => ({ [k]: v })) }),
			"/api/v2/set_pref": (b) => ((prefs[b.key] = b.val), { result: "SUCCESS" }),
			"/api/v2/get_targets": () => ({ targets: [...rows.values()] }),
			"/api/v2/edit_target": (b) => (rows.set(b.id, { id: b.id, min: b.min, max: b.max, vis: b.vis, custom: b.cus }), { result: "SUCCESS" }),
		});
		const out = await client.setMacroTargets({ protein_g: 150, sodium_mg_max: 2000 });
		expect(prefs["targets.fixed.protein"]).toBe("150.0");
		expect(prefs["targets.fixed.protein.max"]).toBe("150.0");
		expect(rows.get(203)).toMatchObject({ min: 150, max: 150, custom: true });
		expect(rows.get(307)).toMatchObject({ min: 1500, max: 2000 });
		expect(out.protein_g).toBe(150);
		const sodiumEdit = calls.find((c) => c.path === "/api/v2/edit_target" && c.body!.id === 307)!;
		expect(sodiumEdit.body).toMatchObject({ vis: true, cus: true });
	});

	it("refuses gram targets outside Fixed mode", async () => {
		const { client } = makeClient({ "/api/v2/get_profile": () => ({ prefs: [{ macroIndex: "6" }] }) });
		await expect(client.setMacroTargets({ fat_g: 50 })).rejects.toThrow(/Fixed Targets mode/);
	});

	it("macro split writes float strings in ratio mode", async () => {
		const sent: Json[] = [];
		const { client } = makeClient({
			"/api/v2/get_profile": () => ({ prefs: [{ macroIndex: 6 }, { macroProtein: "30" }, { macroCarbs: "40" }, { macroLipids: "30" }] }),
			"/api/v2/set_pref": (b) => (sent.push({ key: b.key, val: b.val }), { result: "SUCCESS" }),
		});
		await client.setMacroSplit(35, 35, 30);
		expect(sent).toEqual([
			{ key: "macroProtein", val: "35.0" },
			{ key: "macroCarbs", val: "35.0" },
			{ key: "macroLipids", val: "30.0" },
		]);
		await expect(client.setMacroSplit(50, 50, 10)).rejects.toThrow(/add up to 100/);
	});
});

describe("relative dates", () => {
	it("resolves today / N days ago in the account zone", async () => {
		const { client } = makeClient({});
		const today = await client.today();
		expect(await resolveReadDays(client, "yesterday", 1)).toEqual([addDays(today, -1)]);
		expect(await resolveReadDays(client, "3 days ago", 2)).toEqual([addDays(today, -4), addDays(today, -3)]);
		expect(await resolveReadDays(client, "2026-01-02", 3)).toEqual(["2025-12-31", "2026-01-01", "2026-01-02"]);
		await expect(resolveReadDays(client, "last week", 1)).rejects.toThrow(/valid YYYY-MM-DD/);
		await expect(resolveReadDays(client, "today", 32)).rejects.toThrow(/between 1 and 31/);
	});
});
