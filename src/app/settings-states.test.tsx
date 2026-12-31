import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { KeysView } from "../lib/dashboard/keys-client";
import InstallPage from "./install/page";
import { changeNote, SettingsBody, type ScreenState, type SettingsBodyProps } from "./settings/[owner]/[repo]/settings-view";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn(), replace: vi.fn() }) }));

const nothing = () => {};
const render = (screen: ScreenState, more: Partial<SettingsBodyProps> = {}) =>
  renderToStaticMarkup(
    <SettingsBody owner="acme" repo="demo" screen={screen} onSignIn={nothing} onRetry={nothing} onSave={nothing} onAskDelete={nothing} onDelete={nothing} {...more} />,
  );
type Entry = KeysView["services"][number];
const entry = (service: Entry["service"], savedAt: string | null, over: Partial<Entry> = {}): Entry => ({ service, savedAt, needed: true, usable: savedAt !== null, ...over });
const own = (openRouter: string | null, groq: string | null, canSave = true): ScreenState => ({
  kind: "ok",
  view: { mode: "own", canSave, blocked: null, services: [entry("OpenRouter", openRouter), entry("Groq", groq)] },
});
const SAVED = "2026-12-31T01:02:03Z";
const inputs = (html: string) => html.match(/<input[^>]*>/g) ?? [];

