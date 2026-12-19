/** Outreach router tables: LinkedIn accounts, prospects, flows, enrollments, actions, events. */
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { newId } from "../../core/ids";
import { linkedinSlug, type FlowStep, type Provider } from "../../core/router";
import type { Database } from "./index";
import * as schema from "./schema";

export type LiAccountRow = typeof schema.liAccounts.$inferSelect;
export type ProspectRow = typeof schema.prospects.$inferSelect;
export type FlowRow = typeof schema.flows.$inferSelect;
export type EnrollmentRow = typeof schema.enrollments.$inferSelect;
export type RouterActionRow = typeof schema.routerActions.$inferSelect;

/** Actions not yet carried out. Cancelling or a reply only touches these. */
export const OPEN_ACTION_STATES = ["needs_approval", "approved"];

// --- events (the unified timeline) --------------------------------------------

export async function routerEvent(db: Database, e: { prospectId: string | null; channel: "linkedin" | "email" | "system"; kind: string; detail?: string | null; at?: number }) {
  await db.insert(schema.routerEvents).values({ id: newId("rev"), prospectId: e.prospectId, channel: e.channel, kind: e.kind, detail: e.detail ?? null, at: e.at ?? Date.now() });
}

export async function recentEvents(db: Database, limit = 50) {
  return db
    .select({
      id: schema.routerEvents.id,
      prospectId: schema.routerEvents.prospectId,
      channel: schema.routerEvents.channel,
      kind: schema.routerEvents.kind,
      detail: schema.routerEvents.detail,
      at: schema.routerEvents.at,
      name: schema.prospects.name,
      company: schema.prospects.company,
    })
    .from(schema.routerEvents)
    .leftJoin(schema.prospects, eq(schema.prospects.id, schema.routerEvents.prospectId))
    .orderBy(desc(schema.routerEvents.at))
    .limit(Math.min(limit, 200));
}

// --- LinkedIn accounts ----------------------------------------------------------

export async function listLiAccounts(db: Database): Promise<LiAccountRow[]> {
  const rows = await db.select().from(schema.liAccounts).orderBy(schema.liAccounts.createdAt);
  if (rows.length > 0) return rows;
  // There is always one account, and the first one never touches LinkedIn.
  const now = Date.now();
  const first: LiAccountRow = {
    id: newId("lia"), name: "My LinkedIn", provider: "dry_run", profileSlug: null, status: "active",
    dailyInvites: 20, weeklyInvites: 100, dailyMessages: 30, config: {}, secret: null, lastSyncAt: null, lastError: null, createdAt: now, updatedAt: now,
  };
  await db.insert(schema.liAccounts).values(first);
  return [first];
}

export async function getLiAccount(db: Database, id: string): Promise<LiAccountRow | null> {
  const [row] = await db.select().from(schema.liAccounts).where(eq(schema.liAccounts.id, id));
  return row ?? null;
}

export async function createLiAccount(db: Database, input: { name: string; provider: Provider; profileSlug?: string | null }): Promise<LiAccountRow> {
  const now = Date.now();
  const row: LiAccountRow = {
    id: newId("lia"), name: input.name, provider: input.provider, profileSlug: linkedinSlug(input.profileSlug) ?? null, status: "active",
    dailyInvites: 20, weeklyInvites: 100, dailyMessages: 30, config: {}, secret: null, lastSyncAt: null, lastError: null, createdAt: now, updatedAt: now,
  };
  await db.insert(schema.liAccounts).values(row);
  return row;
}

export async function updateLiAccount(db: Database, id: string, patch: Partial<Omit<LiAccountRow, "id" | "createdAt">>) {
  await db.update(schema.liAccounts).set({ ...patch, updatedAt: Date.now() }).where(eq(schema.liAccounts.id, id));
}

/** Router actions an account carried out (or is carrying out) since `since`, by type. */
export async function accountUsage(db: Database, accountId: string, since: number): Promise<Record<string, number>> {
  const rows = await db.all<{ type: string; n: number }>(sql`
    SELECT type, count(*) AS n FROM router_actions
    WHERE account_id = ${accountId} AND ((state = 'done' AND done_at >= ${since}) OR state = 'claimed')
    GROUP BY type`);
  return Object.fromEntries(rows.map((r) => [r.type, r.n]));
}

// --- prospects -------------------------------------------------------------------

