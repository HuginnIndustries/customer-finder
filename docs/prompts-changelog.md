# Prompt changelog

Prompt ids are `<name>@<n>`. `@1` texts of the v1 prompts exist only as test fixtures (`test/fixtures/prompts/`,
D025); every text change bumps `n` and adds an entry here naming its delta ids (spec §Prompt templates, prompt
changelog rule; T-PRM-12). Runs and drafts store the `prompt_version` they used.

## discovery@2

First shipped version (replaces the v1 embroidery text, kept only as a fixture). Deltas:
D-P1.1 (business-profile slots), D-P1.2 (untrusted-data paragraph), D-P1.3 (website must appear in the results),
D-P1.4 (object root `{"prospects": [...]}`), D-P1.5 (ISO `event_date` + `event_date_text`), D-P1.6 (`source_ids`),
D-P1.7 (user message as `<search_result>` blocks; radius clause dropped), D-P1.9 (third-party examples slot),
D-P1.10 (organisation types from the catalogue).

## discovery_ai_knowledge@2

AI-knowledge user message. Deltas: D-P1.8 (customer noun and focus list from the profile / catalogue; no-invention
sentence).

## contact@2

Deltas: D-P2.1 (business-profile slots), D-P2.2 (untrusted-data paragraph), D-P2.3 (feed line removed),
D-P2.4 (object root with `contacts` + `general`, name rule, `source_url`), D-P2.5 (no-guessing line, object-root
empty result), D-P2.6 (`<page>` / `<search_result>` user-message blocks), D-P2.7 (no LLM call without data; role
guesses deferred to `contact_roles@1`, tier v2), D-P2.8 (escaped header values).

## outreach@2

Deltas: D-P3.1 (business-profile slots), D-P3.2 (signature block only from present values), D-P3.3 (untrusted
`<prospect>` block), D-P3.4 (JSON object wording, non-empty body), D-P3.5 (no silent fallback draft), D-P3.6 (tone
slot).

## suggest_types@1

New prompt (A01, D038): suggest organisation types from the business profile; profile values only inside the escaped
`<business_profile>` block; at most 8 suggestions; OSM tags from an allow-list; never dataset codes.
