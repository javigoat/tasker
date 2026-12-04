# Tasker

A phone-first task app with Claude built in:
- **Brain dump → tasks**: type or ramble, Claude turns it into clean tasks with priorities, due dates and steps
- **Break down**: split any task into small next steps
- **Plan my day**: Claude picks today's list, must-dos first
- **Free time list**: take-it-or-leave-it stuff (sell the spare fridge). Hidden from Today; ▶ Do today pulls one in
- **Maybe list**: ideas you're unsure about. ✨ Think it through writes a quick why / why not / effort / first step into the notes; then Commit or Drop it
- **Done history**: completed tasks grouped by day, with today / 7-day / all-time counts
- **Claude manages your list**: connect it to Claude (chat or Claude Code) and say "add X", "what's on today?", "mark the CV done"

`docs/` is the app (GitHub Pages). `worker/` is a free Cloudflare Worker that holds your Anthropic key, stores tasks so they sync across devices, and serves the Claude connector.

## Setup (about 15 minutes)

1. **GitHub**: create a public repo `javigoat/tasker` and upload everything in this folder.
2. **Anthropic key**: console.anthropic.com → API Keys → create one.
3. **Cloudflare** (free account at dash.cloudflare.com):
   1. Storage & Databases → KV → Create namespace `tasker-tasks`. Copy its ID into `worker/wrangler.toml` (replace `PASTE_KV_NAMESPACE_ID_HERE`) and commit.
   2. Workers & Pages → Create → Import a repository → pick `tasker`, set **root directory** to `worker`, deploy.
   3. In the new Worker → Settings → Variables and Secrets, add two **Secrets**:
      - `ANTHROPIC_API_KEY` = your key
      - `APP_TOKEN` = a long random password (e.g. 40 random letters/numbers). Treat it like a password.
   4. Note the Worker URL, e.g. `https://tasker.<you>.workers.dev`. Opening it should show `{"ok":true}`.
4. **GitHub Pages**: repo Settings → Pages → Deploy from branch → `main`, folder `/docs`. Your app: `https://javigoat.github.io/tasker/`.
5. **Open the app** → gear icon → paste the Worker URL and APP_TOKEN → Test → Save. On iPhone: Share → Add to Home Screen.
6. **Connect Claude**:
   - claude.ai: Settings → Connectors → Add custom connector → URL `https://tasker.<you>.workers.dev/mcp/<APP_TOKEN>`
   - Claude Code: `claude mcp add --transport http tasker https://tasker.<you>.workers.dev/mcp/<APP_TOKEN>`

The connector URL contains your token, so don't share it. To revoke access, change `APP_TOKEN` in Cloudflare and update the app + connector.

## Notes
- Model is set by `MODEL` in `wrangler.toml` (default `claude-haiku-5-5`, fast and cheap — fractions of a cent per tap). Swap to `claude-sonnet-5-5` for smarter planning.
- Without the Worker configured, the app still works as a local-only list; the ✨ buttons need the Worker.
- Tasks sync on open, every minute, and on every change. Edits merge per task (newest wins).
