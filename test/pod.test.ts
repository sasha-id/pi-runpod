// The pod commands against a fake Runpod API, model server and LiteLLM: keys stay in headers, renew
// asks for the requested stop time and refuses bad minutes before any API call, start on a pod that
// answers only renews it, a failed listing is never "no pod", the address goes to models.json or a
// LiteLLM credential, and two racing starts end with one pod.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "vitest";
import { run, type Deps } from "../src/pod.js";

const NOW = Date.parse("2026-12-10T01:00:00Z");
type Call = { method: string; url: string; headers: Record<string, string>; body: any };

let dir: string;
let modelsFile: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "pi-runpod-test-"));
  modelsFile = join(dir, "models.json");
  writeFileSync(modelsFile, JSON.stringify({ providers: { runpod: { baseUrl: "https://oldpod-8080.proxy.runpod.net/v1", api: "openai-completions" } } }));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

interface World {
  pods: { id: string; name: string; status: string; stopAt: string | null; dataCenterId: string; cost: number }[];
  healthy: Set<string>;
  listFails?: boolean;
  nextId?: string;
  onCreate?: () => void;
  execBusy?: number;
  litellmStatus?: number;
}

function fake(world: World) {
  const calls: Call[] = [];
  const reply = (status: number, body: unknown) =>
    new Response(typeof body === "string" ? body : JSON.stringify(body), { status });
  const fakeFetch = (async (input: string | URL, init: RequestInit = {}) => {
    const url = String(input);
    const method = init.method ?? "GET";
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, url, headers: (init.headers ?? {}) as Record<string, string>, body });
    if (url.endsWith("/health")) {
      const id = url.slice("https://".length).split("-8080")[0];
      return world.healthy.has(id) ? reply(200, { status: "ok" }) : reply(404, "404 page not found");
    }
    if (url.startsWith("https://litellm.example/")) return reply(world.litellmStatus ?? 200, { ok: true });
    const path = url.replace("https://api.runpod.io/v2", "");
    if (method === "GET" && path === "/pods") return world.listFails ? reply(500, "boom") : reply(200, { pods: world.pods });
    if (method === "PATCH" && path.startsWith("/pods/")) return reply(200, { stopAt: body.stopAt });
    if (method === "DELETE" && path.startsWith("/pods/")) {
      world.pods = world.pods.filter((p) => `/pods/${p.id}` !== path);
      return reply(200, {});
    }
    if (method === "POST" && path === "/pods") {
      const id = world.nextId ?? "newpod";
      world.pods.push({ id, name: body.name, status: "RUNNING", stopAt: body.stopAt, dataCenterId: "DC", cost: 0.59 });
      world.onCreate?.();
      return reply(200, { id, dataCenterId: "DC" });
    }
    if (method === "POST" && path.endsWith("/exec")) {
      if (world.execBusy && world.execBusy-- > 0) return reply(409, "not ready");
      const id = path.split("/")[2];
      if (body.env) world.healthy.add(id);
      return reply(200, { stdout: "", stderr: "" });
    }
    return reply(500, "unexpected");
  }) as typeof globalThis.fetch;
  const deps: Partial<Deps> = { fetch: fakeFetch, now: () => NOW, sleep: async () => {}, lockDir: dir, bootstrap: () => "#!/bin/bash\necho bootstrap" };
  return { calls, deps };
}

const env = (extra: Record<string, string> = {}) => ({
  RUNPOD_API_KEY: "RUNPODKEY", RUNPOD_LLM_KEY: "LLAMAKEY", PI_MODELS: join(dir, "models.json"), ...extra,
});
const pod1 = (over: Partial<World["pods"][number]> = {}) => ({ id: "pod1", name: "qwen4-llm", status: "RUNNING", stopAt: null, dataCenterId: "DC", cost: 0.59, ...over });
const runpodCalls = (calls: Call[]) => calls.filter((c) => c.url.startsWith("https://api.runpod.io"));
const baseUrl = () => JSON.parse(readFileSync(modelsFile, "utf8")).providers.runpod.baseUrl;

test("renew asks for a stop time the requested minutes from now, with the key only in a header", async () => {
  const { calls, deps } = fake({ pods: [pod1()], healthy: new Set() });
  const r = await run(["renew", "30"], env(), deps);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout, "stops 2026-12-10T01:30:00Z\n");
  const patch = calls.find((c) => c.method === "PATCH")!;
  assert.equal(patch.url, "https://api.runpod.io/v2/pods/pod1");
  assert.deepEqual(patch.body, { stopAt: "2026-12-10T01:30:00Z" });
  assert.equal(patch.headers.Authorization, "Bearer RUNPODKEY");
  for (const c of calls) assert.ok(!c.url.includes("RUNPODKEY"), "the key reached a URL");
  assert.equal((await run(["renew"], env(), deps)).stdout, "stops 2026-12-10T02:00:00Z\n", "renew without minutes uses the lease");
  assert.equal((await run(["renew", "720"], env(), deps)).code, 0);
});

