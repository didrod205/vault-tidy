import { Notice, Plugin, PluginSettingTab, Setting, App, Modal, normalizePath } from "obsidian";
import { TidyView, VIEW_TYPE } from "./ui/view";
import { HistoryStore, Plan, applyPlan, undoBatch, HistoryBatch } from "./engine";
import { previewPlan, promptText } from "./ui/modals";
import { Auth, License, activateLicense, deactivateLicense, buyUrl, newTrialId, ProError, TRIAL_RUNS, utcDay } from "./pro/api";

interface Settings {
	license: License | null;
	aiAllowNewTags: boolean;
	trialId: string;
	trialDay: string;
	trialLeft: number;
}

const DEFAULTS: Settings = { license: null, aiAllowNewTags: true, trialId: "", trialDay: "", trialLeft: TRIAL_RUNS };

export default class VaultTidyPlugin extends Plugin {
	settings: Settings = DEFAULTS;
	history!: HistoryStore;

	async onload() {
		await this.loadSettings();
		if (!this.settings.trialId) {
			this.settings.trialId = newTrialId();
			await this.saveSettings();
		}
		this.history = new HistoryStore(this.app, normalizePath(`${this.manifest.dir}/history.json`));
		await this.history.load();

		this.registerView(VIEW_TYPE, (leaf) => new TidyView(leaf, this));
		this.addRibbonIcon("sparkles", "Open Vault Tidy", () => this.openView());
		this.addCommand({ id: "open", name: "Open", callback: () => this.openView() });
		this.addCommand({
			id: "undo-last",
			name: "Undo last change",
			callback: async () => {
				const last = this.history.list().find((b) => !b.undone);
				if (!last) return new Notice("Nothing to undo.");
				await this.undo(last);
			},
		});
		this.addSettingTab(new TidySettingTab(this.app, this));
	}

	async openView() {
		let leaf = this.app.workspace.getLeavesOfType(VIEW_TYPE)[0];
		if (!leaf) {
			leaf = this.app.workspace.getRightLeaf(false) ?? this.app.workspace.getLeaf(true);
			await leaf.setViewState({ type: VIEW_TYPE, active: true });
		}
		await this.app.workspace.revealLeaf(leaf);
	}

	refreshViews() {
		this.app.workspace.getLeavesOfType(VIEW_TYPE).forEach((l) => (l.view as TidyView).render());
	}

	isPro(): boolean {
		return !!this.settings.license?.instanceId;
	}

	buyUrl(from: string): string {
		return buyUrl(from);
	}

	/** Free trial AI runs left today (UTC), as last reported by the server. */
	get trialLeft(): number {
		return this.settings.trialDay === utcDay() ? this.settings.trialLeft : TRIAL_RUNS;
	}

	trialText(): string {
		const n = this.trialLeft;
		return n > 0 ? `Free trial: ${n} AI run${n === 1 ? "" : "s"} left today` : "Free trial used up for today";
	}

	auth(): Auth {
		const l = this.settings.license;
		return l?.instanceId ? { key: l.key, instanceId: l.instanceId } : { trialId: this.settings.trialId };
	}

	async setTrialLeft(n: number) {
		this.settings.trialDay = utcDay();
		this.settings.trialLeft = Math.max(0, n);
		await this.saveSettings();
	}

	/** Free users: true if a trial run is left, otherwise shows the upgrade dialog. */
	canRunAi(): boolean {
		if (this.isPro() || this.trialLeft > 0) return true;
		this.upgrade(`You have used today's free trial (${TRIAL_RUNS} AI runs). It comes back tomorrow (midnight UTC). Vault Tidy Pro gives you up to 150 AI requests a day. All other tools stay free.`, "limit");
		return false;
	}

	upgrade(reason: string, from = "button") {
		new UpgradeModal(this.app, this, reason, from).open();
	}

	/** Handles an AI error. Returns true if it was shown. */
	handleProError(e: unknown) {
		if (e instanceof ProError && e.status === 429 && (e.limit === "trial" || e.limit === "trial_busy")) {
			if (e.limit === "trial") void this.setTrialLeft(e.trial?.remaining ?? 0);
			this.upgrade(e.message + " All other tools stay free.", "limit");
		} else new Notice(e instanceof ProError ? e.message : "AI request failed: " + (e as Error).message);
	}

	async promptActivate() {
		const key = await promptText(this.app, "Activate Vault Tidy Pro", "License key", "", "VT-XXXXX-XXXXX-XXXXX-XXXXX");
		if (!key) return;
		try {
			const name = `obsidian-${this.app.vault.getName()}-${Math.random().toString(36).slice(2, 8)}`;
			this.settings.license = await activateLicense(key, name);
			await this.saveSettings();
			new Notice("Vault Tidy Pro activated. Thank you!");
			this.refreshViews();
		} catch (e) {
			new Notice(e instanceof ProError ? e.message : "Could not reach the license server.");
		}
	}

