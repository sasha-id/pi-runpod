// The status line, the lease-renewal rule, and what the extension leaves behind at session shutdown.
import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "vitest";
import { createExtension, footer, leaseKeeper, parseStatus, RENEW_EVERY_MS } from "../src/extension.js";

const ENV = ["RUNPOD_LLM_LITELLM_URL", "RUNPOD_LLM_MODEL", "RUNPOD_LLM_LEASE_MIN", "RUNPOD_LLM_CTX"];
let savedEnv: Record<string, string | undefined> = {};
beforeEach(() => { savedEnv = Object.fromEntries(ENV.map((k) => [k, process.env[k]])); for (const k of ENV) delete process.env[k]; });
afterEach(() => { for (const k of ENV) { if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k]; } });

const NOW = Date.parse("2026-12-10T01:00:00Z");
const MIN = 60_000;
const line = (stdout: string, now = NOW) => footer(parseStatus(stdout), now);

test("status line: running and answering, with minutes left on the lease", () => {
  assert.equal(line('{"status":"RUNNING","stopAt":"2026-12-10T01:47:00Z","healthy":true}\n'), "pod: RUNNING, 47 min left");
  assert.equal(parseStatus('{"status":"RUNNING","stopAt":null,"healthy":true}').healthy, true);
});

test("status line: running but the model server does not answer yet", () => {
  const s = parseStatus('{"status":"RUNNING","stopAt":"2026-12-10T02:00:00Z","healthy":false}');
  assert.equal(footer(s, NOW), "pod: RUNNING, not answering, 60 min left");
  assert.equal(s.healthy, false);
});

test("status line: hidden without a running pod; no stop time", () => {
  assert.equal(line('{"status":"EXITED","stopAt":"2026-12-10T00:30:00Z","healthy":false}'), undefined);
  assert.equal(line('{"status":"TERMINATED","stopAt":null,"healthy":false}'), undefined);
  assert.equal(line("{}"), undefined);
  assert.equal(line('{"status":"RUNNING","stopAt":null,"healthy":true}'), "pod: RUNNING");
});

test("status line: minutes left age with the clock and the lease runs out at the stop time", () => {
  const s = parseStatus('{"status":"RUNNING","stopAt":"2026-12-10T01:30:00Z","healthy":true}');
  assert.equal(footer(s, NOW + 29 * MIN + 30_000), "pod: RUNNING, 1 min left");
  assert.equal(footer(s, NOW + 30 * MIN), "pod: RUNNING, lease ran out");
  assert.equal(footer(s, NOW + 90 * MIN), "pod: RUNNING, lease ran out");
});

function fakeTimers() {
  const t = { live: new Map<number, () => void>(), next: 1, delays: [] as number[] };
  return {
    t,
    timers: {
      set: (fn: () => void, ms: number) => { t.delays.push(ms); t.live.set(t.next, fn); return t.next++; },
      clear: (id: number) => { t.live.delete(id); },
    },
    fire: () => { for (const fn of [...t.live.values()]) fn(); },
  };
}

test("renews every 10 minutes only after a model request since the last renewal", () => {
  const f = fakeTimers(); let renews = 0;
  const k = leaseKeeper(() => renews++, f.timers);
  k.select(true);
  assert.deepEqual(f.t.delays, [RENEW_EVERY_MS]);
  assert.equal(RENEW_EVERY_MS, 10 * 60 * 1000);
  f.fire(); assert.equal(renews, 0, "no request yet");
  k.request(true); k.request(true);
  f.fire(); assert.equal(renews, 1);
  f.fire(); assert.equal(renews, 1, "no request since the last renewal");
  k.request(true); f.fire(); assert.equal(renews, 2);
});

test("requests to another model do not count", () => {
  const f = fakeTimers(); let renews = 0;
  const k = leaseKeeper(() => renews++, f.timers);
  k.select(true); k.request(false);
  f.fire(); assert.equal(renews, 0);
});

test("the timer stops on another model and on shutdown, and is never doubled", () => {
  const f = fakeTimers(); let renews = 0;
  const k = leaseKeeper(() => renews++, f.timers);
  k.select(true); k.select(true);
  assert.equal(f.t.live.size, 1, "reselecting the pod's model keeps one timer");
  k.request(true); k.select(false);
  assert.equal(f.t.live.size, 0);
  f.fire(); assert.equal(renews, 0);
  k.select(false); assert.equal(f.t.live.size, 0);
  k.select(true); assert.equal(f.t.live.size, 1);
  k.stop(); assert.equal(f.t.live.size, 0);
});

