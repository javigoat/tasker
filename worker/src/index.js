// Tasker Worker: task storage (KV), Claude AI proxy, and an MCP connector.
// Secret: APP_TOKEN. Optional secret: ANTHROPIC_API_KEY (turns on the in-app ✨ buttons; costs API credits).
// Without it, Claude does the thinking through the MCP connector on your regular Claude plan.
// KV binding: TASKS. Optional var: MODEL.

const KEY = "tasks";
const TOMBSTONE_TTL = 30 * 864e5; // purge deleted tasks after 30 days

const cors = (h = {}) => ({
  ...h,
  "access-control-allow-origin": "*",
  "access-control-allow-headers": "authorization,content-type,mcp-protocol-version,mcp-session-id",
  "access-control-allow-methods": "GET,PUT,POST,OPTIONS",
});
const json = (d, s = 200) =>
  new Response(JSON.stringify(d), { status: s, headers: cors({ "content-type": "application/json" }) });

function safeEq(a = "", b = "") {
  if (!a || !b || a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

// ---------- storage ----------
async function load(env) {
  return (await env.TASKS.get(KEY, "json")) || { tasks: [] };
}
function merge(a = [], b = []) {
  const m = new Map();
  for (const t of [...a, ...b]) {
    if (!t || typeof t.id !== "string") continue;
    const cur = m.get(t.id);
    if (!cur || (t.updatedAt || 0) > (cur.updatedAt || 0)) m.set(t.id, t);
  }
  const cutoff = Date.now() - TOMBSTONE_TTL;
  return [...m.values()].filter((t) => !(t.deleted && (t.updatedAt || 0) < cutoff));
}
async function save(env, tasks) {
  const data = { tasks, savedAt: Date.now() };
  await env.TASKS.put(KEY, JSON.stringify(data));
  return data;
}
async function mutate(env, fn) {
  const data = await load(env);
  const out = fn(data.tasks);
  await save(env, data.tasks);
  return out;
}
function newTask(p) {
  const now = Date.now();
  return {
    id: crypto.randomUUID(), title: "", notes: "", done: false, priority: 2, due: null,
    parentId: null, list: "active", day: null, points: 1, order: now, createdAt: now, updatedAt: now, ...p,
  };
}

// ---------- Claude ----------
async function claude(env, system, user, tool) {
  if (!env.ANTHROPIC_API_KEY) throw new Error("In-app AI is off (no API key). Ask Claude through the Tasker connector instead.");
  const r = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "x-api-key": env.ANTHROPIC_API_KEY,
      "anthropic-version": "2023-06-01",
      "content-type": "application/json",
    },
    body: JSON.stringify({
      model: env.MODEL || "claude-haiku-5-5",
      max_tokens: 2048,
      system,
      tools: [tool],
      tool_choice: { type: "tool", name: tool.name },
      messages: [{ role: "user", content: user }],
    }),
  });
  if (!r.ok) throw new Error(`Claude API ${r.status}: ${(await r.text()).slice(0, 300)}`);
  const d = await r.json();
  const b = (d.content || []).find((c) => c.type === "tool_use");
  if (!b) throw new Error("Claude returned no structured result");
  return b.input;
}

const BASE =
  "You help a busy family medicine resident manage tasks. Be concrete and brief. " +
  "Task titles start with a verb and are under 70 characters. Priority: 1 = high, 2 = normal, 3 = low.";

async function aiDump(env, body) {
  const { text = "", today, existing = [] } = body;
  if (!text.trim()) throw new Error("Nothing to organize");
  return claude(
    env,
    `${BASE} Turn a messy brain dump into clean, deduplicated tasks. Skip anything already in the existing list. ` +
      `Resolve relative dates ("Friday", "next week") to YYYY-MM-DD using today's date; omit due if none implied. ` +
      `Add short subtasks only when a task clearly has several steps. ` +
      `Sort each task into a list: "active" = real tasks to get done; "someday" = low-stakes, take-it-or-leave-it things to do only with free time (e.g. selling a spare fridge); ` +
      `"maybe" = things the user is unsure they even want to do (e.g. "might apply for a certification"). Use the user's wording as the cue.`,
    `Today is ${today}.\nExisting tasks:\n${existing.slice(0, 200).map((t) => "- " + t).join("\n") || "(none)"}\n\nBrain dump:\n${text.slice(0, 8000)}`,
    {
      name: "save_tasks",
      description: "Save the organized tasks",
      input_schema: {
        type: "object",
        properties: {
          tasks: {
            type: "array",
            items: {
              type: "object",
              properties: {
                title: { type: "string" },
                notes: { type: "string" },
                priority: { type: "integer", enum: [1, 2, 3] },
                due: { type: "string", description: "YYYY-MM-DD" },
                subtasks: { type: "array", items: { type: "string" } },
                points: { type: "integer", enum: [1, 2, 3, 5], description: "Effort: 1 quick (<15 min), 2 ~30 min, 3 ~1 hr, 5 half day+" },
                list: { type: "string", enum: ["active", "someday", "maybe"] },
              },
              required: ["title", "priority", "list", "points"],
            },
          },
        },
        required: ["tasks"],
      },
    }
  );
}

async function aiBreakdown(env, body) {
  const { title = "", notes = "" } = body;
  if (!title.trim()) throw new Error("No task given");
  return claude(
    env,
    `${BASE} Break a task into 3-7 small, concrete next steps, each doable in one sitting, in order.`,
    `Task: ${title}\nNotes: ${notes || "(none)"}`,
    {
      name: "save_steps",
      description: "Save the steps",
      input_schema: {
        type: "object",
        properties: { steps: { type: "array", items: { type: "string" } } },
        required: ["steps"],
      },
    }
  );
}

