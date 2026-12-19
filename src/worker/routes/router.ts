/** Outreach router API: LinkedIn accounts, prospects, flows, the action queue and the browser executor. */
import { sql } from "drizzle-orm";
import { Hono } from "hono";
import { z } from "zod";
import { encryptSecret } from "../../core/crypto";
import { linkedinSlug, PROVIDERS, stepsSchema } from "../../core/router";
import type { AppContext } from "../env";
import { applyDone, applySync, claimForExecutor, headroom, markReplied, reportFromExecutor, runRouter } from "../router";
import { audit, leadTimeline, listCampaigns } from "../store";
import {
  createFlow,
  createLiAccount,
  enrollProspects,
  getActionById,
  getFlow,
  getLiAccount,
  getProspect,
  listActions,
  listFlows,
  listLiAccounts,
  listProspects,
  moveAction,
  prospectEnrollments,
  prospectEvents,
  recentEvents,
  routerEvent,
  routerOverview,
  stopProspect,
  updateEnrollment,
  updateFlow,
  updateLiAccount,
  updateProspect,
  upsertProspects,
  type LiAccountRow,
} from "../store/router";

const fields = (error: z.ZodError) => error.issues.map((i) => ({ path: i.path.join("."), message: i.message }));
const actor = (c: { get: (k: "user") => { id: string } | null }) => `user:${c.get("user")!.id}`;
const isApiKey = (c: { get: (k: "user") => { id: string } | null }) => c.get("user")?.id.startsWith("api:") ?? false;
async function body<T extends z.ZodType>(c: { req: { json: () => Promise<unknown> } }, schema: T): Promise<{ ok: true; data: z.infer<T> } | { ok: false; error: z.ZodError }> {
  const raw = await c.req.json().catch(() => ({}));
  const r = schema.safeParse(raw);
  return r.success ? { ok: true, data: r.data } : { ok: false, error: r.error };
}

/** An account as the dashboard sees it: never the API key. */
const accountView = async (db: Parameters<typeof headroom>[0], a: LiAccountRow) => ({
  id: a.id, name: a.name, provider: a.provider, profileSlug: a.profileSlug, status: a.status, dailyInvites: a.dailyInvites, weeklyInvites: a.weeklyInvites,
  dailyMessages: a.dailyMessages, dsn: a.config.dsn ?? "", unipileAccountId: a.config.accountId ?? "", hasKey: Boolean(a.secret), lastSyncAt: a.lastSyncAt, lastError: a.lastError,
  headroom: await headroom(db, a),
});

const prospectRow = z.object({
  name: z.string().max(200).optional(),
  firstName: z.string().max(100).optional(),
  company: z.string().max(200).optional(),
  title: z.string().max(300).optional(),
  location: z.string().max(200).optional(),
  linkedinUrl: z.string().max(500).nullable().optional(),
  email: z.string().max(320).nullable().optional(),
  tier: z.string().max(100).optional(),
  score: z.number().nullable().optional(),
  tags: z.array(z.string().max(60)).max(20).optional(),
  custom: z.record(z.string(), z.string().max(4000)).optional(),
  liStatus: z.enum(["none", "invited", "connected"]).optional(),
  invitedAt: z.number().nullable().optional(),
  connectedAt: z.number().nullable().optional(),
});

const syncSchema = z.object({
  accountId: z.string(),
  connections: z.array(z.object({ slug: z.string(), at: z.number().optional(), name: z.string().optional() })).max(5000).optional(),
  pending: z.array(z.object({ slug: z.string(), sentAt: z.number().optional() })).max(5000).optional(),
  replies: z.array(z.object({ slug: z.string(), at: z.number().optional(), text: z.string().max(4000).optional() })).max(2000).optional(),
});