// The extension against a fake pi: pod commands wait until the test settles them, the global
// interval timers are fake, the context's ui throws once the session is gone (as pi's does), and
// the model registry rereads h.file, standing in for models.json.
const MODEL_ID = "qwen4-35b-a3b-abliterated";
const OLD_URL = "https://oldpod-8080.proxy.runpod.net/v1";
const NEW_URL = "https://newpod-8080.proxy.runpod.net/v1";

function harness(provider = "runpod") {
  const live = new Map<number, { fn: () => void; ms: number }>();
  let next = 1;
  const saved = { set: globalThis.setInterval, clear: globalThis.clearInterval, now: Date.now };
  (globalThis as any).setInterval = (fn: () => void, ms: number) => { live.set(next, { fn, ms }); return next++; };
  (globalThis as any).clearInterval = (id: number) => { live.delete(id); };
  let now = NOW;
  Date.now = () => now;
  const handlers: Record<string, (event: any, ctx: any) => unknown> = {};
  let command: any;
  const calls: { args: string[]; resolve: (r: any) => void; reject: (e: Error) => void }[] = [];
  const pi = {
    on: (name: string, h: any) => { handlers[name] = h; },
    registerCommand: (_name: string, options: any) => { command = options; },
    setModel: async (model: any) => { h.ctx.model = model; h.switched.push(model.baseUrl); return true; },
  };
  let loaded = OLD_URL;
  const shown: string[] = [];
  const h = {
    stale: false, staleAccess: 0, unhandled: 0, refreshes: 0, live, calls, shown,
    file: OLD_URL, switched: [] as string[], footer: undefined as string | undefined,
    ctx: {
      model: { provider, id: MODEL_ID, baseUrl: OLD_URL } as any,
      modelRegistry: {
        refresh: async () => { h.refreshes++; loaded = h.file; return { aborted: false, errors: new Map() }; },
        find: (p: string, id: string) =>
          p === provider && id === MODEL_ID ? { provider: p, id, baseUrl: loaded } : undefined,
      },
      get ui() {
        if (h.stale) { h.staleAccess++; throw new Error("stale ctx"); }
        return { notify: (m: string) => shown.push(`notify ${m}`), setStatus: (_k: string, t: string | undefined) => { h.footer = t; shown.push(t as string); } };
      },
    },
    emit: (name: string, event: any = {}) => handlers[name](event, h.ctx),
    pod: (args: string) => command.handler(args, h.ctx),
    setNow: (t: number) => { now = t; },
    // settle the oldest pending pod command whose arguments start with args
    settle: async (args: string, r: any) => {
      await new Promise((resolve) => setImmediate(resolve));
      const i = calls.findIndex((c) => c.args.join(" ").startsWith(args));
      assert.ok(i >= 0, `no pending pod ${args}; pending: ${calls.map((c) => c.args.join(" "))}`);
      const [c] = calls.splice(i, 1);
      if (r instanceof Error) c.reject(r); else c.resolve({ stdout: "", stderr: "", code: 0, killed: false, ...r });
      await new Promise((resolve) => setImmediate(resolve));
    },
    fire: (ms: number) => { for (const t of [...live.values()]) if (t.ms === ms) t.fn(); },
    restore: () => {
      globalThis.setInterval = saved.set; globalThis.clearInterval = saved.clear; Date.now = saved.now;
      process.off("unhandledRejection", onUnhandled);
    },
  };
  const onUnhandled = () => { h.unhandled++; };
  process.on("unhandledRejection", onUnhandled);
  const exec = (args: string[]) => new Promise<any>((resolve, reject) => calls.push({ args, resolve, reject }));
  createExtension(exec)(pi as any);
  return h;
}
const RUNNING = (stopAt: string) => ({ stdout: `{"status":"RUNNING","stopAt":"${stopAt}","healthy":true}` });