async function aiPlan(env, body) {
  const { tasks = [], today, context = "" } = body;
  if (!tasks.length) throw new Error("No open tasks to plan");
  const out = await claude(
    env,
    `${BASE} Plan the user's day. Pick a realistic list (at most 7) from their open tasks, ordered as they should be done. ` +
      `Tasks marked [free-time] are optional; include one only if the context suggests spare time, and never as a must-do. ` +
      `The first 3 are the must-dos. Weigh due dates, priority, and the user's context. ` +
      `Write a 1-2 sentence message explaining the plan.`,
    `Today is ${today}.\nContext: ${context || "(none given)"}\n\nOpen tasks (id | title | priority | due):\n` +
      tasks.slice(0, 150).map((t) => `${t.id} | ${t.list === "someday" ? "[free-time] " : ""}${t.title} | ${t.priority} | ${t.due || "-"}`).join("\n"),
    {
      name: "save_plan",
      description: "Save today's plan",
      input_schema: {
        type: "object",
        properties: {
          today_ids: { type: "array", items: { type: "string" }, description: "Task ids in order, must-dos first" },
          message: { type: "string" },
        },
        required: ["today_ids", "message"],
      },
    }
  );
  const valid = new Set(tasks.map((t) => t.id));
  out.today_ids = (out.today_ids || []).filter((id) => valid.has(id)).slice(0, 7);
  return out;
}

async function aiThink(env, body) {
  const { title = "", notes = "" } = body;
  if (!title.trim()) throw new Error("No idea given");
  return claude(
    env,
    `${BASE} The user parked an idea they're unsure they even want to do. Help them decide without pushing. ` +
      `Be specific to the idea; no generic advice. Plain text, no markdown headers.`,
    `Idea: ${title}\nTheir notes so far: ${notes || "(none)"}`,
    {
      name: "save_thoughts",
      description: "Save a short decision brief",
      input_schema: {
        type: "object",
        properties: {
          why: { type: "string", description: "Best reason to do it, one line" },
          why_not: { type: "string", description: "Best reason to skip it, one line" },
          effort: { type: "string", description: "Rough time/cost, one line" },
          first_step: { type: "string", description: "Smallest step to test interest, one line" },
          question: { type: "string", description: "One question that would settle it" },
        },
        required: ["why", "why_not", "effort", "first_step", "question"],
      },
    }
  );
}

// ---------- MCP connector ----------
const MCP_INSTRUCTIONS = [
  "Tasker is the user's personal task list (a busy family medicine resident). Call list_tasks before editing so you have ids.",
  "Lists: active = real to-dos; someday = 'Free time', low-stakes take-it-or-leave-it things; maybe = ideas they're unsure they want to do.",
  "Dates: 'day' is when the user plans to do a task (schedules it on that day's view); 'due' is a deadline. Both are YYYY-MM-DD resolved from today's date. Undated tasks have neither.",
  "Points are the task's effort cost and earn XP when done: 1 = quick (<15 min), 2 = ~30 min, 3 = ~1 hour, 5 = half a day or more. Always set points when adding tasks.",
  "Brain dump: turn their messy text into clean tasks (verb-first titles under 70 chars, priority 1 high / 2 normal / 3 low), sort each into a list by how they describe it, skip duplicates, and add them with add_tasks. Use 'day' only when they say when they'll do it. Add subtasks with parent_id only when a task clearly has several steps.",
  "Break down: add 3-7 small ordered steps with add_tasks using parent_id, each with points.",
  "Plan a day: list open and someday tasks, pick a realistic list (at most 7, must-dos first, free-time items only if they have spare time), call plan_day (pass date for days other than today), then explain the plan in 1-2 sentences.",
  "Think it through (maybe items): write a short brief — why, why not, effort, smallest first step, one deciding question — and save it with update_task notes (append; keep existing notes).",
  "Projects are big multi-step goals (e.g. launch an app, get an attending job). Create one with add_project, then add its steps with add_tasks using project_id (or project with the project's name); steps can have their own steps via parent_id (any depth), e.g. Get job → Texas license → each license step. Give every step points. Leaf steps are the actionable ones. Use list_projects to see progress and next steps, and list_tasks with project_id to see a project's full tree. Mark a project done with update_project done=true (+10 XP bonus). Projects have their own Plan / Free time / Maybe: a project step's list puts it in one (e.g. an unsure Moonward feature idea = add_tasks with the project and list maybe); progress and the next step count only Plan steps. Step order follows the project's sort (smart, priority or custom); reorder with update_task after_id, nest or un-nest with parent_id. To split a step into its own project: add_project, move each of its sub-steps with update_task project_id, then delete the old step. Merge with update_project merge_into. Plan steps without a day/due get estimated dates (eta≈) from the project's pace; set day/due to pin a date. Points measure the user's effort only: for steps that depend on someone else (board approvals, verifications, mail, background checks, processing queues, shipping) set wait_days to a realistic duration (look it up if unsure) — the wait counts from when the previous step finished and holds up the steps after it in the same list. Put a waiting chain under its own parent step so other work can continue in parallel.",
  "If they say they already did something on an earlier day (forgot to check it off), use done_on with that date so it lands in that day's history and keeps their streak; for new things they did, add_tasks with done_on. ",
  "get_stats shows level, XP, streak and diamonds (💎, spent on rewards) if they ask how they're doing.",
  "Keep replies short and confirm what changed.",
].join(" ");
const PRI = { 1: "high", 2: "normal", 3: "low" };
const POINTS = [1, 2, 3, 5];
const L = (t) => t.list || "active";
const isTask = (t) => t && !t.deleted && !t.kind;
const okDate = (s) => typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s);
function localDate(env, ts = Date.now()) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: env.TZ || "America/Chicago", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(ts));
}
function prevDay(s) {
  const d = new Date(s + "T12:00:00Z"); d.setUTCDate(d.getUTCDate() - 1); return d.toISOString().slice(0, 10);
}
function onDay(t, date, today) {
  if (t.done || L(t) !== "active") return false;
  const day = t.day || (t.today ? today : null);
  if (date === today) return (day && day <= today) || (!day && t.due && t.due <= today);
  return day === date || (!day && t.due === date);
}

