import { describe, expect, it } from "vitest";
import { modelFamilyOf } from "./registry";

describe("modelFamilyOf", () => {
  it("maps real account Bedrock model and inference-profile IDs to canonical families", () => {
    expect(modelFamilyOf("au.anthropic.claude-sonnet-4-6")).toBe("anthropic");
    expect(modelFamilyOf("global.anthropic.claude-opus-4-8")).toBe("anthropic");
    expect(modelFamilyOf("apac.amazon.nova-pro-v1:0")).toBe("amazon-nova");
    expect(modelFamilyOf("global.amazon.nova-2-lite-v1:0")).toBe("amazon-nova");
    expect(modelFamilyOf("global.openai.gpt-5.5")).toBe("openai");
    expect(modelFamilyOf("global.moonshotai.kimi-k3")).toBe("moonshot");
  });

  it("maps the same model behind all supported cross-region prefixes to one family", () => {
    const prefixes = ["", "us.", "eu.", "apac.", "au.", "jp.", "ca.", "us-gov.", "global."];
    const families = prefixes.map((p) => modelFamilyOf(`${p}anthropic.claude-sonnet-4-6`));
    expect(new Set(families)).toEqual(new Set(["anthropic"]));
  });

  it("supports all declared model families and :version suffixes", () => {
    expect(modelFamilyOf("mistral.mistral-large-2407-v1:0")).toBe("mistral");
    expect(modelFamilyOf("us.deepseek.r1-v1:0")).toBe("deepseek");
    expect(modelFamilyOf("qwen.qwen3-coder-480b-a35b-v1:0")).toBe("qwen");
    expect(modelFamilyOf("moonshot.kimi-k2:0")).toBe("moonshot");
    expect(modelFamilyOf("us.meta.llama3-3-70b-instruct-v1:0")).toBe("meta-llama");
    expect(modelFamilyOf("google.gemma-3-27b-it:0")).toBe("google");
    expect(modelFamilyOf("xai.grok-3:1")).toBe("xai");
  });

  it("handles inputs differing only in case and whitespace consistently (case-insensitive)", () => {
    expect(modelFamilyOf("GLOBAL.ANTHROPIC.CLAUDE-SONNET-4-6")).toBe("anthropic");
    expect(modelFamilyOf("  ApAc.Amazon.Nova-Pro-v1:0  ")).toBe("amazon-nova");
    expect(modelFamilyOf("Global.MoonshotAI.Kimi-K3")).toBe("moonshot");
  });

  it("returns null for unknown providers, non-Nova Amazon models, and malformed IDs", () => {
    expect(modelFamilyOf("")).toBeNull();
    expect(modelFamilyOf("   ")).toBeNull();
    expect(modelFamilyOf("us.")).toBeNull();
    expect(modelFamilyOf("anthropic.")).toBeNull();
    expect(modelFamilyOf("claude-sonnet-4-6")).toBeNull();
    expect(modelFamilyOf("cohere.command-r-plus-v1:0")).toBeNull();
    expect(modelFamilyOf("amazon.titan-text-express-v1")).toBeNull();
    expect(modelFamilyOf("meta.unknown-model-v1:0")).toBeNull();
    expect(modelFamilyOf("unknown.model-v1:0")).toBeNull();
    expect(modelFamilyOf("us.anthropic.claude sonnet")).toBeNull();
  });
});
