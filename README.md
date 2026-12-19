# pi-runpod

An on-demand [Runpod](https://www.runpod.io) GPU pod that serves one GGUF model with llama.cpp's
`llama-server`, driven from the [pi](https://pi.dev) coding agent with `/pod`, or from a terminal with
`pi-runpod`. Nothing is kept between runs: `stop` terminates the pod and its disk, `start` builds a new
one, and a pod whose lease is not renewed stops itself, so an idle setup costs nothing.

```bash
pi install npm:@sashaid/pi-runpod
```

| Piece | Default |
|-------|---------|
| GPU | `NVIDIA A40` (48 GB), Runpod secure cloud, any data centre that has one |
| Model | [`SC117/Qwen4-35B-A3B-abliterated-UD-GGUF`](https://huggingface.co/SC117/Qwen4-35B-A3B-abliterated-UD-GGUF), `UD-Q6_K_XL` plus `mmproj-BF16.gguf`, pinned to commit `57285de7`, served as `qwen4-35b-a3b-abliterated` |
| Server | llama.cpp release `b13132` (CUDA 12.8 build, archives checked against the sha256 in `assets/bootstrap.sh`), 131072-token context, one slot, MTP draft head, port 8080 |
| Image | `runpod/pytorch:1.0.2-cu1281-torch280-ubuntu2404`, 80 GB container disk, no volume |
| Address | `https://<pod id>-8080.proxy.runpod.net/v1`; the pod id changes on every start |
| Lease | the pod stops 60 minutes after the last `start` or `renew` (Runpod's `stopAt`) |

## Commands

| pi | Terminal | Does |
|----|----------|------|
| `/pod start` | `pi-runpod start` | create the pod, fetch llama.cpp and the model, wait until it answers (about 2 min); on a pod that already answers, only renew it |
| `/pod stop` | `pi-runpod stop` | terminate the pod |
| `/pod status` | `pi-runpod status [--json]` | state, cost, stop time, whether the model server answers |
| `/pod renew [minutes]` | `pi-runpod renew [minutes]` | move the stop time to that many minutes from now (default: the lease; 1 to 720) |

In pi, `/pod start` runs in the background with a seconds counter in the footer. The footer shows the
pod's state and the minutes left (`pod: RUNNING, 47 min left`, then `lease ran out`), and nothing
when no pod runs. While the pod's
model is selected, the extension renews the lease every 10 minutes if pi sent the model at least one
request since the last renewal (a successful `/pod renew` or `/pod start` counts), so a pod in use keeps
going and an idle one runs out its lease. It never starts or stops a pod by itself; when the model is
selected and no pod answers, it says so and suggests `/pod start`. The model is recognised by its id
(`RUNPOD_LLM_MODEL`) under any provider.

Two starts at once, from two machines, each create a pod; each then keeps the pod with the lowest id
and removes its own otherwise, so one pod remains. On one machine a lock in the temp folder lets one
start or stop run at a time.

## Configuration

Everything comes from the environment.

| Variable | Default | |
|----------|---------|---|
| `RUNPOD_API_KEY` | (required) | Runpod API key with Pods read/write |
| `RUNPOD_LLM_KEY` | (required for `start`) | the model server's API key, written to the pod and asked of every client |
| `RUNPOD_LLM_NAME` | `qwen4-llm` | the pod's name; the commands act on the one pod with this name |
| `RUNPOD_LLM_GPU` | `NVIDIA A40` | `NVIDIA RTX A6000` is the nearest substitute when no A40 is free |
| `RUNPOD_LLM_HF_REPO`, `RUNPOD_LLM_HF_QUANT`, `RUNPOD_LLM_HF_REVISION` | see above | the GGUF to serve |
| `RUNPOD_LLM_MODEL` | `qwen4-35b-a3b-abliterated` | the name the server answers to, and the pi model id the extension watches |
| `RUNPOD_LLM_CTX` | `131072` | context length |
| `RUNPOD_LLM_LEASE_MIN` | `60` | minutes from the last start or renew to the pod's stop |

### Where the address goes

Every start makes a new address. One of two places receives it:

- **pi's `models.json`** (default): `start`, and `status` when the pod answers elsewhere, rewrite
  `providers.<RUNPOD_LLM_PROVIDER>.baseUrl` (default provider `runpod`) in `PI_MODELS`
  (default `~/.pi/agent/models.json`); the extension then moves the session onto the new address.
- **A [LiteLLM](https://docs.litellm.ai) named credential**, when `RUNPOD_LLM_LITELLM_URL` is set:
  the commands `PATCH /credentials/<RUNPOD_LLM_LITELLM_CREDENTIAL>` (default `runpod-llm`) with the
  pod's `api_base` and the server key, using `RUNPOD_LLM_LITELLM_KEY`. A LiteLLM model that names the
  credential then always reaches the current pod, and clients keep one fixed address.

A pi provider entry for the default model, for the `models.json` case:

```json
{
  "providers": {
    "runpod": {
      "baseUrl": "https://POD-8080.proxy.runpod.net/v1",
      "api": "openai-completions",
      "apiKey": "$RUNPOD_LLM_KEY",
      "models": [{
        "id": "qwen4-35b-a3b-abliterated",
        "reasoning": true,
        "input": ["text", "image"],
        "contextWindow": 131072,
        "maxTokens": 32768,
        "thinkingLevelMap": { "off": "off", "minimal": null, "low": "low", "medium": null, "high": "high", "xhigh": "xhigh" },
        "samplingParams": { "temperature": 1.0, "top_p": 0.95, "top_k": 20 },
        "samplingParamsByThinkingLevel": { "off": { "temperature": 0.7, "top_p": 0.8 } },
        "compat": { "thinkingFormat": "openai", "supportsReasoningEffort": true, "supportsDeveloperRole": false, "maxTokensField": "max_tokens" }
      }]
    }
  }
}
```

The model takes only the thinking levels `off`, `low`, `high` and `xhigh`.

## Measured (2026-12-10, A40 in EU-SE-1, through the Runpod proxy)

- `start`: 87 to 115 s from nothing to a served model (the 52 GB download runs at about 490 MB/s).
- Decode 120 to 129 tokens/s on short prompts, 108 tokens/s after a 71k-token prompt; prefill 2,200 tokens/s.
- 34 GB of the 46 GB VRAM in use at the 131072-token context.

## Gotchas

- **Keep `--lazy-mode off`.** With `on`, the 20 GB per-layer embedding table is read from the
  container disk on demand and decoding falls to under 2 tokens/s.
- **A40 stock is thin.** `start` fails with the API's message when none is free; set `RUNPOD_LLM_GPU`.
- **The proxy drops a request that sends no byte for 100 s.** pi streams, so this only bites
  non-streaming clients on very long prompts.
- **The default model does not refuse.** It will run destructive commands it is asked for; run pi in a
  directory, and with permissions, where that is acceptable.

## Development

```bash
npm ci && npm run typecheck && npm test && npm run build
```

Releases: bump `version` in `package.json`, add a `CHANGELOG.md` entry, tag `v<version>` and push the
tag; the `release` workflow publishes through npm trusted publishing.

MIT licence.