export type ProspectInput = {
  name?: string; firstName?: string; company?: string; title?: string; location?: string; linkedinUrl?: string | null; email?: string | null;
  tier?: string; score?: number | null; tags?: string[]; custom?: Record<string, string>;
  liStatus?: "none" | "invited" | "connected"; invitedAt?: number | null; connectedAt?: number | null;
};

/**
 * Adds prospects, matched by LinkedIn slug (or email when there is no profile).
 * Existing ones get non-empty incoming fields; their connection state only
 * moves forward (none → invited → connected), never back.
 */
export async function upsertProspects(db: Database, rows: ProspectInput[], source: string): Promise<{ added: number; updated: number; invalid: number }> {
  let added = 0, updated = 0, invalid = 0;
  const now = Date.now();
  const rank = { none: 0, invited: 1, connected: 2 } as const;
  for (const r of rows) {
    const slug = linkedinSlug(r.linkedinUrl);
    const email = r.email?.trim().toLowerCase() || null;
    if (!slug && !email) { invalid += 1; continue; }
    const [existing] = await db
      .select()
      .from(schema.prospects)
      .where(slug ? eq(schema.prospects.linkedinSlug, slug) : eq(schema.prospects.email, email!))
      .limit(1);
    const name = (r.name ?? "").trim();
    const firstName = (r.firstName ?? "").trim() || name.split(/\s+/)[0] || "";
    if (!existing) {
      await db.insert(schema.prospects).values({
        id: newId("pro"), name, firstName, company: r.company ?? "", title: r.title ?? "", location: r.location ?? "",
        linkedinUrl: slug ? `https://www.linkedin.com/in/${slug}` : null, linkedinSlug: slug, email, tier: r.tier ?? "", score: r.score ?? null,
        source, tags: r.tags ?? [], custom: r.custom ?? {}, liStatus: r.liStatus ?? "none", invitedAt: r.invitedAt ?? null, connectedAt: r.connectedAt ?? null,
        lastMessagedAt: null, repliedAt: null, repliedOn: null, doNotContact: false, createdAt: now, updatedAt: now,
      });
      added += 1;
      continue;
    }
    const nextStatus = r.liStatus && rank[r.liStatus] > rank[existing.liStatus as keyof typeof rank] ? r.liStatus : existing.liStatus;
    await db
      .update(schema.prospects)
      .set({
        name: name || existing.name, firstName: firstName || existing.firstName, company: r.company || existing.company, title: r.title || existing.title,
        location: r.location || existing.location, email: email ?? existing.email, tier: r.tier || existing.tier, score: r.score ?? existing.score,
        tags: [...new Set([...existing.tags, ...(r.tags ?? [])])], custom: { ...existing.custom, ...(r.custom ?? {}) },
        liStatus: nextStatus, invitedAt: existing.invitedAt ?? r.invitedAt ?? null, connectedAt: existing.connectedAt ?? r.connectedAt ?? null, updatedAt: now,
      })
      .where(eq(schema.prospects.id, existing.id));
    updated += 1;
  }
  return { added, updated, invalid };
}

export type ProspectFilter = { search?: string; liStatus?: string; flowId?: string; replied?: boolean; source?: string; limit?: number; offset?: number };

