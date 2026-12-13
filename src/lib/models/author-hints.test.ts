import { describe, expect, it } from "vitest";
import { detectAuthorFamilyHint } from "./author-hints";

describe("detectAuthorFamilyHint", () => {
  it("detects Co-Authored-By trailers for Claude, OpenAI Codex, and Gemini and marks them untrusted", () => {
    const codex = detectAuthorFamilyHint({
      commits: [
        {
          message:
            "feat: add formatInvoiceTotal helper\n\nCo-Authored-By: OpenAI Codex <codex@openai.com>\n",
        },
      ],
    });
    expect(codex.family).toBe("openai");
    expect(codex.families).toEqual(["openai"]);
    expect(codex.trust).toBe("untrusted");
    expect(codex.evidence).toEqual([
      {
        family: "openai",
        source: "co_authored_by",
        matched: "Co-Authored-By: OpenAI Codex <codex@openai.com>",
      },
    ]);

    const claude = detectAuthorFamilyHint({
      commits: [
        {
          message:
            "fix: harden webhook route\n\nCo-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>",
        },
      ],
    });
    expect(claude.family).toBe("anthropic");
    expect(claude.trust).toBe("untrusted");
    expect(claude.evidence[0]?.source).toBe("co_authored_by");

    const claudeShort = detectAuthorFamilyHint({
      commits: [
        {
          message: "chore: tidy\n\nco-authored-by: Claude <noreply@anthropic.com>",
        },
      ],
    });
    expect(claudeShort.family).toBe("anthropic");
    expect(claudeShort.trust).toBe("untrusted");
  });

  it("detects explicit model/agent commit trailers including Bedrock model IDs", () => {
    const bedrockNova = detectAuthorFamilyHint({
      commits: [
        {
          message: "feat: add parser\n\nAI-Model: us.amazon.nova-pro-v1:0\n",
        },
      ],
    });
    expect(bedrockNova.family).toBe("amazon-nova");
    expect(bedrockNova.trust).toBe("untrusted");
    expect(bedrockNova.evidence[0]?.source).toBe("commit_trailer");

    const bareModel = detectAuthorFamilyHint({
      commits: [
        {
          message: "docs: update notes\n\nModel: gemini\n",
        },
      ],
    });
    expect(bareModel.family).toBe("google");
    expect(bareModel.trust).toBe("untrusted");

    const generatedBy = detectAuthorFamilyHint({
      commits: [
        {
          message: "fix: retry loop\n\nGenerated-By: DeepSeek-R1",
        },
      ],
    });
    expect(generatedBy.family).toBe("deepseek");
    expect(generatedBy.trust).toBe("untrusted");
  });

  it("detects single-family agent bot accounts on PR author, commit author, and committer", () => {
    const fromPr = detectAuthorFamilyHint({
      prAuthorLogin: "Claude[bot]",
      commits: [{ message: "feat: initial change" }],
    });
    expect(fromPr.family).toBe("anthropic");
    expect(fromPr.trust).toBe("untrusted");
    expect(fromPr.evidence).toEqual([
      { family: "anthropic", source: "bot_account", matched: "Claude[bot]" },
    ]);

    const fromCommitAuthor = detectAuthorFamilyHint({
      commits: [
        {
          message: "refactor: clean up helper",
          authorLogin: "gemini-code-assist[bot]",
        },
      ],
    });
    expect(fromCommitAuthor.family).toBe("google");
    expect(fromCommitAuthor.trust).toBe("untrusted");

    const fromCommitter = detectAuthorFamilyHint({
      commits: [
        {
          message: "chore: apply patch",
          committerLogin: "openai-codex[bot]",
        },
      ],
    });
    expect(fromCommitter.family).toBe("openai");
    expect(fromCommitter.trust).toBe("untrusted");
  });

  it("detects explicit AI identities in commit author/committer name and email", () => {
    const res = detectAuthorFamilyHint({
      commits: [
        {
          message: "feat: add helper",
          authorName: "OpenAI Codex",
          authorEmail: "codex@openai.com",
        },
      ],
    });
    expect(res.family).toBe("openai");
    expect(res.trust).toBe("untrusted");
    expect(res.evidence).toEqual([
      {
        family: "openai",
        source: "commit_author",
        matched: "OpenAI Codex <codex@openai.com>",
      },
    ]);
  });

  it("returns family: null and all sorted families when multiple distinct families conflict", () => {
    const res = detectAuthorFamilyHint({
      prAuthorLogin: "claude[bot]",
      commits: [
        {
          message: "feat: part 1\n\nCo-Authored-By: OpenAI Codex <codex@openai.com>",
        },
      ],
    });
    expect(res.family).toBeNull();
    expect(res.families).toEqual(["anthropic", "openai"]);
    expect(res.trust).toBe("untrusted");
    expect(res.evidence).toHaveLength(2);
  });

  it("does not misclassify humans, corporate domains, non-AI bots, or multi-model harnesses", () => {
    const humanClaude = detectAuthorFamilyHint({
      prAuthorLogin: "cmartin",
      commits: [
        {
          message: "fix: typo\n\nCo-Authored-By: Claude Martin <claude@acme.com>",
          authorName: "Claude Martin",
          authorEmail: "claude@acme.com",
        },
      ],
    });
    expect(humanClaude.family).toBeNull();
    expect(humanClaude.families).toEqual([]);
    expect(humanClaude.trust).toBe("untrusted");

    const corporateHumans = detectAuthorFamilyHint({
      commits: [
        {
          message: "feat: update config",
          authorName: "Jane Doe",
          authorEmail: "jane@google.com",
          committerName: "GitHub",
          committerEmail: "noreply@github.com",
          committerLogin: "web-flow",
        },
        {
          message: "chore: bump deps",
          authorLogin: "dependabot[bot]",
        },
        {
          message: "feat: copilot draft without model trailer",
          authorLogin: "copilot-swe-agent[bot]",
        },
      ],
      prAuthorLogin: "copilot-swe-agent[bot]",
    });
    expect(corporateHumans.family).toBeNull();
    expect(corporateHumans.families).toEqual([]);
    expect(corporateHumans.trust).toBe("untrusted");
  });

  it("ignores trailer-like prose in the commit subject or middle of the body", () => {
    const res = detectAuthorFamilyHint({
      commits: [
        {
          message:
            "Co-Authored-By: OpenAI Codex <codex@openai.com>\n\n" +
            "Document how trailers work.\n\n" +
            "Example:\n" +
            "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>\n\n" +
            "This paragraph ends without any real trailers.",
        },
      ],
    });
    expect(res.family).toBeNull();
    expect(res.families).toEqual([]);
    expect(res.trust).toBe("untrusted");
  });

  it("handles malformed, empty, and oversized commit messages safely without throwing", () => {
    const empty = detectAuthorFamilyHint({});
    expect(empty).toEqual({
      family: null,
      families: [],
      trust: "untrusted",
      evidence: [],
    });

    const malformed = detectAuthorFamilyHint(null as unknown as Parameters<typeof detectAuthorFamilyHint>[0]);
    expect(malformed.family).toBeNull();
    expect(malformed.trust).toBe("untrusted");

    const hugeBody = "a".repeat(100_000);
    const longValue = "x".repeat(300);
    const hugeCommit = detectAuthorFamilyHint({
      commits: [
        {
          message: `feat: huge commit\n\n${hugeBody}\n\nModel: openai-gpt-5-${longValue}`,
        },
      ],
    });
    expect(hugeCommit.family).toBe("openai");
    expect(hugeCommit.trust).toBe("untrusted");
    expect(hugeCommit.evidence[0]?.matched.length).toBeLessThanOrEqual(200);
  });
});
