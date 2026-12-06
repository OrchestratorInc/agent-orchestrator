// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FIND, advanceFrom, pinUsername } from "./browser-vault-fill";

// Runs the real field finder against real DOM, so its heuristics are tested
// rather than stubbed. jsdom has no layout: give every element a box.
const runFind = () => (0, eval)(FIND) as Record<string, number>;
const fields = () => (window as unknown as { __aoVaultFields: HTMLInputElement[] }).__aoVaultFields;

describe("login field finder", () => {
  beforeEach(() => {
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockReturnValue({ width: 100, height: 20 } as DOMRect);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    document.body.innerHTML = "";
  });

  it("finds a 2FA field named only 'code'", () => {
    document.body.innerHTML = `<form><input name="code" type="text"><button>Verify</button></form>`;
    const roles = runFind();
    expect(roles).toEqual({ totp: 0 });
    expect(fields()[roles.totp].name).toBe("code");
  });

  it.each([
    [`<input autocomplete="one-time-code">`],
    [`<input id="otp">`],
    [`<input aria-label="Authenticator code">`],
    [`<input placeholder="6-digit verification code">`],
  ])("finds a 2FA field from %s", (html) => {
    document.body.innerHTML = html;
    expect(runFind()).toEqual({ totp: 0 });
  });

  it("does not take a field whose attributes only contain 'code' as part of other text", () => {
    document.body.innerHTML = `<input name="promo" placeholder="Discount code here">`;
    expect(runFind()).toEqual({});
  });

  it("finds username before password, ignoring hidden fields", () => {
    document.body.innerHTML = `<form><input type="hidden" name="csrf"><input type="email" name="u"><input type="password" name="p"></form>`;
    expect(runFind()).toEqual({ username: 0, password: 1 });
    expect(fields().map((el) => el.name)).toEqual(["u", "p"]);
  });

  it("finds the username on a username-first step whose password input is hidden", () => {
    document.body.innerHTML = `<form><input type="search" name="q"><input autocomplete="username" name="identifier"><input type="password" name="p" style="display:none"><button>Next</button></form>`;
    const roles = runFind();
    expect(roles).toEqual({ username: 1 });
    expect(fields()[roles.username].name).toBe("identifier");
  });

  it.each([
    [`<input type="email" name="e">`],
    [`<input autocomplete="email" name="e">`],
    [`<input type="text" name="e" autocomplete="username">`],
  ])("finds a lone username step from %s", (html) => {
    document.body.innerHTML = `<form>${html}<button>Next</button></form>`;
    expect(runFind()).toEqual({ username: 0 });
  });

  it("takes no username from a newsletter form with no sign-in evidence", () => {
    document.body.innerHTML = `<form><input type="email" name="news"><button>Subscribe</button></form>`;
    expect(runFind()).toEqual({});
  });

  it("takes no username from a page with only a search box or an ambiguous pair", () => {
    document.body.innerHTML = `<input type="search" name="q"><input type="text" name="city">`;
    expect(runFind()).toEqual({});
    document.body.innerHTML = `<input type="email" name="a"><input type="email" name="b">`;
    expect(runFind()).toEqual({});
  });

  describe("advancing a username-first step", () => {
    const advance = () => {
      const roles = runFind();
      (0, eval)(pinUsername(roles.username));
      return (0, eval)(advanceFrom) as boolean;
    };

    it("clicks a type=button Next instead of submitting the form", () => {
      document.body.innerHTML = `<form><input type="email" name="e"><button type="button">Next</button></form>`;
      const clicked = vi.fn();
      const submitted = vi.fn((e: Event) => e.preventDefault());
      document.querySelector("button")!.addEventListener("click", clicked);
      document.querySelector("form")!.addEventListener("submit", submitted);
      expect(advance()).toBe(true);
      expect(clicked).toHaveBeenCalledOnce();
      expect(submitted).not.toHaveBeenCalled();
    });

    it("submits through the form's own submit button, keeping it as the submitter", () => {
      document.body.innerHTML = `<form><input type="email" name="e" autocomplete="username"><button name="step" value="identifier">Weiter</button></form>`;
      let submitter: Element | null = null;
      let step: FormDataEntryValue | null = null;
      const form = document.querySelector("form")!;
      form.addEventListener("submit", (e) => {
        e.preventDefault();
        submitter = (e as SubmitEvent).submitter;
        step = new FormData(form, submitter as HTMLButtonElement).get("step");
      });
      expect(advance()).toBe(true);
      expect(submitter).toBe(document.querySelector("button"));
      expect(step).toBe("identifier");
    });

    it("never submits a form that may not be a sign-in through its only button", () => {
      // A Next button elsewhere on the page does not make this newsletter form a
      // sign-in: the finder takes no username, and advancing refuses it too.
      document.body.innerHTML = `<form><input type="email" name="news"><button>Subscribe</button></form><button type="button">Next</button>`;
      const submitted = vi.fn((e: Event) => e.preventDefault());
      document.querySelector("form")!.addEventListener("submit", submitted);
      expect(runFind()).toEqual({});
      (0, eval)(pinUsername(0));
      expect((0, eval)(advanceFrom) as boolean).toBe(false);
      expect(submitted).not.toHaveBeenCalled();
    });

    it("never advances a signup form whose only password is a new password", () => {
      document.body.innerHTML = `<form><input type="email" name="e"><input type="password" autocomplete="new-password" style="display:none"><button>Create account</button></form>`;
      const submitted = vi.fn((e: Event) => e.preventDefault());
      document.querySelector("form")!.addEventListener("submit", submitted);
      expect(runFind()).toEqual({});
      (0, eval)(pinUsername(0));
      expect((0, eval)(advanceFrom) as boolean).toBe(false);
      expect(submitted).not.toHaveBeenCalled();
    });

    it("still counts a hidden current-password input as sign-in evidence", () => {
      document.body.innerHTML = `<form><input type="email" name="e"><input type="password" style="display:none"><button>Weiter</button></form>`;
      const submitted = vi.fn((e: Event) => e.preventDefault());
      document.querySelector("form")!.addEventListener("submit", submitted);
      expect(advance()).toBe(true);
      expect(submitted).toHaveBeenCalledOnce();
    });

    it("advances from the pinned username field after the field list is rebuilt", () => {
      document.body.innerHTML = `<input type="search" name="q"><form><input type="email" name="e" autocomplete="username"><button type="button">Next</button></form>`;
      const roles = runFind();
      expect(roles).toEqual({ username: 1 });
      (0, eval)(pinUsername(roles.username));
      // Typing the username removed the search box; FIND runs again.
      document.querySelector("input[type=search]")!.remove();
      runFind();
      const clicked = vi.fn();
      document.querySelector("button")!.addEventListener("click", clicked);
      expect((0, eval)(advanceFrom) as boolean).toBe(true);
      expect(clicked).toHaveBeenCalledOnce();
    });

    it("presses nothing once a password field is visible, even a Next button", () => {
      document.body.innerHTML = `<form><input type="email" name="e" autocomplete="username"><button type="button">Next</button></form>`;
      const roles = runFind();
      (0, eval)(pinUsername(roles.username));
      // The page reveals the password and relabels its button after the check.
      document.querySelector("form")!.insertAdjacentHTML("beforeend", `<input type="password" name="p">`);
      document.querySelector("button")!.textContent = "Sign in";
      const clicked = vi.fn();
      document.querySelector("button")!.addEventListener("click", clicked);
      expect((0, eval)(advanceFrom)).toBe("password");
      expect(clicked).not.toHaveBeenCalled();
    });

    it("refuses a form with two Next buttons or only unrelated buttons", () => {
      const submitted = vi.fn((e: Event) => e.preventDefault());
      document.body.innerHTML = `<form><input type="email" name="e"><button>Next</button><button type="button">Next</button></form>`;
      document.querySelector("form")!.addEventListener("submit", submitted);
      expect(advance()).toBe(false);
      document.body.innerHTML = `<form><input type="email" name="e"><button type="button">Show help</button></form>`;
      document.querySelector("form")!.addEventListener("submit", submitted);
      expect(advance()).toBe(false);
      expect(submitted).not.toHaveBeenCalled();
    });

    it("submits a sign-in form with no buttons at all", () => {
      document.body.innerHTML = `<form><input type="email" name="e" autocomplete="username"></form>`;
      const submitted = vi.fn((e: Event) => e.preventDefault());
      document.querySelector("form")!.addEventListener("submit", submitted);
      expect(advance()).toBe(true);
      expect(submitted).toHaveBeenCalledOnce();
    });

    it("presses nothing outside a form without one clear Next button", () => {
      document.body.innerHTML = `<input type="email" name="e"><button>Next</button><button>Next</button>`;
      expect(advance()).toBe(false);
    });
  });

  it("ignores a new-password field", () => {
    document.body.innerHTML = `<input type="password" autocomplete="new-password">`;
    expect(runFind()).toEqual({});
  });
});
