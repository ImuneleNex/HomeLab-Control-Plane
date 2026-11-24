/**
 * Best-effort OS inference from vendor + hostname heuristics. A cheap fallback
 * used by the scanner before richer signals (SNMP sysDescr) are available —
 * see `classify.ts` for the full classifier. Users can always override.
 *
 * P2.24: `inferDeviceType`, `inferStatus` and `normalizeType` were dead code
 * (never imported anywhere) and have been removed; only `inferOs` survives.
 */

export function inferOs(vendor: string, hostname: string): string {
  const v = vendor.toLowerCase();
  if (/(cisco|ubiquiti|mikrotik|zyxel|netgear)/.test(v)) return 'Network OS';
  if (/(synology|qnap)/.test(v)) return 'NAS OS';
  if (/(raspberry|odroid)/.test(v)) return 'Linux';
  if (/(vmware)/.test(v)) return 'ESXi';
  if (/(apple)/.test(v)) {
    if (/ipad/.test(hostname.toLowerCase())) return 'iPadOS';
    if (/iphone/.test(hostname.toLowerCase())) return 'iOS';
    return 'macOS';
  }
  if (/(samsung|xiaomi|huawei|google)/.test(v)) return 'Android';
  if (/(microsoft|surface)/.test(v)) return 'Windows';
  if (/(espressif|itead)/.test(v)) return 'FreeRTOS';
  return '';
}