export async function listProspects(db: Database, f: ProspectFilter = {}) {
  const needle = f.search?.trim().toLowerCase().replace(/[%_\\]/g, "");
  const where = sql.join(
    [
      sql`1 = 1`,
      needle ? sql`(lower(p.name) LIKE ${`%${needle}%`} OR lower(p.company) LIKE ${`%${needle}%`} OR lower(p.title) LIKE ${`%${needle}%`} OR p.email LIKE ${`%${needle}%`})` : null,
      f.liStatus ? sql`p.li_status = ${f.liStatus}` : null,
      f.source ? sql`p.source = ${f.source}` : null,
      f.replied ? sql`p.replied_at IS NOT NULL` : null,
      f.flowId ? sql`p.id IN (SELECT prospect_id FROM enrollments WHERE flow_id = ${f.flowId})` : null,
    ].filter((x): x is NonNullable<typeof x> => x !== null),
    sql` AND `,
  );
  const limit = Math.min(Math.max(f.limit ?? 50, 1), 500);
  const rows = await db.all<{
    id: string; name: string; first_name: string; company: string; title: string; location: string; linkedin_url: string | null; email: string | null;
    tier: string; score: number | null; source: string; li_status: string; invited_at: number | null; connected_at: number | null; replied_at: number | null;
    replied_on: string | null; last_messaged_at: number | null; do_not_contact: number; tags: string; flow: string | null; enrollment_state: string | null; step_index: number | null;
  }>(sql`
    SELECT p.*, (SELECT f.name FROM enrollments e JOIN flows f ON f.id = e.flow_id WHERE e.prospect_id = p.id ORDER BY e.created_at DESC LIMIT 1) AS flow,
      (SELECT e.state FROM enrollments e WHERE e.prospect_id = p.id ORDER BY e.created_at DESC LIMIT 1) AS enrollment_state,
      (SELECT e.step_index FROM enrollments e WHERE e.prospect_id = p.id ORDER BY e.created_at DESC LIMIT 1) AS step_index
    FROM prospects p WHERE ${where}
    ORDER BY COALESCE(p.replied_at, p.connected_at, p.invited_at, 0) DESC, p.score DESC, p.name
    LIMIT ${limit} OFFSET ${Math.max(f.offset ?? 0, 0)}`);
  const total = await db.get<{ n: number }>(sql`SELECT count(*) AS n FROM prospects p WHERE ${where}`);
  return {
    total: total?.n ?? 0,
    prospects: rows.map((r) => ({
      id: r.id, name: r.name, firstName: r.first_name, company: r.company, title: r.title, location: r.location, linkedinUrl: r.linkedin_url, email: r.email,
      tier: r.tier, score: r.score, source: r.source, tags: (() => { try { return JSON.parse(r.tags || "[]") as string[]; } catch { return []; } })(), liStatus: r.li_status, invitedAt: r.invited_at, connectedAt: r.connected_at, repliedAt: r.replied_at,
      repliedOn: r.replied_on, lastMessagedAt: r.last_messaged_at, doNotContact: Boolean(r.do_not_contact), flow: r.flow, enrollmentState: r.enrollment_state, stepIndex: r.step_index,
    })),
  };
}

export async function getProspect(db: Database, id: string): Promise<ProspectRow | null> {
  const [row] = await db.select().from(schema.prospects).where(eq(schema.prospects.id, id));
  return row ?? null;
}

export async function prospectsBySlugs(db: Database, slugs: string[]): Promise<ProspectRow[]> {
  if (slugs.length === 0) return [];
  const out: ProspectRow[] = [];
  for (let i = 0; i < slugs.length; i += 90) out.push(...(await db.select().from(schema.prospects).where(inArray(schema.prospects.linkedinSlug, slugs.slice(i, i + 90)))));
  return out;
}

export async function updateProspect(db: Database, id: string, patch: Partial<Omit<ProspectRow, "id" | "createdAt">>) {
  await db.update(schema.prospects).set({ ...patch, updatedAt: Date.now() }).where(eq(schema.prospects.id, id));
  // An acceptance moves anyone held at "wait for acceptance" along now, not at the next hourly check.
  if (patch.liStatus === "connected") await db.run(sql`UPDATE enrollments SET next_due_at = ${Date.now()} WHERE prospect_id = ${id} AND state = 'active' AND next_due_at > ${Date.now()}`);
}

export async function prospectEvents(db: Database, id: string) {
  return db.select().from(schema.routerEvents).where(eq(schema.routerEvents.prospectId, id)).orderBy(desc(schema.routerEvents.at)).limit(200);
}

export async function prospectEnrollments(db: Database, id: string) {
  return db
    .select({ id: schema.enrollments.id, flowId: schema.enrollments.flowId, flow: schema.flows.name, state: schema.enrollments.state, stepIndex: schema.enrollments.stepIndex, nextDueAt: schema.enrollments.nextDueAt, stopReason: schema.enrollments.stopReason, steps: schema.flows.steps })
    .from(schema.enrollments)
    .innerJoin(schema.flows, eq(schema.flows.id, schema.enrollments.flowId))
    .where(eq(schema.enrollments.prospectId, id))
    .orderBy(desc(schema.enrollments.createdAt));
}

// --- flows -----------------------------------------------------------------------

