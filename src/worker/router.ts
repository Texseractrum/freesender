/**
 * Outreach router engine (2026-12-19). Walks each prospect through a flow of
 * LinkedIn and email steps, one at a time:
 *
 * - wait / wait_accept steps hold the prospect; a step whose condition is
 *   false is skipped, which is how a flow branches (connected or not, email or not);
 * - action steps become a router action that waits for approval (or is
 *   approved at once in "auto" flows) and is then carried out by the account's
 *   provider: dry run (in here, nothing leaves the app), Unipile (in here, over
 *   its API) or "browser" (an outside executor in the owner's own logged-in
 *   browser claims it over the API and reports back);
 * - an email step hands the prospect to a FreeSender campaign, whose own
 *   approval queue still decides when anything is sent;
 * - a reply on either channel stops everything for that person on both.
 */
import { sql } from "drizzle-orm";
import { decryptSecret } from "../core/crypto";
import { DAY, isActionStep, renderTemplate, stepsSchema, type Condition, type FlowStep } from "../core/router";
import type { Env } from "./env";
import { addLeadsToCampaign, getCampaign, getLeadByEmail, importLeads, stopSequencesFor, type Database } from "./store";
import {
  accountUsage,
  dueEnrollments,
  getAction,
  getLiAccount,
  getProspect,
  insertAction,
  listActions,
  listLiAccounts,
  moveAction,
  prospectsBySlugs,
  routerEvent,
  stopProspect,
  updateEnrollment,
  updateLiAccount,
  updateProspect,
  type LiAccountRow,
  type ProspectRow,
  type RouterActionRow,
} from "./store/router";

const HOUR = 3_600_000;
const RECHECK = 5 * 60_000;

function holds(when: Condition, p: ProspectRow): boolean {
  switch (when) {
    case "connected": return p.liStatus === "connected";
    case "not_connected": return p.liStatus !== "connected";
    case "has_email": return Boolean(p.email);
    case "no_email": return !p.email;
    default: return true;
  }
}

/** Why an action step cannot apply to this person right now (it is skipped, not failed). */
function notApplicable(step: FlowStep, p: ProspectRow): string | null {
  if (step.type === "li_invite" && !p.linkedinSlug) return "No LinkedIn profile.";
  if (step.type === "li_invite" && p.liStatus !== "none") return p.liStatus === "connected" ? "Already connected." : "Already invited.";
  if ((step.type === "li_message" || step.type === "li_like") && p.liStatus !== "connected") return "Not connected on LinkedIn.";
  if (step.type === "email" && !p.email) return "No email address.";
  return null;
}

// --- advancing flows ---------------------------------------------------------------

