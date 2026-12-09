// Vault Tidy Pro API (Cloudflare Worker + Workers AI)
// Endpoints: POST /v1/tag-merges, POST /v1/suggest-tags, GET /health
// Auth: X-License-Key + X-Instance-Id, validated against Lemon Squeezy (cached 1h).

const MODEL = "@cf/meta/llama-3.3-70b-instruct-fp8-fast";
const DAILY_LIMIT = 150;
// E:LAB Pro bundle: one key unlocks Pro in every E:LAB plugin. Device limit counts per plugin.
const PLUGINS = new Set(["vault-tidy", "tapescript", "tighten"]);
const WHISPER = "@cf/openai/whisper-large-v3-turbo";
const AUDIO_DAILY_SECONDS = 3 * 60 * 60; // 3 hours of transcription per key per day
const MAX_CHUNK_B64 = 7_000_000; // ~150 s of 16 kHz mono 16-bit WAV
const TAG_RE = /^[^\s!"#$%&'()*+,.:;<=>?@\[\]\\^`{|}~]+$/u;


const json = (data, status = 200) =>
	new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json", "access-control-allow-origin": "*" } });

async function sha(s) {
	const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
	return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 32);
}

async function validateLicense(env, key, instance) {
	if (!key || !instance) return { ok: false, error: "Missing license. Activate E:LAB Pro in the plugin settings." };
	if (env.DEV_KEY && key === env.DEV_KEY) return { ok: true, id: "dev" };
	const rec = await getLic(env, key);
	if (!rec) return { ok: false, error: "License not found." };
	if (!ACTIVE.has(rec.status)) return { ok: false, error: "Your E:LAB Pro (Vault Tidy Pro) subscription is not active." };
	if (!rec.instances.some((i) => i.id === instance)) return { ok: false, error: "This device is not activated. Enter your license key again." };
	return { ok: true, id: await sha(key) };
}

async function useQuota(env, id) {
	if (!env.QUOTA) return { ok: true, remaining: DAILY_LIMIT };
	const day = new Date().toISOString().slice(0, 10);
	const k = `q:${id}:${day}`;
	const n = Number((await env.QUOTA.get(k)) ?? 0);
	if (n >= DAILY_LIMIT) return { ok: false, remaining: 0 };
	await env.QUOTA.put(k, String(n + 1), { expirationTtl: 60 * 60 * 30 });
	return { ok: true, remaining: DAILY_LIMIT - n - 1 };
}

async function useAudioQuota(env, id, seconds) {
	if (!env.QUOTA) return { ok: true, remaining: AUDIO_DAILY_SECONDS };
	const day = new Date().toISOString().slice(0, 10);
	const k = `a:${id}:${day}`;
	const n = Number((await env.QUOTA.get(k)) ?? 0);
	if (n + seconds > AUDIO_DAILY_SECONDS) return { ok: false, remaining: Math.max(0, AUDIO_DAILY_SECONDS - n) };
	await env.QUOTA.put(k, String(n + seconds), { expirationTtl: 60 * 60 * 30 });
	return { ok: true, remaining: AUDIO_DAILY_SECONDS - n - seconds };
}

function b64ToBytes(b64) {
	const bin = atob(b64);
	const out = new Uint8Array(bin.length);
	for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
	return out;
}

async function transcribe(env, body) {
	const r = await env.AI.run(WHISPER, {
		audio: body.audio,
		task: "transcribe",
		...(body.language && /^[a-z]{2}$/.test(body.language) ? { language: body.language } : {}),
		vad_filter: true,
		condition_on_previous_text: false,
		...(body.prompt ? { initial_prompt: String(body.prompt).slice(0, 400) } : {}),
	});
	const segments = (r?.segments ?? []).map((x) => ({ start: Number(x.start) || 0, end: Number(x.end) || 0, text: String(x.text ?? "").trim() })).filter((x) => x.text);
	return { text: String(r?.text ?? "").trim(), language: r?.transcription_info?.language ?? null, segments };
}

const SUMMARY_SCHEMA = {
	type: "object",
	properties: {
		points: { type: "array", items: { type: "string" } },
		decisions: { type: "array", items: { type: "string" } },
		actions: { type: "array", items: { type: "object", properties: { task: { type: "string" }, owner: { type: "string" } }, required: ["task"] } },
		topics: { type: "array", items: { type: "string" } },
	},
	required: ["points", "decisions", "actions"],
};

