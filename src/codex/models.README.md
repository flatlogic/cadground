# Codex model catalog

CADground pins Codex CLI 0.153.4 in package.json. Its bundled catalog
predates `gpt-6.1-sol`, so a valid upstream inference request otherwise uses
fallback instructions and limits. `modelCatalog.ts` passes the absolute catalog
path to chat, reconstruction/resume and image-edit processes. Missing or invalid
catalog errors remain visible. No warning filter or model-name alias is used.

Sources (OpenAI Codex, Apache-2.0), retrieved 2026-10-15:

- Base entries: https://github.com/openai/codex/blob/rust-v0.153.4/codex-rs/models-manager/models.json
- `gpt-6.1-sol`: https://github.com/openai/codex/blob/rust-v0.162.0/codex-rs/models-manager/models.json
- Configuration: https://learn.chatgpt.com/docs/enterprise/roll-out-a-gateway#use-a-model-catalog-for-custom-names

The new entry retains its official instructions, reasoning options and model
capabilities. For HTTP Responses connections the Sol entry uses
`prefer_websockets: false`; all existing 0.153.4 entries remain unchanged.
Sol uses the official 272,000-token default context and 872,000 maximum; no
account-specific context override is copied. Use the package-local Codex binary
from the service PATH; a system-global older CLI is not the supported runtime.

Local verification (dummy key, loopback only, no paid AI call):

```sh
node --import tsx scripts/codex-model-metadata-smoke.ts
# To verify the same pinned CLI with a local binary:
CADGROUND_METADATA_CODEX_COMMAND=/absolute/path/to/codex-0.153.4 node --import tsx scripts/codex-model-metadata-smoke.ts
```

See the [upstream license and notice](../../third-party/openai-codex/).