export async function advanceFlows(db: Database, now = Date.now()): Promise<{ moved: number; created: number }> {
  let moved = 0, created = 0;
  for (const { e, f, p } of await dueEnrollments(db, now)) {
    const parsed = stepsSchema.safeParse(f.steps);
    if (!parsed.success) { await updateEnrollment(db, e.id, { nextDueAt: now + HOUR }); continue; }
    const steps = parsed.data;
    let idx = e.stepIndex;
    let startedAt = e.stepStartedAt;
    let nextDue: number | null = null;
    let finished = false, stopped: string | null = null;

    if (p.repliedAt || p.doNotContact) {
      await stopProspect(db, p.id, p.repliedAt ? "replied" : "stopped", p.repliedAt ? "Replied." : "Marked do not contact.");
      continue;
    }
    for (let guard = 0; guard < 40 && nextDue === null && !finished && !stopped; guard++) {
      const step = steps[idx];
      if (!step) { finished = true; break; }
      const next = () => { idx += 1; startedAt = null; };
      if (!holds(step.when, p)) { next(); continue; }

      if (step.type === "wait") {
        if (startedAt === null) startedAt = now;
        const until = startedAt + step.days * DAY;
        if (now >= until) next(); else nextDue = until;
        continue;
      }
      if (step.type === "wait_accept") {
        if (p.liStatus === "connected") { next(); continue; }
        if (p.liStatus === "none") { next(); continue; } // nothing was sent, nothing to wait for
        if (startedAt === null) startedAt = now;
        const until = startedAt + step.timeoutDays * DAY;
        if (now >= until) {
          await routerEvent(db, { prospectId: p.id, channel: "linkedin", kind: "accept_timeout", detail: `Not accepted after ${step.timeoutDays} days (${f.name}).` });
          next();
        } else nextDue = Math.min(until, now + HOUR);
        continue;
      }
      if (!isActionStep(step)) { next(); continue; }

      const existing = await getAction(db, e.id, idx);
      if (existing) {
        if (existing.state === "done" || existing.state === "skipped") { next(); continue; }
        if (existing.state === "failed") { stopped = `Step ${idx + 1} failed: ${existing.error ?? "unknown error"}`; break; }
        if (existing.state === "cancelled") { stopped = existing.error ?? "Cancelled."; break; }
        nextDue = now + RECHECK; // still waiting on approval or execution
        continue;
      }
      const why = notApplicable(step, p);
      const common = { enrollmentId: e.id, stepIndex: idx, flowId: f.id, prospectId: p.id, accountId: step.type === "email" ? null : f.liAccountId, channel: step.type === "email" ? "email" : "linkedin", type: step.type };
      if (why) {
        await insertAction(db, { ...common, body: null, target: null, state: "skipped", error: why });
        next();
        continue;
      }
      const body = step.type === "li_message" ? renderTemplate(step.body, p) : step.type === "li_invite" ? renderTemplate(step.note, p) || null : null;
      await insertAction(db, { ...common, body, target: step.type === "email" ? step.campaignId : null, state: f.approvalMode === "auto" ? "approved" : "needs_approval" });
      created += 1;
      nextDue = now + RECHECK;
    }
    moved += 1;
    if (stopped) {
      await updateEnrollment(db, e.id, { state: "stopped", stopReason: stopped, stepIndex: idx, stepStartedAt: startedAt });
      await routerEvent(db, { prospectId: p.id, channel: "system", kind: "flow_stopped", detail: `${f.name}: ${stopped}` });
    } else if (finished) {
      await updateEnrollment(db, e.id, { state: "finished", stepIndex: idx, stepStartedAt: null });
      await routerEvent(db, { prospectId: p.id, channel: "system", kind: "flow_finished", detail: f.name });
    } else {
      await updateEnrollment(db, e.id, { stepIndex: idx, stepStartedAt: startedAt, nextDueAt: nextDue ?? now + RECHECK });
    }
  }
  return { moved, created };
}

// --- limits ------------------------------------------------------------------------

/** How many more of each LinkedIn action this account may do right now. */
export async function headroom(db: Database, account: LiAccountRow, now = Date.now()) {
  const day = await accountUsage(db, account.id, now - DAY);
  const week = await accountUsage(db, account.id, now - 7 * DAY);
  return {
    li_invite: Math.max(0, Math.min(account.dailyInvites - (day.li_invite ?? 0), account.weeklyInvites - (week.li_invite ?? 0))),
    li_message: Math.max(0, account.dailyMessages - (day.li_message ?? 0)),
    li_like: Math.max(0, account.dailyMessages - (day.li_like ?? 0)),
  } as Record<string, number>;
}

// --- carrying out actions ------------------------------------------------------------

