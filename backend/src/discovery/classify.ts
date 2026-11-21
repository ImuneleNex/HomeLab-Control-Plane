import type { DeviceType } from './types.js';

/**
 * Device classifier — combines multiple weak signals into a confident
 * classification with a documented provenance (`typeSource`) and a numeric
 * confidence level, so guesses are never presented as facts.
 *
 * Signals: MAC OUI vendor, DNS/mDNS hostname, SNMP sysDescr / sysObjectID,
 * HTTP `Server` header, SSH banner and mDNS service types.
 */

export const DEVICE_TYPES: DeviceType[] = [
  'router',
  'switch',
  'firewall',
  'server',
  'nas',
  'workstation',
  'laptop',
  'smartphone',
  'printer',
  'ap',
  'iot',
  'camera',
  'tv',
  'speaker',
  'vm',
  'unknown',
];

export type ClassificationSource =
  | 'oui'
  | 'hostname'
  | 'reverse_dns'
  | 'snmp_sysdescr'
  | 'snmp_sysobjectid'
  | 'http'
  | 'ssh'
  | 'mdns'
  | 'dhcp'
  | 'manual'
  | 'unknown';

export interface ClassificationInput {
  /** MAC OUI vendor, e.g. from `lookupVendor(mac)`. */
  vendor?: string;
  /** DNS / mDNS / DHCP hostname (lowercased internally). */
  hostname?: string;
  /** SNMP sysDescr.0 — the richest signal for network gear. */
  sysDescr?: string;
  /** SNMP sysObjectID.0 — vendor/device OID. */
  sysObjectID?: string;
  /** HTTP `Server` response header. */
  httpServer?: string;
  /** SSH banner, e.g. `SSH-2.0-OpenSSH_9.2p1`. */
  sshBanner?: string;
  /** mDNS service types, e.g. `['_ipp._tcp','_printer._tcp']`. */
  mdnsServices?: string[];
}

export interface ClassificationResult {
  deviceType: DeviceType;
  /** Primary method that determined the type. */
  typeSource: ClassificationSource;
  /** 0..1 — share of evidence that agrees with the winning type. */
  confidence: number;
  model: string;
  os: string;
  vendor: string;
}

interface Vote {
  type: DeviceType;
  weight: number;
  source: ClassificationSource;
}

const UNKNOWN: ClassificationResult = {
  deviceType: 'unknown',
  typeSource: 'unknown',
  confidence: 0,
  model: '',
  os: '',
  vendor: '',
};

