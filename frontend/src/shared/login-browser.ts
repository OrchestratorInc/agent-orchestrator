export const SETTINGS_LOGIN_BROWSER_ID = "settings-login-browser";

const LOGIN_BROWSER_SESSION = new RegExp(`(?:^|:)${SETTINGS_LOGIN_BROWSER_ID}(?::|%3A)\\d+$`);

/** Whether a browser session, on this computer or a host, belongs to a sign-in opened from Settings. */
export const isLoginBrowserSession = (sessionId: string): boolean => LOGIN_BROWSER_SESSION.test(sessionId);
