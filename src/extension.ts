// pi extension: /pod start|stop|status|renew [minutes], the lease renewed while the pod's model is
// in use, and the pod's state in the footer. It never starts or stops a pod on its own.
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { DEFAULT_MODEL, loadConfig, run, type Result, type StatusLine } from "./pod.js";

export const RENEW_EVERY_MS = 10 * 60 * 1000;

export type Exec = (args: string[]) => Promise<Result>;

// parseStatus — the parsed line of `status --json`; {} when there is no pod.
export function parseStatus(stdout: string): StatusLine {
  return JSON.parse(stdout) as StatusLine;
}

// A pod in one of these states, or none, costs nothing and takes no footer space.
const IDLE = new Set(["EXITED", "TERMINATED"]);

// footer — the status line for s at time now, or undefined when no pod runs; the minutes left count
// down to the stop time.
export function footer(s: StatusLine, now: number): string | undefined {
  if (!s.status || IDLE.has(s.status)) return undefined;
  let text = `pod: ${s.status}`;
  if (s.status === "RUNNING" && !s.healthy) text += ", not answering";
  if (s.stopAt) {
    const left = Math.ceil((Date.parse(s.stopAt) - now) / 60000);
    text += left > 0 ? `, ${left} min left` : ", lease ran out";
  }
  return text;
}

// leaseKeeper — a renew every RENEW_EVERY_MS while the pod's model is selected, skipped when no
// request went to it since the last renewal, automatic or manual.
export function leaseKeeper(
  renew: () => void,
  timers: { set: (fn: () => void, ms: number) => unknown; clear: (id: any) => void } = {
    set: setInterval,
    clear: clearInterval,
  },
) {
  let timer: unknown;
  let used = false;
  const stop = () => {
    if (timer !== undefined) timers.clear(timer);
    timer = undefined;
  };
  return {
    select(ours: boolean) {
      if (!ours) return stop();
      if (timer !== undefined) return;
      used = false;
      timer = timers.set(() => {
        if (!used) return;
        used = false;
        renew();
      }, RENEW_EVERY_MS);
    },
    request(ours: boolean) {
      if (ours) used = true;
    },
    // consume — clear the marker when a manual renewal begins; restore(it) if that renewal fails.
    consume(): boolean {
      const had = used;
      used = false;
      return had;
    },
    restore(had: boolean) {
      if (had) used = true;
    },
    stop,
  };
}

// settings — the served model id and whether pi's models.json carries the address (else LiteLLM
// does, and the address pi sees never changes).
function settings(): { model: string; rebinds: boolean } {
  try {
    const c = loadConfig();
    return { model: c.model, rebinds: c.sink.kind === "models-json" };
  } catch {
    return { model: process.env.RUNPOD_LLM_MODEL || DEFAULT_MODEL, rebinds: !process.env.RUNPOD_LLM_LITELLM_URL };
  }
}

