export interface CookieSettings {
  cookiePrefix: string;
  defaultCookieAttributes: {
    httpOnly: boolean;
    secure: boolean;
    sameSite: "lax";
    path: string;
  };
  crossSubDomainCookies?: {
    enabled: true;
    domain: string;
  };
}

/**
 * Same-origin API rewrite (primary deployment) needs no Domain attribute:
 * the cookie stays host-only on the Next.js app host, which is exactly where
 * proxy.ts reads it from. A shared parent domain is only configured when
 * AUTH_COOKIE_DOMAIN is explicitly provided for split api/app hosts.
 */
export function buildCookieSettings(options: {
  nodeEnv: string;
  cookieDomain?: string;
}): CookieSettings {
  const secure = options.nodeEnv === "production";
  const settings: CookieSettings = {
    cookiePrefix: "pizzahub",
    defaultCookieAttributes: {
      httpOnly: true,
      secure,
      sameSite: "lax",
      path: "/",
    },
  };

  if (options.cookieDomain) {
    settings.crossSubDomainCookies = {
      enabled: true,
      domain: options.cookieDomain,
    };
  }

  return settings;
}

/** Cookie names Better Auth may set, in both secure and non-secure deployments. */
export function sessionCookieNames(cookiePrefix = "pizzahub"): string[] {
  return [`__Secure-${cookiePrefix}.session_token`, `${cookiePrefix}.session_token`];
}
