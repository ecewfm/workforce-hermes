// Backed by Supabase (service role → the same database functions the app
// uses, so notifications still fire). The function names below mirror the old
// Convex ones so the handler reads the same as before.
const api = { tasks: new Proxy({}, { get: (_, name) => name }) };

function makeClient() {
  const url = (process.env.SUPABASE_URL || "").replace(/\/$/, "");
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY || "";
  if (!url || !key) throw new Error("Task API is not configured: set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY.");
  async function rpc(fn, params) {
    const res = await fetch(`${url}/rest/v1/rpc/${fn}`, {
      method: "POST",
      headers: { apikey: key, Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify(params),
    });
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = text; }
    if (!res.ok) throw new Error(data?.message || `Database error (${res.status})`);
    return data;
  }
  const defined = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));
  const calls = {
    getTasksLight: (a) => rpc("get_tasks_light", { p_workspace: a.workspace || "workforce" }),
    getTaskById: (a) => rpc("get_task", { p_task_id: a.taskId }),
    addTaskFeature: (a) => rpc("add_task_feature", { p_task_id: a.taskId, p_feature: a.feature, p_actor_name: a.actorName || null, p_actor_email: a.actorEmail || null }),
    addNoteToTask: async (a) => [await rpc("add_note_to_task", { p_task_id: a.taskId, p_text: a.noteText, p_writer: a.writer || null, p_actor_email: a.writerEmail || null })],
    updateTaskFeature: (a) => rpc("update_task_feature", { p_task_id: a.taskId, p_feature_id: a.featureId, p_updates: a.updates }),
    updateFeatureStatus: (a) => rpc("update_feature_status", { p_task_id: a.taskId, p_feature_id: a.featureId, p_status: a.status, p_writer: a.writer || null }),
    updateTaskLinks: (a) => rpc("update_task_links", { p_task_id: a.taskId, p_links: defined({ appscriptLink: a.appscriptLink, webappLink: a.webappLink, projectLink: a.projectLink }) }),
    deleteTaskFeature: (a) => rpc("delete_task_feature", { p_task_id: a.taskId, p_feature_id: a.featureId }),
    // A project's own link key (htk_…) → the project it opens, or null.
    checkTaskKey: (a) => rpc("check_task_api_key", { p_key: a.key }),
  };
  const run = (name, args) => calls[name](args);
  return { query: run, mutation: run };
}

/**
 * Task API — programmatic read/write access to a task's bugs, features,
 * notes/updates, and system links. It is self-documenting: open any GET URL in
 * a browser and it returns a short usage guide (with example URLs for THIS
 * environment) instead of a wall of raw fields.
 *
 *   GET    /api/task                                → usage guide + task list
 *   GET    /api/task?taskId=X                        → usage guide + full task
 *   POST   /api/task?taskId=X&resource=bug           → report a bug   { name, description?, author }
 *   POST   /api/task?taskId=X&resource=feature       → add a feature  { name, description?, author }
 *   POST   /api/task?taskId=X&resource=roadblock     → flag a roadblock (Operations/Executives) { name, description?, author }
 *   POST   /api/task?taskId=X&resource=note          → add an update  { text, author }
 *   PATCH  /api/task?taskId=X&resource=feature&id=F  → edit/complete  { name?, description?, status?, author }
 *          (resource=bug / resource=roadblock work the same; status pending | ongoing | completed — "completed" = fixed / cleared)
 *   PATCH  /api/task?taskId=X&resource=links         → set links      { appscriptLink?, webappLink?, projectLink? }
 *   DELETE /api/task?taskId=X&resource=feature&id=F  → delete a feature/bug
 *
 * Auth — either of:
 *   • a project's own link key (htk_…, from the task view's "API access", Admins
 *     only): `?key=htk_…` in the URL, or the x-api-key / Bearer header. The link
 *     alone reads and writes THAT project — nothing else. "Reset link" in the app
 *     makes old copies stop working.
 *   • the TASK_API_KEY (every project), as `x-api-key: <key>` or
 *     `Authorization: Bearer <key>`.
 * A GET with no valid key still returns the usage guide (docs), just no data.
 *
 * ATTRIBUTION: always pass `author` (your name). Updates are recorded under it —
 * shown as the note writer / feature "suggested by". Do NOT post as "API",
 * "Claude Code" or any bot name; use the real person's name.
 */

const EST_DATE_OPTS = {
  timeZone: "America/New_York",
  year: "numeric", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit",
};

