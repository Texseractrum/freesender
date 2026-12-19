// Outreach router pages: one dashboard for LinkedIn + email (added 2026-12-19).
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useParams } from "@tanstack/react-router";
import { ArrowDown, ArrowUp, Check, Clock, ExternalLink, GitBranch, Mail, Play, Plus, RefreshCw, Search, Trash2, Upload, UserCheck, Users } from "lucide-react";
import { useMemo, useState, type ReactNode } from "react";
import { toast } from "sonner";
import {
  CONDITION_LABEL,
  CONDITIONS,
  PROVIDER_LABEL,
  PROVIDERS,
  STEP_LABEL,
  type Condition,
  type FlowStep,
  type Provider,
  type StepType,
} from "../../core/router";
import { Badge, BarChart, Button, Card, Drawer, EmptyState, Field, IconTile, Loading, Notice, PageHeader, Select, Stat, Tabs, Textarea } from "@/components/ui";
import { api } from "@/lib/api";
import { cn } from "@/lib/utils";

/** LinkedIn's "in" mark (lucide no longer ships brand logos). */
function Linkedin({ className }: { className?: string; "aria-hidden"?: boolean }) {
  return (
    <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden className={cn("size-4", className)}>
      <path d="M20.45 20.45h-3.56v-5.57c0-1.33-.03-3.04-1.85-3.04-1.85 0-2.14 1.45-2.14 2.94v5.67H9.35V9h3.41v1.56h.05c.48-.9 1.64-1.85 3.37-1.85 3.6 0 4.27 2.37 4.27 5.46v6.28zM5.34 7.43a2.06 2.06 0 1 1 0-4.13 2.06 2.06 0 0 1 0 4.13zM7.12 20.45H3.56V9h3.56v11.45zM22.22 0H1.77C.79 0 0 .77 0 1.73v20.54C0 23.23.79 24 1.77 24h20.45c.98 0 1.78-.77 1.78-1.73V1.73C24 .77 23.2 0 22.22 0z" />
    </svg>
  );
}

// --- types from the API ------------------------------------------------------------

type Account = {
  id: string; name: string; provider: Provider; profileSlug: string | null; status: "active" | "paused"; dailyInvites: number; weeklyInvites: number; dailyMessages: number;
  dsn: string; unipileAccountId: string; hasKey: boolean; lastSyncAt: number | null; lastError: string | null; headroom: Record<string, number>;
};
type EventRow = { id: string; prospectId: string | null; channel: "linkedin" | "email" | "system"; kind: string; detail: string | null; at: number; name?: string | null; company?: string | null };
type Overview = {
  prospects: { total: number; invited: number; connected: number; replied: number; li_replied: number; email_replied: number; with_email: number };
  actions: Record<string, number>; week: Record<string, number>; enrollments: Record<string, number>; email: { sent: number; replies: number };
  days: { day: string; channel: string; n: number }[]; accounts: Account[]; events: EventRow[];
};
type ActionRow = {
  id: string; type: string; channel: string; state: string; body: string | null; target: string | null; error: string | null; result: string | null; executed_by: string | null;
  created_at: number; updated_at: number; done_at: number | null; step_index: number; flow: string; flow_id: string; account: string | null; provider: string | null;
  prospect_id: string; name: string; company: string; title: string; linkedin_url: string | null; email: string | null; li_status: string;
};
type ProspectListRow = {
  id: string; name: string; company: string; title: string; location: string; linkedinUrl: string | null; email: string | null; tier: string; score: number | null; source: string;
  liStatus: string; tags?: string[]; invitedAt: number | null; connectedAt: number | null; repliedAt: number | null; repliedOn: string | null; doNotContact: boolean; flow: string | null; enrollmentState: string | null; stepIndex: number | null;
};
type Flow = {
  id: string; name: string; status: "draft" | "active" | "paused" | "archived"; liAccountId: string | null; approvalMode: "every" | "auto"; steps: FlowStep[];
  enrollments?: Record<string, number>; actions?: Record<string, number>;
};

// --- small helpers -----------------------------------------------------------------

const ago = (t: number | null | undefined) => {
  if (!t) return "–";
  const s = (Date.now() - t) / 1000;
  if (s < 0) return `in ${fmtSpan(-s)}`;
  return `${fmtSpan(s)} ago`;
};
const fmtSpan = (s: number) => (s < 90 ? `${Math.round(s)}s` : s < 5400 ? `${Math.round(s / 60)}m` : s < 129600 ? `${Math.round(s / 3600)}h` : `${Math.round(s / 86400)}d`);
const pct = (a: number, b: number) => (b > 0 ? `${Math.round((a / b) * 100)}%` : "–");
const errorText = (e: unknown) => (e instanceof Error ? e.message : "Something went wrong.");

const TYPE_ICON: Record<string, ReactNode> = {
  li_invite: <UserCheck aria-hidden />,
  li_message: <Linkedin aria-hidden />,
  li_like: <Check aria-hidden />,
  email: <Mail aria-hidden />,
  wait: <Clock aria-hidden />,
  wait_accept: <Clock aria-hidden />,
};
const STATE_TONE: Record<string, "good" | "warn" | "bad" | "neutral" | "brand"> = {
  needs_approval: "warn", approved: "brand", claimed: "brand", done: "good", failed: "bad", skipped: "neutral", cancelled: "neutral",
};
const STATE_LABEL: Record<string, string> = {
  needs_approval: "Needs approval", approved: "Approved, queued", claimed: "In progress", done: "Done", failed: "Failed", skipped: "Skipped", cancelled: "Cancelled",
};
const LI_TONE: Record<string, "good" | "warn" | "neutral"> = { connected: "good", invited: "warn", none: "neutral" };
const LI_LABEL: Record<string, string> = { connected: "Connected", invited: "Invited", none: "Not contacted" };
const PROVIDER_SHORT: Record<string, string> = { dry_run: "Dry run", browser: "My browser", unipile: "Unipile" };

function ChannelDot({ channel }: { channel: string }) {
  return (
    <span className={cn("inline-flex size-7 shrink-0 items-center justify-center rounded-lg [&_svg]:size-3.5", channel === "linkedin" ? "bg-[#0a66c2]/10 text-[#0a66c2]" : channel === "email" ? "bg-violet-500/10 text-violet-600" : "bg-muted text-muted-foreground")}>
      {channel === "linkedin" ? <Linkedin aria-hidden /> : channel === "email" ? <Mail aria-hidden /> : <GitBranch aria-hidden />}
    </span>
  );
}

const EVENT_LABEL: Record<string, string> = {
  invite_sent: "Connection request sent", invite_seen: "Invitation seen on LinkedIn", connected: "Accepted", message_sent: "LinkedIn message sent", post_liked: "Liked a post",
  email_handoff: "Handed to email", replied: "Replied", opt_out: "Asked to stop", accept_timeout: "Did not accept in time", flow_finished: "Finished flow", flow_stopped: "Flow stopped", status_set: "Status changed",
};

function Activity({ events, compact }: { events: EventRow[]; compact?: boolean }) {
  if (events.length === 0) return <p className="py-6 text-center text-sm text-muted-foreground">Nothing yet.</p>;
  return (
    <ul className="divide-y">
      {events.map((e) => (
        <li key={e.id} className="flex items-start gap-3 py-2.5">
          <ChannelDot channel={e.channel} />
          <div className="min-w-0 flex-1 text-sm">
            <p className="truncate">
              <span className="font-semibold">{EVENT_LABEL[e.kind] ?? e.kind}</span>
              {!compact && e.name ? <span className="text-muted-foreground"> · {e.name}{e.company ? `, ${e.company}` : ""}</span> : null}
            </p>
            {e.detail ? <p className="line-clamp-2 text-xs text-muted-foreground">{e.detail}</p> : null}
          </div>
          <span className="shrink-0 text-xs text-muted-foreground tabular-nums">{ago(e.at)}</span>
        </li>
      ))}
    </ul>
  );
}