export function createExtension(exec: Exec = (args) => run(args)) {
  return function (pi: ExtensionAPI) {
    const { model: MODEL, rebinds } = settings();
    const ours = (model: { id?: string } | undefined) => model?.id === MODEL;
    let current: ExtensionContext | undefined;
    let last: StatusLine | undefined;
    let starting = false;
    let progress: ReturnType<typeof setInterval> | undefined;
    let ager: ReturnType<typeof setInterval> | undefined;
    // After session_shutdown pi invalidates ctx and pi; work still in flight then drops its output.
    let disposed = false;

    const notify = (ctx: ExtensionContext, text: string, type: "info" | "warning" | "error") => {
      if (!disposed) ctx.ui.notify(text, type);
    };
    const show = (ctx: ExtensionContext, text: string | undefined) => {
      if (!disposed) ctx.ui.setStatus("pod", text);
    };
    const detach = (ctx: ExtensionContext, work: Promise<unknown>) => {
      work.catch((e) => notify(ctx, `pod: ${(e as Error).message}`, "error"));
    };
    const call = (args: string[]) =>
      exec(args).catch((e: Error) => ({ code: 1, stdout: "", stderr: `pi-runpod: ${e.message}` }));

    // command — one pod command; its output (errors included) goes to the user. True when it succeeded.
    async function command(ctx: ExtensionContext, args: string[]): Promise<boolean> {
      if (disposed) return false;
      const r = await call(args);
      const out = `${r.stdout}${r.stderr}`.trim();
      notify(ctx, out || `pod ${args[0]} exited ${r.code}`, r.code === 0 ? "info" : "error");
      return r.code === 0;
    }

    // render — the footer from the last status, aged to now; no API call.
    const render = () => {
      if (current && last && !starting) show(current, footer(last, Date.now()));
    };

    // refresh — the footer from `status --json`; true when the model server answers.
    async function refresh(ctx: ExtensionContext): Promise<boolean> {
      if (disposed) return false;
      const r = await call(["status", "--json"]);
      if (disposed) return false;
      try {
        if (r.code !== 0) throw new Error(r.stderr.trim() || `exited ${r.code}`);
        last = parseStatus(r.stdout);
      } catch (e) {
        last = undefined;
        show(ctx, "pod: status failed");
        notify(ctx, `pod status: ${(e as Error).message}`, "error");
        return false;
      }
      current = ctx;
      render();
      ager ??= setInterval(render, 60_000);
      if (last.healthy !== true) return false;
      await rebind(ctx);
      return true;
    }

    // rebind — every new pod has a new address, which start and status write to models.json and pi
    // reads only at startup and in /model: reread it and move the session onto the new address.
    async function rebind(ctx: ExtensionContext) {
      const model = ctx.model;
      if (disposed || !rebinds || !model || !ours(model)) return;
      await ctx.modelRegistry.refresh({ providers: [model.provider], allowNetwork: false });
      const fresh = ctx.modelRegistry.find(model.provider, model.id);
      if (!disposed && fresh && fresh.baseUrl !== model.baseUrl) await pi.setModel(fresh);
    }

    const keeper = leaseKeeper(() => {
      const ctx = current;
      if (ctx) detach(ctx, command(ctx, ["renew"]).then(() => refresh(ctx)));
    });

    async function onModel(ctx: ExtensionContext, model: { id?: string } | undefined) {
      current = ctx;
      keeper.select(ours(model));
      if (!ours(model)) return;
      if (!(await refresh(ctx))) {
        notify(ctx, "The Runpod pod is not answering. /pod start starts one (about 2 min, billed while it runs).", "warning");
      }
    }

    // A start still running at shutdown runs to its end; the lease bounds what it leaves behind.
    async function start(ctx: ExtensionContext) {
      if (starting) return notify(ctx, "/pod start is already running", "warning");
      starting = true;
      const had = keeper.consume();
      const t0 = Date.now();
      const tick = () => show(ctx, `pod: starting, ${Math.round((Date.now() - t0) / 1000)} s`);
      tick();
      progress = setInterval(tick, 5000);
      let ok = false;
      try {
        ok = await command(ctx, ["start"]);
      } finally {
        clearInterval(progress);
        starting = false;
      }
      if (!ok) keeper.restore(had);
      await refresh(ctx);
    }

    pi.on("session_start", (_event, ctx) => {
      detach(ctx, onModel(ctx, ctx.model));
    });
    pi.on("model_select", (event, ctx) => {
      detach(ctx, onModel(ctx, event.model));
    });
    pi.on("before_provider_request", (_event, ctx) => {
      current = ctx;
      keeper.request(ours(ctx.model));
    });
    pi.on("session_shutdown", () => {
      disposed = true;
      keeper.stop();
      clearInterval(progress);
      clearInterval(ager);
      current = undefined;
    });

    pi.registerCommand("pod", {
      description: "Runpod pod: start | stop | status | renew [minutes]",
      handler: async (args, ctx) => {
        const [sub, ...rest] = args.trim().split(/\s+/);
        if (sub === "start") {
          detach(ctx, start(ctx)); // about 2 minutes: keep the editor usable meanwhile
          return;
        }
        if (sub !== "stop" && sub !== "status" && sub !== "renew") {
          return notify(ctx, "usage: /pod start | stop | status | renew [minutes]", "error");
        }
        const had = sub === "renew" ? keeper.consume() : false;
        if (!(await command(ctx, [sub, ...rest]))) keeper.restore(had);
        await refresh(ctx);
      },
    });
  };
}

export default createExtension();
