/**
 * The site's public identity.
 *
 * Committed with the source and read at render time, so every page — including
 * the prerendered 404 — gets the same values from one place. Nothing here is a
 * secret; these are strings a visitor is meant to see.
 */
export interface SiteConfig {
  /**
   * The ICP filing number shown in the footer, e.g. `京ICP备12345678号-1`.
   *
   * Empty omits the line entirely, so a site without a filing renders nothing
   * rather than an empty badge. A rebuild is required to change it, since the
   * built pages bake the value in.
   */
  icpLicense: string;

  /**
   * Where the filing number points.
   *
   * The filing number is a link, not bare text, because China's filing rules
   * expect it to be checkable; the MIIT's query site is the canonical place to
   * check one.
   */
  icpLicenseUrl: string;

  /**
   * The public-security filing number, e.g. `京公网安备110XXXX号`.
   *
   * Filing with the MIIT is not the only obligation: the site also files with
   * the Ministry of Public Security, and that number is shown with the police
   * badge in front of it. Empty omits the line.
   */
  policeLicense: string;

  /**
   * Where the public-security number points: the MPS filing query page, which
   * is what the badge's link is for.
   */
  policeLicenseUrl: string;

  /**
   * The badge image shown in front of `policeLicense`.
   *
   * The MPS issues this badge — a small PNG — when the public-security filing
   * is approved. It is not drawn here: put the issued PNG in `public/` and
   * point this at it. Do not substitute a look-alike; the police emblem is
   * regulated.
   */
  policeBadgeSrc: string;
}

/** The MIIT filing query site: https://beian.miit.gov.cn */
const ICP_QUERY_SITE = "https://beian.miit.gov.cn";

export const siteConfig: SiteConfig = {
  icpLicense: "黔ICP备2026025607号-1",
  icpLicenseUrl: ICP_QUERY_SITE,
  policeLicense: "贵公网安备52020302000095号",
  policeLicenseUrl: "https://beian.mps.gov.cn/#/query/webSearch?code=52020302000095",
  policeBadgeSrc: "/police-badge.png",
};
