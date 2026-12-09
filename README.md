# Vault Tidy

Clean up your Obsidian vault in minutes: rename, merge and delete tags, bulk-edit properties, and find & replace across every note. **Every change is previewed first and can be undone with one click.**

![Vault Tidy](https://vault-tidy.elab-studio.com/img/free-tags.png)

## Free features

- **Tag manager**: see every tag with usage counts, rename (nested tags follow), merge several tags into one, delete. Works on frontmatter `tags` and inline `#tags`, skips code blocks.
- **Duplicate tag finder**: spots tags that are probably the same (`#Book` / `#books`, `#to-read` / `#toread`, typos like `#produtivity`) and merges them in one go.
- **Properties**: rename or delete a property across the vault, replace a value (`status: wip` → `status: in-progress`), or set a property on every note in a folder. Your YAML formatting and key order are kept.
- **Find & replace**: plain text or regex (with `$1` groups), whole word, case, folder scope, skips code blocks by default.
- **Preview + undo**: a diff of every affected note before anything is written, untick the notes you want to keep, and undo any batch later from the History tab or the `Vault Tidy: Undo last change` command.

## Pro (optional, paid)

Pro adds AI tools that understand what your tags mean. No API key and nothing to set up.

- **AI duplicate finder**: finds synonyms, abbreviations and translations (`#ml` → `#machine-learning`, `#js` → `#javascript`, `#책` → `#book`) and double-checks every pair so related-but-different tags are left alone.
- **Tag untagged notes**: suggests 1–3 tags per note, using your existing tags first.

![Vault Tidy Pro](https://vault-tidy.elab-studio.com/img/pro-ai.png)

**Free daily trial:** without a key you can use the AI tools **3 times a day**. The AI tab and the settings show how many runs are left ("Free trial: 2 AI runs left today"); it resets at midnight UTC. When the trial is used up, Vault Tidy shows a dialog where you can get Pro or enter a key.

![Free trial counter in the AI tab](docs/trial.png)

Vault Tidy Pro is part of **E:LAB Pro**: one key also unlocks Pro in [Tapescript](https://github.com/didrod205/tapescript) (transcription) and [Tighten](https://github.com/didrod205/tighten) (AI grammar fixes). $4/month or $29/year, 30-day money-back guarantee. Get a license at https://vault-tidy.elab-studio.com/#pricing and paste the key in **Settings → Vault Tidy**. One license works on up to 3 devices, with up to 150 AI requests a day.

### Disclosures (required by Obsidian's developer policies)

- **Payment**: the AI features require a paid license after the free daily trial. Everything else is free forever.
- **Network use**: only when you use the AI tools, activate a key or click a Pro link. Requests go to the Vault Tidy API (`vault-tidy.elab-studio.com`, Cloudflare Workers AI). AI requests contain only tag names with counts, or the title and first 1,500 characters of the notes you chose to tag. Nothing is stored on the server and nothing is used for training. Payments and subscriptions are handled by Paddle.com (Merchant of Record).
- **Free trial**: trial requests carry a random install ID that Vault Tidy creates on first start and keeps in its plugin data; it is not linked to you. To enforce the daily limit the server keeps a per-day counter for that ID and for a one-way hash of your IP address; these counters contain no note content and are deleted after 2 days.
- **"Get Pro" links** open `vault-tidy.elab-studio.com/pro?src=vault-tidy&from=<place>` in your browser. The server counts clicks per day by plugin and link place only (no IP, no ID), then forwards you to the pricing page.
- **No telemetry**, no ads, no background requests, no access to files outside your vault. Undo snapshots are stored locally in the plugin folder (`history.json`) and can be cleared in settings. Privacy policy: https://vault-tidy.elab-studio.com/privacy/

## Install

Community plugins → search "Vault Tidy". Or download `main.js`, `manifest.json`, `styles.css` from the latest release into `.obsidian/plugins/vault-tidy/`.

## Development

```
npm install
npm test        # core text-transform tests
npm run build
```