export async function listFlows(db: Database) {
  const flows = await db.select().from(schema.flows).where(sql`${schema.flows.status} <> 'archived'`).orderBy(desc(schema.flows.createdAt));
  const counts = await db.all<{ flow_id: string; state: string; n: number }>(sql`SELECT flow_id, state, count(*) AS n FROM enrollments GROUP BY flow_id, state`);
  const actions = await db.all<{ flow_id: string; state: string; n: number }>(sql`SELECT flow_id, state, count(*) AS n FROM router_actions GROUP BY flow_id, state`);
  const pick = (rows: { flow_id: string; state: string; n: number }[], id: string) => Object.fromEntries(rows.filter((r) => r.flow_id === id).map((r) => [r.state, r.n]));
  return flows.map((f) => ({ ...f, enrollments: pick(counts, f.id), actions: pick(actions, f.id) }));
}

export async function getFlow(db: Database, id: string): Promise<FlowRow | null> {
  const [row] = await db.select().from(schema.flows).where(eq(schema.flows.id, id));
  return row ?? null;
}

export async function createFlow(db: Database, name: string, liAccountId: string | null, steps: FlowStep[] = []): Promise<FlowRow> {
  const now = Date.now();
  const row: FlowRow = { id: newId("flw"), name, status: "draft", liAccountId, approvalMode: "every", steps, createdAt: now, updatedAt: now };
  await db.insert(schema.flows).values(row);
  return row;
}

export async function updateFlow(db: Database, id: string, patch: Partial<Omit<FlowRow, "id" | "createdAt">>) {
  await db.update(schema.flows).set({ ...patch, updatedAt: Date.now() }).where(eq(schema.flows.id, id));
}

/**
 * Enrols prospects in a flow. Left out: anyone marked do-not-contact, anyone
 * who has replied, anyone already in this flow and anyone still active in
 * another flow (two flows at once would double up on the same person).
 */
export async function enrollProspects(db: Database, flowId: string, prospectIds: string[], now = Date.now()) {
  const ids = JSON.stringify(prospectIds.slice(0, 5000));
  // Tag "locked" = owned by another sequencer (e.g. the construction invite campaign); never enrol them here.
  const tally = await db.get<{ total: number; dnc: number; replied: number; here: number; elsewhere: number; locked: number }>(sql`
    SELECT count(*) AS total,
      sum(CASE WHEN EXISTS (SELECT 1 FROM json_each(p.tags) t WHERE t.value = 'locked') THEN 1 ELSE 0 END) AS locked,
      sum(CASE WHEN p.do_not_contact = 1 THEN 1 ELSE 0 END) AS dnc,
      sum(CASE WHEN p.do_not_contact = 0 AND p.replied_at IS NOT NULL THEN 1 ELSE 0 END) AS replied,
      sum(CASE WHEN EXISTS (SELECT 1 FROM enrollments e WHERE e.prospect_id = p.id AND e.flow_id = ${flowId}) THEN 1 ELSE 0 END) AS here,
      sum(CASE WHEN EXISTS (SELECT 1 FROM enrollments e WHERE e.prospect_id = p.id AND e.flow_id <> ${flowId} AND e.state = 'active') THEN 1 ELSE 0 END) AS elsewhere
    FROM prospects p WHERE p.id IN (SELECT value FROM json_each(${ids}))`);
  const result = await db.run(sql`
    INSERT OR IGNORE INTO enrollments (id, flow_id, prospect_id, state, step_index, step_started_at, next_due_at, stop_reason, created_at, updated_at)
    SELECT 'enr_' || lower(hex(randomblob(10))), ${flowId}, p.id, 'active', 0, NULL, ${now}, NULL, ${now}, ${now}
    FROM prospects p
    WHERE p.id IN (SELECT value FROM json_each(${ids})) AND p.do_not_contact = 0 AND p.replied_at IS NULL
      AND NOT EXISTS (SELECT 1 FROM json_each(p.tags) t WHERE t.value = 'locked')
      AND NOT EXISTS (SELECT 1 FROM enrollments e WHERE e.prospect_id = p.id AND e.flow_id <> ${flowId} AND e.state = 'active')`);
  return { added: result.meta.changes ?? 0, doNotContact: tally?.dnc ?? 0, replied: tally?.replied ?? 0, alreadyInFlow: tally?.here ?? 0, inOtherFlow: tally?.elsewhere ?? 0, locked: tally?.locked ?? 0 };
}

