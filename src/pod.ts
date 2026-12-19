// An on-demand Runpod GPU pod serving one GGUF model with llama.cpp's llama-server: start, stop,
// status and renew through Runpod's REST API. Nothing is kept between runs: stop terminates the pod
// and its disk, start builds a new one, and Runpod's stopAt ends a pod whose lease is not renewed.
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

export class PodError extends Error {}

export type AddressSink =
  | { kind: "models-json"; file: string; provider: string }
  | { kind: "litellm"; url: string; credential: string; key: string | undefined };

export interface Config {
  name: string;
  gpu: string;
  image: string;
  llamaBuild: string;
  hfRepo: string;
  hfQuant: string;
  hfRevision: string;
  model: string;
  ctx: number;
  leaseMin: number;
  runpodKey: string | undefined;
  llamaKey: string | undefined;
  sink: AddressSink;
  api: string;
}

export const DEFAULT_MODEL = "qwen4-35b-a3b-abliterated";

// minutes — a lease length Runpod accepts: a whole number from 1 to 720.
export function minutes(value: string, what = "minutes"): number {
  if (/^[0-9]+$/.test(value)) {
    const n = Number(value);
    if (n >= 1 && n <= 720) return n;
  }
  throw new PodError(`${what} must be a whole number from 1 to 720, not '${value}'`);
}

// loadConfig — everything from the environment.
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const get = (k: string) => (env[k] === undefined || env[k] === "" ? undefined : env[k]);
  const ctx = Number(get("RUNPOD_LLM_CTX") ?? "131072");
  if (!Number.isInteger(ctx) || ctx < 1024) throw new PodError(`RUNPOD_LLM_CTX must be a whole number of tokens, not '${get("RUNPOD_LLM_CTX")}'`);
  const litellm = get("RUNPOD_LLM_LITELLM_URL");
  return {
    name: get("RUNPOD_LLM_NAME") ?? "qwen4-llm",
    gpu: get("RUNPOD_LLM_GPU") ?? "NVIDIA A40",
    image: "runpod/pytorch:1.0.2-cu1281-torch280-ubuntu2404",
    llamaBuild: "b13132",
    hfRepo: get("RUNPOD_LLM_HF_REPO") ?? "SC117/Qwen4-35B-A3B-abliterated-UD-GGUF",
    hfQuant: get("RUNPOD_LLM_HF_QUANT") ?? "UD-Q6_K_XL",
    hfRevision: get("RUNPOD_LLM_HF_REVISION") ?? "57285de72954480f6d2a9016670fc8376ce8c4ab",
    model: get("RUNPOD_LLM_MODEL") ?? DEFAULT_MODEL,
    ctx,
    leaseMin: minutes(get("RUNPOD_LLM_LEASE_MIN") ?? "60", "RUNPOD_LLM_LEASE_MIN"),
    runpodKey: get("RUNPOD_API_KEY"),
    llamaKey: get("RUNPOD_LLM_KEY"),
    sink: litellm
      ? { kind: "litellm", url: litellm.replace(/\/+$/, ""), credential: get("RUNPOD_LLM_LITELLM_CREDENTIAL") ?? "runpod-llm", key: get("RUNPOD_LLM_LITELLM_KEY") }
      : { kind: "models-json", file: get("PI_MODELS") ?? join(homedir(), ".pi", "agent", "models.json"), provider: get("RUNPOD_LLM_PROVIDER") ?? "runpod" },
    api: "https://api.runpod.io/v2",
  };
}

export interface Deps {
  fetch: typeof fetch;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  log: (line: string) => void;
  lockDir: string;
  bootstrap: () => string;
}

export const defaultDeps = (log: (line: string) => void): Deps => ({
  fetch: globalThis.fetch,
  now: Date.now,
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  log,
  lockDir: tmpdir(),
  bootstrap: () => readFileSync(new URL("../assets/bootstrap.sh", import.meta.url), "utf8"),
});

export interface Pod { id: string; name: string; status?: string; stopAt?: string | null; dataCenterId?: string; cost?: number }
export type StatusLine = { status?: string; stopAt?: string | null; healthy?: boolean };