// --- the router dashboard ------------------------------------------------------------

export function RouterPage() {
  const qc = useQueryClient();
  const overview = useQuery({ queryKey: ["router", "overview"], queryFn: () => api<Overview>("/router/overview"), refetchInterval: 20_000 });
  const queue = useQuery({ queryKey: ["router", "actions"], queryFn: () => api<ActionRow[]>("/router/actions?states=needs_approval,approved,claimed,failed"), refetchInterval: 20_000 });
  const refresh = () => void qc.invalidateQueries({ queryKey: ["router"] });
  const run = useMutation({
    mutationFn: () => api<{ moved: number; created: number; done: number; failed: number }>("/router/run", { method: "POST" }),
    onSuccess: (r) => { toast.success(`Router ran: ${r.created} new actions, ${r.done} done${r.failed ? `, ${r.failed} failed` : ""}.`); refresh(); },
    onError: (e) => toast.error(errorText(e)),
  });

  const o = overview.data;
  const days = useMemo(() => {
    const out: { key: string; label: string; value: number; detail: string }[] = [];
    for (let i = 13; i >= 0; i--) {
      const d = new Date(Date.now() - i * 86_400_000).toISOString().slice(0, 10);
      const li = o?.days.filter((x) => x.day === d && x.channel === "linkedin").reduce((a, b) => a + b.n, 0) ?? 0;
      const em = o?.days.filter((x) => x.day === d && x.channel === "email").reduce((a, b) => a + b.n, 0) ?? 0;
      out.push({ key: d, label: d.slice(5), value: li + em, detail: `${li} LinkedIn · ${em} email` });
    }
    return out;
  }, [o]);

  return (
    <>
      <PageHeader
        title="Outreach router"
        description="LinkedIn and email in one place. Each step waits for your approval unless a flow is set to run on its own, and a reply on either channel stops both."
        actions={
          <>
            <Button variant="outline" onClick={() => run.mutate()} disabled={run.isPending}>
              <RefreshCw aria-hidden className={run.isPending ? "animate-spin" : undefined} />
              Run now
            </Button>
            <Link to="/flows" className="inline-flex h-9 items-center gap-2 rounded-[0.625rem] bg-primary px-4 text-sm font-semibold text-primary-foreground">
              <GitBranch className="size-4" aria-hidden />
              Flows
            </Link>
          </>
        }
      />
      {overview.isError ? <Notice>Could not load the router.</Notice> : null}
      {!o ? <Loading rows={3} /> : (
        <>
          <div className="mb-6 grid grid-cols-2 gap-3 lg:grid-cols-5">
            <Stat label="Prospects" value={o.prospects.total.toLocaleString()} note={`${o.prospects.with_email} with email`} icon={<Users />} />
            <Stat label="Invited on LinkedIn" value={o.prospects.invited.toLocaleString()} note={`${o.week.li_invite ?? 0} by the router this week`} icon={<UserCheck />} iconTone="teal" />
            <Stat label="Accepted" value={o.prospects.connected.toLocaleString()} note={`${pct(o.prospects.connected, o.prospects.invited)} of invited`} tone="good" icon={<Check />} iconTone="teal" />
            <Stat label="Replied" value={o.prospects.replied.toLocaleString()} note={`${o.prospects.li_replied} LinkedIn · ${o.prospects.email_replied} email`} icon={<Linkedin />} iconTone="violet" />
            <Stat label="Emails sent (FreeSender)" value={o.email.sent.toLocaleString()} note={`${o.email.replies} replies`} icon={<Mail />} iconTone="pink" />
          </div>

          <div className="grid gap-6 xl:grid-cols-[minmax(0,1fr)_380px]">
            <div className="grid content-start gap-6">
              <ApprovalQueue rows={queue.data ?? []} loading={queue.isPending} onChange={refresh} />
              <Card title="Actions carried out, last 14 days" description="Connection requests, LinkedIn messages and hand-offs to email, by day.">
                <BarChart data={days} valueLabel="Actions" height={150} />
              </Card>
            </div>
            <div className="grid content-start gap-6">
              <Card title="LinkedIn accounts" actions={<Link to="/linkedin" className="text-sm font-semibold text-brand">Manage</Link>}>
                <ul className="grid gap-3">
                  {o.accounts.map((a) => (
                    <li key={a.id} className="rounded-xl border p-3">
                      <div className="flex items-center justify-between gap-2">
                        <span className="min-w-0 truncate font-semibold">{a.name}</span>
                        <Badge tone={a.provider === "dry_run" ? "neutral" : a.status === "active" ? "good" : "warn"} live={a.provider !== "dry_run" && a.status === "active"}>
                          {PROVIDER_SHORT[a.provider]}{a.status === "paused" ? " · paused" : ""}
                        </Badge>
                      </div>
                      <p className="mt-1 text-xs text-muted-foreground">
                        Room today: {a.headroom.li_invite} invites · {a.headroom.li_message} messages
                        {a.lastSyncAt ? ` · synced ${ago(a.lastSyncAt)}` : ""}
                      </p>
                      {a.lastError ? <p className="mt-1 text-xs text-destructive">{a.lastError}</p> : null}
                    </li>
                  ))}
                </ul>
              </Card>
              <Card title="Activity" description="Both channels, newest first.">
                <Activity events={o.events} />
              </Card>
            </div>
          </div>
        </>
      )}
    </>
  );
}