function estNow() {
  return new Date().toLocaleString("en-US", EST_DATE_OPTS);
}

function getApiKey(req) {
  const bearer = (req.headers["authorization"] || "").replace(/^Bearer\s+/i, "");
  return String(req.headers["x-api-key"] || bearer || req.query?.key || "").trim();
}

// A project link's key looks like htk_ + 64 hex characters.
const TASK_KEY_RE = /^htk_[0-9a-f]{64}$/;

function parseBody(req) {
  if (!req.body) return {};
  if (typeof req.body === "string") {
    try { return JSON.parse(req.body); } catch { return {}; }
  }
  return req.body;
}

// The base URL for THIS environment (localhost when run locally, the vercel
// domain in production) — so example URLs in the guide are copy-paste ready.
function baseUrl(req) {
  const proto = (req.headers["x-forwarded-proto"] || "https").split(",")[0].trim();
  const host = req.headers["host"] || "workforce-hermes.vercel.app";
  return `${proto}://${host}`;
}

// Whoever is posting — attribute updates to a real person, never a bot.
function resolveAuthor(body) {
  const a = body.author || body.writer || body.suggestedBy || body.actorName;
  return (a && String(a).trim()) || "External Update";
}

// Short, self-documenting usage guide with example URLs for this environment.
// With a project link's key the examples carry it, so they work as copied.
function buildUsage(base, taskId, linkKey) {
  const id = taskId || "<TASK_ID>";
  const t = `${base}/api/task?taskId=${id}${linkKey ? `&key=${linkKey}` : ""}`;
  return {
    about: linkKey
      ? "This is a project link: it reads and updates THIS project only, with no other key needed. " +
        "Treat it like a password — anyone who has it can change the project. ALWAYS pass \"author\" (your real name) — " +
        "updates are attributed to it, not to 'API' or any bot."
      : "Programmatic read/write for a task's bugs, features and updates. " +
        "Use a project's link from Hermes (task view → ⋯ → API access), or send the TASK_API_KEY as the 'x-api-key' header. " +
        "ALWAYS pass \"author\" (your real name) — updates are attributed to it, not to 'API' or any bot.",
    auth: linkKey
      ? "Already in the link (?key=htk_…). It can also go in the x-api-key header instead."
      : "A project link (…&key=htk_…) — or header  x-api-key: <TASK_API_KEY>  (or  Authorization: Bearer <TASK_API_KEY>)",
    howTo: {
      reportBug: `POST ${t}&resource=bug     body: { "name": "Login button dead", "description": "...", "author": "Jomari" }`,
      addFeature: `POST ${t}&resource=feature body: { "name": "Dark mode", "description": "...", "author": "Jomari" }`,
      addUpdate: `POST ${t}&resource=note    body: { "text": "Deployed v2 to staging", "author": "Jomari" }`,
      completeItem: `PATCH ${t}&resource=feature&id=<ITEM_ID>  body: { "status": "completed", "author": "Jomari" }`,
      editItem: `PATCH ${t}&resource=feature&id=<ITEM_ID>  body: { "name": "...", "description": "...", "author": "Jomari" }`,
      deleteItem: `DELETE ${t}&resource=feature&id=<ITEM_ID>`,
      setLinks: `PATCH ${t}&resource=links   body: { "webappLink": "https://...", "appscriptLink": "https://..." }`,
      ...(linkKey ? {} : { listTasks: `GET ${base}/api/task           (Workforce/WFM tasks: id, title, status, assignee — TASK_API_KEY only)` }),
      readTask: `GET ${t}                         (the full project)`,
    },
    curlExample: linkKey
      ? `curl -X POST "${t}&resource=note" -H "Content-Type: application/json" ` +
        `-d '{"text":"Fixed the SLA export bug","author":"Jomari"}'`
      : `curl -X POST "${t}&resource=note" ` +
        `-H "x-api-key: $TASK_API_KEY" -H "Content-Type: application/json" ` +
        `-d '{"text":"Fixed the SLA export bug","author":"Jomari"}'`,
    notes: [
      "author is how the update shows up in the app (note writer / 'suggested by'). Use the person's name.",
      "resource must be one of: bug, feature, roadblock, note (for POST); feature/bug/roadblock or links (for PATCH).",
      "status (PATCH on a feature/bug/roadblock) is 'pending', 'ongoing' (being worked on) or 'completed'.",
      "Writes fire the same notifications as the app (assignees, managers, @mentions).",
    ],
  };
}