/** What happens to the prospect once an action is done. */
export async function applyDone(db: Database, action: Pick<RouterActionRow, "type" | "prospectId" | "body">, via: string, now = Date.now()) {
  if (action.type === "li_invite") {
    const p = await getProspect(db, action.prospectId);
    if (p && p.liStatus === "none") await updateProspect(db, p.id, { liStatus: "invited", invitedAt: now });
    await routerEvent(db, { prospectId: action.prospectId, channel: "linkedin", kind: "invite_sent", detail: `${action.body ? "With note" : "Blank"} (${via})` });
  } else if (action.type === "li_message") {
    await updateProspect(db, action.prospectId, { lastMessagedAt: now });
    await routerEvent(db, { prospectId: action.prospectId, channel: "linkedin", kind: "message_sent", detail: `${(action.body ?? "").slice(0, 280)} (${via})` });
  } else if (action.type === "li_like") {
    await routerEvent(db, { prospectId: action.prospectId, channel: "linkedin", kind: "post_liked", detail: via });
  }
}

/** Hands a prospect to a FreeSender campaign. FreeSender's own checks and approval still apply before anything is sent. */
async function handOffToEmail(db: Database, action: RouterActionRow): Promise<{ ok: true; detail: string } | { ok: false; error: string }> {
  const p = await getProspect(db, action.prospectId);
  if (!p?.email) return { ok: false, error: "No email address." };
  const campaign = action.target ? await getCampaign(db, action.target) : null;
  if (!campaign || campaign.status === "archived") return { ok: false, error: "The email campaign is missing or archived." };
  await importLeads(db, [{ email: p.email, firstName: p.firstName, lastName: p.name.split(/\s+/).slice(1).join(" "), company: p.company, custom: { linkedin: p.linkedinUrl ?? "", title: p.title } }], { listId: null, updateExisting: false });
  const lead = await getLeadByEmail(db, p.email);
  if (!lead) return { ok: false, error: "Could not add the lead to FreeSender." };
  const r = await addLeadsToCampaign(db, campaign.id, { leadIds: [lead.id] }, { includeAlreadyEmailed: false, includeUnchecked: true, includeRisky: true });
  if (r.added === 1 || r.alreadyInCampaign === 1) return { ok: true, detail: `Added to "${campaign.name}"${campaign.status === "active" ? "" : ` (campaign is ${campaign.status})`}.` };
  const why = r.suppressed ? "on the do-not-contact list" : r.invalid ? "address failed the check" : r.inOtherCampaign ? "already in another running campaign" : r.alreadyEmailed ? "emailed before" : "not accepted";
  return { ok: false, error: `FreeSender did not take them: ${why}.` };
}

// --- Unipile ----------------------------------------------------------------------

type UnipileConf = { dsn: string; accountId: string; apiKey: string };

async function unipileConf(env: Env, a: LiAccountRow): Promise<UnipileConf | null> {
  if (!a.config.dsn || !a.config.accountId || !a.secret) return null;
  return { dsn: a.config.dsn.replace(/\/+$/, "").replace(/^(?!https?:\/\/)/, "https://"), accountId: a.config.accountId, apiKey: await decryptSecret(env.CREDENTIALS_KEY, a.secret) };
}

async function unipile(conf: UnipileConf, path: string, init: { method?: string; json?: unknown; form?: FormData } = {}) {
  const res = await fetch(`${conf.dsn}/api/v1${path}`, {
    method: init.method ?? "GET",
    headers: { "X-API-KEY": conf.apiKey, accept: "application/json", ...(init.json ? { "content-type": "application/json" } : {}) },
    body: init.form ?? (init.json ? JSON.stringify(init.json) : undefined),
    signal: AbortSignal.timeout(30_000),
  });
  const text = await res.text();
  let data: Record<string, unknown> | null = null;
  try { data = JSON.parse(text) as Record<string, unknown>; } catch { /* not json */ }
  if (!res.ok) throw new Error(`Unipile ${res.status}: ${String(data?.detail ?? data?.title ?? text).slice(0, 200)}`);
  return data ?? {};
}

async function unipileProviderId(conf: UnipileConf, slug: string): Promise<string> {
  const user = await unipile(conf, `/users/${encodeURIComponent(slug)}?account_id=${encodeURIComponent(conf.accountId)}`);
  const id = user.provider_id;
  if (typeof id !== "string") throw new Error("Unipile did not return a provider id for this profile.");
  return id;
}

