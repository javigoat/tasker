// Tasker Worker: task storage (KV), Claude AI proxy, and an MCP connector.
// Secrets: APP_TOKEN, ANTHROPIC_API_KEY. KV binding: TASKS. Optional var: MODEL.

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
    parentId: null, list: "active", today: false, order: now, createdAt: now, updatedAt: now, ...p,
  };
}

// ---------- Claude ----------
async function claude(env, system, user, tool) {
  if (!env.ANTHROPIC_API_KEY) throw new Error("ANTHROPIC_API_KEY secret not set on the Worker");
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
                list: { type: "string", enum: ["active", "someday", "maybe"] },
              },
              required: ["title", "priority", "list"],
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
const PRI = { 1: "high", 2: "normal", 3: "low" };
const L = (t) => t.list || "active";
const MCP_TOOLS = [
  {
    name: "list_tasks",
    description: "List the user's tasks with ids. filter: open (default; active to-dos), today, someday (free-time, take-it-or-leave-it), maybe (undecided ideas), done (history), or all.",
    inputSchema: { type: "object", properties: { filter: { type: "string", enum: ["open", "today", "someday", "maybe", "done", "all"] } } },
  },
  {
    name: "add_tasks",
    description: "Add one or more tasks. list: active (default), someday (free-time, low stakes), maybe (undecided idea). priority 1=high 2=normal 3=low; due is YYYY-MM-DD; parent_id makes it a subtask; today=true puts it on today's list.",
    inputSchema: {
      type: "object",
      properties: {
        tasks: {
          type: "array",
          items: {
            type: "object",
            properties: {
              title: { type: "string" }, notes: { type: "string" },
              priority: { type: "integer", enum: [1, 2, 3] }, due: { type: "string" },
              parent_id: { type: "string" }, today: { type: "boolean" },
              list: { type: "string", enum: ["active", "someday", "maybe"] },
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
    description: "Edit a task by id. Set done=true to complete it; due=\"\" clears the due date; list moves it between active, someday and maybe.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string" }, title: { type: "string" }, notes: { type: "string" },
        priority: { type: "integer", enum: [1, 2, 3] }, due: { type: "string" },
        today: { type: "boolean" }, done: { type: "boolean" },
        list: { type: "string", enum: ["active", "someday", "maybe"] },
      },
      required: ["id"],
    },
  },
  {
    name: "delete_task",
    description: "Delete a task (and its subtasks) by id.",
    inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
  },
];

function fmtTasks(tasks, filter = "open") {
  const live = tasks.filter((t) => !t.deleted);
  const pick = {
    open: (t) => !t.done && L(t) === "active",
    today: (t) => !t.done && L(t) === "active" && t.today,
    someday: (t) => !t.done && L(t) === "someday",
    maybe: (t) => !t.done && L(t) === "maybe",
    done: (t) => t.done,
    all: () => true,
  }[filter] || ((t) => !t.done);
  const rows = live.filter(pick).sort((a, b) => (a.order || 0) - (b.order || 0));
  if (!rows.length) return `No ${filter} tasks.`;
  return rows
    .map((t) =>
      [
        `${t.done ? "[x]" : "[ ]"} ${t.title}`,
        `id=${t.id}`,
        `priority=${PRI[t.priority] || "normal"}`,
        t.due && `due=${t.due}`,
        L(t) !== "active" && `list=${L(t)}`,
        t.today && "today",
        t.parentId && `subtask_of=${t.parentId}`,
        t.notes && `notes="${t.notes.slice(0, 200)}"`,
      ].filter(Boolean).join(" | ")
    )
    .join("\n");
}

async function callTool(env, name, a = {}) {
  if (name === "list_tasks") return fmtTasks((await load(env)).tasks, a.filter);
  if (name === "add_tasks") {
    const items = Array.isArray(a.tasks) ? a.tasks : [];
    if (!items.length) throw new Error("tasks is empty");
    return mutate(env, (tasks) => {
      const added = items.map((x, i) =>
        newTask({
          title: String(x.title || "").slice(0, 300), notes: String(x.notes || ""),
          priority: [1, 2, 3].includes(x.priority) ? x.priority : 2,
          due: x.due || null, parentId: x.parent_id || null, today: !!x.today,
          list: ["active", "someday", "maybe"].includes(x.list) ? x.list : "active", order: Date.now() + i,
        })
      );
      tasks.push(...added);
      return "Added:\n" + added.map((t) => `${t.title} (id=${t.id})`).join("\n");
    });
  }
  if (name === "update_task") {
    return mutate(env, (tasks) => {
      const t = tasks.find((x) => x.id === a.id && !x.deleted);
      if (!t) throw new Error(`No task with id ${a.id}`);
      for (const k of ["title", "notes", "priority", "today", "list"]) if (a[k] !== undefined) t[k] = a[k];
      if (a.due !== undefined) t.due = a.due || null;
      if (a.done !== undefined) { t.done = !!a.done; t.doneAt = a.done ? Date.now() : null; }
      t.updatedAt = Date.now();
      return `Updated: ${t.title}${t.done ? " (done)" : ""}`;
    });
  }
  if (name === "delete_task") {
    return mutate(env, (tasks) => {
      const ids = new Set([a.id]);
      for (const t of tasks) if (ids.has(t.parentId)) ids.add(t.id);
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
        instructions: "The user's personal task list. Call list_tasks before editing so you have ids.",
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
    if (url.pathname === "/") return json({ ok: true, app: "tasker" });

    const m = url.pathname.match(/^\/mcp\/([^/]+)\/?$/);
    if (m) {
      if (!safeEq(m[1], env.APP_TOKEN)) return json({ error: "unauthorized" }, 401);
      return handleMcp(req, env);
    }

    const token = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
    if (!safeEq(token, env.APP_TOKEN)) return json({ error: "unauthorized" }, 401);

    try {
      if (url.pathname === "/tasks" && req.method === "GET") return json(await load(env));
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
