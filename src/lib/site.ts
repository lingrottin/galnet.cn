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
}

/** The MIIT filing query site: https://beian.miit.gov.cn */
const ICP_QUERY_SITE = "https://beian.miit.gov.cn";

export const siteConfig: SiteConfig = {
  icpLicense: "黔ICP备2026025607号-1",
  icpLicenseUrl: ICP_QUERY_SITE,
};
