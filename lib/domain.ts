const DOMAIN_PATTERN = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export function normalizeDomain(value: string): string | null {
  const domain = value.trim().toLowerCase().replace(/^@/, "").replace(/\.$/, "");
  return DOMAIN_PATTERN.test(domain) ? domain : null;
}

// Anyone can hold an address here, so auto-join on one of these would open the
// workspace to every Google account.
const PUBLIC_MAIL = new Set([
  "gmail.com", "googlemail.com", "outlook.com", "hotmail.com", "live.com", "msn.com",
  "yahoo.com", "yahoo.com.tw", "ymail.com", "icloud.com", "me.com", "mac.com",
  "proton.me", "protonmail.com", "aol.com", "gmx.com", "hinet.net",
]);

/** Auto-join is limited to the company domain of the admin's own verified address. */
export function canClaimDomain(domain: string, user: { email: string; emailVerified: boolean }): boolean {
  return user.emailVerified && !PUBLIC_MAIL.has(domain) && domainFromEmail(user.email) === domain;
}

export function domainFromEmail(email: string): string | null {
  const at = email.lastIndexOf("@");
  if (at <= 0 || at === email.length - 1) return null;
  return normalizeDomain(email.slice(at + 1));
}