test("bad minutes, extra arguments and a bad lease setting are refused before any API call", async () => {
  for (const args of [["renew", "nope"], ["renew", "-1"], ["renew", "1.5"], ["renew", "0"], ["renew", "721"], ["renew", "999999999"], ["renew", "30", "extra"], ["status", "--yaml"], ["start", "now"], ["bogus"], []]) {
    const { calls, deps } = fake({ pods: [pod1()], healthy: new Set() });
    const r = await run(args, env(), deps);
    assert.equal(r.code, 1, `${args.join(" ")} succeeded`);
    assert.equal(calls.length, 0, `${args.join(" ")} reached the API`);
  }
  const { calls, deps } = fake({ pods: [pod1()], healthy: new Set() });
  assert.equal((await run(["renew"], env({ RUNPOD_LLM_LEASE_MIN: "abc" }), deps)).code, 1);
  assert.equal(calls.length, 0);
});

test("no Runpod key: a clear error, no request", async () => {
  const { calls, deps } = fake({ pods: [pod1()], healthy: new Set() });
  const r = await run(["status"], { PI_MODELS: modelsFile }, deps);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /RUNPOD_API_KEY is not set/);
  assert.equal(calls.length, 0);
});

test("start on a pod that answers only renews it and points models.json at it", async () => {
  const { calls, deps } = fake({ pods: [pod1()], healthy: new Set(["pod1"]) });
  const r = await run(["start"], env(), deps);
  assert.equal(r.code, 0, r.stderr);
  const methods = runpodCalls(calls).map((c) => c.method);
  assert.ok(!methods.includes("POST"), "created a pod although one was answering");
  assert.ok(!methods.includes("DELETE"), "removed a pod that was answering");
  assert.ok(methods.includes("PATCH"), "did not renew the answering pod");
  assert.equal(baseUrl(), "https://pod1-8080.proxy.runpod.net/v1");
  assert.equal(JSON.parse(readFileSync(modelsFile, "utf8")).providers.runpod.api, "openai-completions", "lost the rest of the entry");
});

test("start from nothing creates the pod, pushes the bootstrap in the exec env, waits for it, points pi", async () => {
  const world: World = { pods: [], healthy: new Set(), execBusy: 2 };
  const { calls, deps } = fake(world);
  const r = await run(["start"], env(), deps);
  assert.equal(r.code, 0, r.stderr);
  const create = calls.find((c) => c.method === "POST" && c.url.endsWith("/pods"))!;
  assert.deepEqual(create.body, {
    name: "qwen4-llm", image: "runpod/pytorch:1.0.2-cu1281-torch280-ubuntu2404", gpu: { id: "NVIDIA A40", count: 1 }, cloud: "SECURE",
    disk: 80, ports: ["8080/http"], stopAt: "2026-12-10T02:00:00Z",
  });
  const execs = calls.filter((c) => c.url.endsWith("/exec"));
  assert.equal(execs.length, 3, "did not retry while the container came up");
  const push = execs.at(-1)!.body;
  assert.equal(push.env.LLAMA_KEY, "LLAMAKEY");
  assert.equal(push.env.MODEL_ALIAS, "qwen4-35b-a3b-abliterated");
  assert.equal(push.env.CTX, "131072");
  assert.ok(!push.command.join(" ").includes("LLAMAKEY"), "the server key is on a command line");
  assert.equal(baseUrl(), "https://newpod-8080.proxy.runpod.net/v1");
  assert.match(r.stdout, /ready in \d+ s: https:\/\/newpod-8080\.proxy\.runpod\.net\/v1/);
});

test("start replaces a pod the lease stopped", async () => {
  const world: World = { pods: [pod1({ status: "EXITED" })], healthy: new Set() };
  const { calls, deps } = fake(world);
  assert.equal((await run(["start"], env(), deps)).code, 0);
  assert.ok(calls.some((c) => c.method === "DELETE" && c.url.endsWith("/pods/pod1")));
  assert.deepEqual(world.pods.map((p) => p.id), ["newpod"]);
});

test("start without the server key creates nothing", async () => {
  const { calls, deps } = fake({ pods: [], healthy: new Set() });
  const r = await run(["start"], env({ RUNPOD_LLM_KEY: "" }), deps);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /RUNPOD_LLM_KEY is not set/);
  assert.ok(!calls.some((c) => c.method === "POST"));
});

test("two racing starts end with one pod: the higher id removes itself and waits for the other", async () => {
  const world: World = { pods: [], healthy: new Set(), nextId: "zzpod" };
  world.onCreate = () => {
    world.pods.push({ ...pod1({ id: "aapod" }) });
    world.healthy.add("aapod");
  };
  const { calls, deps } = fake(world);
  const r = await run(["start"], env(), deps);
  assert.equal(r.code, 0, r.stderr);
  assert.ok(calls.some((c) => c.method === "DELETE" && c.url.endsWith("/pods/zzpod")));
  assert.ok(!calls.some((c) => c.url.endsWith("/exec")), "bootstrapped a pod it then dropped");
  assert.deepEqual(world.pods.map((p) => p.id), ["aapod"]);
  assert.equal(baseUrl(), "https://aapod-8080.proxy.runpod.net/v1");
});