export async function dueEnrollments(db: Database, now: number, limit = 200) {
  return db
    .select({ e: schema.enrollments, f: schema.flows, p: schema.prospects })
    .from(schema.enrollments)
    .innerJoin(schema.flows, eq(schema.flows.id, schema.enrollments.flowId))
    .innerJoin(schema.prospects, eq(schema.prospects.id, schema.enrollments.prospectId))
    .where(and(eq(schema.enrollments.state, "active"), eq(schema.flows.status, "active"), sql`${schema.enrollments.nextDueAt} <= ${now}`))
    .orderBy(schema.enrollments.nextDueAt)
    .limit(limit);
}

export async function updateEnrollment(db: Database, id: string, patch: Partial<Omit<EnrollmentRow, "id" | "createdAt">>) {
  await db.update(schema.enrollments).set({ ...patch, updatedAt: Date.now() }).where(eq(schema.enrollments.id, id));
}

/** Stops every active enrollment of a prospect and cancels whatever is waiting. Returns how many enrollments stopped. */
export async function stopProspect(db: Database, prospectId: string, state: "replied" | "stopped", reason: string): Promise<number> {
  const now = Date.now();
  const res = await db.run(sql`UPDATE enrollments SET state = ${state}, stop_reason = ${reason}, updated_at = ${now} WHERE prospect_id = ${prospectId} AND state = 'active'`);
  await db.run(sql`UPDATE router_actions SET state = 'cancelled', error = ${reason}, updated_at = ${now} WHERE prospect_id = ${prospectId} AND state IN ('needs_approval', 'approved')`);
  return res.meta.changes ?? 0;
}

// --- actions ---------------------------------------------------------------------

export async function getAction(db: Database, enrollmentId: string, stepIndex: number): Promise<RouterActionRow | null> {
  const [row] = await db.select().from(schema.routerActions).where(and(eq(schema.routerActions.enrollmentId, enrollmentId), eq(schema.routerActions.stepIndex, stepIndex)));
  return row ?? null;
}

export async function getActionById(db: Database, id: string): Promise<RouterActionRow | null> {
  const [row] = await db.select().from(schema.routerActions).where(eq(schema.routerActions.id, id));
  return row ?? null;
}

export async function insertAction(db: Database, a: Omit<RouterActionRow, "id" | "createdAt" | "updatedAt" | "claimedAt" | "doneAt" | "executedBy" | "result" | "error"> & { error?: string | null; executedBy?: string | null }) {
  const now = Date.now();
  const row: RouterActionRow = { ...a, id: newId("act"), claimedAt: null, doneAt: a.state === "skipped" ? now : null, executedBy: a.executedBy ?? null, result: null, error: a.error ?? null, createdAt: now, updatedAt: now };
  await db.insert(schema.routerActions).values(row).onConflictDoNothing();
  return row;
}

export async function updateAction(db: Database, id: string, patch: Partial<Omit<RouterActionRow, "id" | "createdAt">>) {
  await db.update(schema.routerActions).set({ ...patch, updatedAt: Date.now() }).where(eq(schema.routerActions.id, id));
  await wakeAfterAction(db, id, patch.state);
}

/** A finished or skipped action lets its flow take the next step straight away (on the next minute's run). */
async function wakeAfterAction(db: Database, actionId: string, state: string | undefined) {
  if (state !== "done" && state !== "skipped") return;
  const now = Date.now();
  await db.run(sql`UPDATE enrollments SET next_due_at = ${now} WHERE state = 'active' AND next_due_at > ${now} AND id = (SELECT enrollment_id FROM router_actions WHERE id = ${actionId})`);
}

/** Moves an action from one of `from` to a new state. False when someone else got there first. */
export async function moveAction(db: Database, id: string, from: string[], patch: Partial<Omit<RouterActionRow, "id" | "createdAt">>): Promise<boolean> {
  const res = await db
    .update(schema.routerActions)
    .set({ ...patch, updatedAt: Date.now() })
    .where(and(eq(schema.routerActions.id, id), inArray(schema.routerActions.state, from)))
    .returning({ id: schema.routerActions.id });
  if (res.length > 0) await wakeAfterAction(db, id, patch.state);
  return res.length > 0;
}

