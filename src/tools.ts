// MCP tool definitions, ported from cronometer-api-mcp's server.py.

import type { McpServer, ToolAnnotations } from "@modelcontextprotocol/server";
import { z } from "zod";
import { type ClockTime, type CronometerClient, type IngredientTuple, type Json } from "./client";
import { addDays, HttpStatusError, isNum, parseIsoDate, round, ValueError } from "./util";

export const SERVER_INSTRUCTIONS =
	"Cronometer MCP server for nutrition tracking via the mobile REST API. " +
	"Provides access to food search, diary management, daily nutrition data, " +
	"macro targets, biometrics, and fasting history from Cronometer. " +
	"Use get_recent_foods or get_frequent_foods to find remembered foods for " +
	"'my usual' requests; fall back to search_foods when none fits. " +
	"Use get_food_details for nutrition info " +
	"and serving sizes, add_food_entry to log meals, and get_food_log to " +
	"review what was eaten. For relative-date questions, prefer relative inputs " +
	"(today, yesterday, N days ago) in get_food_log, get_daily_nutrition, and " +
	"get_nutrition_scores instead of calculating dates from conversation history. " +
	"Use get_daily_nutrition(days=N) for calories or nutrients over the " +
	"last N calendar days, including today; set date='yesterday' for complete " +
	"days only. Relative dates are resolved at call time in the account timezone.";

const READ_ONLY: ToolAnnotations = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true };
const WRITE: ToolAnnotations = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true };
const WRITE_IDEMPOTENT: ToolAnnotations = {
	readOnlyHint: false,
	destructiveHint: false,
	idempotentHint: true,
	openWorldHint: true,
};
const DESTRUCTIVE: ToolAnnotations = { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true };

// ------------------------------------------------------------------
// Response helpers
// ------------------------------------------------------------------

type ToolResult = { content: { type: "text"; text: string }[]; isError?: boolean };

function ok(data: Json): ToolResult {
	return { content: [{ type: "text", text: JSON.stringify({ status: "success", ...data }, null, 2) }] };
}

function err(e: unknown): ToolResult {
	let msg: string;
	if (e instanceof HttpStatusError) {
		const s = e.status;
		if (s === 401 || s === 403) msg = "Authentication failed. Cronometer session may have expired -- try again.";
		else if (s === 429) msg = "Rate limit exceeded. Wait a few minutes before retrying.";
		else if (s === 404) msg = `Resource not found (HTTP ${s}).`;
		else msg = `Cronometer API error (HTTP ${s}).`;
	} else if (e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError")) {
		msg = "Request timed out. Cronometer may be slow -- try again.";
	} else if (e instanceof TypeError || (e instanceof Error && /network connection|fetch failed|connect/i.test(e.message) && e.name === "Error")) {
		msg = "Could not connect to Cronometer. Check network connectivity.";
	} else if (e instanceof Error) {
		msg = `${e.name}: ${e.message}`;
	} else {
		msg = String(e);
	}
	return { content: [{ type: "text", text: JSON.stringify({ status: "error", message: msg }) }], isError: true };
}

function groupEcho(group: { group: number | null; name: string } | null): Json {
	return group && group.group != null ? { diary_group: group } : {};
}

// ------------------------------------------------------------------
// Input parsing
// ------------------------------------------------------------------

const parseDate = (d?: string | null): string | null => (d == null ? null : parseIsoDate(d));

export function parseTime(t?: string | null): ClockTime | null {
	if (t == null) return null;
	const v = t.trim();
	const m = /^([0-9]{2}):([0-9]{2})(?::([0-9]{2}))?$/.exec(v);
	const bad = () => new ValueError(`Invalid time '${t}'. Use 24-hour HH:MM or HH:MM:SS, e.g. '08:30'.`);
	if (!m) throw bad();
	const [hour, minute, second] = [Number(m[1]), Number(m[2]), Number(m[3] ?? 0)];
	if (hour > 23 || minute > 59 || second > 59) throw bad();
	return { hour, minute, second };
}

export async function resolveReadDays(client: CronometerClient, d: string | null | undefined, days = 1): Promise<string[]> {
	if (!Number.isInteger(days) || days < 1 || days > 31) throw new ValueError("days must be an integer between 1 and 31.");
	const value = d != null ? d.trim().toLowerCase() : "today";
	const relative = /^([0-9]+) days? ago$/.exec(value);
	try {
		let end: string;
		if (value === "today" || value === "yesterday" || relative) {
			const offset = relative ? Number(relative[1]) : Number(value === "yesterday");
			end = addDays(await client.today(), -offset);
		} else {
			end = parseIsoDate(value);
		}
		const out: string[] = [];
		for (let i = days - 1; i >= 0; i--) out.push(addDays(end, -i));
		return out;
	} catch (e) {
		if (e instanceof ValueError || e instanceof RangeError) {
			throw new ValueError(
				"Use a valid YYYY-MM-DD date, 'today', 'yesterday', or 'N days ago'; the entire range must fit within years 1–9999.",
			);
		}
		throw e;
	}
}

function readDaysResponse(results: Json[]): ToolResult {
	if (results.length === 1) return ok(results[0]);
	return ok({ start_date: results[0].date, end_date: results[results.length - 1].date, days: results });
}

function parseExtraNutrients(x?: Record<string, number> | null): Record<number, number> | null {
	if (x == null) return null;
	const out: Record<number, number> = {};
	for (const [k, v] of Object.entries(x)) {
		const id = Number(k);
		if (!Number.isInteger(id)) throw new ValueError(`extra_nutrients keys must be integer nutrient IDs, got '${k}'`);
		out[id] = v;
	}
	return out;
}

const ingredientSchema = z.object({
	food_id: z.number().int(),
	grams: z.number(),
	measure_id: z.number().int().nullish(),
});

function parseIngredients(items: z.infer<typeof ingredientSchema>[]): IngredientTuple[] {
	return items.map((i) => (i.measure_id != null ? [i.food_id, i.grams, i.measure_id] : [i.food_id, i.grams]));
}

