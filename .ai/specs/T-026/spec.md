# T-026 · Reviews through OpenRouter when Bedrock refuses the account

AWS has refused every Bedrock call from the project account since 2026-12-19 (Error 002). Without a review the gate can't pass, so the full flow can't be shown. This adds a second way to reach the same two reviewer models. Bedrock stays the default.

## Decisions

- **The reviewer list picks the service.** `openrouter/...` ids go to OpenRouter, all others to Bedrock. There is no automatic failover: where a diff is sent is the operator's choice, and the ledger records the id that was used.
- **Changing the list is a policy change**, so it starts a new revision and earlier passes stop counting.
- **Same rules:** two non-author families, strict parsing, the token reservation and the daily cap all apply unchanged. The same family can't be configured through both services.
- **Data:** diffs leave AWS. Each request pins one host with no fallback, denies data collection and requires zero data retention.
- **Cost:** the host's price is capped at the price in `LIMPID_MODEL_PRICES`, so the ledger can't understate it. OpenRouter's fee for buying credits isn't metered.

Checked on 2026-12-29 against OpenRouter's public model, endpoint and ZDR lists. Nova Pro has one host, Amazon Bedrock, at $0.80 in and $3.20 out per million tokens. Qwen3 Coder has one host, DeepInfra (fp4), at $0.30 and $1.00. The fp4 build may answer differently from the one on Bedrock.

## Acceptance criteria

- AC-260: a request pins the host, requires zero retention, caps the price and turns off prompt compression.
- AC-261: an incomplete, mismatched or unmetered reply is an error, never a pass.
- AC-262: a refusal records only the HTTP status. 401 and 402 cost nothing; other failures are metered at the bound.
- AC-263: only listed ids have a family, and a family can't appear twice.
- AC-264: OpenRouter is used only when a listed reviewer names it and a key is set. A Bedrock failure doesn't trigger it.
- AC-265: two passing families meet the quorum; one failing keeps the gate closed.

## Not verified yet

No live call has been made: it needs a key.