const isProject = (r) => r && !r.deleted && r.kind === "project";
// lets Claude name a project ("Launch Moonward") instead of needing its id
function projectByName(records, name) {
  const q = String(name || "").trim().toLowerCase(); if (!q) return null;
  const open = records.filter((r) => isProject(r) && !r.done);
  const hit = open.filter((p) => p.title.toLowerCase() === q);
  const fuzzy = hit.length ? hit : open.filter((p) => p.title.toLowerCase().includes(q) || q.includes(p.title.toLowerCase()));
  if (fuzzy.length === 1) return fuzzy[0].id;
  if (!fuzzy.length) throw new Error(`No open project named "${name}". Call list_projects.`);
  throw new Error(`"${name}" matches several projects: ${fuzzy.map((p) => p.title).join(", ")}. Use project_id.`);
}
function projectOf(t, byId) {
  let cur = t, guard = 0;
  while (cur && guard++ < 20) { if (cur.projectId) return cur.projectId; cur = cur.parentId ? byId.get(cur.parentId) : null; }
  return null;
}
// Step ordering inside a project: smart (dates, then priority), priority, or custom (manual).
const effDate = (t) => t.day || t.due || "9999-99-99";
const SORTS = {
  smart: (a, b) => effDate(a).localeCompare(effDate(b)) || (a.priority || 2) - (b.priority || 2) || (a.order || 0) - (b.order || 0),
  priority: (a, b) => (a.priority || 2) - (b.priority || 2) || effDate(a).localeCompare(effDate(b)) || (a.order || 0) - (b.order || 0),
  custom: (a, b) => (a.order || 0) - (b.order || 0),
};
const sortOf = (p) => SORTS[p && p.sort] || SORTS.smart;
function projectSummary(p, records) {
  const byId = new Map(records.map((r) => [r.id, r]));
  const mine = records.filter((t) => isTask(t) && projectOf(t, byId) === p.id);
  const cmp = sortOf(p);
  const kids = (id) => mine.filter((t) => t.parentId === id).sort(cmp);
  const roots = () => mine.filter((t) => t.projectId === p.id && !t.parentId).sort(cmp);
  // Progress and next step count only the Plan (active list); Free time / Maybe steps are extras.
  const plan = mine.filter((t) => L(t) === "active");
  const hasKids = new Set(plan.map((t) => t.parentId).filter(Boolean));
  const leaves = plan.filter((t) => !hasKids.has(t.id));
  const total = leaves.reduce((s, t) => s + (t.points || 1), 0), done = leaves.filter((t) => t.done).reduce((s, t) => s + (t.points || 1), 0);
  // Next step: first open step you can act on. A pending waiting step holds up the steps after it in its list.
  let next = null, waiting = [];
  const walk = (list) => {
    for (const t of list) {
      if (next) return "found";
      if (t.done || L(t) !== "active") continue;
      const k = kids(t.id).filter((x) => L(x) === "active");
      if (k.length) { if (walk(k) === "found") return "found"; continue; }   // a stuck sub-chain doesn't hold up siblings
      if ((t.wait || 0) > 0) { waiting.push(t); return "blocked"; }
      next = t; return "found";
    }
    return null;
  };
  walk(roots());
  const extras = { someday: mine.filter((t) => !t.done && L(t) === "someday").length, maybe: mine.filter((t) => !t.done && L(t) === "maybe").length };
  return { mine, kids, roots, leaves, total, done, pct: total ? Math.round((done / total) * 100) : 0, next, waiting, extras };
}
// Estimated completion dates for a project's Plan steps.
// Pace (points/week) = the project's own recent pace (last 28 days), at least 5, unless set on the project.
function addDaysStr(s, n) { const d = new Date(s + "T12:00:00Z"); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); }
function daysFrom(a, b) { return Math.round((new Date(b + "T12:00:00Z") - new Date(a + "T12:00:00Z")) / 864e5); }
function projectPace(p, sum) {
  if (p.pace > 0) return p.pace;
  const since = Date.now() - 28 * 864e5;
  const recent = sum.mine.filter((t) => t.done && (t.doneAt || 0) > since).reduce((s, t) => s + (t.points || 1), 0);
  return Math.max(5, Math.round(recent / 4));
}
// Waiting steps (wait = calendar days, e.g. a board approval) don't use the pace; their clock starts when the
// step before them finished. A pending waiting step holds up the steps after it in the same list.
const isWait = (t) => (t.wait || 0) > 0;
function estimateProject(p, records, env) {
  const sum = projectSummary(p, records), today = localDate(env), pace = projectPace(p, sum), perDay = pace / 7, eta = new Map();
  let cursor = 0, finish = null;
  const maxD = (a, b) => (!a ? b : !b ? a : a > b ? a : b);
  const group = (list, start) => {
    let prevAll = start, prevWait = start, latest = null;
    for (const t of list) {
      if (L(t) !== "active") continue;
      const f = visit(t, isWait(t) ? prevAll : prevWait);
      prevAll = maxD(prevAll, f);
      if (isWait(t)) prevWait = maxD(prevWait, f);
      latest = maxD(latest, f);
    }
    return latest;
  };
  const visit = (t, start) => {
    const ks = sum.kids(t.id).filter((k) => L(k) === "active"), own = t.day || t.due || null;
    if (t.done) { const d = localDate(env, t.doneAt || t.updatedAt || Date.now()); eta.set(t.id, { date: d, kind: "done" }); group(ks, start); return d; }
    if (ks.length) {
      const latest = group(ks, start);
      const d = latest && (!own || latest > own) ? latest : own || latest;
      eta.set(t.id, { date: d, kind: own && d === own ? "fixed" : "est", late: !!(own && latest && latest > own) });
      return d;
    }
    let d;
    if (own) { d = own < today ? today : own; if (!isWait(t)) cursor = Math.max(cursor, daysFrom(today, d)); eta.set(t.id, { date: own, kind: "fixed" }); }
    else if (isWait(t)) {
      const from = start || today, end = addDaysStr(from, Math.round(t.wait));
      d = end < today ? today : end;
      eta.set(t.id, { date: d, kind: "est", wait: true, overdue: end < today });
    } else {
      const dur = (t.points || 1) / perDay; cursor += dur;
      d = addDaysStr(today, Math.max(1, Math.ceil(cursor)));
      if (start && start > today) { const e2 = addDaysStr(start, Math.max(1, Math.ceil(dur))); if (e2 > d) d = e2; }
      eta.set(t.id, { date: d, kind: "est" });
    }
    finish = maxD(finish, d);
    return d;
  };
  group(sum.roots(), null);
  return { eta, pace, finish, behind: !!(p.due && finish && finish > p.due), slip: p.due && finish ? daysFrom(p.due, finish) : 0 };
}