// ------------------------------------------------------------------
// Shared schemas
// ------------------------------------------------------------------

const readDateArg = z
	.string()
	.nullish()
	.describe(
		"Inclusive end date: YYYY-MM-DD, today, yesterday, or N days ago. Defaults to today in the account timezone, resolved at call time.",
	);
const daysArg = z
	.number()
	.int()
	.min(1)
	.max(31)
	.default(1)
	.describe("Number of calendar days, 1–31 (default 1). Includes the end date; days=3 includes today, date='yesterday', days=3 excludes today.");
const isoDateArg = (what: string) => z.string().nullish().describe(`${what} as YYYY-MM-DD (defaults to today).`);
const diaryGroupArg = z
	.string()
	.default("auto")
	.describe(
		'Meal slot: "auto" (default, picks by time of day) or the name of one of the account\'s diary groups, matched ignoring case and whitespace. "auto" requires unique enabled Breakfast, Lunch, Dinner and Snacks groups; otherwise choose an explicit name from get_diary_groups.',
	);
const limitArg = z.number().int().min(1).max(50).default(50).describe("Maximum results, 1–50 (default 50). Applies to the native list only.");
const queryFilterArg = z.string().nullish().describe("Optional case-insensitive name substring, filtered before limit.");

// ------------------------------------------------------------------
// Food log helpers
// ------------------------------------------------------------------

const COMPACT_NUTRIENTS: Record<string, number> = { kcal: 208, protein_g: 203, carbs_g: 205, fat_g: 204, sodium_mg: 307 };

function entryId(entry: Json): unknown {
	for (const key of ["servingId", "noteId", "exerciseId", "biometricId"]) if (entry[key] != null) return entry[key];
	return null;
}

function compactEntry(entry: Json): Json {
	const amounts = new Map<unknown, unknown>();
	for (const n of entry.nutrients ?? []) if (n && typeof n === "object") amounts.set(n.id, n.amount);
	const out: Json = {
		entry_id: entryId(entry),
		type: entry.type ?? null,
		name: entry.name ?? null,
		food_id: entry.foodId ?? null,
		measure_id: entry.measureId ?? null,
		grams: entry.grams ?? null,
		servings: entry.servings ?? null,
		time: entry.time ?? null,
		order: entry.order ?? null,
		diary_group: entry.diary_group ?? null,
	};
	for (const [key, nid] of Object.entries(COMPACT_NUTRIENTS)) {
		const a = amounts.get(nid);
		out[key] = typeof a === "number" ? round(a, 1) : null;
	}
	if (entry.type === "Note") out.text = entry.text ?? null;
	return out;
}

async function foodLogForDay(client: CronometerClient, day: string, detail: string, foodId?: number | null): Promise<Json> {
	let data = await client.getDiary(day);
	if (foodId != null && data && Array.isArray(data.diary)) {
		data.diary = data.diary.filter((e: Json) => e && typeof e === "object" && e.foodId === foodId);
	}
	data = await client.enrichDiaryServings(data);
	data = await client.labelDiaryGroups(data);
	if (detail === "compact" && data && Array.isArray(data.diary)) {
		data.diary = data.diary.filter((e: Json) => e && typeof e === "object").map(compactEntry);
	}
	const summary = data?.summary ?? {};
	const target = summary.macros?.energy;
	const consumed = summary.consumed?.total;
	const energySummary =
		target != null && consumed != null
			? { total_target_kcal: target, consumed_kcal: consumed, remaining_kcal: Math.round(target - consumed) }
			: null;
	return {
		date: day,
		energy_summary: energySummary,
		nutrition_summary: await client.getConsumedNutrients(day),
		diary: data,
	};
}

async function rememberedFoods(client: CronometerClient, sort: "recent" | "frequent", query: string | null | undefined, limit: number) {
	const all = sort === "recent" ? await client.getRecentFoods() : await client.getFrequentFoods();
	const availableCount = all.length;
	let rows = all;
	if (query) {
		const needle = query.trim().toLowerCase();
		rows = rows.filter((r) => (r.food?.name || "").toLowerCase().includes(needle));
	}
	const foods = rows.slice(0, limit).map((row) => {
		const food = row.food;
		const serving = row.serving;
		const measure = (food.measures ?? []).find((m: Json) => m.id === serving.measureId) ?? null;
		const order = serving.order;
		const group = Number.isInteger(order) && order >= 0 ? Math.floor(order / 65536) : null;
		return {
			food_id: food.id ?? null,
			name: food.name ?? null,
			source: food.source ?? null,
			retired: food.retired ?? null,
			recent_count: row.count,
			reference_serving: {
				measure_id: serving.measureId ?? null,
				translation_id: serving.translationId ?? null,
				grams: serving.grams ?? null,
				measure: measure
					? { name: measure.name ?? null, type: measure.type ?? null, quantity: measure.amount ?? null, value: measure.value ?? null }
					: null,
				date: serving.day ?? null,
				time: serving.time ?? null,
				diary_group_number: group,
			},
		};
	});
	return { sort, query: query ?? null, available_count: availableCount, count: foods.length, foods };
}

// ------------------------------------------------------------------
// Registration
// ------------------------------------------------------------------

