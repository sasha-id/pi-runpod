#!/bin/bash
# Runs on the pod (pushed and started by `pi-runpod start`): fetch llama.cpp and the model onto the
# container disk, then serve it on :8080. Everything here is lost when the pod is terminated.
set -euo pipefail
: "${LLAMA_BUILD:?}" "${HF_REPO:?}" "${HF_QUANT:?}" "${HF_REVISION:?}" "${CTX:?}" "${MODEL_ALIAS:?}"
[ -s /root/llama-key ] || { echo "no server key" >&2; exit 1; }
R=/root/llm; mkdir -p "$R/llama" "$R/model"; cd "$R/llama"
U="https://github.com/ggml-org/llama.cpp/releases/download/$LLAMA_BUILD"
# sha256 of the release archives for the builds this script has been run with; an unlisted build fails here.
declare -A SHA=(
  [llama-b13132-bin-ubuntu-cuda-12.8-x64.tar.gz]=bacf304de36f0c606f18c9d68a211365c3c9f238f2ff157c1c8adaf57e27a330
  [cudart-llama-b13132-bin-ubuntu-cuda-12.8-x64.tar.gz]=1bc9525a3df676369a8ab0dfd1e5978002f27b2da272af70e2fc0259f19f90cc
)
for f in "llama-$LLAMA_BUILD-bin-ubuntu-cuda-12.8-x64.tar.gz" "cudart-llama-$LLAMA_BUILD-bin-ubuntu-cuda-12.8-x64.tar.gz"; do
  curl -fsSL -o "$f" "$U/$f"
  echo "${SHA[$f]:?no checksum for $f}  $f" | sha256sum -c -
  tar xzf "$f"
done
pip install -q --break-system-packages 'huggingface_hub[hf_xet]'
HF_XET_HIGH_PERFORMANCE=1 hf download "$HF_REPO" --revision "$HF_REVISION" --include "$HF_QUANT/*" --include 'mmproj-*.gguf' --local-dir "$R/model"
export LD_LIBRARY_PATH="$R/llama/llama-$LLAMA_BUILD:$R/llama/cudart-llama-$LLAMA_BUILD-bin-ubuntu-cuda-12.8-x64"
# The 20 GB per-layer embedding table (shard 2) stays off the GPU and is held in RAM: read on demand
# from the container disk (--lazy-mode on) it decodes at under 2 tokens/s.
exec "$R/llama/llama-$LLAMA_BUILD/llama-server" \
  -m "$(ls "$R/model/$HF_QUANT"/*-00001-of-*.gguf)" --mmproj "$(ls "$R"/model/mmproj-*.gguf)" \
  -ngl 99 -fa on -c "$CTX" -np 1 --fit off \
  -ot per_layer_token_embd=CPU --load-mode mmap --lazy-mode off \
  --spec-type draft-mtp --spec-draft-n-max 2 \
  --jinja --temp 1.0 --top-p 0.95 --top-k 20 --min-p 0.0 \
  --host 0.0.0.0 --port 8080 --api-key-file /root/llama-key --alias "$MODEL_ALIAS"
