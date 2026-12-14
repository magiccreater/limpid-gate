import { describe, expect, it } from "vitest";
import { detectAuthorFamilyHint } from "./author-hints";

describe("detectAuthorFamilyHint", () => {
  it("detects Co-Authored-By trailers for Claude and OpenAI Codex and stores only the matched AI token", () => {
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
        matched: "codex@openai.com",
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
    expect(claude.evidence).toEqual([
      {
        family: "anthropic",
        source: "co_authored_by",
        matched: "noreply@anthropic.com",
      },
    ]);

    const claudeShort = detectAuthorFamilyHint({
      commits: [
        {
          message: "chore: tidy\n\nco-authored-by: Claude <noreply@anthropic.com>",
        },
      ],
    });
    expect(claudeShort.family).toBe("anthropic");
    expect(claudeShort.trust).toBe("untrusted");

    // Folded/indented continuation lines in a git trailer block (matching git interpret-trailers)
    const folded = detectAuthorFamilyHint({
      commits: [
        {
          message: "feat: folded trailer\n\nCo-Authored-By: OpenAI Codex\n  <codex@openai.com>\n",
        },
      ],
    });
    expect(folded.family).toBe("openai");
    expect(folded.trust).toBe("untrusted");
    expect(folded.evidence).toEqual([
      {
        family: "openai",
        source: "co_authored_by",
        matched: "codex@openai.com",
      },
    ]);
  });

  it("detects explicit model/agent commit trailers including Bedrock model IDs and standalone o3", () => {
    const bedrockNova = detectAuthorFamilyHint({
      commits: [
        {
          message: "feat: add parser\n\nAI-Model: us.amazon.nova-pro-v1:0\n",
        },
      ],
    });
    expect(bedrockNova.family).toBe("amazon-nova");
    expect(bedrockNova.trust).toBe("untrusted");
    expect(bedrockNova.evidence).toEqual([
      {
        family: "amazon-nova",
        source: "commit_trailer",
        matched: "us.amazon.nova-pro-v1:0",
      },
    ]);

    const bareModel = detectAuthorFamilyHint({
      commits: [
        {
          message: "docs: update notes\n\nModel: gemini\n",
        },
      ],
    });
    expect(bareModel.family).toBe("google");
    expect(bareModel.trust).toBe("untrusted");

    const standaloneO3 = detectAuthorFamilyHint({
      commits: [
        {
          message: "fix: edge case\n\nModel: o3\n",
        },
      ],
    });
    expect(standaloneO3.family).toBe("openai");
    expect(standaloneO3.trust).toBe("untrusted");

    const gpt6 = detectAuthorFamilyHint({
      commits: [
        {
          message: "feat: demo commit\n\nModel: openai.gpt-6.2-sol\n",
        },
      ],
    });
    expect(gpt6.family).toBe("openai");
    expect(gpt6.trust).toBe("untrusted");
    expect(gpt6.evidence).toEqual([
      {
        family: "openai",
        source: "commit_trailer",
        matched: "openai.gpt-6.2-sol",
      },
    ]);

    const gpt6Identity = detectAuthorFamilyHint({
      commits: [
        {
          message: "feat: demo commit\n\nCo-Authored-By: GPT-6.2 <bot@example.com>\n",
        },
      ],
    });
    expect(gpt6Identity.family).toBe("openai");
    expect(gpt6Identity.trust).toBe("untrusted");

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

  it("detects explicit AI identities in commit author/committer email without storing human names", () => {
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
        matched: "codex@openai.com",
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

  it("does not misclassify human names, corporate domains, non-AI bots, multi-model harnesses, or prose trailers", () => {
    // Regression tests from Claude's review of #16
    const negativeCases = [
      {
        commits: [{ message: "fix: typo\n\nCo-Authored-By: Jane Doe <jane@anthropic.com>" }],
      },
      {
        commits: [
          {
            message: "feat: add endpoint",
            authorName: "Jane Doe",
            authorEmail: "jane@openai.com",
          },
        ],
      },
      {
        commits: [
          {
            message: "feat: update parser",
            authorName: "Jean",
            authorEmail: "jean@mistral.ai",
          },
        ],
      },
      {
        commits: [
          {
            message: "docs: org note\n\nCo-Authored-By: Jean (mistral.ai) <jean@example.com>",
            authorName: "mistral.ai",
            authorEmail: "team@example.com",
          },
        ],
      },
      // Regression tests from Codex's review of #16 (Object.prototype property names)
      {
        prAuthorLogin: "constructor",
        commits: [
          {
            message: "fix: constructor initialization",
            authorName: "Constructor",
            authorEmail: "toString",
            committerLogin: "__proto__",
            committerName: "valueOf",
            committerEmail: "hasOwnProperty",
          },
        ],
      },
      {
        commits: [
          {
            message: "fix: prototype guard\n\nCo-Authored-By: Constructor <toString>\nModel: __proto__",
          },
        ],
      },
      // Prose directly followed by a Model: line without a blank line is NOT a git trailer block
      {
        commits: [
          {
            message: "feat: explain config\n\nThis paragraph describes the setting:\nModel: openai.gpt-6.2-sol",
          },
        ],
      },
      {
        commits: [{ message: "fix: config\n\nCo-Authored-By: Bob <bob@o3.io>" }],
      },
      {
        commits: [{ message: "docs: readme\n\nCo-Authored-By: Grok Smith <grok@example.com>" }],
      },
      {
        commits: [{ message: "chore: admin\n\nAgent: o3 visa paperwork" }],
      },
      {
        prAuthorLogin: "cmartin",
        commits: [
          {
            message: "fix: typo\n\nCo-Authored-By: Claude Martin <claude@acme.com>",
            authorName: "Claude Martin",
            authorEmail: "claude@acme.com",
          },
        ],
      },
      {
        prAuthorLogin: "copilot-swe-agent[bot]",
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
      },
    ];

    for (const input of negativeCases) {
      const res = detectAuthorFamilyHint(input);
      expect(res.family).toBeNull();
      expect(res.families).toEqual([]);
      expect(res.evidence).toEqual([]);
      expect(res.trust).toBe("untrusted");
    }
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

  it("handles malformed, empty, oversized messages, and 300 commits with 60 KB trailer values safely and fast", () => {
    const empty = detectAuthorFamilyHint({});
    expect(empty).toEqual({
      family: null,
      families: [],
      trust: "untrusted",
      evidence: [],
    });

    const malformed = detectAuthorFamilyHint(
      null as unknown as Parameters<typeof detectAuthorFamilyHint>[0],
    );
    expect(malformed.family).toBeNull();
    expect(malformed.trust).toBe("untrusted");

    const hugeBody = "a".repeat(100_000);
    const hugeCommit = detectAuthorFamilyHint({
      commits: [
        {
          message: `feat: huge commit\n\n${hugeBody}\n\nModel: gpt-5.5`,
        },
      ],
    });
    expect(hugeCommit.family).toBe("openai");
    expect(hugeCommit.trust).toBe("untrusted");
    expect(hugeCommit.evidence[0]?.matched).toBe("gpt-5.5");

    // 300 commits each with a 60 KB trailer value must skip cleanly and finish fast.
    const hugeTrailerValue = "x ".repeat(30_000);
    const manyCommits = Array.from({ length: 300 }, () => ({
      message: `feat: bulk\n\nModel: ${hugeTrailerValue}`,
    }));
    const start = Date.now();
    const bulkRes = detectAuthorFamilyHint({ commits: manyCommits });
    const elapsedMs = Date.now() - start;
    expect(bulkRes.family).toBeNull();
    expect(bulkRes.trust).toBe("untrusted");
    expect(elapsedMs).toBeLessThan(500);
  });
});