async function summarize(env, body) {
	const text = String(body.text ?? "").slice(0, 45000);
	if (text.trim().length < 40) return { points: [], decisions: [], actions: [], topics: [] };
	const kind = body.kind === "memo" ? "voice memo" : "meeting or conversation";
	const system =
		`You write notes from the transcript of a ${kind}. Write in the same language as the transcript. ` +
		"points: 3-7 short bullet sentences with the main points, plain and factual, no filler. " +
		"decisions: things that were clearly decided or agreed (empty if none). " +
		"actions: concrete follow-up tasks someone committed to, phrased as a short imperative; owner = person's name only if stated, else empty. Never invent tasks. " +
		"topics: 2-6 short topic labels. Answer only JSON.";
	const strs = (a) => (Array.isArray(a) ? a.map((x) => String(x).trim()).filter((x) => /\p{L}/u.test(x)).slice(0, 30) : []);
	let r = await ask(env, system, text, SUMMARY_SCHEMA);
	if (!strs(r.points).length) r = await ask(env, system, text, SUMMARY_SCHEMA);
	return {
		points: strs(r.points).slice(0, 10),
		decisions: strs(r.decisions),
		actions: (Array.isArray(r.actions) ? r.actions : []).map((a) => ({ task: String(a?.task ?? a ?? "").trim(), owner: String(a?.owner ?? "").trim() })).filter((a) => a.task).slice(0, 30),
		topics: strs(r.topics).slice(0, 6),
		truncated: String(body.text ?? "").length > 45000,
	};
}

async function ask(env, system, user, schema, maxTokens = 2500) {
	const out = await env.AI.run(MODEL, {
		messages: [
			{ role: "system", content: system },
			{ role: "user", content: user },
		],
		max_tokens: maxTokens,
		temperature: 0.1,
		response_format: { type: "json_schema", json_schema: schema },
	});
	const r = out?.response;
	if (r && typeof r === "object") return r;
	const s = String(r ?? "");
	const m = s.match(/\{[\s\S]*\}/);
	return m ? JSON.parse(m[0]) : {};
}

// Tighten: AI grammar fixes and rewrites
const REWRITE_MAX = 6000;
const REWRITE_SCHEMA = { type: "object", properties: { text: { type: "string" } }, required: ["text"] };
const REWRITE_TASKS = {
	grammar: "Correct spelling, grammar and punctuation mistakes only. Keep the author's words, voice and sentence structure. Do not rephrase sentences that are already correct. If there are no mistakes, return the text unchanged.",
	clarity: "Rewrite the text so it is clearer and easier to read: split overly long sentences, prefer active voice, replace vague or needlessly complex words with plain ones, cut filler. Keep every fact, the meaning, the tone and roughly the same length.",
	shorter: "Make the text about a third shorter by cutting redundancy, filler and repetition. Keep every key fact and the author's tone.",
	formal: "Rewrite the text in a more formal, professional tone suitable for work. Keep every fact and roughly the same length.",
	friendly: "Rewrite the text in a warmer, friendlier, conversational tone. Keep every fact and roughly the same length.",
};

const SCRIPTS = [
	["Korean", /[\uac00-\ud7a3]/g],
	["Japanese", /[\u3040-\u30ff]/g],
	["Chinese", /[\u4e00-\u9fff]/g],
	["Russian or another Cyrillic-script language", /[\u0400-\u04ff]/g],
	["Arabic", /[\u0600-\u06ff]/g],
	["Greek", /[\u0370-\u03ff]/g],
	["Hindi or another Devanagari-script language", /[\u0900-\u097f]/g],
	["Thai", /[\u0e00-\u0e7f]/g],
];
function scriptOf(t) {
	const letters = (t.match(/\p{L}/gu) ?? []).length || 1;
	for (const [name, re] of SCRIPTS) if ((t.match(re) ?? []).length / letters > 0.3) return { name, re };
	return null;
}

