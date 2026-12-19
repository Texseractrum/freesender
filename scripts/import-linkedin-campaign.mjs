#!/usr/bin/env node
// Read-only sync of the Aside LinkedIn construction campaign (state.json) into the router dashboard.
// It never writes to the campaign folder and never sends anything. Every imported person is tagged
// "locked" so the router refuses to enrol them in a flow while that sequencer owns them.
// Usage: node scripts/import-linkedin-campaign.mjs [path/to/state.json]
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";

const statePath = process.argv[2] ?? `${homedir()}/.aside/u/0/outreach/linkedin-construction/state.json`;
const login = Object.fromEntries((await readFile(`${homedir()}/.config/outreach/login`, "utf8")).trim().split("\n").map((l) => l.split(/=(.*)/s).slice(0, 2)));
const base = login.url ?? "http://localhost:8795";

const signin = await fetch(`${base}/api/auth/sign-in/email`, { method: "POST", headers: { "content-type": "application/json", origin: base }, body: JSON.stringify({ email: login.email, password: login.password }) });
if (!signin.ok) throw new Error(`Sign-in failed: ${signin.status}`);
const cookie = signin.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");

const state = JSON.parse(await readFile(statePath, "utf8"));
const ms = (v) => (v ? Date.parse(v) || null : null);
const rows = state.people.map((p) => {
  const status = p.connectedAt || p.acceptedOn ? "connected" : p.status === "sent" ? "invited" : "none";
  const custom = {};
  for (const k of ["draftHook", "draft", "fitEvidence", "evidenceUrl", "industry", "question", "mutualRoute", "skipReason", "likedPostText"]) if (p[k]) custom[k] = String(p[k]).slice(0, 4000);
  custom.campaignStatus = p.status;
  return {
    name: p.name, firstName: p.first, company: p.company ?? "", title: p.title ?? "", location: p.location ?? "", linkedinUrl: p.url,
    tier: p.tier ?? "", score: typeof p.coffeeScore === "number" ? p.coffeeScore : typeof p.priorityScore === "number" ? p.priorityScore : null,
    tags: ["locked", "construction-invites", ...(p.status?.startsWith("skipped") ? ["skipped-review"] : []), ...(p.likedAt ? ["liked"] : [])],
    custom, liStatus: status, invitedAt: ms(p.sentAt), connectedAt: ms(p.connectedAt ?? p.observedConnectedAt ?? p.acceptedOn),
  };
});
let totals = { added: 0, updated: 0, invalid: 0 };
for (let i = 0; i < rows.length; i += 500) {
  const res = await fetch(`${base}/api/router/prospects/import`, { method: "POST", headers: { "content-type": "application/json", origin: base, cookie }, body: JSON.stringify({ source: "construction-campaign", rows: rows.slice(i, i + 500) }) });
  const out = await res.json();
  if (!res.ok) throw new Error(JSON.stringify(out));
  for (const k of Object.keys(totals)) totals[k] += out[k] ?? 0;
}
console.log(`Synced ${rows.length} people from ${statePath}:`, totals);