test("shutdown with pending start, status and renew: no timer survives, nothing touches the old context", async () => {
  const h = harness();
  try {
    h.emit("session_start");
    await h.settle("status --json", RUNNING("2026-12-10T01:30:00Z"));
    h.emit("before_provider_request");
    h.emit("session_start"); // a status check still pending at shutdown
    await new Promise((resolve) => setImmediate(resolve));
    await h.pod("start"); // returns at once; the start keeps running
    const renewing = h.pod("renew 5");
    assert.ok(h.live.size >= 3, "renewal, footer and start progress timers run");
    h.emit("session_shutdown"); h.stale = true;
    assert.equal(h.live.size, 0, "a timer survived shutdown");
    await h.settle("start", { stdout: "ready in 95 s" });
    await h.settle("status --json", RUNNING("2026-12-10T01:30:00Z"));
    await h.settle("renew", new Error("spawn failed"));
    await renewing;
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(h.staleAccess, 0, "the old context was used after shutdown");
    assert.equal(h.unhandled, 0, "an unhandled rejection");
    assert.deepEqual(h.calls.map((c) => c.args), [], "a pod command ran after shutdown");
    assert.equal(h.live.size, 0);
  } finally { h.restore(); }
});

test("a manual renew consumes the request marker: request, /pod renew, tick renews nothing", async () => {
  const h = harness();
  try {
    h.emit("session_start");
    await h.settle("status --json", RUNNING("2026-12-10T01:30:00Z"));
    h.emit("before_provider_request");
    const renewing = h.pod("renew 5");
    await h.settle("renew 5", { stdout: "stops 2026-12-10T01:05:00Z" });
    await h.settle("status --json", RUNNING("2026-12-10T01:05:00Z"));
    await renewing;
    h.fire(RENEW_EVERY_MS);
    assert.deepEqual(h.calls.map((c) => c.args), [], "renewed automatically without a request since /pod renew");
  } finally { h.restore(); }
});

test("a failed manual renew keeps the marker, and a request during it counts", async () => {
  const h = harness();
  try {
    h.emit("session_start");
    await h.settle("status --json", RUNNING("2026-12-10T01:30:00Z"));
    h.emit("before_provider_request");
    let renewing = h.pod("renew 5");
    await h.settle("renew 5", { code: 1, stderr: "pi-runpod: renew failed" });
    await h.settle("status --json", RUNNING("2026-12-10T01:30:00Z"));
    await renewing;
    h.fire(RENEW_EVERY_MS);
    await h.settle("renew", { stdout: "stops 2026-12-10T02:10:00Z" });
    await h.settle("status --json", RUNNING("2026-12-10T02:10:00Z"));

    renewing = h.pod("renew 5");
    h.emit("before_provider_request");
    await h.settle("renew 5", { stdout: "stops 2026-12-10T01:15:00Z" });
    await h.settle("status --json", RUNNING("2026-12-10T01:15:00Z"));
    await renewing;
    h.fire(RENEW_EVERY_MS);
    assert.deepEqual(h.calls.map((c) => c.args), [["renew"]], "a request made during /pod renew was lost");
  } finally { h.restore(); }
});

test("a successful /pod start consumes the request marker", async () => {
  const h = harness();
  try {
    h.emit("session_start");
    await h.settle("status --json", RUNNING("2026-12-10T01:30:00Z"));
    h.emit("before_provider_request");
    await h.pod("start");
    await h.settle("start", { stdout: "stops 2026-12-10T02:00:00Z" });
    await h.settle("status --json", RUNNING("2026-12-10T02:00:00Z"));
    h.fire(RENEW_EVERY_MS);
    assert.deepEqual(h.calls.map((c) => c.args), []);
  } finally { h.restore(); }
});

test("the footer re-renders once a minute from the last status, without a pod command", async () => {
  const h = harness();
  try {
    h.emit("session_start");
    await h.settle("status --json", RUNNING("2026-12-10T01:30:00Z"));
    assert.equal(h.shown.at(-1), "pod: RUNNING, 30 min left");
    h.setNow(NOW + 20 * MIN); h.fire(MIN);
    assert.equal(h.shown.at(-1), "pod: RUNNING, 10 min left");
    h.setNow(NOW + 31 * MIN); h.fire(MIN);
    assert.equal(h.shown.at(-1), "pod: RUNNING, lease ran out");
    assert.deepEqual(h.calls, [], "the footer ran a pod command");
    h.emit("session_shutdown");
    assert.equal(h.live.size, 0);
  } finally { h.restore(); }
});