async function rewrite(env, body) {
	const text = String(body.text ?? "");
	const task = REWRITE_TASKS[body.mode] ?? REWRITE_TASKS.grammar;
	if (!text.trim()) return { text };
	const sc = scriptOf(text);
	const lang = sc ? `The text is in ${sc.name}. Your output must be in ${sc.name} too. Never translate it into English. ` : "Write in the same language as the input; never translate. ";
	const system =
		"You are a careful copy editor. " + task + " " +
		lang +
		"Preserve Markdown exactly: headings, list markers, checkboxes, line breaks, [[wikilinks]], [links](urls), `inline code`, **bold** and *italics*, tags like #tag. " +
		"The user message contains only the text to edit, between <text> tags. Reply with the edited text only: no introduction, no title, no notes, no quotes, no tags.";
	const ok = (o) => o.trim() && (!sc || (o.match(sc.re) ?? []).length / ((o.match(/\p{L}/gu) ?? []).length || 1) > 0.3);
	const user = `<text>\n${text.trim()}\n</text>`;
	const clean = (o) => String(o ?? "").replace(/^\s*<text>\s*|\s*<\/text>\s*$/g, "");
	const plain = async () => {
		const o = await env.AI.run(MODEL, { messages: [{ role: "system", content: system }, { role: "user", content: user }], max_tokens: 3500, temperature: 0.1 });
		return clean(typeof o?.response === "string" ? o.response : "");
	};
	let out = await plain();
	if (!ok(out)) out = await plain();
	if (!ok(out)) throw new Error("bad rewrite");
	// keep the original leading/trailing whitespace
	const lead = text.match(/^\s*/)[0];
	const trail = text.match(/\s*$/)[0];
	return { text: lead + out.trim() + trail };
}

const MERGE_SCHEMA = {
	type: "object",
	properties: {
		groups: {
			type: "array",
			items: {
				type: "object",
				properties: { target: { type: "string" }, sources: { type: "array", items: { type: "string" } }, reason: { type: "string" } },
				required: ["target", "sources", "reason"],
			},
		},
	},
	required: ["groups"],
};