export function registerTools(server: McpServer, getClient: () => CronometerClient): void {
	// A small wrapper so every handler returns {status: error} instead of throwing.
	// biome-ignore lint/suspicious/noExplicitAny: zod-inferred args vary per tool
	const tool = <S extends z.ZodRawShape>(
		name: string,
		description: string,
		inputSchema: S,
		annotations: ToolAnnotations,
		handler: (args: z.infer<z.ZodObject<S>>, client: CronometerClient) => Promise<ToolResult>,
	) => {
		server.registerTool(name, { description, inputSchema: z.object(inputSchema), annotations }, (async (args: z.infer<z.ZodObject<S>>) => {
			try {
				return await handler(args, getClient());
			} catch (e) {
				return err(e);
			}
			// biome-ignore lint/suspicious/noExplicitAny: SDK callback typing
		}) as any);
	};

	// ---------------- Diary: read ----------------

	tool(
		"get_food_log",
		`Get diary entries for one day or the last N calendar days.

Prefer relative inputs for relative questions, rather than dates calculated from conversation history. For calorie/nutrient totals without individual entries, prefer get_daily_nutrition(days=N).

Returns every food entry logged for the day. Each "Serving" entry is enriched (best-effort) with the food's name, source, serving_size, servings, and that food's own nutrient profile scaled to the amount eaten. Non-food entries (exercise, biometrics) carry their own name.

serving_size defines one portion: quantity units weighing grams in total. servings is how many of those portions were consumed. For example, serving_size={quantity: 2, unit: "cookies", grams: 30} with servings=1 means two cookies eaten; servings=0.5 means one cookie eaten. The size uses the entry's selected measure, or the food's default as a fallback. For serving-based recipes, serving_size.grams is null because the API uses reference-serving counts instead of gram weights. An invalid serving_size.quantity is reported as null.

Every diary entry carries diary_group: {group, name}, the meal slot it sits in (e.g. {"group": 4, "name": "Dinner"}). Group names are customizable per account, so read the meal from this field rather than inferring it from the entry's order or time. name is null for a group number the account doesn't define. See get_diary_groups for the full list.

A busy day in "full" detail can be ~170,000 characters, which can exceed a client's output limit. Use detail="compact" (and/or food_id) to keep the response small.

Note: the per-entry "nutrients" are each food's individual contribution, which is distinct from the day-level nutrition_summary aggregate below.

Also returns a top-level energy_summary field with pre-computed values most relevant to the user:
  - total_target_kcal: daily calorie target dynamically adjusted for expenditure and weight goal (equivalent to Cronometer's "Total Target" in the Energy Summary screen)
  - consumed_kcal: total calories consumed
  - remaining_kcal: calories remaining to stay on target (total_target_kcal - consumed_kcal). Always report this when summarizing the user's day. Prefer this over manually deriving values from the burn breakdown fields.

Also returns a nutrition_summary field with consumed totals for every nutrient the user tracks in Cronometer (macros plus any tracked micronutrients such as saturated fat, cholesterol, or omega-3/6):
  - macros: flat macro totals (energy, protein, carbs, net_carbs, fat, fiber, alcohol)
  - nutrients: the full list of tracked nutrients with amounts and units

One day returns the usual date/diary/summaries. Multiple days return start_date, end_date, and a days list of those objects, oldest first.`,
		{
			date: readDateArg,
			days: daysArg,
			detail: z
				.enum(["full", "compact"])
				.default("full")
				.describe(
					'"full" (default) returns every entry as described above. "compact" replaces each diary entry with a small object without per-entry nutrient arrays: entry_id (the servingId, noteId, exerciseId or biometricId that remove_food_entry takes), type, name, food_id, measure_id, grams, servings, time, order (raw), diary_group ({group, name}), kcal, protein_g, carbs_g, fat_g, sodium_mg. Notes also carry their text. grams is passed through as-is (null stays null; for serving-based recipes it is a serving count). Values that cannot be derived are null. energy_summary and nutrition_summary are unchanged. Applies to each day.',
				),
			food_id: z
				.number()
				.int()
				.nullish()
				.describe(
					"Only entries for this Cronometer food ID (non-food entries are excluded). It narrows the diary list only; energy_summary and nutrition_summary still describe the whole day. Applies in both detail modes and to each day.",
				),
		},
		READ_ONLY,
		async ({ date, days, detail, food_id }, client) => {
			const resolved = await resolveReadDays(client, date, days);
			const results: Json[] = [];
			for (const day of resolved) results.push(await foodLogForDay(client, day, detail, food_id));
			return readDaysResponse(results);
		},
	);

	tool(
		"get_diary_groups",
		`Get the account's diary groups (meal slots) and their names.

Group names are customizable, so "Lunch" is not always the same slot: an account with extra groups such as "Post-workout" shifts every later group. Use this to interpret entries from get_food_log, whose \`order\` field carries the group in its upper bits (\`order >> 16\`): \`group\` here is that number, so an entry with order 196609 is in group 3.

Returns each group as {group, pref, name, enabled}, in diary order. Group 0 is a regular slot whose name depends on the account. A group with enabled=false is hidden in the app but may still contain older entries.`,
		{},
		READ_ONLY,
		async (_a, client) => ok({ groups: await client.getDiaryGroups() }),
	);

	// ---------------- Diary: write ----------------

	tool(
		"add_food_entry",
		`Add a food entry to the Cronometer diary.

For remembered foods, reuse food_id and reference_serving's measure_id, translation_id, and grams from get_recent_foods or get_frequent_foods. Otherwise use search_foods and get_food_details to resolve a serving.`,
		{
			food_id: z.number().int().describe("Numeric food ID from food search or remembered-food results."),
			measure_id: z.number().int().describe("Measure/unit ID from food details or reference_serving."),
			grams: z
				.number()
				.describe(
					"Weight in grams, or a reference-serving count for Recipe measures. Reuse a remembered serving's value unchanged to repeat its amount.",
				),
			date: isoDateArg("Date to log"),
			translation_id: z.number().int().default(0).describe("Translation ID from search results (usually 0)."),
			diary_group: diaryGroupArg,
			time: z
				.string()
				.nullish()
				.describe(
					'Time of day to log at, 24-hour HH:MM or HH:MM:SS in the account timezone (defaults to now). With diary_group "auto", this also picks the meal slot, so logging lunch late still lands in lunch.',
				),
		},
		WRITE,
		async (a, client) => {
			const group = await client.resolveDiaryGroup(a.diary_group);
			const day = parseDate(a.date);
			const at = parseTime(a.time);
			const entry = await client.addServing({
				food_id: a.food_id,
				measure_id: a.measure_id,
				grams: a.grams,
				translation_id: a.translation_id,
				day,
				diary_group: group.group,
				at,
			});
			return ok({ entry, ...groupEcho(group), note: "Use the serving ID to remove this entry with remove_food_entry." });
		},
	);

	tool(
		"update_food_entry",
		`Change a logged food entry: its amount, its measure, or its meal.

Use get_food_log to find the entry ID. Pass only what should change.`,
		{
			entry_id: z.union([z.string(), z.number()]).transform(String).describe("Serving/entry ID from get_food_log."),
			date: isoDateArg("Date the entry is logged on"),
			grams: z
				.number()
				.nullish()
				.describe(
					"New weight of the serving in grams. Only supported for weight-based foods and recipes; change serving-based recipe amounts in Cronometer.",
				),
			measure_id: z.number().int().nullish().describe("New measure/unit ID from get_food_details (the amount is still given in grams)."),
			diary_group: z
				.string()
				.nullish()
				.describe(
					'Move to another meal: the name of one of the account\'s enabled diary groups (see get_diary_groups), matched ignoring case and whitespace. "auto" is not accepted here.',
				),
		},
		WRITE_IDEMPOTENT,
		async (a, client) => {
			let group: { group: number | null; name: string } | null = null;
			if (a.diary_group != null) {
				group = await client.resolveDiaryGroup(a.diary_group);
				if (group.group == null) {
					throw new ValueError('diary_group "auto" cannot move an entry; name the target group (see get_diary_groups).');
				}
			}
			const entry = await client.updateServing(a.entry_id, parseDate(a.date), {
				grams: a.grams,
				measure_id: a.measure_id,
				diary_group: group?.group ?? null,
			});
			return ok({ entry, ...groupEcho(group) });
		},
	);

	tool(
		"remove_food_entry",
		`Remove one or more entries from the Cronometer diary.

Works for every entry type in get_food_log's diary: foods (servingId), exercises (exerciseId), notes (noteId) and biometrics such as a weight (biometricId).`,
		{
			entry_ids: z.array(z.union([z.string(), z.number()]).transform(String)).describe("List of entry IDs to remove."),
			date: isoDateArg("Date the entries belong to"),
		},
		DESTRUCTIVE,
		async (a, client) => {
			const result = await client.deleteEntries(a.entry_ids, parseDate(a.date));
			return ok({ removed: result.removed, count: result.count, date: a.date ?? (await client.today()) });
		},
	);

	// ---------------- Diary: notes ----------------

	tool(
		"add_note",
		`Add a note to a diary day.

Notes show up in get_food_log's diary as entries of type "Note". Remove one with remove_food_entry and its noteId.`,
		{
			text: z.string().describe("The note text."),
			date: isoDateArg("Date"),
			diary_group: diaryGroupArg,
			time: z
				.string()
				.nullish()
				.describe(
					'Time of day for the note, 24-hour HH:MM or HH:MM:SS in the account timezone (defaults to now). With diary_group "auto", this also picks the meal slot.',
				),
		},
		WRITE,
		async (a, client) => {
			const group = await client.resolveDiaryGroup(a.diary_group);
			const note = await client.addNote(a.text, parseDate(a.date), group.group, parseTime(a.time));
			return ok({ note, ...groupEcho(group) });
		},
	);

	tool(
		"update_note",
		"Replace the text of a diary note.",
		{
			note_id: z.number().int().describe("noteId of the note, from get_food_log."),
			text: z.string().describe("The new note text."),
			date: isoDateArg("Date the note is on"),
		},
		WRITE_IDEMPOTENT,
		async (a, client) => ok({ note: await client.updateNote(a.note_id, a.text, parseDate(a.date)) }),
	);

	// ---------------- Diary: management ----------------

	tool(
		"mark_day_complete",
		"Mark a diary day as complete or incomplete.",
		{
			date: z.string().describe("Date to mark as YYYY-MM-DD."),
			complete: z.boolean().default(true).describe("True to mark complete, False for incomplete."),
		},
		WRITE_IDEMPOTENT,
		async (a, client) => {
			const result = await client.markDayComplete(parseDate(a.date), a.complete);
			return ok({ date: a.date, marked: a.complete ? "complete" : "incomplete", result });
		},
	);

	tool(
		"copy_day",
		`Copy all diary entries from the previous day to the given date.

Additive -- does not remove existing entries on the destination date.`,
		{ date: isoDateArg("Destination date") },
		WRITE,
		async (a, client) => {
			const result = await client.copyDay(null, parseDate(a.date));
			return ok({ destination_date: a.date ?? (await client.today()), result });
		},
	);

	// ---------------- Nutrition ----------------

	tool(
		"get_daily_nutrition",
		`Get consumed macro and micronutrient totals for one or more days.

Use days=N for calories/nutrients over the last N calendar days. Prefer relative inputs over dates calculated from conversation history.

Returns the amounts actually consumed for the day, covering every nutrient the user tracks in Cronometer (i.e. has a target set for). The response has:
  - summary: flat macro totals (energy, protein, carbs, net_carbs, fat, fiber, alcohol). A value is null if that macro isn't tracked.
  - nutrients: the full list of tracked nutrients, each with id, name, amount, unit, category, and confidence.

A nutrient only appears if it's tracked in Cronometer. To surface e.g. saturated fat, cholesterol, or trans fat, set a target for it in Cronometer and it will flow through automatically.

One day returns date, summary, and nutrients. Multiple days return start_date, end_date, and a days list of those objects, oldest first.`,
		{ date: readDateArg, days: daysArg },
		READ_ONLY,
		async (a, client) => {
			const results: Json[] = [];
			for (const day of await resolveReadDays(client, a.date, a.days)) {
				const data = await client.getConsumedNutrients(day);
				results.push({ date: day, summary: data.macros, nutrients: data.nutrients });
			}
			return readDaysResponse(results);
		},
	);

	tool(
		"get_nutrition_scores",
		`Get nutrition scores with per-nutrient consumed amounts and category grades.

Returns category scores (All Targets, Vitamins, Minerals, Electrolytes, Antioxidants, Immune Support, Metabolism, Bone Health) with the actual consumed amount and confidence level for each tracked nutrient.

This is the richest nutrition endpoint -- use it when you need to know both how much of each nutrient was consumed AND how close each is to the target.`,
		{
			date: z
				.string()
				.nullish()
				.describe(
					"YYYY-MM-DD, today, yesterday, or N days ago. Defaults to today in the account timezone, resolved at call time. Prefer relative inputs for relative questions over dates from conversation history.",
				),
		},
		READ_ONLY,
		async (a, client) => {
			const [day] = await resolveReadDays(client, a.date);
			return ok({ date: day, scores: await client.getNutritionScores(day) });
		},
	);

	// ---------------- Foods ----------------

	tool(
		"get_recent_foods",
		`Find remembered foods in Cronometer's Most Recent order.

Prefer this for "my usual X"; fall back to search_foods if nothing fits. Reverses the native response rather than sorting diary dates. The native list is limited (observed 50 foods), with no date window or pagination.

Each food has recent_count (a ranking counter, not an exact use total) and reference_serving. Its IDs and grams can be reused with add_food_entry; the reference is not necessarily the latest existing or most common entry. Recipe measures use reference-serving counts in grams, not gram weights. measure contains the selected measure's name/type/quantity and native value; null means unresolved: use get_food_details. Resolve diary_group_number to an enabled name with get_diary_groups when reusing the meal slot.

Returns foods, count, and available_count (native size before filtering).`,
		{ query: queryFilterArg, limit: limitArg },
		READ_ONLY,
		async (a, client) => ok(await rememberedFoods(client, "recent", a.query, a.limit)),
	);

	tool(
		"get_frequent_foods",
		`Find remembered foods ranked by Cronometer's frequency counter.

Uses the same native candidate list as get_recent_foods (observed 50 foods), sorted by descending recent_count; ties retain recent order. Counts are ranking signals, not lifetime or N-day diary totals. No date window or pagination is available. Fall back to search_foods if nothing fits.

Each food includes reference_serving's IDs, grams, selected measure, date, time, and diary_group_number. Reuse the IDs and grams with add_food_entry; Recipe measures use reference-serving counts in grams, not gram weights. References may be stale and are not computed usual amounts. A null measure needs get_food_details; use get_diary_groups to resolve a meal group name.

Returns foods, count, and available_count (native size before filtering).`,
		{ query: queryFilterArg, limit: limitArg },
		READ_ONLY,
		async (a, client) => ok(await rememberedFoods(client, "frequent", a.query, a.limit)),
	);

	tool(
		"search_foods",
		`Search Cronometer's food database by name.

Returns matching foods with their IDs and source information. Use the food_id and measure_id from results with add_food_entry, or pass food_id to get_food_details for full nutrition info.`,
		{ query: z.string().describe('Food name or keyword (e.g. "eggs", "chicken breast").') },
		READ_ONLY,
		async (a, client) => {
			const foods = (await client.searchFood(a.query)).map((f) => ({
				food_id: f.id ?? null,
				name: f.name ?? null,
				source: f.source ?? null,
				measure_id: f.measureId ?? null,
				translation_id: f.translationId ?? null,
				measure_display: f.measureDisplayName ?? null,
				score: f.score ?? null,
			}));
			return ok({ query: a.query, count: foods.length, foods });
		},
	);

	tool(
		"get_food_details",
		`Get detailed food information including nutrition and serving sizes.

Use this after search_foods to get the full nutrient profile and available measure_ids needed for add_food_entry.`,
		{ food_id: z.number().int().describe("Food ID from search_foods results.") },
		READ_ONLY,
		async (a, client) => {
			const data = await client.getFood(a.food_id);
			const result: Json = {
				food_id: data.id ?? null,
				name: data.name ?? null,
				default_measure_id: data.defaultMeasureId ?? null,
				measures: (data.measures ?? []).map((m: Json) => ({
					measure_id: m.id ?? null,
					name: m.name ?? null,
					grams: m.value ?? null,
					quantity: m.amount ?? null,
					type: m.type ?? null,
				})),
				barcodes: data.barcodes ?? [],
				nutrients: data.nutrients ?? [],
			};
			if (data.ingredients?.length) {
				result.ingredients = data.ingredients.map((i: Json) => ({
					food_id: i.foodId ?? null,
					grams: i.grams ?? null,
					measure_id: i.measureId ?? null,
				}));
			}
			return ok(result);
		},
	);

	// ---------------- Custom foods ----------------

	const extraNutrientsArg = z.record(z.string(), z.number()).nullish();

	tool(
		"add_custom_food",
		`Create a custom food in Cronometer with specified nutrition.

Nutrient amounts should be for the full serving size specified. After creation, use the returned food_id with add_food_entry to log it.`,
		{
			name: z.string().describe("Food name."),
			calories: z.number().describe("Calories per serving (kcal)."),
			protein_g: z.number().describe("Protein per serving (g)."),
			fat_g: z.number().describe("Fat per serving (g)."),
			carbs_g: z.number().describe("Carbs per serving (g)."),
			fiber_g: z.number().default(0).describe("Fiber per serving (g, default 0)."),
			sugar_g: z.number().default(0).describe("Sugar per serving (g, default 0)."),
			sodium_mg: z.number().default(0).describe("Sodium per serving (mg, default 0)."),
			saturated_fat_g: z.number().default(0).describe("Saturated fat per serving (g, default 0)."),
			extra_nutrients: extraNutrientsArg.describe(
				"Additional nutrients beyond the core macros above (vitamins, minerals, amino acids, etc.), keyed by Cronometer nutrient ID (from get_daily_nutrition, which pairs each id with its name) and valued per the full serving. IDs aren't validated, so a wrong one writes the wrong nutrient; must not reuse an ID the named macro args already cover.",
			),
			serving_name: z.string().default("1 serving").describe('Name for the serving size (default "1 serving").'),
			serving_grams: z.number().default(100).describe("Weight of one serving in grams (default 100)."),
			barcodes: z
				.array(z.string())
				.nullish()
				.describe(
					"Product barcodes (EAN-13, UPC-A, EAN-8, UPC-E or GTIN-14), e.g. the digits printed under the bars on the package; spaces and dashes are ignored. Scanning one of them in the Cronometer app then finds this food (search_foods does not match barcodes). The check digit is verified, so a misread digit is rejected rather than saved.",
				),
		},
		WRITE,
		async (a, client) => {
			const result = await client.createCustomFood(a.name, { ...a, extra_nutrients: parseExtraNutrients(a.extra_nutrients) });
			const food = await client.getFood(result.food_id);
			return ok({
				food_id: result.food_id,
				measure_id: food.defaultMeasureId ?? null,
				name: a.name,
				note: "Use food_id and measure_id with add_food_entry to log this food.",
			});
		},
	);

	tool(
		"update_custom_food",
		`Edit an existing custom food (one you created) in place.

Only the arguments you pass change; everything else keeps its current value. Find the food_id with search_foods (source "Custom") or get_food_details. Diary entries that already use the food pick up the new values. Recipes cannot be edited with this tool, even though they also show as source "Custom".

Nutrient amounts are per serving: the food's default serving, or serving_grams when you pass it. To change the serving weight without re-entering nutrition, pass serving_grams alone; the stored per-100g values stay put, so the per-serving numbers scale with the new weight.`,
		{
			food_id: z.number().int().describe("ID of the custom food to edit."),
			name: z.string().nullish().describe("New food name."),
			calories: z.number().nullish().describe("Calories per serving (kcal)."),
			protein_g: z.number().nullish().describe("Protein per serving (g)."),
			fat_g: z.number().nullish().describe("Fat per serving (g)."),
			carbs_g: z.number().nullish().describe("Carbs per serving (g)."),
			fiber_g: z.number().nullish().describe("Fiber per serving (g)."),
			sugar_g: z.number().nullish().describe("Sugar per serving (g)."),
			sodium_mg: z.number().nullish().describe("Sodium per serving (mg)."),
			saturated_fat_g: z.number().nullish().describe("Saturated fat per serving (g)."),
			extra_nutrients: extraNutrientsArg.describe(
				"Additional nutrients keyed by Cronometer nutrient ID (from get_daily_nutrition) and valued per serving; must not reuse an ID the named args already cover.",
			),
			serving_name: z
				.string()
				.nullish()
				.describe(
					'New name for the default serving. The app shows the serving as "<quantity> <name>"; a leading number ("2 cookies") is taken as the quantity (see serving_quantity).',
				),
			serving_grams: z
				.number()
				.nullish()
				.describe("New total weight of the default serving in grams. Also resets the quantity to serving_quantity (or 1)."),
			serving_quantity: z
				.number()
				.nullish()
				.describe(
					'How many units make up the default serving (default 1 whenever serving_grams is passed). Without serving_grams the serving\'s total weight stays the same, so each unit gets lighter or heavier: changing "2 cookies = 30 g" to 3 gives "3 cookies = 30 g". To keep the per-unit weight, also pass serving_grams (45 here). Check the result with get_food_details, which lists each measure\'s quantity.',
				),
			barcodes: z
				.array(z.string())
				.nullish()
				.describe(
					"Replaces the food's barcodes (see add_custom_food for the accepted formats); pass [] to remove them all. To add one, pass the current barcodes from get_food_details plus the new one.",
				),
		},
		DESTRUCTIVE,
		async (a, client) => {
			const result = await client.updateCustomFood(a.food_id, { ...a, extra_nutrients: parseExtraNutrients(a.extra_nutrients) });
			return ok({ food_id: result.food_id, name: result.name });
		},
	);

	tool(
		"delete_custom_food",
		`Delete a custom food (one you created) by retiring it.

The food disappears from search and from the Custom Foods list. Diary entries that already use it are kept, and get_food_details can still read it by ID. Database foods (USDA, NCCDB, CRDB, ...) and recipes cannot be deleted with this tool.`,
		{ food_id: z.number().int().describe("ID of the custom food to delete.") },
		DESTRUCTIVE,
		async (a, client) => {
			const r = await client.retireCustomFood(a.food_id);
			return ok({ food_id: r.food_id, name: r.name, retired: true });
		},
	);

	tool(
		"delete_recipe",
		`Delete a recipe or saved meal that you created.

By default the recipe is retired, as the app does for a recipe that has been logged: it disappears from search and from the recipe and meal lists, and diary entries that already use it are kept.

permanent=True deletes it outright. This ALSO REMOVES THE DIARY ENTRIES that logged it. Use it only for a recipe that was never logged, or when the user has explicitly asked for those entries to go.

Plain custom foods are not accepted; use delete_custom_food for those.`,
		{
			food_id: z.number().int().describe("ID of the recipe or meal to delete."),
			permanent: z.boolean().default(false).describe("Delete outright instead of retiring (see above)."),
		},
		DESTRUCTIVE,
		async (a, client) => ok(await client.deleteRecipe(a.food_id, a.permanent)),
	);

	// ---------------- Recipes ----------------

	tool(
		"add_recipe",
		`Create a recipe in Cronometer from other foods in the database.

Unlike add_custom_food, which takes hand-entered nutrition, a recipe references existing foods by ID and Cronometer derives the full nutrient profile (including micronutrients) from those ingredients.

Use search_foods to find each ingredient's food_id. After creation, use the returned food_id with add_food_entry to log it.`,
		{
			name: z.string().describe("Recipe name."),
			ingredients: z
				.array(ingredientSchema)
				.describe(
					'List of {"food_id": int, "grams": float} objects, one per ingredient. An optional "measure_id" overrides the unit shown in Cronometer\'s UI; "grams" always drives the nutrition math.',
				),
			serving_name: z.string().default("Serving").describe('Name of the default serving measure (default "Serving").'),
			serving_grams: z
				.number()
				.nullish()
				.describe("Grams in one serving. Defaults to the full batch weight (one serving = the whole recipe)."),
			comments: z.string().nullish().describe("Free-text recipe notes."),
		},
		WRITE,
		async (a, client) => {
			const result = await client.createRecipe(a.name, {
				ingredients: parseIngredients(a.ingredients),
				serving_name: a.serving_name,
				serving_grams: a.serving_grams,
				comments: a.comments,
			});
			const food = await client.getFood(result.food_id);
			return ok({
				food_id: result.food_id,
				measure_id: food.defaultMeasureId ?? null,
				name: a.name,
				total_grams: result.total_grams,
				ingredient_count: result.ingredient_count,
				note: "Use food_id and measure_id with add_food_entry to log this recipe.",
			});
		},
	);

	tool(
		"update_recipe",
		`Edit a recipe you created: rename it, change its ingredients or amounts, resize its default serving, or change its notes.

Pass only what should change. A new ingredient list replaces the whole old one (use get_food_details to read the current ingredients first), and the nutrition is recalculated from it. Diary entries that already logged the recipe keep pointing at it and follow the new nutrition, as in the app. Saved meals cannot be edited with this tool.

Ingredient and serving-size edits require a weight-based recipe; serving-based recipes only support name and notes edits. If the default serving is "full recipe", set a separate default serving in Cronometer before resizing it independently of the batch.`,
		{
			food_id: z.number().int().describe("The recipe's food ID."),
			name: z.string().nullish().describe("New recipe name."),
			ingredients: z
				.array(ingredientSchema)
				.nullish()
				.describe('New list of {"food_id": int, "grams": float} objects, with an optional "measure_id", as for add_recipe.'),
			serving_grams: z
				.number()
				.nullish()
				.describe("New weight of the default serving in grams. If omitted and the serving was the whole batch, it follows the new batch."),
			comments: z.string().nullish().describe("New free-text recipe notes."),
		},
		DESTRUCTIVE,
		async (a, client) =>
			ok(
				await client.updateRecipe(a.food_id, {
					name: a.name,
					ingredients: a.ingredients != null ? parseIngredients(a.ingredients) : null,
					serving_grams: a.serving_grams,
					comments: a.comments,
				}),
			),
	);

	tool(
		"import_recipe",
		`Create a recipe from a free-text ingredient list.

Cronometer's "Import Recipe" feature: pass ingredients as plain text, one per line, and the server matches each to a food and converts the amount to grams. No need to call search_foods first.

Prefer this when the user describes ingredients in their own words. Use add_recipe instead when you have exact food_ids and gram weights -- e.g. the user confirmed specific foods from search_foods results.

Matching is fuzzy, so report the returned matches back to the user for confirmation. Unresolved lines are listed under "unmatched" and excluded from the recipe. This saves to My Foods; use add_food_entry to log it.`,
		{
			ingredients: z
				.string()
				.describe(
					'Ingredient lines separated by newlines, e.g. "2 tbsp olive oil\\n200g chicken". Include quantities where known, since bare names can match surprising amounts.',
				),
			name: z.string().nullish().describe("Recipe name. Defaults to a server-generated one."),
		},
		WRITE,
		async (a, client) => {
			const result = await client.importRecipe(a.ingredients, { name: a.name });
			const food = await client.getFood(result.food_id);
			return ok({
				food_id: result.food_id,
				measure_id: food.defaultMeasureId ?? null,
				name: result.recipe_name,
				total_grams: result.total_grams,
				ingredient_count: result.ingredient_count,
				ingredients: result.ingredients,
				unmatched: result.unmatched,
				note: "Matching is automatic -- show the ingredients list to the user to confirm. Use food_id and measure_id with add_food_entry to log this recipe.",
			});
		},
	);

	// ---------------- Macro targets ----------------

	tool(
		"get_macro_targets",
		`Get current macro targets including weekly schedule and templates.

Returns fixed-gram targets, weight goal, sodium range, the macro split (percent of energy for protein, carbs and fat), the weekly macro schedule (which template applies to each day) and all saved macro target templates with their values. The split describes saved ratios, which are inactive in fixed-target or keto mode; shares are null when the ratio total is unknown or zero.`,
		{},
		READ_ONLY,
		async (_a, client) => {
			const schedules = await client.getMacroSchedules();
			const templates = await client.getMacroTargetTemplates();
			return ok({
				fixed_targets: await client.getFixedMacroTargets(),
				macro_split: await client.getMacroSplit(),
				schedules,
				templates,
			});
		},
	);

	tool(
		"set_macro_targets",
		`Set the daily macro targets in grams, the weekly weight goal and/or sodium.

Confirm the new values with the user first, and read the current ones with get_macro_targets so they can be put back. Only the arguments you pass change.

Gram targets require Fixed Targets mode in Cronometer's Macro & Energy Targets settings.

The calorie target cannot be set directly: Cronometer computes it from BMR, activity level and the weight goal. Move it with weight_goal_per_week (in the account's weight unit per week, negative to lose; each 1 lb/week is about 500 kcal/day). Check the result with get_food_log's energy_summary.total_target_kcal.

Gram targets are written to both places the app keeps them (profile prefs and the per-nutrient target rows), so the diary summary and the target bars agree.`,
		{
			protein_g: z.number().nullish().describe("Daily protein target in grams."),
			fat_g: z.number().nullish().describe("Daily fat target in grams."),
			net_carbs_g: z.number().nullish().describe("Daily net-carb target in grams."),
			weight_goal_per_week: z.number().nullish().describe("Weight change per week, -2 to 2 (e.g. -1.5)."),
			sodium_mg_min: z.number().nullish().describe("Daily sodium target (lower bound) in mg."),
			sodium_mg_max: z.number().nullish().describe("Daily sodium upper limit in mg."),
		},
		WRITE_IDEMPOTENT,
		async (a, client) => ok({ fixed_targets: await client.setMacroTargets(a) }),
	);

	tool(
		"set_macro_split",
		`Set how the energy target is split between protein, carbs and fat.

This changes the user's real targets: confirm the numbers with the user first, and read the current split with get_macro_targets so it can be put back. Values are percent of energy and must add up to 100. Requires Macro Ratios mode; fixed-target and keto modes are rejected. Failed writes attempt restoration and report the resulting state, which may remain partially changed or unknown if recovery fails.`,
		{
			protein: z.number().describe("Protein share in percent (e.g. 30)."),
			carbs: z.number().describe("Carbohydrate share in percent (e.g. 40)."),
			fat: z.number().describe("Fat share in percent (e.g. 30)."),
		},
		WRITE_IDEMPOTENT,
		async (a, client) => ok({ macro_split: await client.setMacroSplit(a.protein, a.carbs, a.fat) }),
	);

	// ---------------- Fasting ----------------

	tool(
		"get_fasting_history",
		`Get fasting history from Cronometer.

Returns fasts within the date range including status, timestamps, and duration.`,
		{
			start_date: z.string().nullish().describe("Start date as YYYY-MM-DD (defaults to 30 days ago)."),
			end_date: z.string().nullish().describe("End date as YYYY-MM-DD (defaults to today)."),
		},
		READ_ONLY,
		async (a, client) => {
			const data = await client.getFastingWithDateRange(parseDate(a.start_date), parseDate(a.end_date));
			const today = await client.today();
			return ok({ start_date: a.start_date ?? addDays(today, -30), end_date: a.end_date ?? today, fasting: data });
		},
	);

	tool(
		"get_fasting_stats",
		`Get aggregate fasting statistics.

Returns total fasting hours, longest fast, average fast duration, and completed fast count.`,
		{},
		READ_ONLY,
		async (_a, client) => ok({ stats: await client.getFastingStats() }),
	);

	// ---------------- Biometrics ----------------

	tool(
		"list_biometrics",
		`List the biometric metrics tracked in Cronometer.

Returns every metric type the account can record (Weight, Body Fat, Heart Rate, Blood Glucose, Waist Size, Sleep, blood panels, body measurements, etc.). Use the metric_id and a unit_id from the results with get_biometrics.`,
		{},
		READ_ONLY,
		async (_a, client) => {
			const metrics = (await client.getMetrics()).map((m) => ({
				metric_id: m.id ?? null,
				name: m.name ?? null,
				units: (m.units ?? []).map((u: Json) => ({ unit_id: u.id ?? null, name: u.name ?? null })),
			}));
			return ok({ count: metrics.length, metrics });
		},
	);

	tool(
		"get_biometrics",
		`Get a biometric time series such as weight or body fat from Cronometer.

Returns the recorded values over the date range as a list of {day, value} points.

Use list_biometrics to find metric_id and unit_id (e.g. Weight is metric_id 1, with unit_id 1 for kg or 2 for lbs).`,
		{
			metric_id: z.number().int().describe("Numeric metric ID from list_biometrics."),
			unit_id: z.number().int().describe("Numeric unit ID from the metric's units in list_biometrics."),
			start_date: z.string().nullish().describe("Start date as YYYY-MM-DD (defaults to 30 days ago)."),
			end_date: z.string().nullish().describe("End date as YYYY-MM-DD (defaults to today)."),
		},
		READ_ONLY,
		async (a, client) => {
			const data = await client.getBiometrics(a.metric_id, a.unit_id, parseDate(a.start_date), parseDate(a.end_date));
			const today = await client.today();
			return ok({
				metric_id: a.metric_id,
				unit_id: a.unit_id,
				start_date: a.start_date ?? addDays(today, -30),
				end_date: a.end_date ?? today,
				biometrics: data,
			});
		},
	);

	tool(
		"add_biometric",
		`Record a biometric reading such as a weight or body fat.

Use list_biometrics for metric_id and unit_id (e.g. Weight is metric_id 1 with unit_id 1 for kg; Body Fat is metric_id 8 with unit_id 13 for %). The reading appears in get_food_log's diary as a "Biometric" entry; remove_food_entry with its biometricId deletes it.`,
		{
			metric_id: z.number().int().describe("Numeric metric ID from list_biometrics."),
			unit_id: z.number().int().describe("Numeric unit ID from the metric's units; the amount is in this unit."),
			amount: z.number().describe("The reading."),
			date: isoDateArg("Date"),
		},
		WRITE,
		async (a, client) => ok({ biometric: await client.addBiometric(a.metric_id, a.unit_id, a.amount, parseDate(a.date)) }),
	);

	// ---------------- Exercise ----------------

	tool(
		"search_activities",
		`Find activities to log with add_exercise, by name.

Searches Cronometer's two activity catalogs: the current one ("General Walking", "HIIT") and the older, more specific one ("Walking 3.0 mph, moderate"). Every word of the query must appear in the name.`,
		{ query: z.string().describe('Activity name or keywords (e.g. "walking", "cycling").') },
		READ_ONLY,
		async (a, client) => {
			const words = a.query.toLowerCase().split(/\s+/).filter(Boolean);
			const matches = (await client.getActivities())
				.filter((x) => words.every((w) => String(x.name).toLowerCase().includes(w)))
				.map((x) => ({ activity_id: x.id, name: x.name, legacy: x.legacy }));
			return ok({ query: a.query, count: matches.length, activities: matches });
		},
	);

	tool(
		"add_exercise",
		`Log an exercise to the Cronometer diary.

Use search_activities to find activity_id. The calorie burn is not calculated for you: pass it (estimate it from the activity's MET value, the minutes and the user's weight if the user doesn't know it). The exercise appears in get_food_log's diary as an "Exercise" entry; remove_food_entry with its exerciseId deletes it.`,
		{
			activity_id: z.number().int().describe("Activity ID from search_activities."),
			minutes: z.number().describe("Duration in minutes."),
			calories: z.number().describe("Calories burned, as a positive number."),
			date: isoDateArg("Date"),
			diary_group: diaryGroupArg,
		},
		WRITE,
		async (a, client) => {
			const group = await client.resolveDiaryGroup(a.diary_group);
			const exercise = await client.addExercise(a.activity_id, a.minutes, a.calories, parseDate(a.date), group.group);
			return ok({ exercise, ...groupEcho(group) });
		},
	);
}

// Exposed for tests.
export const _internal = { compactEntry, isNum };
