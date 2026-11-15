import type { DeviceType, DeviceStatus } from './types.js';
import { lookupVendor } from './oui.js';

/**
 * Best-effort device classification from vendor + hostname heuristics.
 * Used to enrich discovered devices; users can always override.
 */
export function inferDeviceType(vendor: string, hostname: string): DeviceType {
  const v = vendor.toLowerCase();
  const h = hostname.toLowerCase();

  if (/(cisco|ubiquiti|mikrotik|zyxel|aruba|netgear|d-link|tplink|tp-link)/.test(v)) {
    if (/(switch|ap-|access|poe)/.test(h)) return 'switch';
    return 'router';
  }
  if (/(synology|qnap|nas|hesp)/.test(v) || h.includes('nas')) return 'nas';
  if (/(raspberry|odroid|orangepi|nuc|intel)/.test(v) || /(server|proxmox|esxi|node|worker|k8s)/.test(h)) {
    return 'server';
  }
  if (/(epson|lexmark|hp|canon|brother)/.test(v)) return 'printer';
  if (/(apple|samsung|xiaomi|huawei|google|pixel)/.test(v)) {
    if (/(iphone|phone|mobile)/.test(h)) return 'phone';
    if (/(ipad|tablet)/.test(h)) return 'tablet';
    if (/(macbook|mac|laptop|thinkpad|surface)/.test(h)) return 'laptop';
    return 'workstation';
  }
  if (/(espressif|itead|sonoff|arduino|tuya|zigbee)/.test(v) || /(sensor|plug|bulb|cam|echo|nest|tv|roku)/.test(h)) {
    return 'iot';
  }
  if (/(vmware|kvm|qemu|xen|hyper-v)/.test(v) || h.includes('vm')) return 'server';
  return 'unknown';
}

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

export function inferStatus(now: number, lastSeenAt: string | null, offlineAfterMs: number): DeviceStatus {
  if (!lastSeenAt) return 'unknown';
  const last = Date.parse(lastSeenAt);
  if (Number.isNaN(last)) return 'unknown';
  return now - last > offlineAfterMs ? 'offline' : 'online';
}

export { lookupVendor };