test("a failed pod listing is an error, never 'no pod'", async () => {
  const { calls, deps } = fake({ pods: [pod1()], healthy: new Set(), listFails: true });
  const r = await run(["stop"], env(), deps);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /listing pods failed/);
  assert.ok(!calls.some((c) => c.method === "DELETE"));
  assert.equal((await run(["status", "--json"], env(), deps)).code, 1);
});

test("status --json is one line; it points pi at a pod that answers at an address models.json lacks", async () => {
  let { deps } = fake({ pods: [pod1({ stopAt: "2026-12-10T01:47:00Z" })], healthy: new Set(["pod1"]) });
  let r = await run(["status", "--json"], env(), deps);
  assert.equal(r.stdout, '{"status":"RUNNING","stopAt":"2026-12-10T01:47:00Z","healthy":true}\n');
  assert.equal(baseUrl(), "https://pod1-8080.proxy.runpod.net/v1");
  ({ deps } = fake({ pods: [], healthy: new Set() }));
  assert.equal((await run(["status", "--json"], env(), deps)).stdout, "{}\n");
  ({ deps } = fake({ pods: [pod1()], healthy: new Set() }));
  writeFileSync(modelsFile, JSON.stringify({ providers: { runpod: { baseUrl: "https://keep/v1" } } }));
  r = await run(["status", "--json"], env(), deps);
  assert.equal(r.stdout, '{"status":"RUNNING","stopAt":null,"healthy":false}\n');
  assert.equal(baseUrl(), "https://keep/v1", "pointed pi at a pod that does not answer");
});

test("status in words", async () => {
  const { deps } = fake({ pods: [pod1()], healthy: new Set(["pod1"]) });
  const r = await run(["status"], env(), deps);
  assert.equal(r.stdout, "qwen4-llm pod1 RUNNING DC $0.59/h stops never\nmodel server: up at https://pod1-8080.proxy.runpod.net/v1\n");
});

test("stop terminates the pod; without one it says so", async () => {
  const world: World = { pods: [pod1()], healthy: new Set() };
  const { deps } = fake(world);
  assert.equal((await run(["stop"], env(), deps)).stdout, "terminated pod1\n");
  assert.equal((await run(["stop"], env(), deps)).stdout, "no pod named qwen4-llm\n");
});

test("a live lock refuses a second start; one left by a dead process is taken over", async () => {
  const { deps } = fake({ pods: [pod1()], healthy: new Set(["pod1"]) });
  const lock = join(dir, "pi-runpod-qwen4-llm.lock");
  const { mkdirSync } = await import("node:fs");
  mkdirSync(lock);
  writeFileSync(join(lock, "pid"), String(process.pid));
  let r = await run(["start"], env(), deps);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /another start or stop is running/);
  writeFileSync(join(lock, "pid"), "999999999");
  r = await run(["start"], env(), deps);
  assert.equal(r.code, 0, r.stderr);
});

test("with LiteLLM the address and server key go to the named credential, and models.json is untouched", async () => {
  const { calls, deps } = fake({ pods: [pod1()], healthy: new Set(["pod1"]) });
  const r = await run(["status", "--json"], env({ RUNPOD_LLM_LITELLM_URL: "https://litellm.example/", RUNPOD_LLM_LITELLM_KEY: "LLMADMIN" }), deps);
  assert.equal(r.code, 0, r.stderr);
  const patch = calls.find((c) => c.url.startsWith("https://litellm.example"))!;
  assert.equal(patch.method, "PATCH");
  assert.equal(patch.url, "https://litellm.example/credentials/runpod-llm");
  assert.equal(patch.headers.Authorization, "Bearer LLMADMIN");
  assert.deepEqual(patch.body, { credential_values: { api_base: "https://pod1-8080.proxy.runpod.net/v1", api_key: "LLAMAKEY" }, credential_info: {} });
  assert.equal(baseUrl(), "https://oldpod-8080.proxy.runpod.net/v1");
});

test("a LiteLLM refusal or a missing LiteLLM key fails the command", async () => {
  let { deps } = fake({ pods: [pod1()], healthy: new Set(["pod1"]), litellmStatus: 403 });
  let r = await run(["status"], env({ RUNPOD_LLM_LITELLM_URL: "https://litellm.example", RUNPOD_LLM_LITELLM_KEY: "K" }), deps);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /could not point LiteLLM credential runpod-llm at the pod: HTTP 403/);
  ({ deps } = fake({ pods: [pod1()], healthy: new Set(["pod1"]) }));
  r = await run(["status"], env({ RUNPOD_LLM_LITELLM_URL: "https://litellm.example" }), deps);
  assert.match(r.stderr, /RUNPOD_LLM_LITELLM_KEY is not set/);
});