async function runUnipile(env: Env, account: LiAccountRow, action: RouterActionRow, p: ProspectRow): Promise<string> {
  const conf = await unipileConf(env, account);
  if (!conf) throw new Error("Unipile is not set up on this account (DSN, account id and API key).");
  if (!p.linkedinSlug) throw new Error("No LinkedIn profile.");
  const providerId = await unipileProviderId(conf, p.linkedinSlug);
  if (action.type === "li_invite") {
    await unipile(conf, "/users/invite", { method: "POST", json: { provider_id: providerId, account_id: conf.accountId, ...(action.body ? { message: action.body.slice(0, 300) } : {}) } });
    return "Invitation sent through Unipile.";
  }
  if (action.type === "li_message") {
    const form = new FormData();
    form.set("account_id", conf.accountId);
    form.set("attendees_ids", providerId);
    form.set("text", action.body ?? "");
    await unipile(conf, "/chats", { method: "POST", form });
    return "Message sent through Unipile.";
  }
  throw new Error(`Unipile cannot do "${action.type}" here yet.`);
}

/** Checks Unipile for new connections, so wait-for-acceptance steps move on. */
async function syncUnipile(env: Env, db: Database, account: LiAccountRow) {
  const conf = await unipileConf(env, account);
  if (!conf) return;
  const data = await unipile(conf, `/users/relations?account_id=${encodeURIComponent(conf.accountId)}&limit=100`);
  const items = Array.isArray(data.items) ? (data.items as Record<string, unknown>[]) : [];
  await applySync(db, account, {
    connections: items.map((i) => ({ slug: String(i.public_identifier ?? ""), at: typeof i.created_at === "number" ? i.created_at : Date.parse(String(i.created_at ?? "")) || Date.now() })),
  });
}

// --- the in-app executor (dry run, Unipile, email hand-off) ---------------------------

export async function executeActions(env: Env, db: Database, now = Date.now()): Promise<{ done: number; failed: number }> {
  let done = 0, failed = 0;
  const accounts = new Map((await listLiAccounts(db)).map((a) => [a.id, a]));
  const room = new Map<string, Record<string, number>>();
  for (const row of await listActions(db, { states: ["approved"], limit: 100 })) {
    const action = { id: row.id, type: row.type, prospectId: row.prospect_id, body: row.body, target: row.target, accountId: row.account_id } as RouterActionRow;
    if (action.type === "email") {
      if (!(await moveAction(db, action.id, ["approved"], { state: "claimed", claimedAt: now, executedBy: "freesender" }))) continue;
      const r = await handOffToEmail(db, action);
      if (r.ok) {
        await moveAction(db, action.id, ["claimed"], { state: "done", doneAt: Date.now(), result: r.detail });
        await routerEvent(db, { prospectId: action.prospectId, channel: "email", kind: "email_handoff", detail: r.detail });
        done += 1;
      } else {
        await moveAction(db, action.id, ["claimed"], { state: "failed", error: r.error });
        failed += 1;
      }
      continue;
    }
    const account = action.accountId ? accounts.get(action.accountId) : undefined;
    if (!account || account.status !== "active" || account.provider === "browser") continue; // browser actions wait for the outside executor
    if (!room.has(account.id)) room.set(account.id, await headroom(db, account, now));
    const left = room.get(account.id)!;
    if ((left[action.type] ?? 0) <= 0) continue; // over today's limit, try again later
    if (!(await moveAction(db, action.id, ["approved"], { state: "claimed", claimedAt: now, executedBy: account.provider }))) continue;
    left[action.type] = (left[action.type] ?? 0) - 1;
    try {
      let detail = "Dry run: nothing was sent to LinkedIn.";
      if (account.provider === "unipile") {
        const p = await getProspect(db, action.prospectId);
        if (!p) throw new Error("Prospect is gone.");
        detail = await runUnipile(env, account, action, p);
      }
      await moveAction(db, action.id, ["claimed"], { state: "done", doneAt: Date.now(), result: detail });
      await applyDone(db, action, account.provider === "dry_run" ? "dry run" : account.provider);
      done += 1;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      await moveAction(db, action.id, ["claimed"], { state: "failed", error: message.slice(0, 500) });
      await updateLiAccount(db, account.id, { lastError: message.slice(0, 500) });
      failed += 1;
    }
  }
  return { done, failed };
}