async function tagMerges(env, body) {
	const tags = (Array.isArray(body.tags) ? body.tags : [])
		.filter((t) => t && typeof t.tag === "string" && TAG_RE.test(t.tag))
		.sort((a, b) => (b.count || 0) - (a.count || 0))
		.slice(0, 1200);
	if (tags.length < 2) return { groups: [] };
	const exact = new Set(tags.map((t) => t.tag));
	const variants = new Map();
	for (const t of tags) {
		const k = t.tag.toLowerCase();
		if (!variants.has(k)) variants.set(k, []);
		variants.get(k).push(t.tag);
	}
	const countOf = new Map(tags.map((t) => [t.tag, t.count || 0]));
	const resolve = (name) => {
		const n = String(name ?? "").replace(/^#/, "").trim();
		if (exact.has(n)) return n;
		const v = variants.get(n.toLowerCase());
		return v ? [...v].sort((a, b) => countOf.get(b) - countOf.get(a))[0] : null;
	};
	const system =
		"You clean up tag systems in personal knowledge bases. Group tags that mean the SAME thing: synonyms, abbreviations (ml = machine-learning), translations (책 = book), singular/plural, spelling variants and typos. " +
		"Merge only if a person would use the tags interchangeably for exactly the same notes, so replacing one with the other loses no meaning. " +
		"Do NOT group tags that are merely related or overlapping: python vs javascript, book vs reading, book vs to-read, web-design vs ux, ai vs machine-learning, project vs projects/alpha, health vs fitness are all DIFFERENT. Nested tags (a/b) are only grouped with tags that mean exactly the same full path. " +
		"For each group, target must be one of the tags in the input, normally the most used or clearest spelling. Every tag appears in at most one group. " +
		'Answer only JSON: {"groups":[{"target":"...","sources":["..."],"reason":"short reason"}]}';
	const user = "Tags with usage counts:\n" + tags.map((t) => `${t.tag} (${t.count || 0})`).join("\n");
	const res = await ask(env, system, user, MERGE_SCHEMA);

	// candidates: expand every mentioned tag to all its case variants
	const used = new Set();
	const cands = [];
	for (const g of res.groups ?? []) {
		const target = resolve(g.target);
		if (!target || used.has(target.toLowerCase())) continue;
		const srcs = new Set(variants.get(target.toLowerCase()).filter((x) => x !== target));
		for (const s of g.sources ?? []) {
			const r = resolve(s);
			if (!r || used.has(r.toLowerCase())) continue;
			variants.get(r.toLowerCase()).forEach((x) => x !== target && srcs.add(x));
		}
		if (!srcs.size) continue;
		used.add(target.toLowerCase());
		srcs.forEach((x) => used.add(x.toLowerCase()));
		cands.push({ target, sources: [...srcs], reason: String(g.reason ?? "").slice(0, 80) });
	}
	// also add pure case-variant groups the model skipped
	for (const [k, v] of variants) {
		if (v.length > 1 && !used.has(k)) {
			const target = [...v].sort((a, b) => countOf.get(b) - countOf.get(a) || (a === a.toLowerCase() ? -1 : 1))[0];
			cands.push({ target, sources: v.filter((x) => x !== target), reason: "different capitalisation" });
			used.add(k);
		}
	}
	// second pass: verify each (target, source) pair; trivial pairs are auto-accepted
	const norm = (t) => t.toLowerCase().replace(/[-_\s.]/g, "").replace(/(ies)$/, "y").replace(/(?<!s)s$/, "");
	const pairs = [];
	cands.forEach((g, gi) => g.sources.forEach((src) => pairs.push({ gi, src, target: g.target, auto: norm(src) === norm(g.target) })));
	const ask2 = pairs.filter((p) => !p.auto);
	let okIds = new Set();
	if (ask2.length) {
		const vsys =
			"You verify proposed tag merges. For each pair answer same=true ONLY if the two tags mean exactly the same thing, so a note tagged with one would always deserve the other (synonym, abbreviation, translation, plural, spelling or typo). " +
			"Related, broader, narrower or overlapping topics are NOT the same (web-design vs ux: false; ai vs machine-learning: false; book vs to-read: false; ml vs machine-learning: true; 책 vs book: true; 독서 vs reading: true; 독서 vs book: false). " +
			'Answer only JSON: {"results":[{"id":0,"same":true}]}';
		const vuser = ask2.map((p, i) => `${i}: ${p.target} | ${p.src}`).join("\n");
		const v = await ask(env, vsys, vuser, {
			type: "object",
			properties: { results: { type: "array", items: { type: "object", properties: { id: { type: "integer" }, same: { type: "boolean" } }, required: ["id", "same"] } } },
			required: ["results"],
		});
		okIds = new Set((v.results ?? []).filter((r) => r.same === true).map((r) => Number(r.id)));
	}
	const keep = new Set(pairs.filter((p) => p.auto || okIds.has(ask2.indexOf(p))).map((p) => p.gi + "|" + p.src));
	let groups = cands
		.map((g, gi) => ({ ...g, sources: g.sources.filter((s) => keep.has(gi + "|" + s)) }))
		.filter((g) => g.sources.length);
	used.clear();
	groups.forEach((g) => [g.target, ...g.sources].forEach((x) => used.add(x.toLowerCase())));
	// rule-based groups (plural/separator/case) for tags the model skipped
	const normKey = (t) => t.toLowerCase().replace(/[-_\s.]/g, "").replace(/ies$/, "y").replace(/(?<!s)s$/, "");
	const byNorm = new Map();
	for (const t of tags) {
		if (used.has(t.tag.toLowerCase())) continue;
		const k = normKey(t.tag);
		if (!byNorm.has(k)) byNorm.set(k, []);
		byNorm.get(k).push(t.tag);
	}
	for (const v of byNorm.values()) {
		if (v.length < 2) continue;
		const target = [...v].sort((a, b) => countOf.get(b) - countOf.get(a) || (a === a.toLowerCase() ? -1 : 1) || a.length - b.length)[0];
		groups.push({ target, sources: v.filter((x) => x !== target), reason: "same word, different spelling" });
		v.forEach((x) => used.add(x.toLowerCase()));
	}
	return body.debug ? { groups, debug: { first: res, cands } } : { groups };
}

const SUGGEST_SCHEMA = {
	type: "object",
	properties: {
		suggestions: {
			type: "array",
			items: {
				type: "object",
				properties: {
					id: { type: "integer" },
					tags: { type: "array", items: { type: "object", properties: { tag: { type: "string" }, confidence: { type: "number" } }, required: ["tag", "confidence"] } },
				},
				required: ["id", "tags"],
			},
		},
	},
	required: ["suggestions"],
};

async function suggestTags(env, body) {
	const vocab = (Array.isArray(body.vocabulary) ? body.vocabulary : []).filter((t) => typeof t === "string" && TAG_RE.test(t)).slice(0, 400);
	const notes = (Array.isArray(body.notes) ? body.notes : []).slice(0, 20).map((n) => ({
		path: String(n.path ?? ""),
		title: String(n.title ?? "").slice(0, 120),
		text: String(n.text ?? "").slice(0, 1500),
	}));
	const allowNew = !!body.allowNew || vocab.length < 5;
	if (!notes.length) return { suggestions: [] };
	const vLower = new Map(vocab.map((t) => [t.toLowerCase(), t]));
	const system =
		"You tag notes in a personal knowledge base. For each note choose up to 3 tags that describe what the note is ABOUT. A tag fits only if the note is clearly about that topic; never use a tag just because nothing else fits (do not tag a workout plan #daily). Give each tag a confidence 0..1. " +
		(allowNew
			? "Use existing vocabulary tags when they truly fit. When no existing tag fits a clear topic, create 1-2 new tags for it: short, lowercase, words joined with '-', same language as the note (e.g. a workout plan -> fitness, a ramen recipe -> recipe, cooking). Every note with a clear topic should get at least one tag."
			: "Use ONLY tags from the existing vocabulary, spelled exactly. If nothing fits, return an empty list.") +
		' Answer only JSON: {"suggestions":[{"id":0,"tags":[{"tag":"...","confidence":0.9}]}]}';
	const user =
		`Existing vocabulary: ${vocab.join(", ") || "(none)"}\n\n` + notes.map((n, i) => `### Note ${i}\nTitle: ${n.title}\n${n.text}`).join("\n\n");
	const res = await ask(env, system, user, SUGGEST_SCHEMA);
	const out = [];
	for (const s of res.suggestions ?? []) {
		const n = notes[Number(s.id)];
		if (!n) continue;
		const tags = [];
		for (const raw of s.tags ?? []) {
			if (raw && typeof raw === "object" && typeof raw.confidence === "number" && raw.confidence < 0.75) continue;
			const t = String(raw && typeof raw === "object" ? raw.tag : raw).replace(/^#/, "").trim();
			const known = vLower.get(t.toLowerCase());
			if (known) tags.push(known);
			else if (allowNew && TAG_RE.test(t) && t.length <= 40) tags.push(t.toLowerCase());
		}
		out.push({ path: n.path, tags: [...new Set(tags)].slice(0, 3) });
	}
	return { suggestions: out };
}

// ---------- Licensing (our own store, fed by Paddle webhooks) ----------
// The plugin only talks to this API, so the payment provider can change without a plugin update.
const ACTIVE = new Set(["active", "trialing", "past_due"]);
const MAX_DEVICES = 3;

async function getLic(env, key) {
	const k = String(key || "").trim().toUpperCase();
	if (!k) return null;
	const rec = await env.DB.prepare("SELECT * FROM licenses WHERE key = ?").bind(k).first();
	if (!rec) return null;
	const inst = await env.DB.prepare("SELECT id, name, at, plugin FROM instances WHERE key = ?").bind(k).all();
	return { ...rec, instances: inst.results || [] };
}
function newKey() {
	const A = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
	const b = crypto.getRandomValues(new Uint8Array(20));
	const c = [...b].map((x) => A[x % A.length]).join("");
	return `VT-${c.slice(0, 5)}-${c.slice(5, 10)}-${c.slice(10, 15)}-${c.slice(15, 20)}`;
}

async function activate(env, b) {
	const key = String(b.key ?? "").trim().toUpperCase();
	const name = String(b.instance_name ?? "obsidian").slice(0, 100);
	const plugin = PLUGINS.has(b.plugin) ? b.plugin : "vault-tidy";
	if (!key) return json({ error: "Enter a license key." }, 400);
	const rec = await getLic(env, key);
	if (!rec) return json({ error: "License key not found. Check for typos or recover it at vault-tidy.elab-studio.com/support" }, 400);
	if (!ACTIVE.has(rec.status)) return json({ error: "This subscription is not active." }, 400);
	if (rec.instances.filter((i) => (i.plugin || "vault-tidy") === plugin).length >= MAX_DEVICES)
		return json({ error: `This key is already active on ${MAX_DEVICES} devices for this plugin. Deactivate one in the plugin settings first.` }, 400);
	const id = crypto.randomUUID();
	await env.DB.prepare("INSERT INTO instances (id, key, name, at, plugin) VALUES (?, ?, ?, ?, ?)").bind(id, key, name, Date.now(), plugin).run();
	return json({ instanceId: id, email: rec.email, status: rec.status, plan: rec.plan });
}

async function deactivate(env, b) {
	await env.DB.prepare("DELETE FROM instances WHERE id = ? AND key = ?").bind(String(b.instanceId ?? ""), String(b.key ?? "").trim().toUpperCase()).run();
	return json({ ok: true });
}

async function byTransaction(env, txn) {
	const row = txn ? await env.DB.prepare("SELECT key FROM txns WHERE txn = ?").bind(txn).first() : null;
	return json(row ? { key: row.key } : { pending: true });
}

async function recover(env, b) {
	const email = String(b.email ?? "").trim().toLowerCase();
	const order = String(b.order ?? "").trim();
	if (!email || !order) return json({ error: "Enter your email and order ID." }, 400);
	const row = await env.DB.prepare("SELECT l.key, l.status, l.email FROM txns t JOIN licenses l ON l.key = t.key WHERE t.txn = ? OR t.invoice = ? LIMIT 1").bind(order, order).first();
	if (!row || (row.email || "").toLowerCase() !== email) return json({ error: "No license found for that email and order ID. Contact hello@elab-studio.com." }, 404);
	return json({ key: row.key, status: row.status });
}

async function paddleApi(env, path) {
	const base = env.PADDLE_ENV === "sandbox" ? "https://sandbox-api.paddle.com" : "https://api.paddle.com";
	const r = await fetch(base + path, { headers: { Authorization: `Bearer ${env.PADDLE_API_KEY}` } });
	return r.json().catch(() => ({}));
}

async function verifyPaddle(env, req, raw) {
	const h = req.headers.get("paddle-signature") || "";
	const parts = Object.fromEntries(h.split(";").map((p) => p.split("=")));
	if (!parts.ts || !parts.h1 || !env.PADDLE_WEBHOOK_SECRET) return false;
	if (Math.abs(Date.now() / 1000 - Number(parts.ts)) > 300) return false;
	const k = await crypto.subtle.importKey("raw", new TextEncoder().encode(env.PADDLE_WEBHOOK_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
	const sig = await crypto.subtle.sign("HMAC", k, new TextEncoder().encode(`${parts.ts}:${raw}`));
	const hex = [...new Uint8Array(sig)].map((x) => x.toString(16).padStart(2, "0")).join("");
	return hex === parts.h1;
}

const SUB_STATUS = { active: "active", trialing: "trialing", past_due: "past_due", paused: "paused", canceled: "canceled" };

async function paddleWebhook(env, req) {
	const raw = await req.text();
	if (!(await verifyPaddle(env, req, raw))) return json({ error: "bad signature" }, 401);
	const ev = JSON.parse(raw);
	const d = ev.data || {};
	const t = ev.event_type;
	if (t === "transaction.completed" && d.subscription_id) {
		let row = await env.DB.prepare("SELECT key FROM licenses WHERE sub = ?").bind(d.subscription_id).first();
		let key = row?.key;
		if (!key) {
			key = newKey();
			const cust = d.customer_id ? await paddleApi(env, `/customers/${d.customer_id}`) : {};
			const price = d.items?.[0]?.price || {};
			await env.DB.prepare("INSERT OR IGNORE INTO licenses (key, sub, customer, email, plan, status, created) VALUES (?, ?, ?, ?, ?, 'active', ?)")
				.bind(key, d.subscription_id, d.customer_id || "", cust.data?.email || "", price.billing_cycle?.interval === "year" ? "Yearly" : "Monthly", Date.now())
				.run();
			row = await env.DB.prepare("SELECT key FROM licenses WHERE sub = ?").bind(d.subscription_id).first();
			key = row.key;
		} else {
			await env.DB.prepare("UPDATE licenses SET status = 'active' WHERE key = ? AND status = 'refunded'").bind(key).run();
		}
		await env.DB.prepare("INSERT OR REPLACE INTO txns (txn, key, invoice) VALUES (?, ?, ?)").bind(d.id, key, d.invoice_number || null).run();
	} else if (t && t.startsWith("subscription.") && d.id && SUB_STATUS[d.status]) {
		await env.DB.prepare("UPDATE licenses SET status = ? WHERE sub = ?").bind(SUB_STATUS[d.status], d.id).run();
	} else if ((t === "adjustment.created" || t === "adjustment.updated") && d.action === "refund" && d.status === "approved" && d.type === "full") {
		const row = await env.DB.prepare("SELECT key FROM txns WHERE txn = ?").bind(d.transaction_id).first();
		if (row) {
			await env.DB.prepare("UPDATE licenses SET status = 'refunded' WHERE key = ?").bind(row.key).run();
			await env.DB.prepare("DELETE FROM instances WHERE key = ?").bind(row.key).run();
		}
	}
	return json({ ok: true });
}

export default {
	async fetch(req, env) {
		const url = new URL(req.url);
		if (req.method === "OPTIONS") return new Response(null, { headers: { "access-control-allow-origin": "*", "access-control-allow-headers": "*", "access-control-allow-methods": "POST" } });
		if (url.pathname === "/health") return json({ ok: true });
		if (url.pathname === "/pro") return Response.redirect("https://vault-tidy.elab-studio.com/#pricing", 302);
		if (url.pathname === "/v1/license/by-transaction") return byTransaction(env, url.searchParams.get("txn"));
		if (req.method !== "POST") return json({ error: "Not found" }, 404);
		if (url.pathname === "/v1/paddle/webhook") return paddleWebhook(env, req);
		if (url.pathname === "/v1/license/recover") {
			let b;
			try {
				b = await req.json();
			} catch {
				return json({ error: "Bad request" }, 400);
			}
			return recover(env, b);
		}
		if (url.pathname === "/v1/license/activate" || url.pathname === "/v1/license/deactivate") {
			let b;
			try {
				b = await req.json();
			} catch {
				return json({ error: "Bad request" }, 400);
			}
			return url.pathname.endsWith("activate") && !url.pathname.endsWith("deactivate") ? activate(env, b) : deactivate(env, b);
		}
		const lic = await validateLicense(env, req.headers.get("x-license-key"), req.headers.get("x-instance-id"));
		if (!lic.ok) return json({ error: lic.error }, 401);
		let body;
		try {
			body = await req.json();
		} catch {
			return json({ error: "Bad request" }, 400);
		}
		if (url.pathname === "/v1/transcribe") {
			const audio = typeof body.audio === "string" ? body.audio : "";
			if (!audio || audio.length > MAX_CHUNK_B64) return json({ error: "Audio chunk missing or too large." }, 400);
			let bytes;
			try {
				bytes = b64ToBytes(audio);
			} catch {
				return json({ error: "Audio is not valid base64." }, 400);
			}
			const seconds = Math.max(1, Math.ceil((bytes.length - 44) / 32000));
			const aq = await useAudioQuota(env, lic.id, seconds);
			if (!aq.ok) return json({ error: "Daily transcription limit reached (3 hours). It resets at midnight UTC.", limit: "audio" }, 429);
			try {
				return json({ ...(await transcribe(env, body)), remainingSeconds: aq.remaining });
			} catch (e) {
				console.error(e);
				return json({ error: "The transcription service is busy. Please try again in a minute." }, 503);
			}
		}
		if (url.pathname === "/v1/rewrite" && String(body.text ?? "").length > REWRITE_MAX) return json({ error: `Select up to ${REWRITE_MAX} characters at a time.` }, 413);
		const q = await useQuota(env, lic.id);
		if (!q.ok) return json({ error: "Daily AI limit reached. It resets at midnight UTC.", limit: "ai" }, 429);
		if (lic.id !== "dev") delete body.debug;
		try {
			if (url.pathname === "/v1/tag-merges") return json({ ...(await tagMerges(env, body)), remaining: q.remaining });
			if (url.pathname === "/v1/suggest-tags") return json({ ...(await suggestTags(env, body)), remaining: q.remaining });
			if (url.pathname === "/v1/summarize") return json({ ...(await summarize(env, body)), remaining: q.remaining });
			if (url.pathname === "/v1/rewrite") return json({ ...(await rewrite(env, body)), remaining: q.remaining });
		} catch (e) {
			console.error(e);
			return json({ error: "The AI service is busy. Please try again in a minute." }, 503);
		}
		return json({ error: "Not found" }, 404);
	},
};