/** Classify a device from whatever evidence is available. */
export function classifyDevice(input: ClassificationInput): ClassificationResult {
  const votes: Vote[] = [];
  const vendor = (input.vendor ?? '').trim().toLowerCase();
  const hostname = (input.hostname ?? '').trim().toLowerCase();
  const sysDescr = (input.sysDescr ?? '').trim().toLowerCase();
  const sysObjectID = (input.sysObjectID ?? '').trim().toLowerCase();
  const http = (input.httpServer ?? '').trim().toLowerCase();
  const ssh = (input.sshBanner ?? '').trim().toLowerCase();
  const mdns = (input.mdnsServices ?? []).map((s) => s.toLowerCase());

  voteVendor(vendor, votes);
  voteHostname(hostname, votes);
  voteSysDescr(sysDescr, votes);
  voteSysObjectID(sysObjectID, votes);
  voteHttp(http, votes);
  voteSsh(ssh, votes);
  voteMdns(mdns, votes);

  if (votes.length === 0) return UNKNOWN;

  // Sum evidence per type.
  const totals = new Map<DeviceType, number>();
  const bySource = new Map<ClassificationSource, number>();
  for (const v of votes) {
    totals.set(v.type, (totals.get(v.type) ?? 0) + v.weight);
    bySource.set(v.source, (bySource.get(v.source) ?? 0) + v.weight);
  }
  let best: DeviceType = 'unknown';
  let bestScore = 0;
  for (const [type, score] of totals) {
    if (score > bestScore) {
      best = type;
      bestScore = score;
    }
  }
  const total = [...totals.values()].reduce((a, b) => a + b, 0);
  let confidence = clamp(bestScore / total, 0, 1);
  // A single weak signal never warrants full confidence — cap it so the UI
  // shows classification provenance honestly instead of a fake 100% guess.
  if (votes.length === 1) confidence = Math.min(confidence, 0.7);
  const source = [...bySource.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? 'unknown';

  return {
    deviceType: best,
    typeSource: source,
    confidence: round2(confidence),
    model: extractModel(input.sysDescr ?? '', input.httpServer ?? ''),
    os: inferOsFromSignals(input),
    vendor: input.vendor ?? '',
  };
}

/** Best-effort vendor → category votes (weak; hostname/sysDescr refine). */
function voteVendor(vendor: string, votes: Vote[]): void {
  if (!vendor) return;
  const add = (type: DeviceType, weight: number) =>
    votes.push({ type, weight, source: 'oui' });
  if (/(cisco|ubiquiti|mikrotik|zyxel|netgear|tp-link|tplink|aruba|juniper|d-link|dlink|asus|ruckus)/.test(vendor)) {
    add('router', 0.4);
    add('switch', 0.4);
  } else if (/(synology|qnap|hespress|western digital|wd )/.test(vendor)) {
    add('nas', 0.7);
  } else if (/(apple)/.test(vendor)) {
    add('smartphone', 0.4);
    add('laptop', 0.3);
    add('workstation', 0.3);
  } else if (/(samsung|xiaomi|huawei|google|oneplus|motorola|nokia|pixel)/.test(vendor)) {
    add('smartphone', 0.6);
  } else if (/(epson|lexmark|brother|canon|oki|hp)/.test(vendor)) {
    add('printer', 0.8);
  } else if (/(espressif|itead|sonoff|arduino|tuya|zigbee|wemo|tplink|belkin)/.test(vendor)) {
    add('iot', 0.8);
  } else if (/(vmware|qemu|kvm|xen|hyper-v|parallels|virtualbox)/.test(vendor)) {
    add('vm', 0.8);
  } else if (/(raspberry|odroid|orangepi|rockchip|banana pi)/.test(vendor)) {
    add('server', 0.4);
    add('iot', 0.3);
    add('workstation', 0.3);
  } else if (/(intel|dell|hewlett|hpe|hp|lenovo|supermicro|fujitsu)/.test(vendor)) {
    add('server', 0.4);
    add('workstation', 0.3);
  } else if (/(hikvision|dahua|reolink|axis|amcrest)/.test(vendor)) {
    add('camera', 0.8);
  } else if (/(palo alto|fortinet|checkpoint|pfsense|opnsense|sonicwall)/.test(vendor)) {
    add('firewall', 0.8);
  } else if (/(microsoft|acer|asus|msi)/.test(vendor)) {
    add('workstation', 0.4);
    add('laptop', 0.4);
  }
}

/** Hostname / reverse-DNS / DHCP-hostname → category votes. */
function voteHostname(hostname: string, votes: Vote[]): void {
  if (!hostname) return;
  const add = (type: DeviceType, weight: number, source: ClassificationSource) =>
    votes.push({ type, weight, source });
  if (/(^|-)(fw|firewall|gateway|gw|router|rt-|route)(\b|-|$)/.test(hostname)) {
    if (/(fw|firewall)/.test(hostname)) add('firewall', 0.8, 'hostname');
    else add('router', 0.8, 'hostname');
  } else if (/(switch|sw\d|-sw|^sw-)/.test(hostname)) {
    add('switch', 0.8, 'hostname');
  } else if (/(ap-|accesspoint|access-point|wifi|wireless|^ap\d|unifi)/.test(hostname)) {
    add('ap', 0.8, 'hostname');
  } else if (/(nas|storage|raid|san\b|synology|qnap)/.test(hostname)) {
    add('nas', 0.8, 'hostname');
  } else if (/(printer|print|scanner|multifunc)/.test(hostname)) {
    add('printer', 0.8, 'hostname');
  } else if (/(camera|cam\d|ipcam|nvr|dvr|doorbell|webcam)/.test(hostname)) {
    add('camera', 0.8, 'hostname');
  } else if (/(^vm|virtual|esxi|hyperv|kvm-)/.test(hostname)) {
    add('vm', 0.8, 'hostname');
  } else if (/(server|proxmox|esxi|node\d|worker|k8s|docker|hypervisor|host\d)/.test(hostname)) {
    add('server', 0.8, 'hostname');
  } else if (/(laptop|macbook|thinkpad|notebook|latitude|surface|ultrabook)/.test(hostname)) {
    add('laptop', 0.8, 'hostname');
  } else if (/(iphone|ipad|phone|android|mobile|galaxy|pixel|xiaomi)/.test(hostname)) {
    add('smartphone', 0.8, 'hostname');
  } else if (/(^|[-_.])(tv|smart[-_.]?tv|tizen|webos|androidtv|roku|chromecast|firetv|appletv|samsungtv|lg[-_.]?tv)([-_.]|$)/.test(hostname)) {
    add('tv', 0.8, 'hostname');
  } else if (/(^|[-_.])(speaker|smart[-_.]?speaker|yandex|homepod|alexa|echo[-_.]?dot|station|soundbar|sonos)([-_.]|$)/.test(hostname)) {
    add('speaker', 0.8, 'hostname');
  } else if (/(sensor|plug|bulb|echo|nest|tv|roku|chromecast|hub|door|lock|thermostat)/.test(hostname)) {
    add('iot', 0.8, 'hostname');
  } else if (/(desktop|workstation|pc\d|^pc-|client\d)/.test(hostname)) {
    add('workstation', 0.7, 'hostname');
  }
}

/** SNMP sysDescr — strongest signal for network gear. */
function voteSysDescr(descr: string, votes: Vote[]): void {
  if (!descr) return;
  const add = (type: DeviceType, weight: number) =>
    votes.push({ type, weight, source: 'snmp_sysdescr' });
  if (/(ws-c|catalyst|\bc\d{4}x\b|nexus|nx-os)/.test(descr)) {
    // Explicit switch/chassis model in sysDescr (C2960X, WS-C2960, Catalyst…)
    add('switch', 0.85);
    add('router', 0.15);
  } else if (/(cisco ios|ios xe|ios xr|ios software)/.test(descr)) {
    add('router', 0.55);
    add('switch', 0.45);
  } else if (/(mikrotik|routeros)/.test(descr)) {
    add('router', 0.9);
  } else if (/(unifi|ubiquiti)/.test(descr)) {
    add('ap', 0.5);
    add('switch', 0.3);
    add('router', 0.2);
  } else if (/(synology|dsm\b|diskstation)/.test(descr)) {
    add('nas', 0.9);
  } else if (/(qnap|qts\b)/.test(descr)) {
    add('nas', 0.9);
  } else if (/(esxi|vmware|virtual machine)/.test(descr)) {
    add('vm', 0.9);
  } else if (/(pfsense|opnsense|fortigate|sonicwall|paloalto|firewall)/.test(descr)) {
    add('firewall', 0.9);
  } else if (/(printer|laserjet|deskjet|ecosys|workforce)/.test(descr)) {
    add('printer', 0.9);
  } else if (/(hikvision|dahua|ipcamera|network camera|nvr\b)/.test(descr)) {
    add('camera', 0.9);
  } else if (/(linux|debian|ubuntu|centos|alpine|raspbian|openwrt)/.test(descr)) {
    add('server', 0.45);
    add('workstation', 0.35);
    add('iot', 0.2);
  } else if (/(darwin|macos|os x)/.test(descr)) {
    add('workstation', 0.6);
    add('laptop', 0.4);
  } else if (/(windows)/.test(descr)) {
    add('workstation', 0.5);
    add('laptop', 0.5);
  } else if (/(android)/.test(descr)) {
    add('smartphone', 0.9);
  } else if (/(smart[-_ ]?tv|tizen|webos|android[-_ ]?tv|roku|chromecast|fire tv|apple[-_ ]?tv|samsung tv|lg tv|mi[-_ ]?tv)/.test(descr)) {
    add('tv', 0.9);
  } else if (/(homepod|alexa|echo dot|yandex|smart[-_ ]?speaker|sonos|soundbar)/.test(descr)) {
    add('speaker', 0.9);
  } else if (/(airplay)/.test(descr)) {
    add('speaker', 0.5);
    add('tv', 0.3);
    add('smartphone', 0.2);
  }
}

/** SNMP sysObjectID vendor OIDs → category votes. */
function voteSysObjectID(oid: string, votes: Vote[]): void {
  if (!oid) return;
  const add = (type: DeviceType, weight: number) =>
    votes.push({ type, weight, source: 'snmp_sysobjectid' });
  // Enterprise numbers: Cisco, MikroTik, Ubiquiti, ZyXEL, Synology, QNAP...
  if (/^1\.3\.6\.1\.4\.1\.9(\.|$)/.test(oid)) {
    add('router', 0.5);
    add('switch', 0.5);
  } else if (/^1\.3\.6\.1\.4\.1\.14988/.test(oid)) {
    add('router', 0.9); // MikroTik
  } else if (/^1\.3\.6\.1\.4\.1\.41112/.test(oid)) {
    add('ap', 0.7); // Ubiquiti
    add('router', 0.3);
  } else if (/^1\.3\.6\.1\.4\.1\.890/.test(oid)) {
    add('router', 0.6); // ZyXEL
    add('switch', 0.4);
  } else if (/^1\.3\.6\.1\.4\.1\.6574/.test(oid)) {
    add('nas', 0.9); // Synology
  } else if (/^1\.3\.6\.1\.4\.1\.24642/.test(oid)) {
    add('nas', 0.9); // QNAP
  } else if (/^1\.3\.6\.1\.4\.1\.2636/.test(oid)) {
    add('router', 0.9); // Juniper
  } else if (/^1\.3\.6\.1\.4\.1\.33211/.test(oid)) {
    add('camera', 0.9); // Hikvision
  } else if (/^1\.3\.6\.1\.4\.1\.8072|^1\.3\.6\.1\.4\.1\.2021/.test(oid)) {
    add('server', 0.6); // Net-SNMP / UCD (Linux hosts)
    add('workstation', 0.4);
  } else if (/^1\.3\.6\.1\.4\.1\.311/.test(oid)) {
    add('workstation', 0.5); // Microsoft
    add('server', 0.5);
  } else if (/^1\.3\.6\.1\.4\.1\.11863/.test(oid)) {
    add('switch', 0.8); // D-Link
  } else if (/^1\.3\.6\.1\.4\.1\.433/.test(oid)) {
    add('switch', 0.8); // 3Com/H3C
  }
}

/** HTTP `Server` header → category votes. */
function voteHttp(header: string, votes: Vote[]): void {
  if (!header) return;
  const add = (type: DeviceType, weight: number) =>
    votes.push({ type, weight, source: 'http' });
  if (/(synology|diskstation)/.test(header)) add('nas', 0.9);
  else if (/(mikrotik|routeros)/.test(header)) add('router', 0.9);
  else if (/(unifi|ubiquiti)/.test(header)) add('ap', 0.8);
  else if (/(nginx|apache|caddy|lighttpd)/.test(header)) add('server', 0.7);
  else if (/(epson|brother|lexmark|canon|hp)/.test(header)) add('printer', 0.9);
  else if (/(hikvision|dahua|axis)/.test(header)) add('camera', 0.9);
  else if (/(pfsense|opnsense|fortinet|sonicwall)/.test(header)) add('firewall', 0.9);
  else if (/(tizen|webos|roku|chromecast|firetv|appletv|androidtv)/.test(header)) add('tv', 0.9);
  else if (/(homepod|alexa|sonos|airplay)/.test(header)) add('speaker', 0.8);
  else if (/(android|iphone|ios)/.test(header)) add('smartphone', 0.9);
}

/** SSH banner → category votes. */
function voteSsh(banner: string, votes: Vote[]): void {
  if (!banner) return;
  const add = (type: DeviceType, weight: number) =>
    votes.push({ type, weight, source: 'ssh' });
  if (/(openssh|dropbear|sshd)/.test(banner)) {
    add('server', 0.5);
    add('workstation', 0.5);
  } else if (/(cisco)/.test(banner)) {
    add('router', 0.7);
    add('switch', 0.3);
  } else if (/(mikrotik)/.test(banner)) add('router', 0.9);
  else if (/(ubiquiti|unifi)/.test(banner)) add('ap', 0.8);
  else if (/(synology|qnap)/.test(banner)) add('nas', 0.9);
  else if (/(busybox)/.test(banner)) add('iot', 0.7); // embedded Linux
}

/** mDNS service types → category votes. */
function voteMdns(services: string[], votes: Vote[]): void {
  if (services.length === 0) return;
  const add = (type: DeviceType, weight: number) =>
    votes.push({ type, weight, source: 'mdns' });
  const s = services.join(' ');
  if (/_ipp|_printer/.test(s)) add('printer', 0.9);
  if (/_apple-mobdev|_companion-link/.test(s)) add('smartphone', 0.7);
  if (/_raop|_music/.test(s)) add('speaker', 0.7);
  if (/_googlecast|_hap|_airplay|_rsp/.test(s)) add('iot', 0.6);
  if (/_smb|_afp|_nfs/.test(s)) add('nas', 0.5);
  if (/_ssh/.test(s)) add('server', 0.5);
  if (/_workstation|_adisk/.test(s)) add('workstation', 0.6);
  if (/_device-info|_companion/.test(s)) add('iot', 0.5);
}

/** Extract a model string from sysDescr / HTTP header. */
function extractModel(sysDescr: string, httpServer: string): string {
  const both = `${sysDescr} ${httpServer}`;
  // Cisco: "... C2960X Software (C2960X-UNIVERSALK9-M) ..."
  // A hyphen before the model (e.g. EPSON WF-C5790) is NOT a Cisco model,
  // so exclude it with a negative lookbehind.
  const cisco = /(?<!-)(C\d{4}[A-Z0-9-]*|WS-C\d+[A-Z0-9-]*|ISR\d{4}[A-Z0-9-]*)/i.exec(both);
  if (cisco) return cisco[1]!;
  // UniFi: "Ubiquiti UniFi AP AC Pro" → UAP-AP-AC-Pro; "USW-Pro-24-PoE"
  const unifiAp = /UniFi (AP [A-Za-z0-9-]+)/i.exec(both);
  if (unifiAp) return `UAP-${unifiAp[1]!.replace(/\s+/g, '-')}`;
  const unifi = /(UAP-[A-Za-z0-9-]+|USW-[A-Za-z0-9-]+|USG-[A-Za-z0-9-]+)/i.exec(both);
  if (unifi) return unifi[1]!;
  // MikroTik: "MikroTik RouterOS 7.12 ... RB4011iGS+" / "RouterBOARD hAP ac2"
  const mikrotik = /(RB[A-Za-z0-9-]+|RouterBOARD [A-Za-z0-9]+|CRS\d+[A-Za-z0-9-]*)/i.exec(both);
  if (mikrotik) return mikrotik[1]!;
  // Synology: "Synology DSM 7.2.1-69057" / "DSM 7.2"
  const synology = /(DS\d{3,4}[a-z+]*|RS\d{3,4}[a-z+]*|FS\d{3,4}[a-z+]*)/i.exec(both);
  if (synology) return synology[1]!;
  // QNAP: "QNAP TS-453D" / "QTS 5.0"
  const qnap = /(TS-[A-Za-z0-9-]+)/i.exec(both);
  if (qnap) return qnap[1]!;
  // Dell: "Dell PowerEdge R740" / "iDRAC"
  const dell = /(PowerEdge [A-Za-z0-9]+|Precision [A-Za-z0-9]+)/i.exec(both);
  if (dell) return dell[1]!;
  // HP: "HP ProLiant DL380" / "HPE ProLiant"
  const hp = /(ProLiant [A-Za-z0-9]+)/i.exec(both);
  if (hp) return hp[1]!;
  // Printers: "EPSON WF-C5790" / "Brother HL-L8260CDW"
  const printer = /(EPSON [A-Za-z0-9-]+|Brother [A-Za-z0-9-]+|HP [A-Za-z0-9 -]+(?:LaserJet|DeskJet|OfficeJet)?|Lexmark [A-Za-z0-9-]+)/i.exec(both);
  if (printer) return printer[1]!.trim();
  // Hikvision: "HIKVISION DS-2CD2042WD-I"
  const hik = /(DS-[A-Za-z0-9-]+)/i.exec(both);
  if (hik) return hik[1]!;
  return '';
}

/** OS inference across all available signals. */
function inferOsFromSignals(input: ClassificationInput): string {
  const sys = (input.sysDescr ?? '').toLowerCase();
  const ssh = (input.sshBanner ?? '').toLowerCase();
  const http = (input.httpServer ?? '').toLowerCase();
  const vendor = (input.vendor ?? '').toLowerCase();
  if (/(cisco ios|ios xe|ios xr|nx-os)/.test(sys)) return 'Cisco IOS';
  if (/(routeros)/.test(sys)) return 'RouterOS';
  if (/(dsm\b)/.test(sys)) return 'Synology DSM';
  if (/(qts\b)/.test(sys)) return 'QNAP QTS';
  if (/(esxi|vmware)/.test(sys)) return 'VMware ESXi';
  if (/(linux|debian|ubuntu|centos|alpine|raspbian|openwrt)/.test(sys)) return 'Linux';
  if (/(darwin|macos)/.test(sys)) return 'macOS';
  if (/(windows)/.test(sys)) return 'Windows';
  if (/(android)/.test(sys)) return 'Android';
  if (/(freebsd)/.test(sys)) return 'FreeBSD';
  if (/(netbsd|openbsd)/.test(sys)) return 'BSD';
  if (/(openssh|sshd)/.test(ssh)) return 'Linux';
  if (/(synology|diskstation)/.test(http)) return 'Synology DSM';
  if (/(pfsense|opnsense)/.test(sys)) return 'FreeBSD';
  if (/(mikrotik)/.test(vendor)) return 'RouterOS';
  if (/(apple)/.test(vendor)) return 'macOS';
  return '';
}

function clamp(n: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, n));
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}