export async function listActions(db: Database, f: { states?: string[]; accountId?: string; provider?: string; prospectId?: string; limit?: number } = {}) {
  const states = JSON.stringify(f.states ?? ["needs_approval", "approved", "claimed"]);
  return db.all<{
    id: string; type: string; channel: string; state: string; body: string | null; target: string | null; error: string | null; result: string | null; executed_by: string | null;
    created_at: number; updated_at: number; done_at: number | null; claimed_at: number | null; step_index: number; flow_id: string; flow: string; account_id: string | null; account: string | null; provider: string | null;
    prospect_id: string; name: string; first_name: string; company: string; title: string; linkedin_url: string | null; linkedin_slug: string | null; email: string | null; li_status: string;
  }>(sql`
    SELECT a.*, f.name AS flow, la.name AS account, la.provider AS provider, p.name, p.first_name, p.company, p.title, p.linkedin_url, p.linkedin_slug, p.email, p.li_status
    FROM router_actions a JOIN flows f ON f.id = a.flow_id JOIN prospects p ON p.id = a.prospect_id LEFT JOIN li_accounts la ON la.id = a.account_id
    WHERE a.state IN (SELECT value FROM json_each(${states}))
      ${f.accountId ? sql`AND a.account_id = ${f.accountId}` : sql``}
      ${f.provider ? sql`AND la.provider = ${f.provider}` : sql``}
      ${f.prospectId ? sql`AND a.prospect_id = ${f.prospectId}` : sql``}
    ORDER BY CASE a.state WHEN 'claimed' THEN 0 WHEN 'needs_approval' THEN 1 WHEN 'approved' THEN 2 ELSE 3 END, a.updated_at DESC
    LIMIT ${Math.min(f.limit ?? 200, 500)}`);
}

// --- dashboard numbers -------------------------------------------------------------

export async function routerOverview(db: Database, now = Date.now()) {
  const p = await db.get<{ total: number; invited: number; connected: number; replied: number; li_replied: number; email_replied: number; with_email: number }>(sql`
    SELECT count(*) AS total,
      sum(CASE WHEN invited_at IS NOT NULL OR li_status IN ('invited', 'connected') THEN 1 ELSE 0 END) AS invited,
      sum(CASE WHEN li_status = 'connected' THEN 1 ELSE 0 END) AS connected,
      sum(CASE WHEN replied_at IS NOT NULL THEN 1 ELSE 0 END) AS replied,
      sum(CASE WHEN replied_on = 'linkedin' THEN 1 ELSE 0 END) AS li_replied,
      sum(CASE WHEN replied_on = 'email' THEN 1 ELSE 0 END) AS email_replied,
      sum(CASE WHEN email IS NOT NULL THEN 1 ELSE 0 END) AS with_email
    FROM prospects`);
  const actions = await db.all<{ state: string; n: number }>(sql`SELECT state, count(*) AS n FROM router_actions GROUP BY state`);
  const week = await db.all<{ type: string; n: number }>(sql`SELECT type, count(*) AS n FROM router_actions WHERE state = 'done' AND done_at >= ${now - 7 * 86_400_000} GROUP BY type`);
  const enrolled = await db.all<{ state: string; n: number }>(sql`SELECT state, count(*) AS n FROM enrollments GROUP BY state`);
  const email = await db.get<{ sent: number; replies: number }>(sql`
    SELECT sum(CASE WHEN direction = 'out' AND status = 'sent' AND kind NOT IN ('probe', 'warmup') THEN 1 ELSE 0 END) AS sent,
      sum(CASE WHEN direction = 'in' AND kind = 'reply' THEN 1 ELSE 0 END) AS replies
    FROM messages`);
  const days = await db.all<{ day: string; channel: string; n: number }>(sql`
    SELECT date(done_at / 1000, 'unixepoch') AS day, channel, count(*) AS n FROM router_actions
    WHERE state = 'done' AND done_at >= ${now - 14 * 86_400_000} AND type <> 'li_like' GROUP BY day, channel`);
  return {
    prospects: p ?? { total: 0, invited: 0, connected: 0, replied: 0, li_replied: 0, email_replied: 0, with_email: 0 },
    actions: Object.fromEntries(actions.map((r) => [r.state, r.n])),
    week: Object.fromEntries(week.map((r) => [r.type, r.n])),
    enrollments: Object.fromEntries(enrolled.map((r) => [r.state, r.n])),
    email: { sent: email?.sent ?? 0, replies: email?.replies ?? 0 },
    days,
  };
}
