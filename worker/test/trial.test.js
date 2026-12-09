import test from "node:test";
import assert from "node:assert/strict";
import { TRIAL, trialCheck, trialCommit, trialStatus, slug, TRIAL_ID_RE } from "../index.js";

function mem() {
	const m = new Map();
	return {
		m,
		async get(day, scope, k) { return m.get(`${day}|${scope}|${k}`) ?? 0; },
		async add(day, scope, k, n) { const key = `${day}|${scope}|${k}`; m.set(key, Math.max(0, (m.get(key) ?? 0) + n)); },
	};
}
const base = { day: "2026-12-09", plugin: "vault-tidy", kind: "ai", amount: 1, install: "A", ip: "IP1" };
async function use(store, q) { const c = await trialCheck(store, q); if (c.ok) await trialCommit(store, q); return c; }

test("per-install limit: 3 AI runs then rejected", async () => {
	const s = mem();
	const r = [];
	for (let i = 0; i < 4; i++) r.push(await use(s, base));
	assert.deepEqual(r.map((x) => x.ok), [true, true, true, false]);
	assert.deepEqual(r.map((x) => x.remaining), [2, 1, 0, 0]);
	assert.equal(r[3].reason, "install");
});

test("new day resets the install quota", async () => {
	const s = mem();
	for (let i = 0; i < 3; i++) await use(s, base);
	assert.equal((await use(s, { ...base, day: "2026-12-10" })).ok, true);
});

test("plugins are counted separately", async () => {
	const s = mem();
	for (let i = 0; i < 3; i++) await use(s, base);
	assert.equal((await use(s, { ...base, plugin: "tighten" })).ok, true);
	assert.equal((await use(s, { ...base, plugin: "tapescript" })).ok, true);
	assert.equal((await use(s, { ...base, plugin: "tapescript" })).ok, true);
	assert.equal((await use(s, { ...base, plugin: "tapescript" })).reason, "install"); // 2 summaries
});

test("IP limit: new install ids from the same IP stop at 3x", async () => {
	const s = mem();
	let ok = 0, last;
	for (let i = 0; i < 20; i++) { last = await use(s, { ...base, install: "X" + i }); if (last.ok) ok++; }
	assert.equal(ok, 3 * TRIAL.ipFactor);
	assert.equal(last.reason, "ip");
	assert.equal((await use(s, { ...base, install: "fresh", ip: "IP2" })).ok, true);
});

test("global cap answers busy", async () => {
	const s = mem();
	await s.add(base.day, "g:calls", "all", TRIAL.globalCalls);
	const c = await trialCheck(s, base);
	assert.equal(c.ok, false);
	assert.equal(c.reason, "busy");
});

test("audio: seconds are counted, a piece longer than what is left is refused", async () => {
	const s = mem();
	const q = { ...base, plugin: "tapescript", kind: "audio", amount: 120 };
	for (let i = 0; i < 5; i++) assert.equal((await use(s, q)).ok, true); // 600 s
	const c = await use(s, { ...q, amount: 1 });
	assert.equal(c.ok, false);
	assert.equal(c.remaining, 0);
	const s2 = mem();
	await use(s2, { ...q, amount: 500 });
	const c2 = await use(s2, { ...q, amount: 120 });
	assert.equal(c2.ok, false);
	assert.equal(c2.remaining, 100);
	assert.equal(await s2.get(base.day, "g:audio", "all"), 500);
});

test("refund on AI failure gives the run back but keeps the global call", async () => {
	const s = mem();
	await use(s, base);
	await trialCommit(s, base, -1);
	const st = await trialStatus(s, base);
	assert.equal(st.ai.remaining, 3);
	assert.equal(await s.get(base.day, "g:calls", "all"), 1);
});

test("status reports remaining per kind", async () => {
	const s = mem();
	await use(s, { ...base, plugin: "tapescript", kind: "audio", amount: 90 });
	const st = await trialStatus(s, { ...base, plugin: "tapescript" });
	assert.equal(st.audio.remaining, 510);
	assert.equal(st.ai.remaining, 2);
	assert.equal(st.busy, false);
});

test("slug and trial id validation", () => {
	assert.equal(slug("Tighten", "x"), "tighten");
	assert.equal(slug("a b<script>", "direct"), "direct");
	assert.equal(slug(undefined, "none"), "none");
	assert.ok(TRIAL_ID_RE.test("3f2b9c1e-8a7d-4e2f-9b1a-0c6d5e4f3a21"));
	assert.ok(!TRIAL_ID_RE.test("short"));
});
