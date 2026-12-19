// Outreach router: the shape of a multi-channel flow, shared by the Worker and the dashboard.
import { z } from "zod";

/** When a step runs. Steps whose condition is false are skipped, which is how a flow branches. */
export const CONDITIONS = ["always", "connected", "not_connected", "has_email", "no_email"] as const;
export type Condition = (typeof CONDITIONS)[number];

export const CONDITION_LABEL: Record<Condition, string> = {
  always: "Always",
  connected: "Only if connected",
  not_connected: "Only if not connected",
  has_email: "Only if we have an email",
  no_email: "Only if no email",
};

const base = { id: z.string().min(1).max(40), when: z.enum(CONDITIONS).default("always") };

export const stepSchema = z.discriminatedUnion("type", [
  z.object({ ...base, type: z.literal("li_invite"), note: z.string().max(300).default("") }),
  z.object({ ...base, type: z.literal("li_message"), body: z.string().trim().min(1, "Write the message").max(8000) }),
  z.object({ ...base, type: z.literal("li_like") }),
  z.object({ ...base, type: z.literal("wait"), days: z.number().min(0).max(90) }),
  z.object({ ...base, type: z.literal("wait_accept"), timeoutDays: z.number().min(0.01).max(90) }),
  z.object({ ...base, type: z.literal("email"), campaignId: z.string().min(1, "Pick a FreeSender campaign") }),
]);
export type FlowStep = z.infer<typeof stepSchema>;
export type StepType = FlowStep["type"];
export const stepsSchema = z.array(stepSchema).max(30);

export const STEP_LABEL: Record<StepType, string> = {
  li_invite: "LinkedIn connection request",
  li_message: "LinkedIn message",
  li_like: "Like a recent post",
  wait: "Wait",
  wait_accept: "Wait for acceptance",
  email: "Hand off to email campaign",
};

/** Steps that become an action someone (or something) has to carry out. */
export const ACTION_TYPES = ["li_invite", "li_message", "li_like", "email"] as const;
export type ActionType = (typeof ACTION_TYPES)[number];
export const isActionStep = (s: FlowStep): s is Extract<FlowStep, { type: ActionType }> => (ACTION_TYPES as readonly string[]).includes(s.type);

export const PROVIDERS = ["dry_run", "browser", "unipile"] as const;
export type Provider = (typeof PROVIDERS)[number];
export const PROVIDER_LABEL: Record<Provider, string> = {
  dry_run: "Dry run (never touches LinkedIn)",
  browser: "My browser (Aside executor claims actions)",
  unipile: "Unipile API",
};

export const ACTION_STATES = ["needs_approval", "approved", "claimed", "done", "failed", "skipped", "cancelled"] as const;
export type ActionState = (typeof ACTION_STATES)[number];

/** Lower-case vanity name from a LinkedIn profile URL or a bare slug. */
export function linkedinSlug(input: string | null | undefined): string | null {
  const raw = String(input ?? "").trim();
  if (!raw) return null;
  const m = raw.match(/linkedin\.com\/(?:in|pub)\/([^/?#]+)/i);
  let s = m ? m[1]! : raw.includes("/") ? "" : raw;
  try {
    s = decodeURIComponent(s);
  } catch {
    /* keep as is */
  }
  s = s.trim().toLowerCase();
  return s || null;
}

/** Fills {first_name}, {name}, {company}, {title} (also {{first_name}} style). Unknown tags are left as they are. */
export function renderTemplate(text: string, p: { firstName?: string; name?: string; company?: string; title?: string }): string {
  const first = p.firstName || (p.name ?? "").split(/\s+/)[0] || "";
  const values: Record<string, string> = { first_name: first, firstname: first, name: p.name ?? "", company: p.company ?? "", title: p.title ?? "" };
  return text.replace(/\{\{?\s*([a-z_]+)\s*\}?\}/gi, (whole, key: string) => values[key.toLowerCase()] ?? whole);
}

export const DAY = 86_400_000;
