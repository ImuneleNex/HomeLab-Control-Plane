import { describe, expect, it } from 'vitest';
import { classifyDevice, DEVICE_TYPES } from '../../src/discovery/classify.js';

describe('device classifier', () => {
  it('exposes the 16 supported categories', () => {
    expect(DEVICE_TYPES).toHaveLength(16);
    expect(DEVICE_TYPES).toContain('router');
    expect(DEVICE_TYPES).toContain('switch');
    expect(DEVICE_TYPES).toContain('firewall');
    expect(DEVICE_TYPES).toContain('server');
    expect(DEVICE_TYPES).toContain('nas');
    expect(DEVICE_TYPES).toContain('workstation');
    expect(DEVICE_TYPES).toContain('laptop');
    expect(DEVICE_TYPES).toContain('smartphone');
    expect(DEVICE_TYPES).toContain('printer');
    expect(DEVICE_TYPES).toContain('ap');
    expect(DEVICE_TYPES).toContain('iot');
    expect(DEVICE_TYPES).toContain('camera');
    expect(DEVICE_TYPES).toContain('tv');
    expect(DEVICE_TYPES).toContain('speaker');
    expect(DEVICE_TYPES).toContain('vm');
    expect(DEVICE_TYPES).toContain('unknown');
  });

  it('classifies a MikroTik router via OUI vendor', () => {
    const r = classifyDevice({ vendor: 'MikroTik' });
    expect(r.deviceType).toBe('router');
    expect(r.typeSource).toBe('oui');
    expect(r.confidence).toBeGreaterThan(0);
  });

  it('classifies a Synology NAS via hostname', () => {
    const r = classifyDevice({ vendor: 'Synology', hostname: 'diskstation-nas' });
    expect(r.deviceType).toBe('nas');
    expect(r.confidence).toBeGreaterThan(0.5);
  });

  it('classifies a printer via sysDescr', () => {
    const r = classifyDevice({ sysDescr: 'EPSON WF-C5790 Series', vendor: 'EPSON' });
    expect(r.deviceType).toBe('printer');
    expect(r.model).toContain('WF-C5790');
  });

  it('classifies a Cisco switch via sysDescr and extracts the model', () => {
    const r = classifyDevice({
      vendor: 'Cisco',
      sysDescr: 'Cisco IOS Software, C2960X Software (C2960X-UNIVERSALK9-M), Version 15.2',
    });
    expect(r.deviceType).toBe('switch');
    expect(r.model).toContain('C2960X');
    expect(r.os).toBe('Cisco IOS');
  });

  it('classifies a UniFi access point via sysObjectID', () => {
    const r = classifyDevice({
      sysObjectID: '1.3.6.1.4.1.41112.1.6.1',
      sysDescr: 'Ubiquiti UniFi AP AC Pro',
    });
    expect(r.deviceType).toBe('ap');
    expect(r.model).toContain('UAP');
  });

  it('classifies a smartphone via mDNS service', () => {
    const r = classifyDevice({ mdnsServices: ['_apple-mobdev2._tcp', '_companion-link._tcp'] });
    expect(r.deviceType).toBe('smartphone');
    expect(r.typeSource).toBe('mdns');
  });

  it('classifies a camera via vendor', () => {
    const r = classifyDevice({ vendor: 'Hikvision', hostname: 'front-door-cam' });
    expect(r.deviceType).toBe('camera');
  });

  it('classifies a firewall via hostname', () => {
    const r = classifyDevice({ vendor: 'Fortinet', hostname: 'fw-edge-01' });
    expect(r.deviceType).toBe('firewall');
  });

  it('classifies a VM via sysDescr', () => {
    const r = classifyDevice({ sysDescr: 'VMware ESXi 7.0 build-1234', vendor: 'VMware' });
    expect(r.deviceType).toBe('vm');
  });

  it('classifies a laptop via hostname', () => {
    const r = classifyDevice({ vendor: 'Apple', hostname: 'macbook-pro-15' });
    expect(r.deviceType).toBe('laptop');
  });

  it('classifies an SSH server via banner', () => {
    const r = classifyDevice({ sshBanner: 'SSH-2.0-OpenSSH_9.2p1 Debian' });
    expect(r.deviceType).toBe('server');
    expect(r.typeSource).toBe('ssh');
    expect(r.os).toBe('Linux');
  });

  it('classifies a smart TV via hostname (not as plain iot)', () => {
    const r = classifyDevice({ vendor: 'Samsung', hostname: 'livingroom-tv' });
    expect(r.deviceType).toBe('tv');
    expect(r.typeSource).toBe('hostname');
    expect(r.confidence).toBeGreaterThan(0.5);
  });

  it('classifies a smart TV via sysDescr (webOS/Tizen)', () => {
    const r = classifyDevice({ sysDescr: 'LG webOS TV UM7300 03.20.10' });
    expect(r.deviceType).toBe('tv');
    expect(r.typeSource).toBe('snmp_sysdescr');
  });

  it('classifies a Yandex Station via hostname', () => {
    const r = classifyDevice({ hostname: 'yandex-station-kitchen' });
    expect(r.deviceType).toBe('speaker');
    expect(r.typeSource).toBe('hostname');
  });

  it('classifies an Apple HomePod via hostname', () => {
    const r = classifyDevice({ vendor: 'Apple', hostname: 'homepod-living' });
    expect(r.deviceType).toBe('speaker');
    expect(r.confidence).toBeGreaterThan(0.3);
  });

  it('classifies a speaker via mDNS audio service', () => {
    const r = classifyDevice({ mdnsServices: ['_raop._tcp', '_airplay._tcp'] });
    expect(r.deviceType).toBe('speaker');
    expect(r.typeSource).toBe('mdns');
  });

  it('returns unknown with zero confidence when no evidence', () => {
    const r = classifyDevice({});
    expect(r.deviceType).toBe('unknown');
    expect(r.confidence).toBe(0);
    expect(r.typeSource).toBe('unknown');
  });

  it('never reports confidence 1 for a single weak signal', () => {
    const r = classifyDevice({ vendor: 'Samsung' });
    expect(r.confidence).toBeLessThan(1);
  });
});