describe("AI key settings states (T-029)", () => {
  it("shows no key field until the server says this person may save", () => {
    const text: [ScreenState, string][] = [
      [{ kind: "loading" }, "Checking your access"],
      [{ kind: "signed_out" }, "Sign in with GitHub"],
      [{ kind: "no_github_account" }, "GitHub account required"],
      [{ kind: "not_found" }, "No such repository, Limpid Gate isn&#x27;t installed there, or your GitHub account isn&#x27;t an admin of it."],
      [{ kind: "not_configured" }, "can&#x27;t store keys yet"],
      [{ kind: "unavailable" }, "Try again"],
      [{ kind: "ok", view: { mode: "operator", canSave: false, blocked: null, services: [entry("Groq", null)] } }, "No keys needed"],
      [{ kind: "ok", view: { mode: "own", canSave: true, blocked: null, services: [] } }, "No keys to add"],
    ];
    for (const [screen, expected] of text) {
      const html = render(screen);
      expect(html).toContain(expected);
      expect(inputs(html)).toEqual([]);
    }
  });

  it("AC-298: key fields are labelled password fields that are never prefilled and have no name", () => {
    for (const screen of [own(null, null), own(SAVED, SAVED)]) {
      const fields = inputs(render(screen));
      expect(fields).toHaveLength(2);
      for (const field of fields) {
        expect(field).toContain('type="password"');
        expect(field).toMatch(/autocomplete="off"/i);
        expect(field).not.toMatch(/ (value|name|placeholder)=/);
      }
    }
    expect(render(own(null, null))).toContain('<label for="key-openrouter">OpenRouter key</label>');
  });

  it("AC-298: a saved key shows only its date, with replace and delete", () => {
    const html = render(own(SAVED, null));
    expect(html).toContain("A key was saved on 31 December 2026 (UTC). It can&#x27;t be shown again.");
    expect(html).toContain("Replace key");
    expect(html).toContain("Delete OpenRouter key");
    expect(html).not.toContain("Delete Groq key");
    expect(html).toContain("until you add your Groq key.");
    expect(render(own(SAVED, SAVED))).not.toContain("until you add your");
    expect(render(own("not a date", SAVED))).toContain("A key was saved. ");
  });

  it("without a master key nothing can be saved, but a saved key can still be deleted", () => {
    const html = render(own(SAVED, null, false));
    expect(inputs(html)).toEqual([]);
    expect(html).toContain("This server can&#x27;t store keys yet.");
    expect(html).toContain("Delete OpenRouter key");
  });

  it("on the operator's repositories, keys stored earlier can only be deleted", () => {
    const operator = (savedAt: string | null): ScreenState => ({ kind: "ok", view: { mode: "operator", canSave: false, blocked: null, services: [entry("Groq", savedAt)] } });
    const html = render(operator(SAVED));
    expect(inputs(html)).toEqual([]);
    expect(html).toContain("still stored, but not used");
    expect(html).toContain("Delete Groq key");
    expect(render(operator(SAVED), { confirming: "Groq" })).not.toContain("stay blocked");
    expect(render(operator(null))).not.toContain("Groq");
    expect(render(operator(null), { note: changeNote("Groq", "delete", true, "ok") })).toContain("Groq key deleted.");
  });

  it("never asks for a key that couldn't help, when a reviewer runs on Bedrock", () => {
    const html = render({ kind: "ok", view: { mode: "own", canSave: true, blocked: "bedrock", services: [entry("Groq", null)] } });
    expect(html).toContain("can&#x27;t be reviewed here");
    expect(html).toContain("the gate stays closed");
    expect(inputs(html)).toEqual([]);
  });

  const view = (services: Entry[], over: Partial<KeysView> = {}): ScreenState => ({ kind: "ok", view: { mode: "own", canSave: true, blocked: null, services, ...over } });

  it("AC-303: a stored key that can't be opened must be saved again, can be deleted, and still counts as missing", () => {
    const html = render(view([entry("OpenRouter", SAVED), entry("Groq", SAVED, { usable: false })]));
    expect(html).toContain("The key saved on 31 December 2026 (UTC) can&#x27;t be opened any more, so it isn&#x27;t used. Save it again, or delete it.");
    expect(html).toContain("Save again");
    expect(inputs(html)).toHaveLength(2);
    expect(html).toContain("Delete Groq key");
    expect(html).toContain("until you add your Groq key.");
  });

  it("AC-303: without a master key a stored key isn't called broken", () => {
    const html = render(view([entry("OpenRouter", null), entry("Groq", SAVED, { usable: false })], { canSave: false }));
    expect(html).not.toMatch(/Save it again|can&#x27;t be opened/);
    expect(html).toContain("Delete Groq key");
    expect(inputs(html)).toEqual([]);
  });

  it("AC-303: a stored key the reviewers don't need can only be deleted, and never keeps the gate closed", () => {
    for (const usable of [true, false]) {
      const html = render(view([entry("OpenRouter", SAVED), entry("Groq", SAVED, { needed: false, usable })]));
      expect(html).toContain("The AI reviewers on this server don&#x27;t use this key.");
      expect(html).toContain("Delete Groq key");
      expect(inputs(html)).toHaveLength(1); // OpenRouter's
      expect(html).not.toContain("until you add your");
      expect(html).not.toContain("Save it again");
    }
    expect(render(view([entry("OpenRouter", SAVED), entry("Groq", SAVED, { needed: false })]), { confirming: "Groq" })).not.toContain("stay blocked");
    const only = render(view([entry("Groq", SAVED, { needed: false })]));
    expect(only).toContain("No keys to add");
    expect(only).toContain("Delete Groq key");
    // Once deleted it is no longer listed, but the result is still announced.
    for (const over of [{}, { mode: "operator", canSave: false }, { blocked: "bedrock" }] as Partial<KeysView>[]) {
      const after = render(view([], over), { note: changeNote("Groq", "delete", true, "ok") });
      expect(after).toContain("Groq key deleted.");
      expect(inputs(after)).toEqual([]);
    }
  });

  it("asks before deleting", () => {
    const html = render(own(SAVED, SAVED), { confirming: "Groq" });
    expect(html).toContain("Delete the saved Groq key?");
    expect(html).toContain("Keep the key");
    expect(html).not.toContain("Delete the saved OpenRouter key?");
  });

  it("announces work and its result beside the right service, and offers a check after a lost reply", () => {
    expect(render(own(null, null), { busy: { service: "Groq", action: "save" } })).toMatch(/id="key-groq-status" role="status"><p[^>]*>Saving the Groq key/);
    const lost = render(own(null, null), { note: changeNote("Groq", "save", false, "unavailable") });
    expect(lost).toMatch(/id="key-groq-status" role="status"><p[^>]*>No answer, so the key may or may not be saved/);
    expect(lost.match(/Check what is saved<\/button>/g)).toHaveLength(1);
    expect(changeNote("Groq", "save", false, "ok").text).toBe("Groq key saved.");
    expect(changeNote("Groq", "save", true, "ok").text).toBe("Groq key replaced.");
    expect(changeNote("Groq", "delete", true, "ok").text).toBe("Groq key deleted.");
    expect(changeNote("Groq", "save", false, "invalid_key")).toMatchObject({ tone: "error", retry: false });
  });

  it("says where code goes, who pays, and links to where keys are made", () => {
    const html = render(own(null, null));
    for (const fact of ["on your own accounts", "only", "free models", "may keep what they are sent", "may train on it", "only public repositories are reviewed", "stored encrypted", "never shown again", "the gate stays closed"]) {
      expect(html.replace(/\s+/g, " ")).toContain(fact);
    }
    expect(html).toContain('href="https://openrouter.ai/settings/keys"');
    expect(html).toContain('href="https://console.groq.com/keys"');
  });

  it("the install page has the step and keeps the private-app notice", () => {
    const html = renderToStaticMarkup(<InstallPage />);
    expect(html).toContain("Add your own AI keys");
    expect(html).toContain("/settings/{owner}/{repo}");
    expect(html).toContain("Private app for now");
  });
});
