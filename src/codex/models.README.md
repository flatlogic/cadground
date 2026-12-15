# Codex model catalog

CADground pins Codex CLI 0.177.4. Use the package-local binary from the
service PATH. The CLI must support the model metadata in `models.json`.
Local subscription mode discovers models from the user's own harness.
Automatic selection defaults to Astra 6.3 (`gpt-6.3-astra`) when available.
Explicit CADground model settings take precedence; if the preferred model is
unavailable, Automatic uses an available harness default.

Hosted chat defaults to Sol 6.2 on Free and Astra 6.3 on Pro. Both plans
can select Sol 6.1. Pro can also select Astra 6.2 or Astra 6. The catalog
supplies metadata. The hosting plan determines which models can run.

## Upstream sources

The catalog uses OpenAI Codex data under Apache 2.0.

- [Base entries from 0.153.4](https://github.com/openai/codex/blob/rust-v0.153.4/codex-rs/models-manager/models.json)
- [Sol 6.1 from 0.162.0](https://github.com/openai/codex/blob/rust-v0.162.0/codex-rs/models-manager/models.json)
- [Sol 6.2, Astra 6.2 and Astra 6.3 from 0.177.4](https://github.com/openai/codex/blob/rust-v0.177.4/codex-rs/models-manager/models.json)

The appended entries use `prefer_websockets: false` for HTTP Responses.
Their model IDs, instructions, context limits and reasoning options come
from the corresponding upstream catalogs.

## Verification

Run the following command after installing the locked dependencies.

```sh
node --import tsx scripts/codex-model-metadata-smoke.ts
```

The check starts a local HTTP server and a disposable Codex home. It verifies
that each hosted model reaches the Responses endpoint by its requested ID
without fallback metadata. It uses a dummy key and makes no paid AI calls.

See the [upstream license and notice](../../third-party/openai-codex/).