// Freeze the current displayed order into custom order values for every sibling group in a project.
function materialize(p, records) {
  if ((p.sort || "smart") === "custom") return;
  const sum = projectSummary(p, records), now = Date.now();
  const fix = (list) => list.forEach((t, i) => { t.order = i * 10; t.updatedAt = now; fix(sum.kids(t.id)); });
  fix(sum.roots());
  p.sort = "custom"; p.updatedAt = now;
}
// In a custom-ordered project, slot a new step before the first sibling that is less urgent.
function smartPlace(t, records) {
  const byId = new Map(records.map((r) => [r.id, r]));
  const pid = projectOf(t, byId), p = pid && byId.get(pid);
  if (!p || (p.sort || "smart") !== "custom") return;
  const sibs = records.filter((r) => isTask(r) && r.id !== t.id && (t.parentId ? r.parentId === t.parentId : (r.projectId === pid && !r.parentId))).sort(SORTS.custom);
  if (!sibs.length) { t.order = 0; return; }
  const probe = { ...t, order: Infinity };
  const i = sibs.findIndex((s) => SORTS.smart(probe, s) < 0);
  t.order = i === -1 ? (sibs[sibs.length - 1].order || 0) + 10 : i === 0 ? (sibs[0].order || 0) - 10 : ((sibs[i - 1].order || 0) + (sibs[i].order || 0)) / 2;
}

// Game: XP = points of completed tasks; coins = XP minus rewards redeemed.
function gameStats(records, today, dateOf) {
  const done = records.filter((t) => isTask(t) && t.done);
  const bonus = records.filter((r) => r && !r.deleted && r.kind === "project" && r.done).length * 10;
  const xp = done.reduce((s, t) => s + (t.points || 1), 0) + bonus;
  const spent = records.filter((r) => r && !r.deleted && r.kind === "redeem").reduce((s, r) => s + (r.cost || 0), 0);
  let level = 1, rem = xp;
  while (rem >= 20 * level) { rem -= 20 * level; level++; }
  const days = new Set(done.filter((t) => t.doneAt).map((t) => dateOf(t.doneAt)));
  let streak = 0, d = days.has(today) ? today : prevDay(today);
  while (days.has(d)) { streak++; d = prevDay(d); }
  const todayPts = done.filter((t) => t.doneAt && dateOf(t.doneAt) === today).reduce((s, t) => s + (t.points || 1), 0);
  return { xp, level, levelProgress: rem, levelNeeds: 20 * level, coins: xp - spent, streak, todayPts };
}