	/** Preview → apply → record history. */
	async run(plan: Plan) {
		const items = await previewPlan(this.app, plan);
		if (!items || !items.length) return;
		const { result, done } = await applyPlan(this.app, items);
		if (done.length) {
			await this.history.push({ id: String(Date.now()), time: Date.now(), title: plan.title, items: done });
		}
		const msg = `Updated ${result.applied} note${result.applied === 1 ? "" : "s"}.` + (result.conflicts.length ? ` ${result.conflicts.length} skipped because they changed meanwhile.` : "");
		new Notice(msg);
		window.setTimeout(() => this.refreshViews(), 400);
	}

	async undo(b: HistoryBatch) {
		const r = await undoBatch(this.app, b);
		b.undone = true;
		await this.history.save();
		new Notice(`Undid “${b.title}” in ${r.applied} note${r.applied === 1 ? "" : "s"}.` + (r.conflicts.length ? ` ${r.conflicts.length} were edited since and left as they are.` : ""));
		window.setTimeout(() => this.refreshViews(), 400);
	}

	async loadSettings() {
		this.settings = Object.assign({}, DEFAULTS, (await this.loadData()) as Partial<Settings> | null);
	}
	async saveSettings() {
		await this.saveData(this.settings);
	}
}

class TidySettingTab extends PluginSettingTab {
	constructor(app: App, private plugin: VaultTidyPlugin) {
		super(app, plugin);
	}
	display() {
		const { containerEl } = this;
		containerEl.empty();
		const lic = this.plugin.settings.license;
		new Setting(containerEl)
			.setName("Pro license")
			.setDesc(lic ? `Active${lic.email ? " · " + lic.email : ""}` : "Unlock the AI tools. One license works on up to 3 devices.")
			.addButton((b) =>
				lic
					? b.setButtonText("Deactivate on this device").onClick(async () => {
							await deactivateLicense(lic);
							this.plugin.settings.license = null;
							await this.plugin.saveSettings();
							this.display();
							this.plugin.refreshViews();
						})
					: b
							.setButtonText("Enter license key")
							.setCta()
							.onClick(async () => {
								await this.plugin.promptActivate();
								this.display();
							}),
			)
			.addExtraButton((b) => b.setIcon("external-link").setTooltip("Get Pro").onClick(() => window.open(buyUrl("settings"))));
		if (!lic) containerEl.createEl("p", { cls: "vt-muted vt-trial", text: `${this.plugin.trialText()} (no key needed, resets at midnight UTC). Open the AI tab in the Vault Tidy panel to try it.` });
		new Setting(containerEl)
			.setName("Clear history")
			.setDesc("Removes saved undo snapshots (stored in the plugin folder).")
			.addButton((b) =>
				b.setButtonText("Clear").onClick(async () => {
					this.plugin.history.list().splice(0);
					await this.plugin.history.save();
					new Notice("History cleared.");
				}),
			);
	}
}

class UpgradeModal extends Modal {
	constructor(app: App, private plugin: VaultTidyPlugin, private reason: string, private from = "button") {
		super(app);
	}
	onOpen() {
		const c = this.contentEl;
		this.titleEl.setText(this.from === "limit" ? "Free trial used up for today" : "This is a Vault Tidy Pro feature");
		c.addClass("vt-upgrade");
		c.createEl("p", { text: this.reason });
		const ul = c.createEl("ul");
		[
			"AI duplicate finder for synonyms, abbreviations and translations",
			"Suggest tags for untagged notes, using the tags you already have",
			"Up to 150 AI requests a day, no API key needed",
			"The same key also unlocks Pro in Tapescript, Tighten, Paste Kit and Mindline",
		].forEach((t) => ul.createEl("li", { text: t }));
		c.createEl("p", { cls: "vt-muted", text: "$29/year ($2.42 a month) or $4/month. 30-day money-back guarantee, cancel anytime. Your key appears right after checkout." });
		new Setting(c)
			.addButton((b) =>
				b.setButtonText("I have a key").onClick(() => {
					this.close();
					void this.plugin.promptActivate();
				}),
			)
			.addButton((b) =>
				b
					.setButtonText("See plans")
					.setCta()
					.onClick(() => {
						window.open(buyUrl(this.from));
						this.close();
					}),
			);
	}
	onClose() {
		this.contentEl.empty();
	}
}
