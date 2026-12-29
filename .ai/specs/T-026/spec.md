# T-026 · Reviews through OpenRouter when Bedrock refuses the account

AWS has refused every Bedrock call from the project account since 2026-12-19 (Error 002). Without a review the gate can't pass, so the full flow can't be shown. This adds a second way to reach two reviewer models. Bedrock stays the default.

On 2026-12-29 Chintan decided to use **free models only**. The paid routes merged in #48 (Nova Pro and Qwen3 Coder) are replaced by free ones.

## Decisions

- **The reviewer list picks the service.** `openrouter/...` ids go to OpenRouter, all others to Bedrock. There is no automatic failover: where a diff is sent is the operator's choice, and the ledger records the id that was used.
- **Changing the list is a policy change**, so it starts a new revision and earlier passes stop counting.
- **Same rules:** two non-author families, strict parsing, the token reservation and the daily cap all apply unchanged. The same family can't be configured twice.
- **Free only:** every id ends in `:free`, and every request sets its maximum price to zero, whatever `LIMPID_MODEL_PRICES` says.
- **Data:** diffs leave AWS. Each request pins one host with no fallback and denies data collection. A host on OpenRouter's zero-retention list is held to it. Any other host may only be sent public code: if GitHub doesn't say the repository is public, every reviewer records an error and nothing is sent.
- **Room to reason:** both models always reason first, so a call may use 8,000 output tokens and 40 seconds, inside the job's 45. A diff split into several parts may run out of time, which is an error, never a pass.
- **Families:** GLM adds the family `zai`. Intellect 4 was post-trained from a DeepSeek base, so it counts as `deepseek`.

Checked on 2026-12-29 against OpenRouter's public model, endpoint and ZDR lists. GLM 5.3 (free) has one host, Decart (fp4), on the zero-retention list. Intellect 4 (free) has one host, Prime Intellect (mxfp8): the provider table says zero retention, but it isn't on the list a request can be held to. NVIDIA's free models were left out because they may train on prompts, and Google's because prompts are kept for 55 days.

## Acceptance criteria

- AC-260: a request pins the host, requires zero retention where the host offers it, pays nothing and turns off prompt compression.
- AC-261: an incomplete, mismatched or unmetered reply is an error, never a pass.
- AC-262: a refusal records only the HTTP status. 401 and 402 cost nothing; other failures are metered at the bound.
- AC-263: only listed ids have a family, and a family can't appear twice.
- AC-264: OpenRouter is used only when a listed reviewer names it and a key is set. A Bedrock failure doesn't trigger it.
- AC-265: two passing families meet the quorum; one failing keeps the gate closed.
- AC-266: every listed OpenRouter model is free, and no request may cost money.
- AC-267: a host not held to zero retention is sent nothing from a private repository.
- AC-268: the larger output and time limits are bounded and reserved.

## Not verified yet

No live call has been made: it needs a key. Until then the exact names the models answer with, their speed and their verdicts on the demo diffs are unproven.