test("a successful /pod start moves the session onto the new pod's address", async () => {
  const h = harness();
  try {
    h.emit("session_start");
    await h.settle("status --json", { stdout: "{}" });
    assert.deepEqual(h.switched, [], "switched model with an unchanged address");
    await h.pod("start");
    h.file = NEW_URL; // start rewrites models.json
    await h.settle("start", { stdout: "stops 2026-12-10T02:00:00Z" });
    await h.settle("status --json", RUNNING("2026-12-10T02:00:00Z"));
    assert.deepEqual(h.switched, [NEW_URL]);
    assert.equal(h.ctx.model.baseUrl, NEW_URL, "requests would still go to the old pod");
  } finally { h.restore(); }
});

test("a failed /pod start leaves the model alone", async () => {
  const h = harness();
  try {
    h.emit("session_start");
    await h.settle("status --json", { stdout: "{}" });
    await h.pod("start");
    h.file = NEW_URL;
    await h.settle("start", { code: 1, stderr: "pi-runpod: no capacity" });
    await h.settle("status --json", { stdout: "{}" });
    assert.deepEqual(h.switched, []);
  } finally { h.restore(); }
});

test("a session that starts with an address older than models.json moves to the current one", async () => {
  const h = harness();
  try {
    h.file = NEW_URL; // another session's /pod start rewrote models.json
    h.emit("session_start");
    await h.settle("status --json", RUNNING("2026-12-10T02:00:00Z"));
    assert.deepEqual(h.switched, [NEW_URL]);
  } finally { h.restore(); }
});

test("a pod address that changed outside /pod start reaches the session at the next healthy status", async () => {
  const h = harness();
  try {
    h.emit("session_start");
    await h.settle("status --json", { stdout: "{}" });
    assert.deepEqual(h.switched, []);
    const done = h.pod("status");
    h.file = NEW_URL; // status repointed models.json at the pod that answers
    await h.settle("status", { stdout: "model server: up" });
    await h.settle("status --json", RUNNING("2026-12-10T02:00:00Z"));
    await done;
    assert.deepEqual(h.switched, [NEW_URL]);
  } finally { h.restore(); }
});

test("the pod's model is known by its id under any provider, and with LiteLLM pi's address is left alone", async () => {
  process.env.RUNPOD_LLM_LITELLM_URL = "https://litellm.example";
  const h = harness("litellm-shared");
  try {
    h.emit("session_start");
    await h.settle("status --json", RUNNING("2026-12-10T01:30:00Z"));
    assert.equal(h.shown.at(-1), "pod: RUNNING, 30 min left");
    h.emit("before_provider_request");
    h.fire(RENEW_EVERY_MS);
    await h.settle("renew", { stdout: "stops 2026-12-10T02:10:00Z" });
    await h.settle("status --json", RUNNING("2026-12-10T02:10:00Z"));
    assert.equal(h.refreshes, 0, "reread the model registry although LiteLLM holds the address");
    assert.deepEqual(h.switched, []);
  } finally { h.restore(); }
});

test("another model selected: no status check, no renewals", async () => {
  const h = harness();
  try {
    h.ctx.model = { provider: "anthropic", id: "claude-x", baseUrl: "https://a" };
    h.emit("session_start");
    await new Promise((resolve) => setImmediate(resolve));
    h.emit("before_provider_request");
    h.fire(RENEW_EVERY_MS);
    assert.deepEqual(h.calls.map((c) => c.args), []);
    assert.equal(h.live.size, 0);
  } finally { h.restore(); }
});

test("the footer entry is cleared when there is no pod, and after a stop", async () => {
  const h = harness();
  try {
    h.emit("session_start");
    await h.settle("status --json", { stdout: "{}" });
    assert.equal(h.footer, undefined, "showed a footer entry without a pod");
    const done = h.pod("status");
    await h.settle("status", { stdout: "model server: up" });
    await h.settle("status --json", RUNNING("2026-12-10T01:30:00Z"));
    await done;
    assert.equal(h.footer, "pod: RUNNING, 30 min left");
    const stopping = h.pod("stop");
    await h.settle("stop", { stdout: "terminated pod1" });
    await h.settle("status --json", { stdout: "{}" });
    await stopping;
    assert.equal(h.footer, undefined, "the footer kept the stopped pod");
  } finally { h.restore(); }
});