const LIST_ENUM = { type: "string", enum: ["active", "someday", "maybe"] };
const MCP_TOOLS = [
  {
    name: "list_tasks",
    description: "List tasks with ids. filter: open (default; active to-dos), today (scheduled/due today or overdue), undated (no day or due), someday (free-time), maybe (undecided ideas), done (history), all. Or pass date (YYYY-MM-DD) to see a specific day's plan.",
    inputSchema: {
      type: "object",
      properties: {
        filter: { type: "string", enum: ["open", "today", "undated", "someday", "maybe", "done", "all"] },
        date: { type: "string", description: "YYYY-MM-DD" },
        project_id: { type: "string", description: "Show this project's full step tree instead" },
      },
    },
  },
  {
    name: "add_tasks",
    description: "Add one or more tasks. project_id adds it as a top-level step of a project; parent_id nests it under another task (any depth). list: active (default), someday, maybe. priority 1=high 2=normal 3=low. points = effort cost 1/2/3/5. day = date they'll do it; due = deadline (YYYY-MM-DD). today=true schedules it for today. parent_id makes it a subtask.",
    inputSchema: {
      type: "object",
      properties: {
        tasks: {
          type: "array",
          items: {
            type: "object",
            properties: {
              title: { type: "string" }, notes: { type: "string" },
              priority: { type: "integer", enum: [1, 2, 3] }, points: { type: "integer", enum: POINTS },
              day: { type: "string" }, due: { type: "string" }, today: { type: "boolean" },
              parent_id: { type: "string" }, project_id: { type: "string" }, list: LIST_ENUM,
              project: { type: "string", description: "Project name, instead of project_id (e.g. \"Launch Moonward\")" },
              wait_days: { type: "number", description: "For waiting steps (approvals, mail, processing): realistic calendar days it takes" },
              done_on: { type: "string", description: "Log it as already done on this date (YYYY-MM-DD, today or earlier)" },
            },
            required: ["title"],
          },
        },
      },
      required: ["tasks"],
    },
  },
  {
    name: "update_task",
    description: "Edit a task by id. done=true completes it (earns its points). day/due as YYYY-MM-DD, or \"\" to clear. today=true schedules it today, false unschedules. list moves it between active, someday and maybe.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string" }, title: { type: "string" }, notes: { type: "string" },
        priority: { type: "integer", enum: [1, 2, 3] }, points: { type: "integer", enum: POINTS },
        day: { type: "string" }, due: { type: "string" }, today: { type: "boolean" },
        done: { type: "boolean" }, list: LIST_ENUM,
        project_id: { type: "string", description: "Move a top-level task into a project (\"\" removes it)" },
        project: { type: "string", description: "Project name, instead of project_id" },
        parent_id: { type: "string", description: "Nest under another step (any depth); \"\" makes it a top-level step of its project" },
        wait_days: { type: "number", description: "Make it a waiting step taking this many calendar days (0 = normal step)" },
        done_on: { type: "string", description: "Mark it done on a past date (YYYY-MM-DD) — e.g. they forgot to check it off yesterday. Also fixes the completion date of a done task." },
        after_id: { type: "string", description: "Reorder: place right after this sibling (\"\" = first). Switches the project to custom order" },
      },
      required: ["id"],
    },
  },
  {
    name: "plan_day",
    description: "Set a day's plan: the given task ids are scheduled for that date in this order (must-dos first); other active tasks scheduled for that date are unscheduled. date defaults to today. Free-time tasks included move to active.",
    inputSchema: {
      type: "object",
      properties: { ids: { type: "array", items: { type: "string" } }, date: { type: "string", description: "YYYY-MM-DD" } },
      required: ["ids"],
    },
  },
  {
    name: "delete_task",
    description: "Delete a task (and its subtasks) by id.",
    inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
  },
  {
    name: "list_projects",
    description: "List projects with id, progress (by points of finished leaf steps), deadline and the next step. include_done=true also shows finished projects.",
    inputSchema: { type: "object", properties: { include_done: { type: "boolean" } } },
  },
  {
    name: "add_project",
    description: "Create a project (a big multi-step goal). Then add its steps with add_tasks using project_id.",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string" }, notes: { type: "string" }, due: { type: "string", description: "Target date YYYY-MM-DD" },
        sort: { type: "string", enum: ["smart", "priority", "custom"] },
      },
      required: ["title"],
    },
  },
  {
    name: "update_project",
    description: "Edit a project: title, notes, due (\"\" clears), sort, done=true to finish it (+10 XP), merge_into=<project id> to merge, deleted=true to delete it and all its steps.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string" }, title: { type: "string" }, notes: { type: "string" }, due: { type: "string" },
        done: { type: "boolean" }, deleted: { type: "boolean" },
        sort: { type: "string", enum: ["smart", "priority", "custom"], description: "Step order: smart (dates then priority, default), priority, or custom (manual)" },
        merge_into: { type: "string", description: "Project id to move all this project's steps into; this project is then deleted" },
        pace: { type: "number", description: "Points per week used to estimate dates (0 = automatic from recent progress)" },
      },
      required: ["id"],
    },
  },
  {
    name: "get_stats",
    description: "The user's game stats: level, XP, streak, diamonds, points earned today.",
    inputSchema: { type: "object", properties: {} },
  },
];

