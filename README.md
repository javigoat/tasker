# Tasker

A phone-first, arcade-styled task app that Claude can run for you (neon theme, particle bursts, combos, level-up screen and 8-bit sounds — mute in the Reward Shop):
- **Brain dump → tasks**: type or ramble, Claude turns it into clean tasks with priorities, due dates and steps
- **Break down**: split any task into small next steps
- **Plan my day**: Claude picks today's list, must-dos first
- **Projects**: big goals made of steps, where steps can have their own steps (Get attending job → Texas license → fingerprints → book appointment). Each project shows progress, target date and the next step; ☀ pulls the next step into today; finishing a project earns +10 XP. Each project has its own Plan / Free time / Maybe / Done tabs (progress counts only the Plan), and its steps sort Smart (dates, then priority), by Priority, or Custom — drag ≡ or use ↑ ↓ ⇥ ⇤. Move any step to another project, turn it into its own project, or merge projects
- **Tasks tab** also lists each project's next step
- **Estimated dates & Roadmap**: every Plan step without a date gets an estimate (≈) from its points and the project's pace (auto from your last 4 weeks, or set by hand); the project shows its estimated finish vs. target. Switch a project to 🗺 Roadmap for a tappable timeline with months, a Today line, the next step, the target and possible (maybe) additions
- **Waiting steps**: mark steps that depend on someone else (board approval, mail, processing) with a wait time. They use calendar time instead of your pace, count from when the previous step finished, and hold up the steps after them, so estimates stay realistic
- **Free time list**: take-it-or-leave-it stuff (sell the spare fridge). Hidden from Today; ▶ Do today pulls one in
- **Maybe list**: ideas you're unsure about. Ask Claude to think one through and it writes a quick why / why not / effort / first step into the notes; then Commit or Drop it
- **Days**: flip between days with ‹ › (or swipe), schedule any task with “Do on”, ⏭ pushes a task to the next day; unfinished tasks roll over to today
- **Undated tasks**: the Tasks tab groups everything into Overdue, Today, Upcoming and No date
- **Game**: every task has an effort cost (⚡1 quick, 2 ~30m, 3 ~1h, 5 big). Finishing earns XP and diamonds 💎, levels you up, and builds a daily streak. Set a daily points goal and spend diamonds on rewards you define (tap the level card)
- **Log past completions**: forgot to check something off? Open it and use “Mark it done on…” (Yesterday, 2 days ago, or any date), fix a finished task's completion date, or go back to a past day and log what you did. It counts toward that day's history, XP and streak
- **Done history**: completed tasks grouped by day, with today / 7-day / all-time counts
- **Claude manages your list**: connect it to Claude (chat or Claude Code) and say "add X", "what's on today?", "mark the CV done"

`docs/` is the app (GitHub Pages). `worker/` is a free Cloudflare Worker that holds your Anthropic key, stores tasks so they sync across devices, and serves the Claude connector.

## How Claude fits in (no API costs)

By default, the app has **no in-app AI**. Instead, you connect Tasker to Claude as a connector, and Claude does the thinking on your regular Claude plan. Say things like:
- "Add to Tasker: renew DEA by Friday, maybe sell the garage fridge, thinking about a sports med cert"
- "Plan my day in Tasker, I'm post-call with 2 free hours"
- "Break down 'finish CV' in Tasker"
- "Think through the sports med cert idea in my Tasker maybe list"

Changes show up in the app automatically. The Worker only stores tasks, which fits Cloudflare's free tier.

Optional: add an `ANTHROPIC_API_KEY` secret to the Worker later to turn on the ✨ buttons inside the app (pay-per-use API credits).

## Setup (about 15 minutes)

1. **GitHub Pages**: repo Settings → Pages → Deploy from branch → `main`, folder `/docs`. Your app: `https://javigoat.github.io/tasker/`.
2. **Cloudflare** (free account at dash.cloudflare.com):
   1. Storage & Databases → KV → Create namespace `tasker-tasks`. Put its ID in `worker/wrangler.toml` (replace `PASTE_KV_NAMESPACE_ID_HERE`) and commit.
   2. Workers & Pages → Create → Import a repository → pick `tasker`, set **root directory** to `worker`, deploy.
   3. In the new Worker → Settings → Variables and Secrets, add a **Secret** `APP_TOKEN` = a long random password (e.g. 40 random letters/numbers). Treat it like a password.
   4. Note the Worker URL, e.g. `https://tasker.<you>.workers.dev`. Opening it should show `{"ok":true}`.
3. **Open the app** → gear icon → paste the Worker URL and APP_TOKEN → Test → Save. On iPhone: Share → Add to Home Screen.
4. **Connect Claude**:
   - claude.ai: Settings → Connectors → Add custom connector → URL `https://tasker.<you>.workers.dev/mcp/<APP_TOKEN>`
   - Claude Code: `claude mcp add --transport http tasker https://tasker.<you>.workers.dev/mcp/<APP_TOKEN>`

The connector URL contains your token, so don't share it. To revoke access, change `APP_TOKEN` in Cloudflare and update the app + connector.

## Notes
- If you turn on in-app AI, the model is set by `MODEL` in `wrangler.toml` (default `claude-haiku-5-5`, fast and cheap — fractions of a cent per tap). Swap to `claude-sonnet-5-5` for smarter planning.
- Without the Worker configured, the app still works as a local-only list on that device.
- Tasks sync on open, every minute, and on every change. Edits merge per task (newest wins).