function ApprovalQueue({ rows, loading, onChange }: { rows: ActionRow[]; loading: boolean; onChange: () => void }) {
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [editing, setEditing] = useState<ActionRow | null>(null);
  const [tab, setTab] = useState<"needs_approval" | "in_flight" | "failed">("needs_approval");
  const waiting = rows.filter((r) => r.state === "needs_approval");
  const inFlight = rows.filter((r) => r.state === "approved" || r.state === "claimed");
  const failed = rows.filter((r) => r.state === "failed");
  const visible = tab === "needs_approval" ? waiting : tab === "in_flight" ? inFlight : failed;

  const approve = useMutation({
    mutationFn: (ids: string[]) => api<{ approved: number; done: number }>("/router/actions/approve", { method: "POST", body: { ids } }),
    onSuccess: (r) => { toast.success(`Approved ${r.approved}${r.done ? `, ${r.done} carried out` : ""}.`); setPicked(new Set()); onChange(); },
    onError: (e) => toast.error(errorText(e)),
  });
  const act = useMutation({
    mutationFn: ({ id, path, body }: { id: string; path: string; body?: unknown }) => api(`/router/actions/${id}/${path}`, { method: "POST", body: body ?? {} }),
    onSuccess: () => onChange(),
    onError: (e) => toast.error(errorText(e)),
  });

  return (
    <Card
      title="Approval queue"
      description="Every LinkedIn action and every hand-off to email waits here for you. Edit the text before you approve if you like."
      actions={
        tab === "needs_approval" && waiting.length > 0 ? (
          <div className="flex gap-2">
            {picked.size > 0 ? <Button size="sm" onClick={() => approve.mutate([...picked])} disabled={approve.isPending}>Approve {picked.size}</Button> : null}
            <Button size="sm" variant="soft" onClick={() => approve.mutate(waiting.map((w) => w.id))} disabled={approve.isPending}>Approve all {waiting.length}</Button>
          </div>
        ) : null
      }
    >
      <Tabs
        label="Queue"
        items={["needs_approval", "in_flight", "failed"] as const}
        value={tab}
        onChange={setTab}
        labelOf={(k) => (k === "needs_approval" ? `Waiting on you (${waiting.length})` : k === "in_flight" ? `Queued / running (${inFlight.length})` : `Failed (${failed.length})`)}
      />
      {loading ? <Loading rows={2} /> : visible.length === 0 ? (
        <p className="py-8 text-center text-sm text-muted-foreground">{tab === "needs_approval" ? "Nothing waiting. New steps show up here as flows reach them." : "Nothing here."}</p>
      ) : (
        <ul className="divide-y">
          {visible.map((r) => (
            <li key={r.id} className="flex items-start gap-3 py-3">
              {tab === "needs_approval" ? (
                <input type="checkbox" aria-label={`Pick ${r.name}`} className="mt-2 size-4" checked={picked.has(r.id)} onChange={(e) => { const n = new Set(picked); if (e.target.checked) n.add(r.id); else n.delete(r.id); setPicked(n); }} />
              ) : null}
              <IconTile tone={r.channel === "email" ? "violet" : "brand"} className="size-9 rounded-lg [&_svg]:size-4">{TYPE_ICON[r.type]}</IconTile>
              <div className="min-w-0 flex-1">
                <p className="text-sm">
                  <span className="font-semibold">{STEP_LABEL[r.type as StepType] ?? r.type}</span>
                  <span className="text-muted-foreground"> → </span>
                  {r.linkedin_url ? <a href={r.linkedin_url} target="_blank" rel="noreferrer" className="font-semibold hover:text-brand">{r.name}</a> : <span className="font-semibold">{r.name}</span>}
                  <span className="text-muted-foreground">{r.company ? `, ${r.company}` : ""}</span>
                </p>
                <p className="text-xs text-muted-foreground">
                  {r.flow} · step {r.step_index + 1}{r.channel === "linkedin" && r.account ? ` · ${r.account} (${PROVIDER_SHORT[r.provider ?? ""] ?? r.provider})` : ""} · {ago(r.updated_at)}
                </p>
                {r.body ? <p className="mt-1.5 rounded-lg bg-muted/60 px-3 py-2 text-[13px] whitespace-pre-wrap">{r.body}</p> : r.type === "li_invite" ? <p className="mt-1 text-xs text-muted-foreground">Blank request (no note).</p> : null}
                {r.error ? <p className="mt-1 text-xs text-destructive">{r.error}</p> : null}
                {r.state === "claimed" ? <p className="mt-1 text-xs text-warning">Taken by the {r.executed_by ?? "executor"}; waiting for it to report back.</p> : null}
              </div>
              <div className="flex shrink-0 flex-wrap justify-end gap-1.5">
                {r.state === "needs_approval" ? (
                  <>
                    {r.type === "li_invite" || r.type === "li_message" ? <Button size="sm" variant="ghost" onClick={() => setEditing(r)}>Edit</Button> : null}
                    <Button size="sm" variant="ghost" onClick={() => act.mutate({ id: r.id, path: "skip" })}>Skip</Button>
                    <Button size="sm" onClick={() => approve.mutate([r.id])}>Approve</Button>
                  </>
                ) : r.state === "failed" ? (
                  <Button size="sm" variant="outline" onClick={() => act.mutate({ id: r.id, path: "resolve", body: { status: "retry" } })}>Retry</Button>
                ) : r.state === "claimed" ? (
                  <>
                    <Button size="sm" variant="ghost" onClick={() => act.mutate({ id: r.id, path: "resolve", body: { status: "failed" } })}>It failed</Button>
                    <Button size="sm" variant="outline" onClick={() => act.mutate({ id: r.id, path: "resolve", body: { status: "done" } })}>It went out</Button>
                  </>
                ) : (
                  <>
                    <Button size="sm" variant="ghost" onClick={() => act.mutate({ id: r.id, path: "skip" })}>Cancel</Button>
                    <Button size="sm" variant="outline" onClick={() => act.mutate({ id: r.id, path: "resolve", body: { status: "done" } })}>I did it by hand</Button>
                  </>
                )}
              </div>
            </li>
          ))}
        </ul>
      )}
      <EditAction row={editing} onClose={() => setEditing(null)} onSaved={() => { setEditing(null); onChange(); }} />
    </Card>
  );
}

function EditAction({ row, onClose, onSaved }: { row: ActionRow | null; onClose: () => void; onSaved: () => void }) {
  const [text, setText] = useState("");
  const [seen, setSeen] = useState<string | null>(null);
  if (row && seen !== row.id) { setSeen(row.id); setText(row.body ?? ""); }
  const save = useMutation({
    mutationFn: () => api(`/router/actions/${row!.id}`, { method: "PATCH", body: { body: text } }),
    onSuccess: () => { toast.success("Saved."); onSaved(); },
    onError: (e) => toast.error(errorText(e)),
  });
  const limit = row?.type === "li_invite" ? 300 : 8000;
  return (
    <Drawer open={Boolean(row)} onClose={onClose} title={row ? STEP_LABEL[row.type as StepType] : ""} subtitle={row ? `${row.name}${row.company ? `, ${row.company}` : ""}` : undefined}
      footer={<div className="flex justify-end gap-2"><Button variant="ghost" onClick={onClose}>Cancel</Button><Button onClick={() => save.mutate()} disabled={save.isPending || text.length > limit}>Save</Button></div>}>
      <Textarea label={row?.type === "li_invite" ? "Connection note (empty = blank request)" : "Message"} hint={`${text.length} / ${limit} characters`} className="min-h-48" value={text} onChange={(e) => setText(e.target.value)} />
    </Drawer>
  );
}

// --- prospects -----------------------------------------------------------------------------

const STATUS_TABS = ["all", "none", "invited", "connected", "replied"] as const;