function taskLine(env, t, today, pname) {
  return [
    `${t.done ? "[x]" : "[ ]"} ${t.title}`,
    `id=${t.id}`,
    `priority=${PRI[t.priority] || "normal"}`,
    `points=${t.points || 1}`,
    t.wait && `waiting_step=${t.wait}d`,
    pname && `project=${pname}`,
    L(t) !== "active" && `list=${L(t)}`,
    (t.day || t.today) && `day=${t.day || today}`,
    t.due && `due=${t.due}`,
    t.done && t.doneAt && `done_on=${localDate(env, t.doneAt)}`,
    t.notes && `notes="${t.notes.slice(0, 200)}"`,
  ].filter(Boolean).join(" | ");
}
function fmtProjectTree(env, records, pid) {
  const p = records.find((r) => isProject(r) && r.id === pid);
  if (!p) throw new Error(`No project with id ${pid}`);
  const sum = projectSummary(p, records), today = localDate(env), out = [], est = estimateProject(p, records, env);
  const etaTag = (t) => { const e = est.eta.get(t.id); return e && e.kind === "est" && !t.done ? ` | eta≈${e.date}${e.late ? " (after its deadline)" : ""}${e.overdue ? " (wait time passed; due any day)" : ""}` : ""; };
  out.push(`Project: ${p.title} | id=${p.id} | sort=${p.sort || "smart"} | ${sum.pct}% of plan (${sum.done}/${sum.total} pts)${p.due ? " | due=" + p.due : ""}${p.done ? " | DONE" : ""}${p.notes ? ` | notes="${p.notes.slice(0, 200)}"` : ""}`);
  const walk = (list, depth) => list.forEach((t) => { out.push("  ".repeat(depth + 1) + taskLine(env, t, today) + etaTag(t)); walk(sum.kids(t.id), depth + 1); });
  walk(sum.roots(), 0);
  if (out.length === 1) out.push("  (no steps yet)");
  if (sum.next) out.push(`Next step: ${sum.next.title} (id=${sum.next.id})`);
  if (sum.waiting.length) out.push(`Waiting on: ${sum.waiting.map((t) => t.title).join("; ")}`);
  if (est.finish) out.push(`Estimated finish: ${est.finish} at ~${est.pace} pts/week${p.due ? (est.behind ? ` — ${est.slip} days after the target ${p.due}` : ` — on track for ${p.due}`) : ""}. (eta≈ dates are estimates; set day/due to fix a date, or update_project pace to change the pace.)`);
  return `Today is ${today}.\n` + out.join("\n");
}
function fmtTasks(env, tasks, filter = "open", date) {
  const today = localDate(env);
  const live = tasks.filter(isTask);
  const pick = okDate(date)
    ? (t) => onDay(t, date, today)
    : ({
        open: (t) => !t.done && L(t) === "active",
        today: (t) => onDay(t, today, today),
        undated: (t) => !t.done && L(t) === "active" && !t.day && !t.today && !t.due,
        someday: (t) => !t.done && L(t) === "someday",
        maybe: (t) => !t.done && L(t) === "maybe",
        done: (t) => t.done,
        all: () => true,
      }[filter] || ((t) => !t.done && L(t) === "active"));
  const rows = live.filter(pick).sort((a, b) => (a.order || 0) - (b.order || 0));
  if (!rows.length) return `No tasks for ${okDate(date) ? date : filter}. (Today is ${today}.)`;
  const byId = new Map(tasks.map((r) => [r.id, r]));
  const pname = (t) => { const pid = projectOf(t, byId); return pid && byId.get(pid)?.title; };
  return `Today is ${today}.\n` + rows.map((t) => taskLine(env, t, today, pname(t)) + (t.parentId ? ` | subtask_of=${t.parentId}` : "")).join("\n");
}

