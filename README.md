# customer-finder

AI-assisted, local-first prospecting for small businesses. Describe what you sell and where, and
customer-finder searches the web with **your own** search API key, uses **your own** AI provider to pick out
likely buyers, finds decision-maker contacts on their websites, and drafts outreach emails. Everything is
stored in a SQLite file on your machine.

> **Status: pre-implementation.** This repository currently holds the build spec and verified seed
> artifacts. Code starts at milestone MS0 in [`docs/spec/reimplementation-spec.md`](docs/spec/reimplementation-spec.md).

## Origin

A standalone port of the "Customer Finder" feature from Aimbroidery
(`TheAmericanMaker/Aimbroidery` @ `afa2416`). The feature was mapped with a CodeCartographer
`full-with-deep-audit` run (7/7 phases). The analysis workspace, with all findings, probes and evidence, lives at
`<analysis workspace>/.codecarto/`.

No Aimbroidery code is copied. The v1 prompt text appears only as test fixtures (`test/fixtures/prompts/`)
that prove the new template engine reproduces it.

## Decided shape (see `docs/decisions/DECISIONS.md`, D024–D029)

| | |
|---|---|
| Form | Local web app: TypeScript on Node ≥ 22.19, server on `127.0.0.1` only, browser UI; CLI first as the test shell |
| Audience | Any small business (prompts driven by your business profile; no built-in vertical preset) |
| Location | Free text, plus an explicit "Resolve location" button using OpenStreetMap Nominatim (no type-ahead) |
| Scope v1 | Search → prospects → contacts → outreach drafts (copy / `mailto:` / mark sent), pipeline, trash, CSV/JSON export. No email sending, no chat assistant, single user |
| AI | Bring your own provider via `@earendil-works/pi-ai@1.0.4` (exact pin) behind an internal `LlmClient` |
| Search | Bring your own key: Serper, SerpAPI or Google Custom Search |

## Repository contents today

| Path | What |
|---|---|
| `docs/spec/reimplementation-spec.md` | Opinionated build spec: 36 modules, 141 rules, 17 milestones, 237 named acceptance tests |
| `docs/spec/reverse-engineering-bundle.md` | Porting bundle: behaviour, protocols, 63-defect disposition table |
| `docs/decisions/DECISIONS.md` | Decision log including the product rulings |
| `src/adapters/sqlite/migrations/0001_init.sql` | Final schema, verified by a 48-case probe (`test/fixtures/probes/`) |
| `test/fixtures/prompts/` | v1 prompt templates, v2 templates, golden renders and v1→v2 diffs |

## License

Apache-2.0.