export const podUrl = (id: string) => `https://${id}-8080.proxy.runpod.net`;
const iso = (t: number) => new Date(t).toISOString().replace(/\.\d{3}Z$/, "Z");

export class PodControl {
  constructor(readonly config: Config, readonly deps: Deps) {}

  private async api(method: string, path: string, body?: unknown): Promise<{ ok: boolean; status: number; text: string }> {
    if (!this.config.runpodKey) throw new PodError("RUNPOD_API_KEY is not set");
    let r: Response;
    try {
      r = await this.deps.fetch(this.config.api + path, {
        method,
        headers: { Authorization: `Bearer ${this.config.runpodKey}`, "Content-Type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch (e) {
      return { ok: false, status: 0, text: (e as Error).message };
    }
    return { ok: r.ok, status: r.status, text: await r.text() };
  }

  // pods — every pod with this name. A failed or partial listing must never read as "no pod".
  async pods(): Promise<Pod[]> {
    const r = await this.api("GET", "/pods");
    if (!r.ok) throw new PodError(`listing pods failed: ${r.text}`);
    let list: { pods?: Pod[]; pagination?: { hasNextPage?: boolean } };
    try {
      list = JSON.parse(r.text);
    } catch {
      throw new PodError("could not read the pod list");
    }
    if (list.pagination?.hasNextPage) throw new PodError("more than one page of pods");
    if (!Array.isArray(list.pods)) throw new PodError("could not read the pod list");
    return list.pods.filter((p) => p.name === this.config.name);
  }

  async pod(): Promise<Pod | undefined> {
    const named = await this.pods();
    if (named.length > 1) throw new PodError(`${named.length} pods named ${this.config.name}`);
    return named[0];
  }

  async healthy(id: string): Promise<boolean> {
    try {
      const r = await this.deps.fetch(`${podUrl(id)}/health`, { signal: AbortSignal.timeout(10_000) });
      return ((await r.json()) as { status?: string }).status === "ok";
    } catch {
      return false;
    }
  }

  lease(min = this.config.leaseMin): string {
    return iso(this.deps.now() + min * 60_000);
  }

  async renew(id: string, min?: number): Promise<void> {
    const r = await this.api("PATCH", `/pods/${id}`, { stopAt: this.lease(min) });
    if (!r.ok) throw new PodError(`renew failed: ${r.text}`);
    this.deps.log(`stops ${(JSON.parse(r.text) as { stopAt?: string }).stopAt}`);
  }

  // point — the address sink set to this pod: pi's models.json provider entry, or a LiteLLM named
  // credential's api_base (with the server key, so LiteLLM never holds a stale one).
  async point(id: string): Promise<void> {
    const base = `${podUrl(id)}/v1`;
    const sink = this.config.sink;
    if (sink.kind === "models-json") {
      let models: { providers?: Record<string, { baseUrl?: string }> };
      try {
        models = JSON.parse(readFileSync(sink.file, "utf8"));
      } catch {
        return; // no models.json: nothing to point
      }
      const entry = models.providers?.[sink.provider];
      if (!entry) return;
      if (entry.baseUrl !== base) {
        entry.baseUrl = base;
        const tmp = `${sink.file}.${process.pid}.tmp`;
        writeFileSync(tmp, JSON.stringify(models, null, 2) + "\n");
        renameSync(tmp, sink.file);
      }
    } else {
      if (!sink.key) throw new PodError("RUNPOD_LLM_LITELLM_KEY is not set");
      const values: Record<string, string> = { api_base: base };
      if (this.config.llamaKey) values.api_key = this.config.llamaKey;
      let r: Response;
      try {
        r = await this.deps.fetch(`${sink.url}/credentials/${encodeURIComponent(sink.credential)}`, {
          method: "PATCH",
          headers: { Authorization: `Bearer ${sink.key}`, "Content-Type": "application/json" },
          body: JSON.stringify({ credential_values: values, credential_info: {} }), // LiteLLM answers 422 without credential_info
        });
      } catch (e) {
        throw new PodError(`could not point LiteLLM credential ${sink.credential} at the pod: ${(e as Error).message}`);
      }
      if (!r.ok) throw new PodError(`could not point LiteLLM credential ${sink.credential} at the pod: HTTP ${r.status} ${await r.text()}`);
    }
  }

  // statusLine — {status, stopAt, healthy} for the pi extension, {} without a pod. A pod that answers
  // gets the address sink pointed at it (a start cut off before its end, or one from another host).
  async statusLine(): Promise<StatusLine> {
    const pod = await this.pod();
    if (!pod) return {};
    const healthy = await this.healthy(pod.id);
    if (healthy) await this.point(pod.id);
    return { status: pod.status, stopAt: pod.stopAt ?? null, healthy };
  }

  async status(): Promise<void> {
    const pod = await this.pod();
    if (!pod) return this.deps.log(`no pod named ${this.config.name}`);
    this.deps.log(`${pod.name} ${pod.id} ${pod.status} ${pod.dataCenterId} $${pod.cost}/h stops ${pod.stopAt ?? "never"}`);
    if (await this.healthy(pod.id)) {
      await this.point(pod.id);
      this.deps.log(`model server: up at ${podUrl(pod.id)}/v1`);
    } else this.deps.log("model server: not answering");
  }

  async renewCommand(min?: number): Promise<void> {
    const pod = await this.pod();
    if (!pod) throw new PodError(`no pod named ${this.config.name}`);
    await this.renew(pod.id, min);
  }

  // One lifecycle change at a time on this host, or two starts both create a pod.
  private async locked(fn: () => Promise<void>): Promise<void> {
    const dir = join(this.deps.lockDir, `pi-runpod-${this.config.name}.lock`);
    const take = () => {
      mkdirSync(dir);
      writeFileSync(join(dir, "pid"), String(process.pid));
    };
    try {
      take();
    } catch {
      let holder = NaN;
      try {
        holder = Number(readFileSync(join(dir, "pid"), "utf8"));
      } catch {}
      if (Number.isInteger(holder) && holder > 0 && alive(holder)) throw new PodError(`another start or stop is running (lock ${dir})`);
      rmSync(dir, { recursive: true, force: true }); // left by a process that is gone
      take();
    }
    try {
      await fn();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  async stop(): Promise<void> {
    await this.locked(async () => {
      const pod = await this.pod();
      if (!pod) return this.deps.log(`no pod named ${this.config.name}`);
      const r = await this.api("DELETE", `/pods/${pod.id}`);
      if (!r.ok) throw new PodError(`terminate failed: ${r.text}`);
      this.deps.log(`terminated ${pod.id}`);
    });
  }

  async start(): Promise<void> {
    await this.locked(() => this.startLocked());
  }

  private async startLocked(): Promise<void> {
    const { config: c, deps: d } = this;
    const old = await this.pod();
    if (old && old.status === "RUNNING" && (await this.healthy(old.id))) {
      await this.renew(old.id);
      await this.point(old.id);
      return;
    }
    if (old) {
      // a pod the lease stopped, or one that never came up: nothing on it is worth keeping
      const r = await this.api("DELETE", `/pods/${old.id}`);
      if (!r.ok) throw new PodError(`could not remove the old pod: ${r.text}`);
    }
    if (!c.llamaKey) throw new PodError("RUNPOD_LLM_KEY is not set"); // llama-server runs open without one
    const t0 = d.now();
    const r = await this.api("POST", "/pods", {
      name: c.name, image: c.image, gpu: { id: c.gpu, count: 1 }, cloud: "SECURE", disk: 80, ports: ["8080/http"], stopAt: this.lease(),
    });
    if (!r.ok) throw new PodError(`create failed (no ${c.gpu} free?): ${r.text}`);
    const created = JSON.parse(r.text) as { id: string; dataCenterId?: string };
    let id = created.id;
    d.log(`created ${id} in ${created.dataCenterId}; waiting for the container`);

    // Two hosts starting at once each create a pod: every racer keeps the lowest id and drops its own otherwise.
    const named = await this.pods();
    const keep = named.map((p) => p.id).sort()[0];
    if (keep && keep !== id) {
      const del = await this.api("DELETE", `/pods/${id}`);
      if (!del.ok) throw new PodError(`another start created ${keep}, and removing ${id} failed: ${del.text}`);
      d.log(`another start created ${keep}; removed ${id} and waiting for ${keep}`);
      id = keep;
    } else {
      await this.bootstrap(id);
      d.log("downloading the model and starting llama-server");
    }
    for (let i = 0; i < 180 && !(await this.healthy(id)); i++) await d.sleep(5000);
    if (!(await this.healthy(id))) {
      const tail = await this.api("POST", `/pods/${id}/exec`, { command: ["tail", "-n", "20", "/root/bootstrap.log"] });
      if (tail.ok) {
        try {
          const t = JSON.parse(tail.text) as { stdout?: string; stderr?: string };
          d.log(`${t.stdout ?? ""}${t.stderr ?? ""}`.trim());
        } catch {}
      }
      throw new PodError(`llama-server is not answering after 15 min; pod ${id} is still running (/pod stop)`);
    }
    await this.point(id);
    d.log(`ready in ${Math.round((d.now() - t0) / 1000)} s: ${podUrl(id)}/v1`);
  }

  // bootstrap — push the server key and bootstrap.sh in the exec request's env, never on a command
  // line here or on the pod, and start it in the background.
  private async bootstrap(id: string): Promise<void> {
    const c = this.config;
    const push = {
      timeoutSeconds: 20,
      env: {
        LLAMA_KEY: c.llamaKey, BOOTSTRAP: this.deps.bootstrap(), LLAMA_BUILD: c.llamaBuild, HF_REPO: c.hfRepo, HF_QUANT: c.hfQuant,
        HF_REVISION: c.hfRevision, CTX: String(c.ctx), MODEL_ALIAS: c.model,
      },
      command: ["bash", "-c", 'umask 077; printf %s "$LLAMA_KEY" > /root/llama-key; printf %s "$BOOTSTRAP" > /root/bootstrap.sh; unset LLAMA_KEY BOOTSTRAP; nohup bash /root/bootstrap.sh > /root/bootstrap.log 2>&1 &'],
    };
    for (let i = 0; i < 60; i++) {
      const r = await this.api("POST", `/pods/${id}/exec`, push);
      if (r.ok) return;
      if (r.status !== 409 && r.status !== 503) throw new PodError(`exec failed: ${r.text}`);
      await this.deps.sleep(5000);
    }
    throw new PodError(`the container did not come up; pod ${id} is still running (/pod stop)`);
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

export const USAGE = "usage: pi-runpod start | stop | status [--json] | renew [minutes]";

export interface Result { code: number; stdout: string; stderr: string }

// run — one command, its output captured: what the CLI prints and what /pod shows.
export async function run(args: string[], env: NodeJS.ProcessEnv = process.env, deps?: Partial<Deps>): Promise<Result> {
  const out: string[] = [];
  const d = { ...defaultDeps((l) => out.push(l)), ...deps };
  const fail = (m: string): Result => ({ code: 1, stdout: out.length ? out.join("\n") + "\n" : "", stderr: `pi-runpod: ${m}\n` });
  try {
    const [cmd, ...rest] = args;
    let min: number | undefined;
    if (cmd === "renew") {
      if (rest.length > 1) throw new PodError("usage: pi-runpod renew [minutes]");
      if (rest.length === 1) min = minutes(rest[0]);
    } else if (cmd === "status") {
      if (rest.length > 1 || (rest.length === 1 && rest[0] !== "--json")) throw new PodError(USAGE);
    } else if ((cmd !== "start" && cmd !== "stop") || rest.length > 0) throw new PodError(USAGE);
    const pod = new PodControl(loadConfig(env), d);
    if (cmd === "status" && rest[0] === "--json") out.push(JSON.stringify(await pod.statusLine()));
    else if (cmd === "status") await pod.status();
    else if (cmd === "renew") await pod.renewCommand(min);
    else if (cmd === "stop") await pod.stop();
    else await pod.start();
    return { code: 0, stdout: out.length ? out.join("\n") + "\n" : "", stderr: "" };
  } catch (e) {
    if (e instanceof PodError) return fail(e.message);
    return fail(`unexpected: ${(e as Error).message}`);
  }
}