async function callTool(env, name, a = {}) {
  const today = localDate(env);
  if (name === "list_tasks") {
    const recs = (await load(env)).tasks;
    return a.project_id ? fmtProjectTree(env, recs, a.project_id) : fmtTasks(env, recs, a.filter, a.date);
  }
  if (name === "list_projects") {
    const recs = (await load(env)).tasks;
    const ps = recs.filter((r) => isProject(r) && (a.include_done || !r.done)).sort((x, y) => (x.order || 0) - (y.order || 0));
    if (!ps.length) return "No projects yet.";
    return ps.map((p) => {
      const s = projectSummary(p, recs), est = p.done ? null : estimateProject(p, recs, env);
      return [`${p.done ? "[x]" : "[ ]"} ${p.title}`, `id=${p.id}`, `${s.pct}% (${s.done}/${s.total} pts, ${s.leaves.filter((t) => !t.done).length} steps left)`,
        p.due && `due=${p.due}`, s.next && `next="${s.next.title}" (id=${s.next.id})`,
        s.extras.someday && `${s.extras.someday} free-time`, s.extras.maybe && `${s.extras.maybe} maybe`,
        est && est.finish && `est. finish≈${est.finish}${p.due ? (est.behind ? ` (${est.slip}d behind target)` : " (on track)") : ""} at ~${est.pace} pts/wk`].filter(Boolean).join(" | ");
    }).join("\n");
  }
  if (name === "add_project") {
    return mutate(env, (recs) => {
      const p = newTask({ kind: "project", title: String(a.title || "").slice(0, 200), notes: String(a.notes || ""), due: okDate(a.due) ? a.due : null, sort: SORTS[a.sort] ? a.sort : "smart", points: undefined, list: undefined, day: undefined });
      recs.push(p);
      return `Created project: ${p.title} (id=${p.id}). Add steps with add_tasks using project_id.`;
    });
  }
  if (name === "update_project") {
    return mutate(env, (recs) => {
      const p = recs.find((r) => isProject(r) && r.id === a.id);
      if (!p) throw new Error(`No project with id ${a.id}`);
      const now = Date.now();
      if (a.title !== undefined) p.title = a.title;
      if (a.notes !== undefined) p.notes = a.notes;
      if (a.due !== undefined) p.due = okDate(a.due) ? a.due : null;
      if (SORTS[a.sort]) p.sort = a.sort;
      if (typeof a.pace === "number" && a.pace >= 0) p.pace = a.pace || null;
      if (a.done !== undefined) { p.done = !!a.done; p.doneAt = a.done ? now : null; }
      if (a.merge_into) {
        const into = recs.find((r) => isProject(r) && r.id === a.merge_into);
        if (!into || into.id === p.id) throw new Error(`No other project with id ${a.merge_into}`);
        let n = 0;
        for (const t of recs) if (isTask(t) && t.projectId === p.id) { t.projectId = into.id; t.updatedAt = now; smartPlace(t, recs); n++; }
        p.deleted = true; p.updatedAt = now;
        return `Merged ${n} top-level step(s) from ${p.title} into ${into.title}.`;
      }
      if (a.deleted) {
        const byId = new Map(recs.map((r) => [r.id, r]));
        let n = 0;
        for (const t of recs) if (isTask(t) && projectOf(t, byId) === p.id) { t.deleted = true; t.updatedAt = now; n++; }
        p.deleted = true; p.updatedAt = now;
        return `Deleted project ${p.title} and ${n} step(s).`;
      }
      p.updatedAt = now;
      return `Updated project: ${p.title}${p.done ? " (done, +10 XP bonus)" : ""}`;
    });
  }
  if (name === "get_stats") {
    const s = gameStats((await load(env)).tasks, today, (ts) => localDate(env, ts));
    return `Level ${s.level} (${s.levelProgress}/${s.levelNeeds} XP to next) | total XP ${s.xp} | diamonds ${s.coins} | streak ${s.streak} day(s) | ${s.todayPts} points today`;
  }
  if (name === "add_tasks") {
    const items = Array.isArray(a.tasks) ? a.tasks : [];
    if (!items.length) throw new Error("tasks is empty");
    return mutate(env, (tasks) => {
      const added = items.map((x, i) =>
        newTask({
          title: String(x.title || "").slice(0, 300), notes: String(x.notes || ""),
          priority: [1, 2, 3].includes(x.priority) ? x.priority : 2,
          points: POINTS.includes(x.points) ? x.points : 1,
          due: okDate(x.due) ? x.due : null,
          day: okDate(x.day) ? x.day : x.today ? today : null,
          parentId: x.parent_id || null,
          projectId: x.parent_id ? null : x.project_id || (x.project ? projectByName(tasks, x.project) : null),
          list: ["active", "someday", "maybe"].includes(x.list) ? x.list : "active",
          wait: x.wait_days > 0 ? Math.round(x.wait_days) : null,
          order: Date.now() + i,
        })
      );
      for (const t of added) if (t.day) t.list = "active";
      items.forEach((x, i) => { if (okDate(x.done_on) && x.done_on <= today) { added[i].done = true; added[i].doneAt = x.done_on === today ? Date.now() : new Date(x.done_on + "T18:00:00Z").getTime(); added[i].logged = x.done_on !== today; } });
      for (const t of added) {
        if (t.projectId && !tasks.some((r) => isProject(r) && r.id === t.projectId)) throw new Error(`No project with id ${t.projectId}. Call list_projects.`);
        if (t.parentId && !tasks.some((r) => isTask(r) && r.id === t.parentId)) throw new Error(`No task with id ${t.parentId} to nest under.`);
      }
      tasks.push(...added);
      for (const t of added) smartPlace(t, tasks);
      return "Added:\n" + added.map((t) => `${t.title} (id=${t.id}, ${t.points} pt${t.points > 1 ? "s" : ""}${t.day ? ", day " + t.day : ""})`).join("\n");
    });
  }
  if (name === "update_task") {
    return mutate(env, (tasks) => {
      const t = tasks.find((x) => x.id === a.id && isTask(x));
      if (!t) throw new Error(`No task with id ${a.id}`);
      for (const k of ["title", "notes", "priority", "list"]) if (a[k] !== undefined) t[k] = a[k];
      if (POINTS.includes(a.points)) t.points = a.points;
      if (typeof a.wait_days === "number") t.wait = a.wait_days > 0 ? Math.round(a.wait_days) : null;
      const byId = new Map(tasks.map((r) => [r.id, r]));
      const movedProject = a.project_id !== undefined || a.project !== undefined;
      if (a.project_id !== undefined) t.projectId = a.project_id || null;
      else if (a.project !== undefined) t.projectId = a.project ? projectByName(tasks, a.project) : null;
      if (movedProject) { t.parentId = null; smartPlace(t, tasks); }
      if (a.parent_id !== undefined) {
        if (a.parent_id) {
          const par = byId.get(a.parent_id);
          if (!par || !isTask(par)) throw new Error(`No task with id ${a.parent_id}`);
          let c = par; while (c) { if (c.id === t.id) throw new Error("Can't nest a step inside itself"); c = c.parentId && byId.get(c.parentId); }
          t.projectId = null; t.parentId = par.id; smartPlace(t, tasks);
        } else if (t.parentId) {
          const pid = projectOf(t, byId); t.parentId = null; t.projectId = pid; smartPlace(t, tasks);
        }
      }
      if (a.after_id !== undefined) {
        const pid = projectOf(t, new Map(tasks.map((r) => [r.id, r]))), p = pid && tasks.find((r) => r.id === pid);
        if (p) materialize(p, tasks);
        const sibs = tasks.filter((r) => isTask(r) && r.id !== t.id && (t.parentId ? r.parentId === t.parentId : (pid ? r.projectId === pid && !r.parentId : !r.parentId && !projectOf(r, byId)))).sort(SORTS.custom);
        const i = a.after_id ? sibs.findIndex((r) => r.id === a.after_id) : -1;
        if (a.after_id && i < 0) throw new Error(`${a.after_id} isn't a sibling of this step`);
        const before = i >= 0 ? sibs[i] : null, after = sibs[i + 1];
        t.order = before && after ? ((before.order || 0) + (after.order || 0)) / 2 : before ? (before.order || 0) + 10 : after ? (after.order || 0) - 10 : 0;
      }
      if (a.due !== undefined) t.due = okDate(a.due) ? a.due : null;
      if (a.today !== undefined) t.day = a.today ? today : null;
      if (a.day !== undefined) t.day = okDate(a.day) ? a.day : null;
      if (a.today !== undefined || a.day !== undefined) t.today = false;
      if (t.day) t.list = "active";
      if (a.done !== undefined) { t.done = !!a.done; t.doneAt = a.done ? Date.now() : null; }
      if (okDate(a.done_on) && a.done_on <= today) { t.done = true; t.doneAt = a.done_on === today ? Date.now() : new Date(a.done_on + "T18:00:00Z").getTime(); t.logged = a.done_on !== today; }
      t.updatedAt = Date.now();
      return `Updated: ${t.title}${t.done ? ` (done, +${t.points || 1} XP)` : ""}`;
    });
  }
  if (name === "plan_day") {
    const ids = Array.isArray(a.ids) ? a.ids : [];
    const date = okDate(a.date) ? a.date : today;
    return mutate(env, (tasks) => {
      const now = Date.now(), pos = new Map(ids.map((id, i) => [id, i])), picked = [];
      for (const t of tasks) {
        if (!isTask(t) || t.done) continue;
        if (pos.has(t.id)) { Object.assign(t, { day: date, today: false, list: "active", order: now + pos.get(t.id), updatedAt: now }); picked.push(t); }
        else if (L(t) === "active" && (t.day || t.today)) {
          const day = t.day || today;
          if (day === date || (date === today && day < today)) Object.assign(t, { day: null, today: false, updatedAt: now });
        }
      }
      if (!picked.length) throw new Error("None of those ids matched open tasks. Call list_tasks first.");
      return `Plan for ${date}:\n` + picked.sort((x, y) => x.order - y.order).map((t, i) => `${i + 1}. ${t.title} (${t.points || 1} pts)`).join("\n");
    });
  }
  if (name === "delete_task") {
    return mutate(env, (tasks) => {
      const ids = new Set([a.id]);
      for (let grew = true; grew; ) { grew = false; for (const t of tasks) if (!ids.has(t.id) && ids.has(t.parentId)) { ids.add(t.id); grew = true; } }
      let n = 0;
      for (const t of tasks) if (ids.has(t.id) && !t.deleted) { t.deleted = true; t.updatedAt = Date.now(); n++; }
      if (!n) throw new Error(`No task with id ${a.id}`);
      return `Deleted ${n} task(s).`;
    });
  }
  throw new Error(`Unknown tool ${name}`);
}

