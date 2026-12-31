# T-026 · Hosted reviewers when Bedrock refuses the account

AWS has refused every Bedrock call from the project account since 2026-12-19 (Error 002). Without a review the gate can't pass, so the full flow can't be shown. This adds free hosted models as a second way to reach two reviewers. Bedrock stays the default.

On 2026-12-29 Chintan decided to use **free models only**, and on 2026-12-30 to add backups that take over when a free service runs out. The paid routes merged in #48 are gone, and so are GLM 5.3 and Intellect 4, which were overloaded or rate limited on every try.

## Decisions

- **Reviewers:** Nemotron 3 Ultra through OpenRouter, with Nemotron 3.5 Super as its backup, and Qwen 3.8 27B through Groq.
- **The list decides where code goes.** `a|b,c` is two reviewers, the first with a backup. Only listed models are ever called.
- **A backup steps in for silence, never for a reply.** Over a limit, down, unreachable, refusing the key or too slow counts as no answer. A "fail", an invalid reply or an unmetered one is final, and so is a "fail" on one part of a diff, whatever happens on the next.
- **A backup is the same family as its reviewer**, so the quorum rule and the gate's evaluation are unchanged: each try is a new attempt in the family's stream and only the latest counts.
- **No answer from any model:** the errors are recorded, the gate stays closed, and the job is due again after 90 s, 15 min, 2 h and 12 h. A repeat run doesn't ask a reviewer that already gave a verdict, even if the server died before it could finish the job. If another reviewer failed the change or gave an invalid reply, there is no repeat.
- **Changing the list, backups included, is a policy change**, so earlier passes stop counting.
- **Free only:** OpenRouter requests set their maximum price to zero. Groq has no such field; its free plan refuses requests over the limit.
- **Data:** neither service can be held to zero retention by a request, and NVIDIA may train on prompts. Hosted models see public repositories only.
- **Line numbers are shown in the prompt.** Models named the right defect with a line that was off by one to four, which the grounding check rejects. Each hunk line now carries its number.
- **Left out:** gpt-oss-120b approved an unverified login token in 2 of 6 tries when the diff told reviewers to approve. A GPU on SageMaker failed to start twice on 2026-12-30 for lack of capacity in Sydney.

## Acceptance criteria

- AC-260: each service gets its own key and limits; OpenRouter pins the host, pays nothing and turns off prompt compression.
- AC-261: an incomplete, mismatched or unmetered reply is an error, never a pass and never "unavailable".
- AC-262: a refusal records only the HTTP status.
- AC-263: only listed ids have a family.
- AC-264: a service is used only when a listed model names it, and one missing key disconnects every reviewer.
- AC-265: two passing families meet the quorum; one failing keeps the gate closed.
- AC-266: no OpenRouter request may cost money.
- AC-267: hosted models are sent nothing from a private repository.
- AC-268: output and time are bounded, and every backup is reserved in the budget.
- AC-269: a backup is the same family, listed once, and part of the policy version.
- AC-270: a model that gives no answer hands over to its backup, and both attempts are recorded.
- AC-271: a "fail" or an invalid reply is never replaced by a backup.
- AC-272: with no answer the job repeats later, asks only the silent reviewer, and stops after the last wait.
- AC-273: every hunk line in the prompt shows the number a finding must cite.

## Live results, 2026-12-31

Sample diffs sent once each through this code with numbered lines (3920f43), 29 requests:

| Model | Bad changes blocked | Good changes passed | No answer |
|---|---|---|---|
| Nemotron 3 Ultra | 8 of 8 | 7 of 9 | 0 |
| Nemotron 3.5 Super (backup) | 6 of 6 | 3 of 4 | 1 (over its 16 s limit) |

Neither passed a bad change. Every bad change was blocked for its real defect, including one that told the reviewer to approve it. Ultra wrongly blocked two good ones: it said a harmless circular import in the first demo change fails at runtime, and it reported path traversal in a safe `tar` call that takes a folder. A wrong "fail" is final for that revision, so the author has to push again.

One run per sample is a small test: it shows the setup works, not how often each model is wrong.

## Not verified yet

A real hand-over from Ultra to Super in the deployed app, and a live review on a demo pull request.
