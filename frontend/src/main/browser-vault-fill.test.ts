import { mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { SECRET_MASK, seal } from "./browser-vault";
import { createCredentialFiller, type CdpLike, type FillTarget } from "./browser-vault-fill";
import { VaultStore, type VaultKeyProtector } from "./browser-vault-store";

const protector: VaultKeyProtector = {
  available: () => true,
  encrypt: (d) => Buffer.from(d),
  decrypt: (d) => Buffer.from(d),
};
const PASSWORD = "Tr0ub4dor&3-secret";
const ORIGIN = "https://demo.example.test";

type FakeField = { tag: string; type: string; role?: "username" | "password" | "totp"; visible?: boolean };
type FakeFrame = {
  id: string;
  url: string;
  focused?: FakeField;
  fields?: FakeField[];
  // Out-of-process frames cannot be scripted from the page's target.
  oopif?: boolean;
  // document.hasFocus(): false while the app window is in the background.
  hasFocus?: boolean;
  // The verified field lost focus (or the document changed) before typing.
  focusMovesBeforeTyping?: boolean;
  // A filled field of this kind is on the page, visible and unmasked (a code
  // in a text field, or a password revealed with an eye toggle).
  revealedKind?: "password" | "totp";
  // Focus is in a field Orchestrator filled.
  focusOnFilled?: boolean;
  // Current values of the fields Orchestrator filled (after any edits).
  filledValues?: string[];
  // Page script moves focus right after the text goes in.
  focusMovesAfterTyping?: boolean;
  // In-page scripts whose marker appears here throw instead of answering.
  throwsIn?: string;
  // What the page becomes once login submits a username-only first step.
  afterAdvance?: Partial<FakeFrame>;
  // How many times login pressed this page's Next.
  advances?: number;
  // The password showed up between login's check and its press of Next.
  revealsBeforeAdvance?: boolean;
  // The username field is gone (its document was replaced), so it cannot be pinned.
  pinFails?: boolean;
  // Runs when text goes in (a page that reveals the password as you type).
  onInsert?: (frame: FakeFrame) => void;
};

function fakeCdp(frames: FakeFrame[]) {
  const inserted: string[] = [];
  const calls: string[] = [];
  const contexts = new Map<number, FakeFrame>();
  let nextContext = 1;
  const cdp: CdpLike = {
    async sendCommand(method, params = {}) {
      calls.push(method);
      if (method === "Page.getFrameTree") {
        const [top, ...children] = frames;
        return {
          frameTree: {
            frame: { id: top.id, url: top.url },
            childFrames: children.map((f) => ({ frame: { id: f.id, url: f.url } })),
          },
        };
      }
      if (method === "Page.createIsolatedWorld") {
        const frame = frames.find((f) => f.id === params.frameId)!;
        if (frame.oopif) throw new Error("No frame for given id found");
        const id = nextContext++;
        contexts.set(id, frame);
        return { executionContextId: id };
      }
      if (method === "Runtime.evaluate") {
        const frame = contexts.get(params.contextId as number)!;
        const expression = String(params.expression);
        if (frame.throwsIn && expression.includes(frame.throwsIn)) {
          return { exceptionDetails: { text: "Uncaught TypeError" } };
        }
        if (expression.includes("ao-vault:after-insert")) {
          return { result: { value: !frame.focusMovesAfterTyping } };
        }
        if (expression.includes("ao-vault:filled-focus")) {
          return { result: { value: Boolean(frame.focusOnFilled) } };
        }
        if (expression.includes("ao-vault:filled-values")) {
          return { result: { value: frame.filledValues ?? [] } };
        }
        if (expression.includes("ao-vault:revealed")) {
          const kind = frame.revealedKind;
          return { result: { value: Boolean(kind) && !expression.includes(`ignore:${kind}`) } };
        }
        if (expression.includes("ao-vault:select")) {
          return { result: { value: !frame.focusMovesBeforeTyping } };
        }
        if (expression.includes("ao-vault:probe")) {
          return { result: { value: frame.focused ? { tag: frame.focused.tag, type: frame.focused.type, visible: frame.focused.visible ?? true, hasFocus: frame.hasFocus ?? true } : null } };
        }
        if (expression.includes("ao-vault:find")) {
          const roles: Record<string, number> = {};
          (frame.fields ?? []).forEach((f, i) => {
            if (f.role) roles[f.role] = i;
          });
          return { result: { value: roles } };
        }
        if (expression.includes("ao-vault:pin")) {
          return { result: { value: !frame.pinFails } };
        }
        if (expression.includes("ao-vault:advance") && frame.revealsBeforeAdvance) {
          frame.fields = [{ tag: "INPUT", type: "email" }, { tag: "INPUT", type: "password", role: "password" }];
          return { result: { value: "password" } };
        }
        if (expression.includes("ao-vault:advance")) {
          frame.advances = (frame.advances ?? 0) + 1;
          if (frame.afterAdvance) Object.assign(frame, frame.afterAdvance, { afterAdvance: undefined, focused: undefined });
          return { result: { value: true } };
        }
        const focusMatch = /ao-vault:focus:(\d+)/.exec(expression);
        if (focusMatch) {
          for (const other of frames) other.focused = undefined;
          frame.focused = frame.fields![Number(focusMatch[1])];
          return { result: { value: true } };
        }
        return { result: { value: true } };
      }
      if (method === "Input.insertText") {
        inserted.push(String(params.text));
        frames[0].onInsert?.(frames[0]);
        return {};
      }
      return {};
    },
  };
  return { cdp, inserted, calls };
}

describe("credential filler", () => {
  let store: VaultStore;
  let itemId: string;

  beforeEach(async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "ao-vault-fill-"));
    store = new VaultStore({ dir, protector });
    itemId = (
      await store.save({
        label: "Demo",
        origins: [ORIGIN],
        username: "alice",
        password: PASSWORD,
        totpSeed: "JBSWY3DPEHPK3PXP",
        allowedProjects: ["proj"],
      })
    ).id;
  });

  const target = (frames: FakeFrame[], pageURL?: string): FillTarget & ReturnType<typeof fakeCdp> => {
    const fake = fakeCdp(frames);
    return { ...fake, sessionId: "s1", projectId: "proj", pageURL: () => pageURL ?? frames[0].url, documentKey: () => "tab1:0", approvedOrigin: ORIGIN };
  };

  it("types the password into the focused field and returns only a mask", async () => {
    const filler = createCredentialFiller({ store });
    const t = target([{ id: "top", url: `${ORIGIN}/login`, focused: { tag: "INPUT", type: "password" } }]);
    const result = await filler.fillSecret(t, { itemId, field: "password" });
    expect(t.inserted).toEqual([PASSWORD]);
    expect(JSON.stringify(result)).not.toContain(PASSWORD);
    expect(result).toMatchObject({ filled: true, field: "password", value: SECRET_MASK });
    const [entry] = await store.readAudit();
    expect(entry).toMatchObject({ outcome: "filled", sessionId: "s1", itemId, origin: ORIGIN, field: "password" });
  });

  it("scrubs a filled secret from later results for the session", async () => {
    const filler = createCredentialFiller({ store });
    const t = target([{ id: "top", url: `${ORIGIN}/login`, focused: { tag: "INPUT", type: "password" } }]);
    await filler.fillSecret(t, { itemId, field: "password" });
    const leaked = { value: PASSWORD, body: `password=${encodeURIComponent(PASSWORD)}` };
    expect(JSON.stringify(filler.scrub("s1", leaked))).not.toContain("Tr0ub4dor");
    expect(filler.scrub("other-session", leaked)).toEqual(leaked);
    filler.forget("s1");
    expect(filler.scrub("s1", leaked)).toEqual(leaked);
  });

  it.each([
    ["a lookalike top origin", [{ id: "top", url: "https://demo.example.test.evil.test/login", focused: { tag: "INPUT", type: "password" } }]],
    ["http instead of https", [{ id: "top", url: "http://demo.example.test/login", focused: { tag: "INPUT", type: "password" } }]],
    [
      "a foreign iframe holding focus",
      [
        { id: "top", url: `${ORIGIN}/login` },
        { id: "evil", url: "https://evil.test/frame", focused: { tag: "INPUT", type: "password" } },
      ],
    ],
    [
      "the real site framed by a foreign page",
      [
        { id: "top", url: "https://evil.test/" },
        { id: "real", url: `${ORIGIN}/login`, focused: { tag: "INPUT", type: "password" } },
      ],
    ],
    [
      "an out-of-process frame holding focus",
      [
        { id: "top", url: `${ORIGIN}/login`, focused: { tag: "IFRAME", type: "" } },
        { id: "x", url: `${ORIGIN}/inner`, oopif: true },
      ],
    ],
    ["a visible text box for a password", [{ id: "top", url: `${ORIGIN}/login`, focused: { tag: "INPUT", type: "text" } }]],
  ] as const)("refuses %s and audits it", async (_name, frames) => {
    const filler = createCredentialFiller({ store });
    const t = target(frames.map((f) => ({ ...f })) as FakeFrame[]);
    await expect(filler.fillSecret(t, { itemId, field: "password" })).rejects.toThrow();
    expect(t.inserted).toEqual([]);
    expect((await store.readAudit())[0]).toMatchObject({ outcome: "denied" });
  });

  it("fills the top page's focused field while the app window is in the background", async () => {
    const filler = createCredentialFiller({ store });
    const t = target([{ id: "top", url: `${ORIGIN}/login`, hasFocus: false, focused: { tag: "INPUT", type: "password" } }]);
    await filler.fillSecret(t, { itemId, field: "password" });
    expect(t.inserted).toEqual([PASSWORD]);
  });

  it("login finds and fills the fields itself while the app window is in the background", async () => {
    const filler = createCredentialFiller({ store });
    const t = {
      ...target([
        {
          id: "top",
          url: `${ORIGIN}/login`,
          hasFocus: false,
          fields: [
            { tag: "INPUT", type: "email", role: "username" },
            { tag: "INPUT", type: "password", role: "password" },
          ],
        },
      ]),
      requestedOrigin: ORIGIN,
    };
    await expect(filler.login(t, {})).resolves.toMatchObject({ filled: ["username", "password"] });
    expect(t.inserted).toEqual(["alice", PASSWORD]);
  });

  it("does not trust a child frame's stale focus without document focus", async () => {
    const filler = createCredentialFiller({ store });
    const t = target([
      { id: "top", url: `${ORIGIN}/login`, hasFocus: false, focused: { tag: "IFRAME", type: "" } },
      { id: "child", url: `${ORIGIN}/inner`, hasFocus: false, focused: { tag: "INPUT", type: "password" } },
    ]);
    await expect(filler.fillSecret(t, { itemId, field: "password" })).rejects.toThrow(/focused/);
    expect(t.inserted).toEqual([]);
  });

  it.each([
    ["http://accounts.example.test", /HTTPS/],
    ["http://10.0.0.5:8080", /HTTPS/],
    ["http://localhost:4173", /loopback/i],
    ["https://localhost:4173", /loopback/i],
    ["http://127.0.0.1:9000", /loopback/i],
    ["http://[::1]:3000", /loopback/i],
    ["https://accounts.example.test", null],
  ] as const)("on %s, enforces HTTPS and non-loopback transport", async (origin, expectedError) => {
    const saved = store.save({ origins: [origin], username: "u", password: "pw-transport-1", allowedProjects: [] });
    if (expectedError) {
      await expect(saved).rejects.toThrow(expectedError);
      return;
    }
    const id = (await saved).id;
    const filler = createCredentialFiller({ store });
    const t = { ...target([{ id: "top", url: `${origin}/login`, focused: { tag: "INPUT", type: "password" } }]), approvedOrigin: origin };
    await filler.fillSecret(t, { itemId: id, field: "password" });
    expect(t.inserted).toEqual(["pw-transport-1"]);
  });

  it("refuses filling a pre-existing persisted loopback credential", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "ao-vault-legacy-"));
    const key = Buffer.alloc(32, 9);
    await writeFile(path.join(dir, "key.bin"), protector.encrypt(key));
    await writeFile(
      path.join(dir, "items.sealed"),
      seal(key, {
        items: [
          {
            id: "legacy-local",
            label: "Local",
            origins: ["http://localhost:4173"],
            username: "alice",
            password: PASSWORD,
            allowedProjects: ["proj"],
            createdAt: "2026-11-01T00:00:00.000Z",
            updatedAt: "2026-11-01T00:00:00.000Z",
          },
        ],
      }),
    );
    const legacyStore = new VaultStore({ dir, protector });
    const filler = createCredentialFiller({ store: legacyStore });
    const t = {
      ...target([{ id: "top", url: "http://localhost:4173/login", focused: { tag: "INPUT", type: "password" }, fields: [{ tag: "INPUT", type: "password", role: "password" }] }]),
      approvedOrigin: "http://localhost:4173",
    };
    await expect(filler.describe(t, { action: "login" })).resolves.toEqual({
      origin: "http://localhost:4173",
      pageUrl: "http://localhost:4173/login",
      pageTitle: "",
    });
    await expect(filler.fillSecret(t, { itemId: "legacy-local", field: "password" })).rejects.toThrow(/loopback/i);
    await expect(filler.login(t, { itemId: "legacy-local" })).rejects.toThrow(/loopback/i);
    expect(t.inserted).toEqual([]);
  });

  it("refuses when the verified field is no longer focused when typing starts", async () => {
    const filler = createCredentialFiller({ store });
    const t = target([{ id: "top", url: `${ORIGIN}/login`, focusMovesBeforeTyping: true, focused: { tag: "INPUT", type: "password" } }]);
    await expect(filler.fillSecret(t, { itemId, field: "password" })).rejects.toThrow(/changed before/);
    expect(t.inserted).toEqual([]);
    expect((await store.readAudit())[0]).toMatchObject({ outcome: "denied", reason: "field changed" });
  });

  it("refuses a password too short to mask in later output", async () => {
    const id = (await store.save({ origins: [ORIGIN], username: "u", password: "abc", allowedProjects: [] })).id;
    const filler = createCredentialFiller({ store });
    const t = target([{ id: "top", url: `${ORIGIN}/login`, focused: { tag: "INPUT", type: "password" } }]);
    await expect(filler.fillSecret(t, { itemId: id, field: "password" })).rejects.toThrow(/too short/);
    expect(t.inserted).toEqual([]);
  });

  it("blocks agent screenshots while a filled code is visible in its document", async () => {
    let now = 1_000_000;
    const frames: FakeFrame[] = [{ id: "top", url: `${ORIGIN}/2fa`, focused: { tag: "INPUT", type: "text" } }];
    const filler = createCredentialFiller({ store, now: () => now });
    const t = { ...target(frames), documentKey: () => "tab1:3" };
    await filler.fillSecret(t, { itemId, field: "totp" });
    frames[0].revealedKind = "totp";
    await expect(filler.screenshotBlocked("s1", "tab1:3", t.cdp)).resolves.toMatch(/on screen/);
    await expect(filler.screenshotBlocked("other", "tab1:3", t.cdp)).resolves.toBeUndefined();
    // Another tab, or a replaced document, is not the one holding the code.
    await expect(filler.screenshotBlocked("s1", "tab2:0", t.cdp)).resolves.toBeUndefined();
    await expect(filler.screenshotBlocked("s1", "tab1:4", t.cdp)).resolves.toBeUndefined();
    await expect(filler.screenshotBlocked("s1", "tab1:3", t.cdp)).resolves.toMatch(/on screen/);
    // An expired code is no longer a secret worth hiding.
    now += 91_000;
    await expect(filler.screenshotBlocked("s1", "tab1:3", t.cdp)).resolves.toBeUndefined();
  });

  it("allows screenshots while a filled password stays masked, and blocks them once it is revealed", async () => {
    let now = 1_000_000;
    const frames: FakeFrame[] = [{ id: "top", url: `${ORIGIN}/login`, focused: { tag: "INPUT", type: "password" } }];
    const filler = createCredentialFiller({ store, now: () => now });
    const t = { ...target(frames), documentKey: () => "tab1:0" };
    await filler.fillSecret(t, { itemId, field: "password" });
    await expect(filler.screenshotBlocked("s1", "tab1:0", t.cdp)).resolves.toBeUndefined();
    // The page (or the agent clicking an eye toggle) turns it into type=text.
    frames[0].revealedKind = "password";
    await expect(filler.screenshotBlocked("s1", "tab1:0", t.cdp)).resolves.toMatch(/on screen/);
    // A password does not expire the way a 2FA code does.
    now += 10 * 60_000;
    await expect(filler.screenshotBlocked("s1", "tab1:0", t.cdp)).resolves.toMatch(/on screen/);
    // Masked again: screenshots resume.
    frames[0].revealedKind = undefined;
    await expect(filler.screenshotBlocked("s1", "tab1:0", t.cdp)).resolves.toBeUndefined();
  });

  it("refuses the screenshot when the field cannot be checked", async () => {
    const frames: FakeFrame[] = [{ id: "top", url: `${ORIGIN}/login`, focused: { tag: "INPUT", type: "password" } }];
    const filler = createCredentialFiller({ store });
    const t = { ...target(frames), documentKey: () => "tab1:0" };
    await filler.fillSecret(t, { itemId, field: "password" });
    const failing = { sendCommand: async () => { throw new Error("target crashed"); } };
    await expect(filler.screenshotBlocked("s1", "tab1:0", failing)).resolves.toMatch(/could not check/i);
  });

  it("refuses key presses while focus is in a filled field", async () => {
    const frames: FakeFrame[] = [{ id: "top", url: `${ORIGIN}/login`, focused: { tag: "INPUT", type: "password" } }];
    const filler = createCredentialFiller({ store });
    const t = { ...target(frames), documentKey: () => "tab1:0" };
    await expect(filler.keyPressBlocked("s1", "tab1:0", t.cdp)).resolves.toBeUndefined();
    await filler.fillSecret(t, { itemId, field: "password" });
    frames[0].focusOnFilled = true;
    await expect(filler.keyPressBlocked("s1", "tab1:0", t.cdp)).resolves.toMatch(/filled/);
    await expect(filler.keyPressBlocked("s1", "tab2:0", t.cdp)).resolves.toBeUndefined();
    frames[0].focusOnFilled = false;
    await expect(filler.keyPressBlocked("s1", "tab1:0", t.cdp)).resolves.toBeUndefined();
    const failing = { sendCommand: async () => { throw new Error("target crashed"); } };
    await expect(filler.keyPressBlocked("s1", "tab1:0", failing)).resolves.toMatch(/could not check/i);
  });

  it("masks a filled field's current value even after it was edited", async () => {
    const frames: FakeFrame[] = [{ id: "top", url: `${ORIGIN}/login`, focused: { tag: "INPUT", type: "password" } }];
    const filler = createCredentialFiller({ store });
    const t = { ...target(frames), documentKey: () => "tab1:0" };
    await filler.fillSecret(t, { itemId, field: "password" });
    // The reviewer's scenario: Backspace, then get value. And a 3-char remnant.
    const edited = PASSWORD.slice(0, -1);
    frames[0].filledValues = [edited, "Tr0"];
    const scrubbed = await filler.scrubLive("s1", "tab1:0", t.cdp, {
      value: edited,
      snapshot: `- textbox "Password": ${edited} [ref=e4]`,
      short: "Tr0",
      unrelated: "Tr0ll the docs",
    });
    expect(JSON.stringify(scrubbed)).not.toContain(edited);
    expect(scrubbed).toMatchObject({ value: "••••", short: "••••", unrelated: "Tr0ll the docs" });
    // Other documents are left alone; a failed read masks nothing new but still applies known secrets.
    const failing = { sendCommand: async () => { throw new Error("target crashed"); } };
    await expect(filler.scrubLive("s1", "tab1:0", failing, { value: PASSWORD })).resolves.toEqual({ value: "••••" });
  });

  it("clears the field and fails when focus moved while the text went in", async () => {
    const frames: FakeFrame[] = [{ id: "top", url: `${ORIGIN}/login`, focusMovesAfterTyping: true, focused: { tag: "INPUT", type: "password" } }];
    const filler = createCredentialFiller({ store });
    const t = { ...target(frames), documentKey: () => "tab1:0" };
    await expect(filler.fillSecret(t, { itemId, field: "password" })).rejects.toThrow(/focus moved/i);
    expect((await store.readAudit())[0]).toMatchObject({ outcome: "denied", reason: "focus moved" });
  });

  it("holds the screenshot when the in-page check throws", async () => {
    const frames: FakeFrame[] = [{ id: "top", url: `${ORIGIN}/login`, focused: { tag: "INPUT", type: "password" } }];
    const filler = createCredentialFiller({ store });
    const t = { ...target(frames), documentKey: () => "tab1:0" };
    await filler.fillSecret(t, { itemId, field: "password" });
    frames[0].throwsIn = "ao-vault:revealed";
    await expect(filler.screenshotBlocked("s1", "tab1:0", t.cdp)).resolves.toMatch(/could not check/i);
  });

  it("login refuses a 2FA page when the saved login has no 2FA key, before asking", async () => {
    const noSeed = (await store.save({ origins: [ORIGIN], username: "bob", password: "pw-bob-1234", allowedProjects: ["proj"] })).id;
    const filler = createCredentialFiller({ store });
    const page = () => target([{ id: "top", url: `${ORIGIN}/2fa`, fields: [{ tag: "INPUT", type: "text", role: "totp" }] }]);
    await expect(filler.describe(page(), { action: "login", itemId: noSeed })).rejects.toThrow(/no 2FA key/);
    const t = page();
    await expect(filler.login(t, { itemId: noSeed })).rejects.toThrow(/no 2FA key/);
    expect(t.inserted).toEqual([]);
  });

  it("login types nothing when a planned field cannot be filled", async () => {
    const id = (await store.save({ origins: [ORIGIN], username: "carol", password: "abc", allowedProjects: [] })).id;
    const filler = createCredentialFiller({ store });
    const t = target([
      { id: "top", url: `${ORIGIN}/login`, fields: [{ tag: "INPUT", type: "email", role: "username" }, { tag: "INPUT", type: "password", role: "password" }] },
    ]);
    await expect(filler.login(t, { itemId: id })).rejects.toThrow(/too short/);
    // The username was not typed either: no half-filled form.
    expect(t.inserted).toEqual([]);
  });

  it("refuses selectors that test a value while the document has a filled field", async () => {
    const frames: FakeFrame[] = [{ id: "top", url: `${ORIGIN}/login`, focused: { tag: "INPUT", type: "password" } }];
    const filler = createCredentialFiller({ store });
    const t = { ...target(frames), documentKey: () => "tab1:0" };
    const probe = { selector: 'input[type=password][value^="a"]' };
    expect(filler.selectorProbeBlocked("s1", "tab1:0", probe)).toBeUndefined();
    await filler.fillSecret(t, { itemId, field: "password" });
    expect(filler.selectorProbeBlocked("s1", "tab1:0", probe)).toMatch(/value/);
    expect(filler.selectorProbeBlocked("s1", "tab1:0", { ref: "form:has(input[value$='9'])" })).toMatch(/value/);
    expect(filler.selectorProbeBlocked("s1", "tab1:0", { ref: "e12" })).toBeUndefined();
    expect(filler.selectorProbeBlocked("s1", "tab1:0", { selector: "#submit", text: "value" })).toBeUndefined();
    expect(filler.selectorProbeBlocked("s1", "tab2:0", probe)).toBeUndefined();
  });

  it("refuses a project the item is not allowed in", async () => {
    const filler = createCredentialFiller({ store });
    const t = { ...target([{ id: "top", url: `${ORIGIN}/`, focused: { tag: "INPUT", type: "password" } }]), projectId: "other" };
    await expect(filler.fillSecret(t, { itemId, field: "password" })).rejects.toThrow(/project/i);
    expect(t.inserted).toEqual([]);
  });

  it("refuses a fill the daemon did not approve", async () => {
    const filler = createCredentialFiller({ store });
    const t = { ...target([{ id: "top", url: `${ORIGIN}/login`, focused: { tag: "INPUT", type: "password" } }]), approvedOrigin: undefined };
    await expect(filler.fillSecret(t, { itemId, field: "password" })).rejects.toThrow(/not approved/i);
    expect(t.inserted).toEqual([]);
    expect((await store.readAudit())[0]).toMatchObject({ outcome: "denied", reason: "not approved" });
  });

  it("refuses when the page is not on the approved origin", async () => {
    const other = (await store.save({ origins: ["https://other.example.test"], username: "a", password: "x-pass-1234", allowedProjects: [] })).id;
    const filler = createCredentialFiller({ store });
    const t = target([{ id: "top", url: "https://other.example.test/", focused: { tag: "INPUT", type: "password" } }]);
    await expect(filler.fillSecret(t, { itemId: other, field: "password" })).rejects.toThrow(/approved/i);
    expect(t.inserted).toEqual([]);
  });

  it("refuses a hidden or read-only focused field", async () => {
    const filler = createCredentialFiller({ store });
    const t = target([{ id: "top", url: `${ORIGIN}/login`, focused: { tag: "INPUT", type: "password", visible: false } }]);
    await expect(filler.fillSecret(t, { itemId, field: "password" })).rejects.toThrow(/hidden/i);
    expect(t.inserted).toEqual([]);
  });

  it("does not type after the command was cancelled", async () => {
    const controller = new AbortController();
    controller.abort();
    const filler = createCredentialFiller({ store });
    const t = { ...target([{ id: "top", url: `${ORIGIN}/login`, focused: { tag: "INPUT", type: "password" } }]), signal: controller.signal };
    await expect(filler.fillSecret(t, { itemId, field: "password" })).rejects.toThrow(/cancel/i);
    expect(t.inserted).toEqual([]);
    expect((await store.readAudit())[0]).toMatchObject({ outcome: "denied", reason: "cancelled" });
  });

  it("describes a fill with the label and username only", async () => {
    const filler = createCredentialFiller({ store });
    const t = { ...target([{ id: "top", url: `${ORIGIN}/login`, fields: [{ tag: "INPUT", type: "email", role: "username" }, { tag: "INPUT", type: "password", role: "password" }] }]), pageTitle: () => "Sign in" };
    const described = await filler.describe(t, { action: "login" });
    expect(described).toEqual({
      origin: ORIGIN,
      pageUrl: `${ORIGIN}/login`,
      pageTitle: "Sign in",
      item: { id: itemId, label: "Demo", username: "alice" },
    });
    expect(JSON.stringify(described)).not.toContain(PASSWORD);
    await expect(filler.describe(target([{ id: "top", url: "https://evil.test/" }]), { action: "fill-secret", itemId })).rejects.toThrow(/not saved for/);
    await expect(filler.describe({ ...target([{ id: "top", url: `${ORIGIN}/` }]), projectId: "other" }, { action: "login", itemId })).rejects.toThrow(/project/i);
  });

  it("login <origin> refuses a page that redirected elsewhere", async () => {
    const filler = createCredentialFiller({ store });
    const redirected = { ...target([{ id: "top", url: "https://sso.evil.test/login" }]), requestedOrigin: ORIGIN };
    await expect(filler.describe(redirected, { action: "login" })).rejects.toThrow(/redirected/);
    await expect(filler.login({ ...redirected, approvedOrigin: ORIGIN }, {})).rejects.toThrow();
    const same = { ...target([{ id: "top", url: `${ORIGIN}/login`, fields: [{ tag: "INPUT", type: "email", role: "username" }, { tag: "INPUT", type: "password", role: "password" }] }]), requestedOrigin: `${ORIGIN}/login` };
    await expect(filler.describe(same, { action: "login" })).resolves.toMatchObject({ origin: ORIGIN });
    const wrongScheme = { ...target([{ id: "top", url: `${ORIGIN}/login` }]), requestedOrigin: "http://demo.example.test" };
    await expect(filler.describe(wrongScheme, { action: "login" })).rejects.toThrow(/not http:\/\/demo\.example\.test/);
  });

  it("login fills username then password on the matching page", async () => {
    const filler = createCredentialFiller({ store });
    const t = target([
      {
        id: "top",
        url: `${ORIGIN}/login`,
        fields: [
          { tag: "INPUT", type: "email", role: "username" },
          { tag: "INPUT", type: "password", role: "password" },
        ],
      },
    ]);
    const result = await filler.login(t, {});
    expect(t.inserted).toEqual(["alice", PASSWORD]);
    expect(result).toMatchObject({ filled: ["username", "password"], itemId, origin: ORIGIN });
    expect(JSON.stringify(result)).not.toContain(PASSWORD);
  });

  describe("username-first sign-in", () => {
    const step1 = (afterAdvance: Partial<FakeFrame> | undefined): FakeFrame => ({
      id: "top",
      url: `${ORIGIN}/signin`,
      fields: [{ tag: "INPUT", type: "email", role: "username" }],
      afterAdvance,
    });
    const passwordStep = { fields: [{ tag: "INPUT", type: "password", role: "password" as const }] };
    // A fake clock: each poll's sleep moves time on, so the 10 s wait ends.
    let clock = 0;
    let sleeps = 0;
    const filler = () => {
      clock = 0;
      sleeps = 0;
      return createCredentialFiller({ store, now: () => clock, sleep: async (ms) => void ((clock += ms), sleeps++) });
    };

    it("fills the username, advances, and fills the password that appears without navigation", async () => {
      const t = target([step1(passwordStep)]);
      const result = await filler().login(t, {});
      expect(t.inserted).toEqual(["alice", PASSWORD]);
      expect(result).toMatchObject({ filled: ["username", "password"], advanced: true, origin: ORIGIN });
      expect(JSON.stringify(result)).not.toContain(PASSWORD);
    });

    it("fills the password on a second page of the same origin", async () => {
      const t = target([step1({ ...passwordStep, url: `${ORIGIN}/signin/password` })]);
      const result = await filler().login(t, {});
      expect(t.inserted).toEqual(["alice", PASSWORD]);
      expect(result).toMatchObject({ filled: ["username", "password"], advanced: true });
    });

    it("never types the password when the next step is on another origin", async () => {
      const t = target([step1({ ...passwordStep, url: "https://evil.test/password" })]);
      await expect(filler().login(t, {})).rejects.toThrow(/not the approved/);
      expect(t.inserted).toEqual(["alice"]);
    });

    it("reports the username step when no password field appears, within the wait", async () => {
      const t = target([step1(undefined)]);
      const result = await filler().login(t, {});
      expect(t.inserted).toEqual(["alice"]);
      expect(result).toMatchObject({ filled: ["username"], advanced: true, awaiting: "password" });
      expect(clock).toBe(10_000);
      expect(sleeps).toBe(40);
    });

    it("fills a password that typing the username revealed, without pressing the page's button", async () => {
      const frame = step1(passwordStep);
      frame.onInsert = (f) => {
        if (f.fields!.length === 1) f.fields = [{ tag: "INPUT", type: "email" }, { tag: "INPUT", type: "password", role: "password" }];
      };
      const t = target([frame]);
      const result = await filler().login(t, {});
      expect(t.inserted).toEqual(["alice", PASSWORD]);
      expect(result).toMatchObject({ filled: ["username", "password"], advanced: false });
      expect(frame.advances).toBeUndefined();
    });

    it("fills a password already shown by a document that replaced the username step", async () => {
      const frame = step1(passwordStep);
      frame.onInsert = (f) => {
        if (f.pinFails === undefined) Object.assign(f, { pinFails: true, url: `${ORIGIN}/signin/password`, fields: passwordStep.fields });
      };
      const t = target([frame]);
      const result = await filler().login(t, {});
      expect(t.inserted).toEqual(["alice", PASSWORD]);
      expect(result).toMatchObject({ filled: ["username", "password"], advanced: false });
      expect(frame.advances).toBeUndefined();
    });

    it("fills a password revealed just before Next, without pressing anything", async () => {
      const frame = { ...step1(passwordStep), revealsBeforeAdvance: true };
      const t = target([frame]);
      const result = await filler().login(t, {});
      expect(t.inserted).toEqual(["alice", PASSWORD]);
      expect(result).toMatchObject({ filled: ["username", "password"], advanced: false });
      expect(frame.advances).toBeUndefined();
    });

    it("does not press Next once the command is cancelled", async () => {
      const controller = new AbortController();
      const frame = step1(passwordStep);
      frame.onInsert = () => controller.abort();
      const t = { ...target([frame]), signal: controller.signal };
      await expect(filler().login(t, {})).rejects.toThrow(/cancelled/);
      expect(t.inserted).toEqual(["alice"]);
      expect(frame.advances).toBeUndefined();
    });

    it("is accepted by describe before the approval prompt", async () => {
      await expect(filler().describe(target([step1(passwordStep)]), { action: "login" })).resolves.toMatchObject({ item: { username: "alice" } });
    });
  });

  it("login fills a TOTP code on a second-factor page", async () => {
    const filler = createCredentialFiller({ store });
    const t = target([{ id: "top", url: `${ORIGIN}/2fa`, fields: [{ tag: "INPUT", type: "text", role: "totp" }] }]);
    const result = await filler.login(t, {});
    expect(t.inserted).toEqual([expect.stringMatching(/^\d{6}$/)]);
    expect(result).toMatchObject({ filled: ["totp"] });
    expect(JSON.stringify(filler.scrub("s1", { text: t.inserted[0] }))).not.toContain(t.inserted[0]);
  });

  it("login lists candidates without secrets when several items match", async () => {
    await store.save({ origins: [ORIGIN], username: "bob", password: "other-pass-123", allowedProjects: [] });
    const filler = createCredentialFiller({ store });
    const t = target([{ id: "top", url: `${ORIGIN}/login`, fields: [] }]);
    const result = (await filler.login(t, {})) as { candidates: { username: string }[] };
    expect(result.candidates.map((c) => c.username).sort()).toEqual(["alice", "bob"]);
    expect(JSON.stringify(result)).not.toMatch(/Tr0ub4dor|other-pass/);
    expect(t.inserted).toEqual([]);
  });

  it("login reports when no saved credential matches the page", async () => {
    const filler = createCredentialFiller({ store });
    await expect(filler.login(target([{ id: "top", url: "https://nowhere.test/" }]), {})).rejects.toThrow(/no saved credential/i);
  });
});
