# Changelog

## [0.1.2] - 2026-12-19

- The footer shows nothing when no pod runs (no pod, or one the lease stopped), instead of `pod: none`.

## [0.1.1] - 2026-12-19

- Fixed: the LiteLLM credential update sends `credential_info: {}`, without which LiteLLM answers 422.

## [0.1.0] - 2026-12-19

- First release: `/pod start|stop|status|renew` in pi and the `pi-runpod` command, lease renewal while
  the pod's model is in use, the pod's state in the footer, and the pod address written to pi's
  `models.json` or to a LiteLLM named credential. Keys and settings come from the environment.