async function rpc(env, msg) {
  const { id, method, params = {} } = msg || {};
  const ok = (result) => ({ jsonrpc: "2.0", id, result });
  const err = (code, message) => ({ jsonrpc: "2.0", id: id ?? null, error: { code, message } });
  if (id === undefined || id === null) return null; // notification
  switch (method) {
    case "initialize":
      return ok({
        protocolVersion: params.protocolVersion || "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "tasker", version: "1.0.0" },
        instructions: MCP_INSTRUCTIONS,
      });
    case "ping":
      return ok({});
    case "tools/list":
      return ok({ tools: MCP_TOOLS });
    case "tools/call":
      try {
        const text = await callTool(env, params.name, params.arguments);
        return ok({ content: [{ type: "text", text }] });
      } catch (e) {
        return ok({ content: [{ type: "text", text: String(e.message || e) }], isError: true });
      }
    default:
      return err(-32601, `Method not found: ${method}`);
  }
}

async function handleMcp(req, env) {
  if (req.method !== "POST") return new Response("Method Not Allowed", { status: 405, headers: cors({ allow: "POST" }) });
  let body;
  try { body = await req.json(); } catch { return json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, 400); }
  if (Array.isArray(body)) {
    const out = (await Promise.all(body.map((m) => rpc(env, m)))).filter(Boolean);
    return out.length ? json(out) : new Response(null, { status: 202, headers: cors() });
  }
  const out = await rpc(env, body);
  return out ? json(out) : new Response(null, { status: 202, headers: cors() });
}

// ---------- router ----------
export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (req.method === "OPTIONS") return new Response(null, { headers: cors() });
    if (url.pathname === "/") return json({ ok: true, app: "tasker", tokenSet: !!env.APP_TOKEN, tokenLength: (env.APP_TOKEN || "").length, storage: !!env.TASKS });

    const m = url.pathname.match(/^\/mcp\/([^/]+)\/?$/);
    if (m) {
      if (!safeEq(m[1], env.APP_TOKEN)) return json({ error: "unauthorized" }, 401);
      return handleMcp(req, env);
    }

    const token = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
    if (!safeEq(token, env.APP_TOKEN)) return json({ error: "unauthorized" }, 401);

    try {
      if (url.pathname === "/tasks" && req.method === "GET") return json({ ...(await load(env)), ai: !!env.ANTHROPIC_API_KEY });
      if (url.pathname === "/tasks" && req.method === "PUT") {
        const { tasks = [] } = await req.json();
        const cur = await load(env);
        return json(await save(env, merge(cur.tasks, tasks)));
      }
      if (req.method === "POST") {
        const body = await req.json();
        if (url.pathname === "/ai/dump") return json(await aiDump(env, body));
        if (url.pathname === "/ai/breakdown") return json(await aiBreakdown(env, body));
        if (url.pathname === "/ai/plan") return json(await aiPlan(env, body));
        if (url.pathname === "/ai/think") return json(await aiThink(env, body));
      }
      return json({ error: "not found" }, 404);
    } catch (e) {
      return json({ error: String(e.message || e) }, 500);
    }
  },
};