// --- the outside executor (the owner's own browser) -----------------------------------

/** Hands up to `max` approved actions of a browser account to the executor, within the account's limits. */
export async function claimForExecutor(db: Database, accountId: string, max: number, now = Date.now()) {
  const account = await getLiAccount(db, accountId);
  if (!account) return { error: "No such account." as const };
  if (account.provider !== "browser") return { error: "This account is not run from a browser." as const };
  if (account.status !== "active") return { actions: [], note: "Account is paused." };
  const left = await headroom(db, account, now);
  const out: ReturnType<typeof publicAction>[] = [];
  for (const row of await listActions(db, { states: ["approved"], accountId, limit: 100 })) {
    if (out.length >= max) break;
    if ((left[row.type] ?? 0) <= 0) continue;
    if (!(await moveAction(db, row.id, ["approved"], { state: "claimed", claimedAt: now, executedBy: "browser" }))) continue;
    left[row.type] = (left[row.type] ?? 0) - 1;
    out.push(publicAction(row));
  }
  return { actions: out, headroom: left };
}

function publicAction(r: Awaited<ReturnType<typeof listActions>>[number]) {
  return { id: r.id, type: r.type, body: r.body, prospect: { id: r.prospect_id, name: r.name, firstName: r.first_name, company: r.company, title: r.title, linkedinUrl: r.linkedin_url, slug: r.linkedin_slug } };
}

/** The executor's report on one claimed action. "skipped" means it was not needed (already connected, profile gone). */
export async function reportFromExecutor(db: Database, id: string, outcome: { status: "done" | "failed" | "skipped"; detail?: string }) {
  const [row] = (await listActions(db, { states: ["claimed"], limit: 500 })).filter((r) => r.id === id);
  if (!row) return false;
  const patch = outcome.status === "done" ? { state: "done", doneAt: Date.now(), result: outcome.detail ?? null } : outcome.status === "skipped" ? { state: "skipped", doneAt: Date.now(), error: outcome.detail ?? "Skipped by the executor." } : { state: "failed", error: outcome.detail ?? "Failed in the browser." };
  if (!(await moveAction(db, id, ["claimed"], patch))) return false;
  if (outcome.status === "done") await applyDone(db, { type: row.type, prospectId: row.prospect_id, body: row.body }, "browser");
  return true;
}

// --- what LinkedIn says (sync from the executor or Unipile) ---------------------------

export type SyncInput = {
  connections?: { slug: string; at?: number; name?: string }[];
  pending?: { slug: string; sentAt?: number }[];
  replies?: { slug: string; at?: number; text?: string }[];
};