export function ProspectsPage() {
  const qc = useQueryClient();
  const [status, setStatus] = useState<(typeof STATUS_TABS)[number]>("all");
  const [search, setSearch] = useState("");
  const [source, setSource] = useState("");
  const [page, setPage] = useState(0);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [open, setOpen] = useState<string | null>(null);
  const [importing, setImporting] = useState(false);
  const [flowId, setFlowId] = useState("");
  const params = new URLSearchParams({ limit: "50", offset: String(page * 50), ...(search ? { search } : {}), ...(source ? { source } : {}), ...(status === "replied" ? { replied: "1" } : status !== "all" ? { liStatus: status } : {}) });
  const list = useQuery({ queryKey: ["router", "prospects", params.toString()], queryFn: () => api<{ total: number; prospects: ProspectListRow[] }>(`/router/prospects?${params}`) });
  const sources = useQuery({ queryKey: ["router", "sources"], queryFn: () => api<{ source: string; n: number }[]>("/router/prospects/sources") });
  const flows = useQuery({ queryKey: ["router", "flows"], queryFn: () => api<Flow[]>("/router/flows") });
  const enroll = useMutation({
    mutationFn: (body: unknown) => api<{ added: number; alreadyInFlow: number; inOtherFlow: number; replied: number; doNotContact: number; locked: number }>(`/router/flows/${flowId}/enroll`, { method: "POST", body }),
    onSuccess: (r) => {
      const left = [r.alreadyInFlow && `${r.alreadyInFlow} already in it`, r.inOtherFlow && `${r.inOtherFlow} in another flow`, r.replied && `${r.replied} replied`, r.doNotContact && `${r.doNotContact} do-not-contact`, r.locked && `${r.locked} locked to the invite campaign`].filter(Boolean).join(", ");
      toast.success(`Added ${r.added} to the flow${left ? ` (left out: ${left})` : ""}.`);
      setPicked(new Set());
      void qc.invalidateQueries({ queryKey: ["router"] });
    },
    onError: (e) => toast.error(errorText(e)),
  });
  const rows = list.data?.prospects ?? [];
  const total = list.data?.total ?? 0;

  return (
    <>
      <PageHeader
        title="Prospects"
        description="Everyone you reach on LinkedIn, email or both. Email is optional: people without one can still go through LinkedIn steps."
        actions={<Button onClick={() => setImporting(true)}><Upload aria-hidden />Import</Button>}
      />
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <Tabs label="Status" className="mb-0" items={STATUS_TABS} value={status} onChange={(v) => { setStatus(v); setPage(0); }} labelOf={(k) => (k === "all" ? "All" : k === "replied" ? "Replied" : LI_LABEL[k])} />
        <div className="flex flex-wrap items-center gap-2">
          <select aria-label="Source" className="h-10 border px-3 text-sm" value={source} onChange={(e) => { setSource(e.target.value); setPage(0); }}>
            <option value="">All sources</option>
            {sources.data?.map((s) => <option key={s.source} value={s.source}>{s.source} ({s.n})</option>)}
          </select>
          <div className="relative w-64">
            <Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden />
            <input type="search" aria-label="Search prospects" className="h-10 w-full border pr-3 pl-9 text-sm" placeholder="Name, company, title, email" value={search} onChange={(e) => { setSearch(e.target.value); setPage(0); }} />
          </div>
        </div>
      </div>

      <div className="mb-3 flex flex-wrap items-center gap-2 rounded-xl border bg-card px-3 py-2 text-sm">
        <span className="text-muted-foreground">{picked.size > 0 ? `${picked.size} picked` : `${total.toLocaleString()} match`}</span>
        <span className="mx-1 h-5 w-px bg-border" />
        <select aria-label="Flow" className="h-9 border px-2 text-sm" value={flowId} onChange={(e) => setFlowId(e.target.value)}>
          <option value="">Pick a flow…</option>
          {flows.data?.map((f) => <option key={f.id} value={f.id}>{f.name} ({f.status})</option>)}
        </select>
        <Button size="sm" disabled={!flowId || picked.size === 0 || enroll.isPending} onClick={() => enroll.mutate({ prospectIds: [...picked] })}>Add picked to flow</Button>
        <Button size="sm" variant="outline" disabled={!flowId || total === 0 || enroll.isPending} onClick={() => enroll.mutate({ filter: { liStatus: status !== "all" && status !== "replied" ? status : undefined, source: source || undefined, search: search || undefined } })}>
          Add all {Math.min(total, 500)} matching
        </Button>
      </div>

      {list.isPending ? <Loading rows={4} /> : rows.length === 0 ? (
        <EmptyState icon={<Users />} title="No prospects here">Import a CSV or JSON list, or sync the LinkedIn campaign with the import script.</EmptyState>
      ) : (
        <div className="overflow-x-auto rounded-2xl border bg-card shadow-sm">
          <table className="w-full text-sm">
            <thead className="border-b text-left text-[11px] font-bold tracking-wider text-muted-foreground uppercase">
              <tr>
                <th className="w-10 px-3 py-2.5"><input type="checkbox" aria-label="Pick all on this page" className="size-4" checked={rows.every((r) => picked.has(r.id))} onChange={(e) => { const n = new Set(picked); for (const r of rows) { if (e.target.checked) n.add(r.id); else n.delete(r.id); } setPicked(n); }} /></th>
                <th className="px-3 py-2.5">Person</th>
                <th className="px-3 py-2.5">LinkedIn</th>
                <th className="px-3 py-2.5">Email</th>
                <th className="px-3 py-2.5">Flow</th>
                <th className="px-3 py-2.5 text-right">Last touch</th>
              </tr>
            </thead>
            <tbody className="divide-y">
              {rows.map((p) => (
                <tr key={p.id} className="cursor-pointer hover:bg-muted/40" onClick={() => setOpen(p.id)}>
                  <td className="px-3 py-2.5" onClick={(e) => e.stopPropagation()}>
                    <input type="checkbox" aria-label={`Pick ${p.name}`} className="size-4" checked={picked.has(p.id)} onChange={(e) => { const n = new Set(picked); if (e.target.checked) n.add(p.id); else n.delete(p.id); setPicked(n); }} />
                  </td>
                  <td className="max-w-[22rem] px-3 py-2.5">
                    <p className="truncate font-semibold">{p.name || "(no name)"}{p.doNotContact ? <span className="ml-2 text-xs text-destructive">do not contact</span> : null}{p.tags?.includes("locked") ? <span className="ml-2 text-xs text-muted-foreground">locked to invite campaign</span> : null}</p>
                    <p className="truncate text-xs text-muted-foreground">{[p.title, p.company].filter(Boolean).join(" · ")}</p>
                  </td>
                  <td className="px-3 py-2.5">
                    {p.repliedAt ? <Badge tone="brand">Replied{p.repliedOn ? ` (${p.repliedOn})` : ""}</Badge> : <Badge tone={LI_TONE[p.liStatus] ?? "neutral"}>{LI_LABEL[p.liStatus] ?? p.liStatus}</Badge>}
                  </td>
                  <td className="max-w-[14rem] truncate px-3 py-2.5 text-xs text-muted-foreground">{p.email ?? "–"}</td>
                  <td className="px-3 py-2.5 text-xs">{p.flow ? <span>{p.flow} <span className="text-muted-foreground">· {p.enrollmentState}{p.enrollmentState === "active" ? `, step ${(p.stepIndex ?? 0) + 1}` : ""}</span></span> : <span className="text-muted-foreground">–</span>}</td>
                  <td className="px-3 py-2.5 text-right text-xs text-muted-foreground tabular-nums">{ago(p.repliedAt ?? p.connectedAt ?? p.invitedAt)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {total > 50 ? (
        <div className="mt-3 flex items-center justify-end gap-2 text-sm">
          <span className="text-muted-foreground">{page * 50 + 1}–{Math.min(total, page * 50 + 50)} of {total.toLocaleString()}</span>
          <Button size="sm" variant="outline" disabled={page === 0} onClick={() => setPage(page - 1)}>Previous</Button>
          <Button size="sm" variant="outline" disabled={(page + 1) * 50 >= total} onClick={() => setPage(page + 1)}>Next</Button>
        </div>
      ) : null}
      <ProspectDrawer id={open} onClose={() => setOpen(null)} />
      <ImportDrawer open={importing} onClose={() => setImporting(false)} />
    </>
  );
}

type ProspectDetail = {
  prospect: ProspectListRow & { custom: Record<string, string>; tags: string[]; lastMessagedAt: number | null };
  events: EventRow[];
  enrollments: { id: string; flow: string; state: string; stepIndex: number; nextDueAt: number; stopReason: string | null; steps: FlowStep[] }[];
  actions: ActionRow[];
  emails: { id: string; direction: "in" | "out"; kind: string; subject: string | null; bodyText: string | null; at: string | number }[];
};

function ProspectDrawer({ id, onClose }: { id: string | null; onClose: () => void }) {
  const qc = useQueryClient();
  const detail = useQuery({ queryKey: ["router", "prospect", id], queryFn: () => api<ProspectDetail>(`/router/prospects/${id}`), enabled: Boolean(id) });
  const [email, setEmail] = useState<string | null>(null);
  const done = () => { void qc.invalidateQueries({ queryKey: ["router"] }); };
  const patch = useMutation({ mutationFn: (body: unknown) => api(`/router/prospects/${id}`, { method: "PATCH", body }), onSuccess: () => { toast.success("Saved."); setEmail(null); done(); }, onError: (e) => toast.error(errorText(e)) });
  const replied = useMutation({ mutationFn: (channel: string) => api(`/router/prospects/${id}/replied`, { method: "POST", body: { channel } }), onSuccess: () => { toast.success("Marked replied. Every flow and email sequence for them is stopped."); done(); }, onError: (e) => toast.error(errorText(e)) });
  const stop = useMutation({ mutationFn: () => api(`/router/prospects/${id}/stop`, { method: "POST" }), onSuccess: () => { toast.success("Stopped."); done(); }, onError: (e) => toast.error(errorText(e)) });
  const d = detail.data;
  const p = d?.prospect;

  // One timeline: router events plus every email to or from them.
  const timeline = useMemo(() => {
    if (!d) return [];
    const mails = d.emails.map((m) => ({ id: m.id, prospectId: null, channel: "email" as const, kind: m.direction === "out" ? "email_out" : "email_in", detail: [m.subject, (m.bodyText ?? "").slice(0, 200)].filter(Boolean).join(" · "), at: typeof m.at === "number" ? m.at : Date.parse(m.at) }));
    return [...d.events, ...mails].sort((a, b) => b.at - a.at);
  }, [d]);
  EVENT_LABEL.email_out = "Email sent";
  EVENT_LABEL.email_in = "Email received";

  return (
    <Drawer open={Boolean(id)} onClose={onClose} title={p?.name ?? "Prospect"} subtitle={p ? [p.title, p.company].filter(Boolean).join(" · ") : undefined}>
      {!d || !p ? <Loading rows={3} /> : (
        <div className="grid gap-5">
          <div className="flex flex-wrap gap-2">
            {p.repliedAt ? <Badge tone="brand">Replied on {p.repliedOn}</Badge> : <Badge tone={LI_TONE[p.liStatus] ?? "neutral"}>{LI_LABEL[p.liStatus]}</Badge>}
            {p.doNotContact ? <Badge tone="bad">Do not contact</Badge> : null}
            {p.tier ? <Badge>{p.tier}</Badge> : null}
            {p.source ? <Badge>{p.source}</Badge> : null}
          </div>
          <div className="grid gap-1 text-sm">
            {p.linkedinUrl ? <a href={p.linkedinUrl} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1.5 font-semibold text-brand"><Linkedin className="size-4" aria-hidden />{p.linkedinUrl.replace("https://www.", "")}<ExternalLink className="size-3" aria-hidden /></a> : null}
            {p.location ? <p className="text-muted-foreground">{p.location}</p> : null}
            <p className="text-muted-foreground">Invited {ago(p.invitedAt)} · accepted {ago(p.connectedAt)}</p>
          </div>
          <form className="flex items-end gap-2" onSubmit={(e) => { e.preventDefault(); patch.mutate({ email: (email ?? p.email ?? "").trim() }); }}>
            <div className="flex-1"><Field label="Email" type="email" placeholder="Add an email to use email steps" value={email ?? p.email ?? ""} onChange={(e) => setEmail(e.target.value)} /></div>
            <Button type="submit" variant="outline" disabled={email === null || patch.isPending}>Save</Button>
          </form>
          <div className="flex flex-wrap gap-2">
            {p.liStatus !== "connected" ? <Button size="sm" variant="outline" onClick={() => patch.mutate({ liStatus: "connected" })}>Mark accepted</Button> : null}
            {!p.repliedAt ? <Button size="sm" variant="outline" onClick={() => replied.mutate("linkedin")}>Replied on LinkedIn</Button> : null}
            {!p.repliedAt ? <Button size="sm" variant="outline" onClick={() => replied.mutate("email")}>Replied by email</Button> : null}
            <Button size="sm" variant="ghost" onClick={() => stop.mutate()}>Stop flows</Button>
            <Button size="sm" variant="danger" onClick={() => patch.mutate({ doNotContact: !p.doNotContact })}>{p.doNotContact ? "Allow contact" : "Do not contact"}</Button>
          </div>
          {d.enrollments.length > 0 ? (
            <section>
              <h3 className="mb-2 text-[13px] font-bold">Flows</h3>
              <ul className="grid gap-2">
                {d.enrollments.map((e) => (
                  <li key={e.id} className="rounded-xl border p-3 text-sm">
                    <p className="font-semibold">{e.flow} <span className="font-normal text-muted-foreground">· {e.state}</span></p>
                    <p className="text-xs text-muted-foreground">
                      {e.state === "active" ? `Step ${e.stepIndex + 1} of ${e.steps.length}: ${STEP_LABEL[e.steps[e.stepIndex]?.type as StepType] ?? "–"} · next check ${ago(e.nextDueAt)}` : e.stopReason ?? ""}
                    </p>
                  </li>
                ))}
              </ul>
            </section>
          ) : null}
          {Object.keys(p.custom ?? {}).length > 0 ? (
            <section>
              <h3 className="mb-2 text-[13px] font-bold">Notes</h3>
              <dl className="grid gap-2 text-sm">
                {Object.entries(p.custom).filter(([, v]) => v).map(([k, v]) => (
                  <div key={k}><dt className="text-xs font-semibold text-muted-foreground">{k}</dt><dd className="whitespace-pre-wrap">{v}</dd></div>
                ))}
              </dl>
            </section>
          ) : null}
          <section>
            <h3 className="mb-2 text-[13px] font-bold">Timeline (LinkedIn + email)</h3>
            <Activity events={timeline} compact />
          </section>
        </div>
      )}
    </Drawer>
  );
}

/** A small CSV reader: quoted fields, commas and new lines inside quotes. */
function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [], cell = "", quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') { cell += '"'; i++; } else if (ch === '"') quoted = false; else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ",") { row.push(cell); cell = ""; }
    else if (ch === "\n" || ch === "\r") { if (ch === "\r" && text[i + 1] === "\n") i++; row.push(cell); rows.push(row); row = []; cell = ""; }
    else cell += ch;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows.filter((r) => r.some((c) => c.trim()));
}

const COLUMN_GUESS: Record<string, string[]> = {
  name: ["name", "full_name", "fullname"], firstName: ["first", "first_name", "firstname"], company: ["company", "company_name", "organization"], title: ["title", "headline", "position", "role"],
  location: ["location", "city"], linkedinUrl: ["url", "linkedin", "linkedin_url", "profile_url", "profile", "linkedinurl"], email: ["email", "work_email", "email_address"], tier: ["tier"], score: ["score", "coffeescore", "coffee_score"],
};

function ImportDrawer({ open, onClose }: { open: boolean; onClose: () => void }) {
  const qc = useQueryClient();
  const [text, setText] = useState("");
  const [source, setSource] = useState("import");
  const parsed = useMemo(() => {
    const t = text.trim();
    if (!t) return [];
    if (t.startsWith("[")) { try { return JSON.parse(t) as Record<string, unknown>[]; } catch { return []; } }
    const rows = parseCsv(t);
    const head = (rows[0] ?? []).map((h) => h.trim().toLowerCase().replace(/[\s-]+/g, "_"));
    return rows.slice(1).map((r) => {
      const out: Record<string, unknown> = { custom: {} as Record<string, string> };
      head.forEach((h, i) => {
        const v = (r[i] ?? "").trim();
        const field = Object.entries(COLUMN_GUESS).find(([, names]) => names.includes(h))?.[0];
        if (field === "score") out.score = Number(v) || null;
        else if (field) out[field] = v;
        else if (v) (out.custom as Record<string, string>)[h] = v.slice(0, 4000);
      });
      return out;
    });
  }, [text]);
  const send = useMutation({
    mutationFn: () => api<{ added: number; updated: number; invalid: number }>("/router/prospects/import", { method: "POST", body: { source, rows: parsed.slice(0, 2000) } }),
    onSuccess: (r) => { toast.success(`Added ${r.added}, updated ${r.updated}${r.invalid ? `, ${r.invalid} without a LinkedIn URL or email` : ""}.`); setText(""); onClose(); void qc.invalidateQueries({ queryKey: ["router"] }); },
    onError: (e) => toast.error(errorText(e)),
  });
  return (
    <Drawer open={open} onClose={onClose} title="Import prospects" subtitle="Paste a CSV with a header row, or a JSON array."
      footer={<div className="flex items-center justify-between gap-2"><span className="text-sm text-muted-foreground">{parsed.length} rows read</span><Button onClick={() => send.mutate()} disabled={parsed.length === 0 || send.isPending}>Import {parsed.length}</Button></div>}>
      <div className="grid gap-4">
        <Field label="Source label" hint="Shown on each prospect and usable as a filter." value={source} onChange={(e) => setSource(e.target.value)} />
        <Textarea label="CSV or JSON" className="min-h-72 font-mono text-xs" placeholder={"name,company,title,url,email\nJane Doe,Acme Builders,Director of Innovation,https://www.linkedin.com/in/janedoe,"} value={text} onChange={(e) => setText(e.target.value)} />
        <p className="text-xs text-muted-foreground">Columns read: name, first, company, title, location, url / linkedin_url, email, tier, score. Everything else is kept as notes. A row needs a LinkedIn URL or an email. Existing people (same profile) are updated, never duplicated.</p>
      </div>
    </Drawer>
  );
}

// --- flows ---------------------------------------------------------------------------------

const FLOW_TONE = { draft: "neutral", active: "good", paused: "warn", archived: "neutral" } as const;

const TEMPLATES: { name: string; steps: FlowStep[] }[] = [
  {
    name: "Connect, then message or email",
    steps: [
      { id: "s1", type: "li_invite", when: "always", note: "" },
      { id: "s2", type: "wait_accept", when: "always", timeoutDays: 10 },
      { id: "s3", type: "wait", when: "connected", days: 1 },
      { id: "s4", type: "li_message", when: "connected", body: "hey {first_name}, thanks for connecting! would love to hear how {company} is thinking about AI on the jobsite" },
      { id: "s5", type: "email", when: "not_connected", campaignId: "" },
    ],
  },
  {
    name: "Message accepted connections",
    steps: [
      { id: "s1", type: "li_like", when: "connected" },
      { id: "s2", type: "wait", when: "always", days: 1 },
      { id: "s3", type: "li_message", when: "connected", body: "hey {first_name}, thanks for connecting!" },
    ],
  },
];

export function FlowsPage() {
  const navigate = useNavigate();
  const list = useQuery({ queryKey: ["router", "flows"], queryFn: () => api<Flow[]>("/router/flows") });
  const [name, setName] = useState("");
  const create = useMutation({
    mutationFn: (body: { name: string; steps?: FlowStep[] }) => api<{ id: string }>("/router/flows", { method: "POST", body }),
    onSuccess: (r) => void navigate({ to: "/flows/$id", params: { id: r.id } }),
    onError: (e) => toast.error(errorText(e)),
  });
  return (
    <>
      <PageHeader
        title="Flows"
        description="A flow is a sequence across LinkedIn and email. Steps can depend on whether the person accepted or has an email, and any reply ends it."
        actions={
          <form className="flex items-center gap-2" onSubmit={(e) => { e.preventDefault(); if (name.trim()) create.mutate({ name: name.trim() }); }}>
            <input aria-label="New flow name" className="h-9 w-60 border px-3 text-sm" placeholder="New flow name" value={name} onChange={(e) => setName(e.target.value)} />
            <Button type="submit" disabled={!name.trim() || create.isPending}><Plus aria-hidden />Create</Button>
          </form>
        }
      />
      {list.isPending ? <Loading rows={2} /> : null}
      {list.data?.length === 0 ? (
        <EmptyState icon={<GitBranch />} title="No flows yet">
          Start from a template:
          <div className="mt-3 flex flex-wrap justify-center gap-2">
            {TEMPLATES.map((t) => <Button key={t.name} variant="outline" size="sm" onClick={() => create.mutate({ name: t.name, steps: t.steps.filter((s) => s.type !== "email") })}>{t.name}</Button>)}
          </div>
        </EmptyState>
      ) : null}
      <ul className="grid gap-3">
        {list.data?.map((f) => {
          const enrolled = Object.values(f.enrollments ?? {}).reduce((a, b) => a + b, 0);
          return (
            <li key={f.id}>
              <Link to="/flows/$id" params={{ id: f.id }} className="grid items-center gap-4 rounded-2xl border bg-card p-4 shadow-sm transition hover:border-brand/30 sm:grid-cols-[minmax(0,1fr)_auto_auto_auto]">
                <span className="flex min-w-0 items-center gap-3">
                  <IconTile tone="teal"><GitBranch /></IconTile>
                  <span className="min-w-0">
                    <span className="block truncate font-bold">{f.name}</span>
                    <span className="flex flex-wrap gap-1 text-xs text-muted-foreground">
                      {f.steps.map((s, i) => <span key={i} className="inline-flex items-center gap-1 rounded bg-muted px-1.5 py-0.5 [&_svg]:size-3">{TYPE_ICON[s.type]}{STEP_LABEL[s.type].replace("LinkedIn ", "")}</span>)}
                    </span>
                  </span>
                </span>
                <span className="text-sm tabular-nums"><b>{enrolled}</b> <span className="text-muted-foreground">enrolled · {f.enrollments?.active ?? 0} active · {f.enrollments?.replied ?? 0} replied</span></span>
                <span className="text-sm text-warning tabular-nums">{f.actions?.needs_approval ? `${f.actions.needs_approval} waiting on you` : ""}</span>
                <Badge tone={FLOW_TONE[f.status]} live={f.status === "active"}>{f.status === "active" ? "Running" : f.status[0]!.toUpperCase() + f.status.slice(1)}</Badge>
              </Link>
            </li>
          );
        })}
      </ul>
      {list.data && list.data.length > 0 ? (
        <div className="mt-6 flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
          Templates:
          {TEMPLATES.map((t) => <Button key={t.name} variant="ghost" size="sm" onClick={() => create.mutate({ name: t.name, steps: t.steps.filter((s) => s.type !== "email") })}>{t.name}</Button>)}
        </div>
      ) : null}
    </>
  );
}

let stepCounter = 0;
const newStepId = () => `s${Date.now().toString(36)}${(stepCounter++).toString(36)}`;
function blankStep(type: StepType): FlowStep {
  const id = newStepId();
  switch (type) {
    case "li_invite": return { id, type, when: "always", note: "" };
    case "li_message": return { id, type, when: "connected", body: "hey {first_name}, " };
    case "li_like": return { id, type, when: "connected" };
    case "wait": return { id, type, when: "always", days: 2 };
    case "wait_accept": return { id, type, when: "always", timeoutDays: 7 };
    case "email": return { id, type, when: "has_email", campaignId: "" };
  }
}

export function FlowPage() {
  const { id } = useParams({ strict: false }) as { id: string };
  const qc = useQueryClient();
  const flow = useQuery({ queryKey: ["router", "flow", id], queryFn: () => api<Flow>(`/router/flows/${id}`) });
  const accounts = useQuery({ queryKey: ["router", "accounts"], queryFn: () => api<Account[]>("/router/accounts") });
  const campaigns = useQuery({ queryKey: ["router", "email-campaigns"], queryFn: () => api<{ id: string; name: string; status: string }[]>("/router/email-campaigns") });
  const [draft, setDraft] = useState<FlowStep[] | null>(null);
  const [seen, setSeen] = useState<string | null>(null);
  if (flow.data && seen !== flow.data.id) { setSeen(flow.data.id); setDraft(flow.data.steps); }
  const steps = draft ?? [];
  const dirty = flow.data ? JSON.stringify(flow.data.steps) !== JSON.stringify(steps) : false;
  const save = useMutation({
    mutationFn: (body: Partial<Flow>) => api(`/router/flows/${id}`, { method: "PATCH", body }),
    onSuccess: () => { toast.success("Saved."); void qc.invalidateQueries({ queryKey: ["router"] }).then(() => setSeen(null)); },
    onError: (e) => toast.error(errorText(e)),
  });
  const f = flow.data;
  const set = (i: number, patch: Partial<FlowStep>) => setDraft(steps.map((s, j) => (j === i ? ({ ...s, ...patch } as FlowStep) : s)));
  const move = (i: number, by: number) => { const n = [...steps]; const [x] = n.splice(i, 1); n.splice(i + by, 0, x!); setDraft(n); };
  const account = accounts.data?.find((a) => a.id === f?.liAccountId);

  if (!f) return flow.isError ? <Notice>Flow not found.</Notice> : <Loading rows={3} />;
  return (
    <>
      <PageHeader
        title={f.name}
        description={<Link to="/flows" className="text-brand">← All flows</Link>}
        actions={
          <>
            {dirty ? <Button onClick={() => save.mutate({ steps })} disabled={save.isPending}>Save steps</Button> : null}
            {f.status === "active" ? (
              <Button variant="outline" onClick={() => save.mutate({ status: "paused" })}>Pause</Button>
            ) : (
              <Button variant={dirty ? "outline" : "primary"} disabled={dirty || steps.length === 0} onClick={() => save.mutate({ status: "active" })}><Play aria-hidden />{f.status === "paused" ? "Resume" : "Start"}</Button>
            )}
          </>
        }
      />
      <div className="grid gap-6 xl:grid-cols-[minmax(0,1fr)_340px]">
        <div className="grid content-start gap-3">
          {steps.length === 0 ? <EmptyState icon={<GitBranch />} title="No steps yet">Add the first step below.</EmptyState> : null}
          <ol className="grid gap-3">
            {steps.map((s, i) => (
              <li key={s.id} className="rounded-2xl border bg-card p-4 shadow-sm">
                <div className="flex items-center gap-3">
                  <span className="flex size-7 items-center justify-center rounded-full bg-muted text-xs font-bold">{i + 1}</span>
                  <IconTile tone={s.type === "email" ? "violet" : s.type.startsWith("wait") ? "teal" : "brand"} className="size-8 rounded-lg [&_svg]:size-4">{TYPE_ICON[s.type]}</IconTile>
                  <p className="flex-1 font-semibold">{STEP_LABEL[s.type]}</p>
                  <select aria-label="When" className="h-8 border px-2 text-xs" value={s.when} onChange={(e) => set(i, { when: e.target.value as Condition })}>
                    {CONDITIONS.map((c) => <option key={c} value={c}>{CONDITION_LABEL[c]}</option>)}
                  </select>
                  <Button size="sm" variant="ghost" aria-label="Move up" disabled={i === 0} onClick={() => move(i, -1)}><ArrowUp aria-hidden /></Button>
                  <Button size="sm" variant="ghost" aria-label="Move down" disabled={i === steps.length - 1} onClick={() => move(i, 1)}><ArrowDown aria-hidden /></Button>
                  <Button size="sm" variant="ghost" aria-label="Remove step" onClick={() => setDraft(steps.filter((_, j) => j !== i))}><Trash2 aria-hidden /></Button>
                </div>
                <div className="mt-3 pl-10">
                  {s.type === "li_invite" ? <Textarea label="Note (optional, 300 characters max; empty sends a blank request)" className="min-h-16" maxLength={300} value={s.note} onChange={(e) => set(i, { note: e.target.value })} /> : null}
                  {s.type === "li_message" ? <Textarea label="Message" hint="Tags: {first_name} {name} {company} {title}. You can still edit each one in the approval queue." value={s.body} onChange={(e) => set(i, { body: e.target.value })} /> : null}
                  {s.type === "wait" ? <Field label="Days" type="number" min={0} step={0.5} className="w-32" value={s.days} onChange={(e) => set(i, { days: Number(e.target.value) })} /> : null}
                  {s.type === "wait_accept" ? <Field label="Give up after (days)" hint="Moves on as soon as they accept. After this, steps marked 'only if not connected' run." type="number" min={0.5} step={0.5} className="w-32" value={s.timeoutDays} onChange={(e) => set(i, { timeoutDays: Number(e.target.value) })} /> : null}
                  {s.type === "email" ? (
                    <Select label="FreeSender campaign" hint="The person joins this campaign; its own sequence and approvals take it from there." value={s.campaignId} onChange={(e) => set(i, { campaignId: e.target.value })}>
                      <option value="">Pick a campaign…</option>
                      {campaigns.data?.map((c) => <option key={c.id} value={c.id}>{c.name} ({c.status})</option>)}
                    </Select>
                  ) : null}
                  {s.type === "li_like" ? <p className="text-sm text-muted-foreground">Likes one of their recent posts (browser executor only).</p> : null}
                </div>
              </li>
            ))}
          </ol>
          <div className="flex flex-wrap gap-2 rounded-2xl border border-dashed p-3">
            {(["li_invite", "wait_accept", "wait", "li_like", "li_message", "email"] as StepType[]).map((t) => (
              <Button key={t} size="sm" variant="outline" onClick={() => setDraft([...steps, blankStep(t)])}><Plus aria-hidden />{STEP_LABEL[t]}</Button>
            ))}
          </div>
        </div>
        <div className="grid content-start gap-4">
          <Card title="Settings">
            <div className="grid gap-4">
              <Select label="LinkedIn account" value={f.liAccountId ?? ""} onChange={(e) => save.mutate({ liAccountId: e.target.value || null })}>
                <option value="">None</option>
                {accounts.data?.map((a) => <option key={a.id} value={a.id}>{a.name} · {PROVIDER_SHORT[a.provider]}</option>)}
              </Select>
              {account?.provider === "dry_run" ? <Notice tone="info">Dry run: approved LinkedIn steps are recorded as done but nothing reaches LinkedIn. Use "Mark accepted" and "Replied" on a prospect to test the branches.</Notice> : null}
              <Select label="Approval" value={f.approvalMode} onChange={(e) => save.mutate({ approvalMode: e.target.value as Flow["approvalMode"] })}>
                <option value="every">Every action waits for my approval</option>
                <option value="auto">Approve automatically (within account limits)</option>
              </Select>
              <p className="text-xs text-muted-foreground">Status: <b>{f.status}</b>. Changes to steps apply to people who have not reached them yet.</p>
            </div>
          </Card>
          <EnrollCard flowId={f.id} />
          <Card title="How it branches">
            <ul className="grid gap-1.5 text-xs text-muted-foreground">
              <li>• A step whose condition is false is skipped.</li>
              <li>• "Wait for acceptance" holds until they accept or the time runs out.</li>
              <li>• Messages and likes skip people who are not connected; email skips people without an address.</li>
              <li>• A reply on LinkedIn or email stops every flow and FreeSender sequence for that person.</li>
            </ul>
          </Card>
        </div>
      </div>
    </>
  );
}

function EnrollCard({ flowId }: { flowId: string }) {
  const qc = useQueryClient();
  const sources = useQuery({ queryKey: ["router", "sources"], queryFn: () => api<{ source: string; n: number }[]>("/router/prospects/sources") });
  const [source, setSource] = useState("");
  const [liStatus, setLiStatus] = useState("");
  const enroll = useMutation({
    mutationFn: () => api<{ added: number; inOtherFlow: number; alreadyInFlow: number }>(`/router/flows/${flowId}/enroll`, { method: "POST", body: { filter: { source: source || undefined, liStatus: liStatus || undefined } } }),
    onSuccess: (r) => { toast.success(`Added ${r.added}${r.alreadyInFlow ? ` (${r.alreadyInFlow} already in)` : ""}${r.inOtherFlow ? ` (${r.inOtherFlow} busy in another flow)` : ""}.`); void qc.invalidateQueries({ queryKey: ["router"] }); },
    onError: (e) => toast.error(errorText(e)),
  });
  return (
    <Card title="Add prospects" description="Up to 500 at a time. Pick people one by one on the Prospects page.">
      <div className="grid gap-3">
        <Select label="Source" value={source} onChange={(e) => setSource(e.target.value)}>
          <option value="">Any</option>
          {sources.data?.map((s) => <option key={s.source} value={s.source}>{s.source} ({s.n})</option>)}
        </Select>
        <Select label="LinkedIn status" value={liStatus} onChange={(e) => setLiStatus(e.target.value)}>
          <option value="">Any</option>
          <option value="none">Not contacted</option>
          <option value="invited">Invited, pending</option>
          <option value="connected">Connected</option>
        </Select>
        <Button variant="outline" onClick={() => enroll.mutate()} disabled={enroll.isPending}>Add matching prospects</Button>
      </div>
    </Card>
  );
}

// --- LinkedIn accounts --------------------------------------------------------------------------

export function LinkedInPage() {
  const qc = useQueryClient();
  const list = useQuery({ queryKey: ["router", "accounts"], queryFn: () => api<Account[]>("/router/accounts") });
  const [name, setName] = useState("");
  const create = useMutation({
    mutationFn: () => api("/router/accounts", { method: "POST", body: { name: name.trim(), provider: "dry_run" } }),
    onSuccess: () => { setName(""); void qc.invalidateQueries({ queryKey: ["router"] }); },
    onError: (e) => toast.error(errorText(e)),
  });
  return (
    <>
      <PageHeader
        title="LinkedIn accounts"
        description="Each account says how its LinkedIn steps are carried out, and how many it may do a day."
        actions={
          <form className="flex items-center gap-2" onSubmit={(e) => { e.preventDefault(); if (name.trim()) create.mutate(); }}>
            <input aria-label="Account name" className="h-9 w-56 border px-3 text-sm" placeholder="Account name" value={name} onChange={(e) => setName(e.target.value)} />
            <Button type="submit" disabled={!name.trim()}><Plus aria-hidden />Add</Button>
          </form>
        }
      />
      {list.isPending ? <Loading rows={2} /> : null}
      <div className="grid gap-4 lg:grid-cols-2">
        {list.data?.map((a) => <AccountCard key={a.id} a={a} />)}
      </div>
      <Card title="Providers" className="mt-6">
        <ul className="grid gap-2 text-sm">
          <li><b>Dry run</b>: the default. Approved steps are logged as done; nothing is sent. Use it to test flows end to end.</li>
          <li><b>My browser</b>: actions wait for the Aside executor, which runs in your own logged-in LinkedIn tab (same account, device and IP), claims approved actions over this API with an API key from Settings, and reports back. It also syncs acceptances and pending invitations read from LinkedIn.</li>
          <li><b>Unipile</b>: actions go out through Unipile's hosted LinkedIn API. Needs your DSN, the connected account id and an API key (stored encrypted).</li>
        </ul>
      </Card>
    </>
  );
}

function AccountCard({ a }: { a: Account }) {
  const qc = useQueryClient();
  const [form, setForm] = useState({ name: a.name, provider: a.provider, profileSlug: a.profileSlug ?? "", dailyInvites: a.dailyInvites, weeklyInvites: a.weeklyInvites, dailyMessages: a.dailyMessages, dsn: a.dsn, unipileAccountId: a.unipileAccountId, apiKey: "" });
  const save = useMutation({
    mutationFn: (body: unknown) => api(`/router/accounts/${a.id}`, { method: "PATCH", body }),
    onSuccess: () => { toast.success("Saved."); setForm((f) => ({ ...f, apiKey: "" })); void qc.invalidateQueries({ queryKey: ["router"] }); },
    onError: (e) => toast.error(errorText(e)),
  });
  const up = (k: keyof typeof form) => (e: { target: { value: string } }) => setForm({ ...form, [k]: typeof form[k] === "number" ? Number(e.target.value) : e.target.value });
  return (
    <Card
      title={a.name}
      icon={<Linkedin />}
      description={`Room now: ${a.headroom.li_invite} invites, ${a.headroom.li_message} messages${a.lastSyncAt ? ` · last sync ${ago(a.lastSyncAt)}` : ""}`}
      actions={<Button size="sm" variant={a.status === "active" ? "ghost" : "soft"} onClick={() => save.mutate({ status: a.status === "active" ? "paused" : "active" })}>{a.status === "active" ? "Pause" : "Resume"}</Button>}
    >
      <form className="grid gap-3" onSubmit={(e) => { e.preventDefault(); const { apiKey, ...rest } = form; save.mutate({ ...rest, ...(apiKey ? { apiKey } : {}) }); }}>
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Name" value={form.name} onChange={up("name")} />
          <Field label="Your profile (slug or URL)" value={form.profileSlug} onChange={up("profileSlug")} />
        </div>
        <Select label="Provider" value={form.provider} onChange={up("provider")}>
          {PROVIDERS.map((p) => <option key={p} value={p}>{PROVIDER_LABEL[p]}</option>)}
        </Select>
        <div className="grid gap-3 sm:grid-cols-3">
          <Field label="Invites / day" type="number" min={0} max={100} value={form.dailyInvites} onChange={up("dailyInvites")} />
          <Field label="Invites / week" type="number" min={0} max={300} value={form.weeklyInvites} onChange={up("weeklyInvites")} />
          <Field label="Messages / day" type="number" min={0} max={200} value={form.dailyMessages} onChange={up("dailyMessages")} />
        </div>
        {form.provider === "unipile" ? (
          <div className="grid gap-3 rounded-xl bg-muted/50 p-3 sm:grid-cols-2">
            <Field label="Unipile DSN" placeholder="api1.unipile.com:13111" value={form.dsn} onChange={up("dsn")} />
            <Field label="Unipile account id" value={form.unipileAccountId} onChange={up("unipileAccountId")} />
            <Field label={a.hasKey ? "API key (saved; type to replace)" : "API key"} type="password" autoComplete="off" value={form.apiKey} onChange={up("apiKey")} />
          </div>
        ) : null}
        {form.provider === "browser" ? (
          <Notice tone="info">Executor account id: <code className="font-mono">{a.id}</code>. The executor itself is not built yet, so approved actions will wait in the queue until it is (or until you mark them done by hand).</Notice>
        ) : null}
        {a.lastError ? <Notice>{a.lastError}</Notice> : null}
        <div className="flex justify-end"><Button type="submit" disabled={save.isPending}>Save</Button></div>
      </form>
    </Card>
  );
}