// Never expose credentials through the API, even to key holders.
function sanitizeTask(task) {
  if (!task) return task;
  const { adminCredentials, ...safe } = task;
  return safe;
}

export default async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, PATCH, DELETE, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, x-api-key, Authorization");
  if (req.method === "OPTIONS") return res.status(204).end();

  const { resource, id: featureId } = req.query;
  let taskId = req.query.taskId;
  const base = baseUrl(req);

  // Who's asking: the TASK_API_KEY (every project), or a project link's own
  // key (that one project only).
  const supplied = getApiKey(req);
  const expectedKey = process.env.TASK_API_KEY;
  const hasGlobalKey = !!expectedKey && supplied === expectedKey;
  let linkKey = null;
  if (!hasGlobalKey && TASK_KEY_RE.test(supplied)) {
    let keyTask = null;
    try { keyTask = await makeClient().query("checkTaskKey", { key: supplied }); } catch (err) { console.error("Task key check failed:", err); }
    if (keyTask) {
      if (taskId && taskId !== keyTask) {
        return res.status(403).json({ error: "This link is for a different project. Each project's link only opens that project.", usage: buildUsage(base, taskId) });
      }
      taskId = keyTask; // the link's key alone is enough to find its project
      linkKey = supplied;
    }
  }
  const hasValidKey = hasGlobalKey || !!linkKey;
  const usage = buildUsage(base, taskId, linkKey);

  // A GET with no valid key returns the DOCS (never data) — so opening the URL
  // in a browser shows how to use it instead of an error or raw fields.
  if (req.method === "GET" && !hasValidKey) {
    return res.status(200).json({
      authenticated: false,
      hint: TASK_KEY_RE.test(supplied)
        ? "This project link isn't valid any more — it was probably reset. Ask an Admin for the current link (task view → ⋯ → API access)."
        : "Use a project link from Hermes (task view → ⋯ → API access), or the TASK_API_KEY in the x-api-key header, to read task data or post updates. This page is the usage guide.",
      usage,
    });
  }

  // Everything else needs a key.
  if (!hasValidKey) {
    if (!expectedKey && !TASK_KEY_RE.test(supplied)) {
      return res.status(503).json({ error: "Task API is not configured. Set the TASK_API_KEY environment variable, or use a project link from Hermes.", usage });
    }
    return res.status(401).json({
      error: TASK_KEY_RE.test(supplied)
        ? "This project link isn't valid any more — it was probably reset. Ask an Admin for the current link."
        : "Invalid or missing API key. Use the project's link from Hermes, or send the TASK_API_KEY as 'x-api-key' / 'Authorization: Bearer <key>'.",
      usage,
    });
  }

  const body = parseBody(req);
  const author = resolveAuthor(body);

  try {
    const client = makeClient();
    // ── GET: usage guide + task list, or usage guide + one task ──────
    if (req.method === "GET") {
      if (!taskId) {
        // The list is scoped to the Workforce (WFM) workspace. Per-task
        // operations by taskId still work across every workspace (fetched by id).
        const tasks = await client.query(api.tasks.getTasksLight, { workspace: "workforce" });
        return res.status(200).json({
          usage,
          workspace: "workforce",
          tasks: (tasks || []).map((t) => ({ taskId: t._id, title: t.title, status: t.status, assignee: t.assignee })),
        });
      }
      const task = await client.query(api.tasks.getTaskById, { taskId });
      if (!task) return res.status(404).json({ error: "Task not found.", usage });

      const features = task.features || [];
      return res.status(200).json({
        usage,
        taskId: task._id,
        ...sanitizeTask(task),
        bugs: features.filter((f) => f.type === "bug"),
        features: features.filter((f) => (f.type || "feature") === "feature"),
        roadblocks: features.filter((f) => f.type === "roadblock"),
        documents: task.documents || [],
        systemLinks: {
          appscriptLink: task.appscriptLink || null,
          webappLink: task.webappLink || task.projectLink || null,
        },
      });
    }

    if (!taskId) return res.status(400).json({ error: "Missing 'taskId' query parameter.", usage });

    // ── POST: add bug / feature / note ───────────────────────────────
    if (req.method === "POST") {
      if (resource === "bug" || resource === "feature" || resource === "roadblock") {
        if (!body.name || !String(body.name).trim()) {
          return res.status(400).json({ error: "Missing 'name' in body.", usage });
        }
        const feature = {
          id: (globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random().toString(36).slice(2)}`),
          name: String(body.name).trim(),
          description: String(body.description || "").trim(),
          status: "pending",
          suggestedBy: author,
          type: resource,
          createdAt: estNow(),
        };
        await client.mutation(api.tasks.addTaskFeature, {
          taskId,
          feature,
          actorEmail: body.actorEmail || undefined,
          actorName: author,
        });
        return res.status(201).json({ ok: true, [resource]: feature, attributedTo: author });
      }

      if (resource === "note") {
        if (!body.text || !String(body.text).trim()) {
          return res.status(400).json({ error: "Missing 'text' in body.", usage });
        }
        const notes = await client.mutation(api.tasks.addNoteToTask, {
          taskId,
          noteText: String(body.text).trim(),
          writer: author,
          writerEmail: body.writerEmail || undefined,
          date: estNow(),
        });
        return res.status(201).json({ ok: true, note: notes[notes.length - 1], attributedTo: author });
      }

      return res.status(400).json({ error: "POST requires resource=bug, resource=feature, resource=roadblock, or resource=note.", usage });
    }

    // ── PATCH: edit feature/bug, or set system links ─────────────────
    if (req.method === "PATCH") {
      if (resource === "feature" || resource === "bug" || resource === "roadblock") {
        if (!featureId) return res.status(400).json({ error: "Missing 'id' query parameter (the feature/bug id).", usage });

        const task = await client.query(api.tasks.getTaskById, { taskId });
        if (!task) return res.status(404).json({ error: "Task not found.", usage });
        const existing = (task.features || []).find((f) => f.id === featureId);
        if (!existing) return res.status(404).json({ error: "Feature/bug not found on this task.", usage });

        if (body.name !== undefined || body.description !== undefined) {
          await client.mutation(api.tasks.updateTaskFeature, {
            taskId,
            featureId,
            updates: {
              name: body.name !== undefined ? String(body.name).trim() : existing.name,
              description: body.description !== undefined ? String(body.description).trim() : existing.description,
              imageStorageIds: existing.imageStorageIds,
            },
          });
        }

        if (body.status !== undefined) {
          if (!["pending", "ongoing", "completed"].includes(body.status)) {
            return res.status(400).json({ error: "'status' must be 'pending', 'ongoing' or 'completed'.", usage });
          }
          await client.mutation(api.tasks.updateFeatureStatus, {
            taskId,
            featureId,
            status: body.status,
            writer: author,
          });
        }

        return res.status(200).json({ ok: true, attributedTo: author });
      }

      if (resource === "links") {
        if (body.appscriptLink === undefined && body.webappLink === undefined && body.projectLink === undefined) {
          return res.status(400).json({ error: "Provide at least one of: appscriptLink, webappLink, projectLink.", usage });
        }
        const links = await client.mutation(api.tasks.updateTaskLinks, {
          taskId,
          appscriptLink: body.appscriptLink !== undefined ? String(body.appscriptLink) : undefined,
          webappLink: body.webappLink !== undefined ? String(body.webappLink) : undefined,
          projectLink: body.projectLink !== undefined ? String(body.projectLink) : undefined,
        });
        return res.status(200).json({ ok: true, systemLinks: links });
      }

      return res.status(400).json({ error: "PATCH requires resource=feature, resource=bug, resource=roadblock, or resource=links.", usage });
    }

    // ── DELETE: remove a feature/bug ─────────────────────────────────
    if (req.method === "DELETE") {
      if (resource !== "feature" && resource !== "bug" && resource !== "roadblock") {
        return res.status(400).json({ error: "DELETE requires resource=feature, resource=bug or resource=roadblock.", usage });
      }
      if (!featureId) return res.status(400).json({ error: "Missing 'id' query parameter (the feature/bug id).", usage });

      const task = await client.query(api.tasks.getTaskById, { taskId });
      if (!task) return res.status(404).json({ error: "Task not found.", usage });
      if (!(task.features || []).some((f) => f.id === featureId)) {
        return res.status(404).json({ error: "Feature/bug not found on this task.", usage });
      }

      await client.mutation(api.tasks.deleteTaskFeature, { taskId, featureId });
      return res.status(200).json({ ok: true, deleted: featureId });
    }

    res.setHeader("Allow", "GET, POST, PATCH, DELETE, OPTIONS");
    return res.status(405).json({ error: `Method ${req.method} not allowed.`, usage });
  } catch (error) {
    console.error("Task API error:", error);
    const message = error?.message || "Internal error";
    const status = /not found/i.test(message) ? 404 : 500;
    return res.status(status).json({ error: message, usage });
  }
}
