// End-to-end dry run against the local server: fake people, a dry-run account, nothing sent anywhere.
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
const login = Object.fromEntries((await readFile(`${homedir()}/.config/outreach/login`, "utf8")).trim().split("\n").map((l) => l.split(/=(.*)/s).slice(0, 2)));
const base = login.url;
const si = await fetch(`${base}/api/auth/sign-in/email`, { method: "POST", headers: { "content-type": "application/json", origin: base }, body: JSON.stringify({ email: login.email, password: login.password }) });
const cookie = si.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
const api = async (path, method = "GET", body) => {
  const r = await fetch(`${base}/api/router${path}`, { method, headers: { "content-type": "application/json", origin: base, cookie }, body: body ? JSON.stringify(body) : undefined });
  const j = await r.json(); if (!r.ok) throw new Error(`${method} ${path} ${r.status} ${JSON.stringify(j)}`); return j;
};
const ok = (c, m) => { console.log(`${c ? "PASS" : "FAIL"} ${m}`); if (!c) process.exitCode = 1; };

let accounts = await api("/accounts");
let acct = accounts.find((a) => a.provider === "dry_run") ?? (await api("/accounts", "POST", { name: "Dan (dry run)", provider: "dry_run" }));
accounts = await api("/accounts"); acct = accounts.find((a) => a.provider === "dry_run");
ok(acct?.provider === "dry_run", `dry-run account ${acct?.name}`);

await api("/prospects/import", "POST", { source: "dry-run-test", rows: [
  { name: "Test Accepts", company: "Acme Builders", title: "VP Innovation", linkedinUrl: "https://www.linkedin.com/in/test-accepts-dryrun" },
  { name: "Test Replies", company: "Beta Construction", title: "Director of VDC", linkedinUrl: "https://www.linkedin.com/in/test-replies-dryrun", email: "replies@example.com" },
  { name: "Test Ignores", company: "Gamma GC", title: "CIO", linkedinUrl: "https://www.linkedin.com/in/test-ignores-dryrun" },
]});
const ps = (await api("/prospects?source=dry-run-test&limit=10")).prospects;
const by = Object.fromEntries(ps.map((p) => [p.name, p]));
ok(ps.length === 3, "3 test prospects imported");

const flow = await api("/flows", "POST", { name: "Dry-run test flow", steps: [
  { id: "a", type: "li_invite", when: "always", note: "" },
  { id: "b", type: "wait_accept", when: "always", timeoutDays: 7 },
  { id: "c", type: "li_message", when: "connected", body: "hey {first_name}, thanks for connecting! how is {company} thinking about AI?" },
]});
await api(`/flows/${flow.id}`, "PATCH", { liAccountId: acct.id, approvalMode: "every" });
await api(`/flows/${flow.id}`, "PATCH", { status: "active" });

const locked = (await api("/prospects?source=construction-campaign&limit=3")).prospects;
const lr = await api(`/flows/${flow.id}/enroll`, "POST", { prospectIds: locked.map((p) => p.id) });
ok(lr.added === 0 && lr.locked === locked.length, `locked campaign people refused (${lr.locked} locked, ${lr.added} added)`);

const er = await api(`/flows/${flow.id}/enroll`, "POST", { prospectIds: ps.map((p) => p.id) });
ok(er.added === 3, "enrolled 3 test prospects");
await api("/run", "POST");
let q = (await api("/actions?states=needs_approval")).filter((a) => a.flow_id === flow.id);
ok(q.length === 3 && q.every((a) => a.type === "li_invite"), `3 invites waiting for approval (${q.length})`);
const ap = await api("/actions/approve", "POST", { ids: q.map((a) => a.id) });
await api("/run", "POST");
let p1 = (await api(`/prospects/${by["Test Accepts"].id}`)).prospect;
ok(p1.liStatus === "invited", `dry-run invite recorded as invited (${p1.liStatus})`);

await api(`/prospects/${by["Test Accepts"].id}`, "PATCH", { liStatus: "connected" });
await api(`/prospects/${by["Test Replies"].id}/replied`, "POST", { channel: "linkedin" });
await api("/run", "POST");
q = (await api("/actions?states=needs_approval")).filter((a) => a.flow_id === flow.id);
ok(q.length === 1 && q[0].type === "li_message" && q[0].name === "Test Accepts", `message queued only for the accepted person (${q.map((a) => a.type + ":" + a.name)})`);
ok(q[0]?.body?.includes("hey Test,") && q[0].body.includes("Acme Builders"), `template rendered: "${q[0]?.body}"`);
const d2 = await api(`/prospects/${by["Test Replies"].id}`);
ok(d2.enrollments.every((e) => e.state !== "active"), `reply stopped the flow (${d2.enrollments.map((e) => e.state)})`);
const d3 = await api(`/prospects/${by["Test Ignores"].id}`);
ok(d3.enrollments[0]?.state === "active" && d3.enrollments[0]?.stepIndex === 1, `non-acceptor still waiting at step 2`);
const ov = await api("/overview");
console.log("overview:", JSON.stringify(ov.prospects), "events:", ov.events.length);