export const routerRoute = new Hono<AppContext>()
  // --- overview ---------------------------------------------------------------
  .get("/overview", async (c) => {
    const db = c.get("db");
    const accounts = await listLiAccounts(db);
    return c.json({
      ...(await routerOverview(db)),
      accounts: await Promise.all(accounts.map((a) => accountView(db, a))),
      events: await recentEvents(db, 40),
    });
  })

  .post("/run", async (c) => {
    if (isApiKey(c)) return c.json({ error: "Only the owner can run the router by hand." }, 403);
    return c.json(await runRouter(c.env, c.get("db")));
  })

  // --- LinkedIn accounts ---------------------------------------------------------
  .get("/accounts", async (c) => {
    const db = c.get("db");
    return c.json(await Promise.all((await listLiAccounts(db)).map((a) => accountView(db, a))));
  })

  .post("/accounts", async (c) => {
    if (isApiKey(c)) return c.json({ error: "Only the owner can add accounts." }, 403);
    const r = await body(c, z.object({ name: z.string().trim().min(1).max(80), provider: z.enum(PROVIDERS).default("dry_run"), profileSlug: z.string().max(300).nullable().optional() }));
    if (!r.ok) return c.json({ error: "Check the fields.", fields: fields(r.error) }, 400);
    const a = await createLiAccount(c.get("db"), r.data);
    await audit(c.get("db"), { actor: actor(c), action: "li_account.create", entity: "li_account", entityId: a.id, detail: { provider: a.provider } });
    return c.json({ id: a.id }, 201);
  })

  .patch("/accounts/:id", async (c) => {
    if (isApiKey(c)) return c.json({ error: "Only the owner can change accounts." }, 403);
    const db = c.get("db");
    const a = await getLiAccount(db, c.req.param("id"));
    if (!a) return c.json({ error: "Account not found." }, 404);
    const r = await body(
      c,
      z.object({
        name: z.string().trim().min(1).max(80).optional(),
        provider: z.enum(PROVIDERS).optional(),
        status: z.enum(["active", "paused"]).optional(),
        profileSlug: z.string().max(300).nullable().optional(),
        dailyInvites: z.number().int().min(0).max(100).optional(),
        weeklyInvites: z.number().int().min(0).max(300).optional(),
        dailyMessages: z.number().int().min(0).max(200).optional(),
        dsn: z.string().max(200).optional(),
        unipileAccountId: z.string().max(200).optional(),
        apiKey: z.string().max(500).optional(),
      }),
    );
    if (!r.ok) return c.json({ error: "Check the fields.", fields: fields(r.error) }, 400);
    const { dsn, unipileAccountId, apiKey, profileSlug, ...rest } = r.data;
    await updateLiAccount(db, a.id, {
      ...rest,
      ...(profileSlug !== undefined ? { profileSlug: linkedinSlug(profileSlug) } : {}),
      ...(dsn !== undefined || unipileAccountId !== undefined ? { config: { ...a.config, ...(dsn !== undefined ? { dsn: dsn.trim() } : {}), ...(unipileAccountId !== undefined ? { accountId: unipileAccountId.trim() } : {}) } } : {}),
      ...(apiKey ? { secret: await encryptSecret(c.env.CREDENTIALS_KEY, apiKey.trim()) } : {}),
    });
    await audit(db, { actor: actor(c), action: "li_account.update", entity: "li_account", entityId: a.id, detail: { ...rest, keyChanged: Boolean(apiKey) } });
    return c.json({ ok: true });
  })

  // --- prospects -------------------------------------------------------------------
  .get("/prospects", async (c) => {
    const q = c.req.query();
    return c.json(
      await listProspects(c.get("db"), { search: q.search, liStatus: q.liStatus || undefined, flowId: q.flowId || undefined, source: q.source || undefined, replied: q.replied === "1", limit: Number(q.limit) || 50, offset: Number(q.offset) || 0 }),
    );
  })

  .get("/prospects/sources", async (c) => c.json(await c.get("db").all<{ source: string; n: number }>(sql`SELECT source, count(*) AS n FROM prospects GROUP BY source ORDER BY n DESC`)))

  .post("/prospects/import", async (c) => {
    const r = await body(c, z.object({ source: z.string().trim().min(1).max(80).default("import"), rows: z.array(prospectRow).min(1).max(2000) }));
    if (!r.ok) return c.json({ error: "Check the rows.", fields: fields(r.error).slice(0, 10) }, 400);
    const result = await upsertProspects(c.get("db"), r.data.rows, r.data.source);
    await audit(c.get("db"), { actor: actor(c), action: "prospects.import", entity: "prospect", detail: { source: r.data.source, ...result } });
    return c.json(result);
  })

  .get("/prospects/:id", async (c) => {
    const db = c.get("db");
    const p = await getProspect(db, c.req.param("id"));
    if (!p) return c.json({ error: "Prospect not found." }, 404);
    const [events, enrollments, actions, emails] = await Promise.all([
      prospectEvents(db, p.id),
      prospectEnrollments(db, p.id),
      listActions(db, { states: ["needs_approval", "approved", "claimed", "done", "failed", "skipped", "cancelled"], prospectId: p.id, limit: 200 }),
      p.email ? leadTimeline(db, p.email, 50) : Promise.resolve([]),
    ]);
    return c.json({ prospect: p, events, enrollments, actions, emails });
  })

  .patch("/prospects/:id", async (c) => {
    const db = c.get("db");
    const p = await getProspect(db, c.req.param("id"));
    if (!p) return c.json({ error: "Prospect not found." }, 404);
    const r = await body(c, z.object({ email: z.union([z.literal(""), z.email()]).nullable().optional(), doNotContact: z.boolean().optional(), liStatus: z.enum(["none", "invited", "connected"]).optional() }));
    if (!r.ok) return c.json({ error: "Check the fields.", fields: fields(r.error) }, 400);
    const now = Date.now();
    await updateProspect(db, p.id, {
      ...(r.data.email !== undefined ? { email: r.data.email ? r.data.email.trim().toLowerCase() : null } : {}),
      ...(r.data.doNotContact !== undefined ? { doNotContact: r.data.doNotContact } : {}),
      ...(r.data.liStatus
        ? { liStatus: r.data.liStatus, ...(r.data.liStatus === "connected" ? { connectedAt: p.connectedAt ?? now } : {}), ...(r.data.liStatus !== "none" ? { invitedAt: p.invitedAt ?? now } : {}) }
        : {}),
    });
    if (r.data.doNotContact) await stopProspect(db, p.id, "stopped", "Marked do not contact.");
    if (r.data.liStatus && r.data.liStatus !== p.liStatus) {
      await routerEvent(db, { prospectId: p.id, channel: "linkedin", kind: r.data.liStatus === "connected" ? "connected" : "status_set", detail: `Marked ${r.data.liStatus} by hand.` });
      await runRouter(c.env, db);
    }
    return c.json({ ok: true });
  })

  /** "They replied", set by hand (or as a dry-run test). Stops both channels. */
  .post("/prospects/:id/replied", async (c) => {
    const db = c.get("db");
    const p = await getProspect(db, c.req.param("id"));
    if (!p) return c.json({ error: "Prospect not found." }, 404);
    const r = await body(c, z.object({ channel: z.enum(["linkedin", "email"]).default("linkedin"), text: z.string().max(4000).default("") }));
    if (!r.ok) return c.json({ error: "Check the fields." }, 400);
    if (!p.repliedAt) await markReplied(db, p, r.data.channel, r.data.text || "Marked replied by hand.");
    return c.json({ ok: true });
  })

  .post("/prospects/:id/stop", async (c) => {
    const n = await stopProspect(c.get("db"), c.req.param("id"), "stopped", "Stopped by you.");
    await routerEvent(c.get("db"), { prospectId: c.req.param("id"), channel: "system", kind: "flow_stopped", detail: "Stopped by you." });
    return c.json({ stopped: n });
  })

  // --- flows -------------------------------------------------------------------------
  .get("/flows", async (c) => c.json(await listFlows(c.get("db"))))

  .get("/email-campaigns", async (c) => {
    const rows = await listCampaigns(c.get("db"));
    return c.json(rows.filter((r) => r.status !== "archived").map((r) => ({ id: r.id, name: r.name, status: r.status })));
  })

  .post("/flows", async (c) => {
    const r = await body(c, z.object({ name: z.string().trim().min(1).max(120), liAccountId: z.string().nullable().optional(), steps: stepsSchema.optional() }));
    if (!r.ok) return c.json({ error: "Check the fields.", fields: fields(r.error) }, 400);
    const db = c.get("db");
    const accountId = r.data.liAccountId ?? (await listLiAccounts(db))[0]?.id ?? null;
    const f = await createFlow(db, r.data.name, accountId, r.data.steps ?? []);
    await audit(db, { actor: actor(c), action: "flow.create", entity: "flow", entityId: f.id });
    return c.json({ id: f.id }, 201);
  })

  .get("/flows/:id", async (c) => {
    const f = await getFlow(c.get("db"), c.req.param("id"));
    return f ? c.json(f) : c.json({ error: "Flow not found." }, 404);
  })

  .patch("/flows/:id", async (c) => {
    const db = c.get("db");
    const f = await getFlow(db, c.req.param("id"));
    if (!f) return c.json({ error: "Flow not found." }, 404);
    const r = await body(
      c,
      z.object({
        name: z.string().trim().min(1).max(120).optional(),
        status: z.enum(["draft", "active", "paused", "archived"]).optional(),
        approvalMode: z.enum(["every", "auto"]).optional(),
        liAccountId: z.string().nullable().optional(),
        steps: stepsSchema.optional(),
      }),
    );
    if (!r.ok) return c.json({ error: "Check the steps.", fields: fields(r.error) }, 400);
    // Starting a flow, or letting it run without per-action approval, is the owner's call.
    if (isApiKey(c) && (r.data.status === "active" || r.data.approvalMode === "auto")) return c.json({ error: "Only the owner can start a flow or turn off approvals." }, 403);
    const steps = r.data.steps ?? stepsSchema.safeParse(f.steps).data ?? [];
    if (r.data.status === "active" && steps.length === 0) return c.json({ error: "Add at least one step before starting." }, 400);
    const account = r.data.liAccountId !== undefined ? r.data.liAccountId : f.liAccountId;
    if (r.data.status === "active" && steps.some((s) => s.type.startsWith("li_")) && !account) return c.json({ error: "Pick a LinkedIn account first." }, 400);
    await updateFlow(db, f.id, r.data);
    await audit(db, { actor: actor(c), action: "flow.update", entity: "flow", entityId: f.id, detail: { status: r.data.status, approvalMode: r.data.approvalMode, steps: r.data.steps?.length } });
    if (r.data.status === "active") await runRouter(c.env, db);
    return c.json({ ok: true });
  })

  .post("/flows/:id/enroll", async (c) => {
    const db = c.get("db");
    const f = await getFlow(db, c.req.param("id"));
    if (!f) return c.json({ error: "Flow not found." }, 404);
    const r = await body(c, z.object({ prospectIds: z.array(z.string()).max(5000).optional(), filter: z.object({ liStatus: z.string().optional(), source: z.string().optional(), search: z.string().optional() }).optional() }));
    if (!r.ok) return c.json({ error: "Check the fields." }, 400);
    let ids = r.data.prospectIds ?? [];
    if (r.data.filter) ids = (await listProspects(db, { ...r.data.filter, liStatus: r.data.filter.liStatus || undefined, source: r.data.filter.source || undefined, limit: 500 })).prospects.map((p) => p.id);
    if (ids.length === 0) return c.json({ error: "No prospects matched." }, 400);
    const result = await enrollProspects(db, f.id, ids);
    await audit(db, { actor: actor(c), action: "flow.enroll", entity: "flow", entityId: f.id, detail: result });
    if (f.status === "active") await runRouter(c.env, db);
    return c.json(result);
  })

  // --- the action queue -----------------------------------------------------------------
  .get("/actions", async (c) => {
    const states = (c.req.query("states") ?? "needs_approval,approved,claimed").split(",").filter(Boolean);
    return c.json(await listActions(c.get("db"), { states, limit: Number(c.req.query("limit")) || 200 }));
  })

  .post("/actions/approve", async (c) => {
    if (isApiKey(c)) return c.json({ error: "Only the owner can approve LinkedIn and email actions." }, 403);
    const r = await body(c, z.object({ ids: z.array(z.string()).min(1).max(500) }));
    if (!r.ok) return c.json({ error: "Pick at least one action." }, 400);
    const db = c.get("db");
    let approved = 0;
    for (const id of r.data.ids) if (await moveAction(db, id, ["needs_approval"], { state: "approved" })) approved += 1;
    await audit(db, { actor: actor(c), action: "router.approve", entity: "router_action", detail: { approved } });
    const ran = await runRouter(c.env, db);
    return c.json({ approved, ...ran });
  })

  .patch("/actions/:id", async (c) => {
    const r = await body(c, z.object({ body: z.string().max(8000) }));
    if (!r.ok) return c.json({ error: "Check the text." }, 400);
    const db = c.get("db");
    const a = await getActionById(db, c.req.param("id"));
    if (!a) return c.json({ error: "Action not found." }, 404);
    if (a.type === "li_invite" && r.data.body.length > 300) return c.json({ error: "A connection note can be at most 300 characters." }, 400);
    const ok = await moveAction(db, a.id, ["needs_approval"], { body: r.data.body || null });
    return ok ? c.json({ ok: true }) : c.json({ error: "Only an action waiting for approval can be edited." }, 409);
  })

  .post("/actions/:id/skip", async (c) => {
    const db = c.get("db");
    const ok = await moveAction(db, c.req.param("id"), ["needs_approval", "approved"], { state: "skipped", doneAt: Date.now(), error: "Skipped by you." });
    if (ok) await runRouter(c.env, db);
    return ok ? c.json({ ok: true }) : c.json({ error: "This action can no longer be skipped." }, 409);
  })

  /** Done by hand (you did it on LinkedIn yourself), the outcome of a claimed action that never reported back, or a retry. */
  .post("/actions/:id/resolve", async (c) => {
    if (isApiKey(c)) return c.json({ error: "Only the owner can do this." }, 403);
    const r = await body(c, z.object({ status: z.enum(["done", "failed", "retry"]) }));
    if (!r.ok) return c.json({ error: "Pick done, failed or retry." }, 400);
    const db = c.get("db");
    const a = await getActionById(db, c.req.param("id"));
    if (!a) return c.json({ error: "Action not found." }, 404);
    if (r.data.status === "retry") {
      if (!(await moveAction(db, a.id, ["failed"], { state: "needs_approval", error: null }))) return c.json({ error: "Only a failed action can be retried." }, 409);
      await updateEnrollment(db, a.enrollmentId, { state: "active", stopReason: null, nextDueAt: Date.now() });
      return c.json({ ok: true });
    }
    if (r.data.status === "done") {
      if (!(await moveAction(db, a.id, ["needs_approval", "approved", "claimed"], { state: "done", doneAt: Date.now(), executedBy: a.executedBy ?? "manual", result: "Marked done by you." })))
        return c.json({ error: "This action is already settled." }, 409);
      if (a.channel === "linkedin") await applyDone(db, a, "by hand");
    } else if (!(await moveAction(db, a.id, ["claimed"], { state: "failed", error: "Marked failed by you." }))) return c.json({ error: "Only a claimed action can be marked failed." }, 409);
    await runRouter(c.env, db);
    return c.json({ ok: true });
  })

  // --- the browser executor (API key) ------------------------------------------------------
  .post("/executor/claim", async (c) => {
    const r = await body(c, z.object({ accountId: z.string(), max: z.number().int().min(1).max(20).default(5) }));
    if (!r.ok) return c.json({ error: "Send accountId." }, 400);
    const out = await claimForExecutor(c.get("db"), r.data.accountId, r.data.max);
    return "error" in out ? c.json(out, 400) : c.json(out);
  })

  .post("/executor/report", async (c) => {
    const r = await body(c, z.object({ id: z.string(), status: z.enum(["done", "failed", "skipped"]), detail: z.string().max(1000).optional() }));
    if (!r.ok) return c.json({ error: "Send id and status." }, 400);
    const ok = await reportFromExecutor(c.get("db"), r.data.id, r.data);
    return ok ? c.json({ ok: true }) : c.json({ error: "That action is not claimed." }, 409);
  })

  .post("/executor/sync", async (c) => {
    const r = await body(c, syncSchema);
    if (!r.ok) return c.json({ error: "Check the sync payload.", fields: fields(r.error).slice(0, 10) }, 400);
    const db = c.get("db");
    const account = await getLiAccount(db, r.data.accountId);
    if (!account) return c.json({ error: "Account not found." }, 404);
    const result = await applySync(db, account, r.data);
    await runRouter(c.env, db);
    return c.json(result);
  });