export async function applySync(db: Database, account: LiAccountRow, input: SyncInput) {
  const norm = (s: string) => s.trim().toLowerCase();
  let connected = 0, invited = 0, replied = 0;
  const conn = (input.connections ?? []).filter((c) => c.slug);
  for (const p of await prospectsBySlugs(db, conn.map((c) => norm(c.slug)))) {
    if (p.liStatus === "connected") continue;
    const c = conn.find((x) => norm(x.slug) === p.linkedinSlug)!;
    await updateProspect(db, p.id, { liStatus: "connected", connectedAt: c.at ?? Date.now(), invitedAt: p.invitedAt ?? c.at ?? null });
    await routerEvent(db, { prospectId: p.id, channel: "linkedin", kind: "connected", detail: `Accepted (${account.name})`, at: c.at });
    connected += 1;
  }
  const pend = (input.pending ?? []).filter((c) => c.slug);
  for (const p of await prospectsBySlugs(db, pend.map((c) => norm(c.slug)))) {
    if (p.liStatus !== "none") continue;
    const c = pend.find((x) => norm(x.slug) === p.linkedinSlug)!;
    await updateProspect(db, p.id, { liStatus: "invited", invitedAt: c.sentAt ?? Date.now() });
    await routerEvent(db, { prospectId: p.id, channel: "linkedin", kind: "invite_seen", detail: "Pending invitation found on LinkedIn.", at: c.sentAt });
    invited += 1;
  }
  const rep = (input.replies ?? []).filter((c) => c.slug);
  for (const p of await prospectsBySlugs(db, rep.map((c) => norm(c.slug)))) {
    if (p.repliedAt) continue;
    const c = rep.find((x) => norm(x.slug) === p.linkedinSlug)!;
    await markReplied(db, p, "linkedin", c.text ?? "", c.at);
    replied += 1;
  }
  await updateLiAccount(db, account.id, { lastSyncAt: Date.now(), lastError: null });
  return { connected, invited, replied };
}

/**
 * A reply on either channel: the person is out of every flow, every waiting
 * LinkedIn action is cancelled and, when we have their email, every FreeSender
 * sequence for them stops too.
 */
export async function markReplied(db: Database, p: ProspectRow, channel: "linkedin" | "email", text: string, at = Date.now()) {
  await updateProspect(db, p.id, { repliedAt: at, repliedOn: channel });
  const stopped = await stopProspect(db, p.id, "replied", channel === "linkedin" ? "Replied on LinkedIn." : "Replied by email.");
  let emailStopped = 0;
  if (channel === "linkedin" && p.email) emailStopped = await stopSequencesFor(db, { email: p.email }, "replied", "Replied on LinkedIn.");
  await routerEvent(db, { prospectId: p.id, channel, kind: "replied", detail: [text.slice(0, 280), `Stopped ${stopped} flow(s)${emailStopped ? ` and ${emailStopped} email sequence(s)` : ""}.`].filter(Boolean).join(" · "), at });
}

/** Called from inbound mail handling when someone replies (or asks to stop) by email. */
export async function routerEmailReply(db: Database, address: string, optOut: boolean) {
  const rows = await db.all<{ id: string }>(sqlProspectsByEmail(address));
  for (const { id } of rows) {
    const p = await getProspect(db, id);
    if (!p) continue;
    if (optOut) {
      await updateProspect(db, p.id, { doNotContact: true });
      await stopProspect(db, p.id, "stopped", "Asked to stop by email.");
      await routerEvent(db, { prospectId: p.id, channel: "email", kind: "opt_out", detail: "Asked to stop by email." });
    } else if (!p.repliedAt) {
      await markReplied(db, p, "email", "");
    }
  }
}

const sqlProspectsByEmail = (address: string) => sql`SELECT id FROM prospects WHERE email = ${address.trim().toLowerCase()}`;

// --- cron ------------------------------------------------------------------------------

export async function runRouter(env: Env, db: Database, now = Date.now()) {
  const advanced = await advanceFlows(db, now);
  const executed = await executeActions(env, db, now);
  // Once an hour, Unipile accounts are checked for new connections.
  if (Math.floor(now / 60_000) % 60 === 41) {
    for (const a of await listLiAccounts(db)) {
      if (a.provider !== "unipile" || a.status !== "active") continue;
      try { await syncUnipile(env, db, a); } catch (err) { await updateLiAccount(db, a.id, { lastError: err instanceof Error ? err.message : String(err) }); }
    }
  }
  return { ...advanced, ...executed };
}
