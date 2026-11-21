import { describe, expect, it } from 'vitest';
import {
  parseLldpNeighbors,
  parseBridgeFdb,
  matchLldpLinks,
  matchMacLinks,
  type LldpNeighbor,
  type BridgeFdbEntry,
} from '../../src/discovery/links.js';

// Realistic LLDP-MIB OIDs. Remote-table rows are indexed by
// lldpRemTimeMark . lldpRemLocalPortNum . lldpRemIndex (the last 3 elements);
// lldpRemManAddr rows add addrSubtype.addr (5 trailing elements total).
const LOCAL_PORT = '1.0.8802.1.1.2.1.3.7.1.3.1'; // lldpLocPortNum = 1
const LOCAL_DESCR = '1.0.8802.1.1.2.1.3.7.1.4.1';
const REM_CHASSIS = '1.0.8802.1.1.2.1.4.1.1.5.0.1.1'; // timeMark=0, localPortNum=1, remIndex=1
const REM_PORT = '1.0.8802.1.1.2.1.4.1.1.7.0.1.1';
const REM_PORT_DESCR = '1.0.8802.1.1.2.1.4.1.1.8.0.1.1';
const REM_SYSNAME = '1.0.8802.1.1.2.1.4.1.1.9.0.1.1';
const REM_SYSDESCR = '1.0.8802.1.1.2.1.4.1.1.10.0.1.1';
const REM_MANADDR_V4 = '1.0.8802.1.1.2.1.4.2.1.4.0.1.1.1.192.168.1.67'; // subtype 1 → IPv4

describe('LLDP neighbor parsing (P0-1)', () => {
  it('parses one neighbor with a fully decoded IPv4 management address', () => {
    const neighbors = parseLldpNeighbors(
      [{ oid: LOCAL_PORT, value: 'eth0' }],
      [{ oid: LOCAL_DESCR, value: 'Ethernet0' }],
      [{ oid: REM_CHASSIS, value: '00:11:22:33:44:55' }],
      [{ oid: REM_PORT, value: 'port1' }],
      [{ oid: REM_PORT_DESCR, value: 'GigabitEthernet1/0/1' }],
      [{ oid: REM_SYSNAME, value: 'router-01' }],
      [{ oid: REM_SYSDESCR, value: 'RouterOS' }],
      [{ oid: REM_MANADDR_V4, value: '' }],
    );
    expect(neighbors).toHaveLength(1);
    const n = neighbors[0]!;
    expect(n.localPortId).toBe('eth0');
    expect(n.localPortDescr).toBe('Ethernet0');
    expect(n.remoteChassisId).toBe('00:11:22:33:44:55');
    expect(n.remotePortId).toBe('port1');
    expect(n.remotePortDescr).toBe('GigabitEthernet1/0/1');
    expect(n.remoteSysName).toBe('router-01');
    expect(n.remoteSysDescr).toBe('RouterOS');
    expect(n.remoteManAddr).toBe('192.168.1.67');
  });

  it('decodes IPv6 management addresses from the OID suffix', () => {
    // subtype 2 → 16 octets: fe80::1
    const oid6 =
      '1.0.8802.1.1.2.1.4.2.1.4.0.1.1.2.254.128.0.0.0.0.0.0.0.0.0.0.0.0.0.1';
    const neighbors = parseLldpNeighbors(
      [{ oid: LOCAL_PORT, value: 'eth0' }],
      [],
      [{ oid: REM_CHASSIS, value: '00:11:22:33:44:55' }],
      [],
      [],
      [{ oid: REM_SYSNAME, value: 'router-01' }],
      [],
      [{ oid: oid6, value: '' }],
    );
    expect(neighbors).toHaveLength(1);
    expect(neighbors[0]!.remoteManAddr).toBe('fe80::1');
  });

  it('returns [] for an empty remote table', () => {
    const neighbors = parseLldpNeighbors([], [], [], [], [], [], [], []);
    expect(neighbors).toEqual([]);
  });

  it('ignores phantom rows that share a local port but have no data', () => {
    // A remote row keyed the same as before but with an empty value must not
    // fabricate a neighbor.
    const neighbors = parseLldpNeighbors(
      [{ oid: LOCAL_PORT, value: 'eth0' }],
      [],
      [{ oid: REM_CHASSIS, value: '' }],
      [],
      [],
      [{ oid: REM_SYSNAME, value: '' }],
      [],
      [],
    );
    expect(neighbors).toHaveLength(0);
  });

  it('skips remote entries without a matching local port', () => {
    // remote row exists but lldpLocPortNum=9 has no lldpLocalPortId entry
    // (the remote key is timeMark.localPortNum.remIndex = 0.9.2).
    const neighbors = parseLldpNeighbors(
      [{ oid: LOCAL_PORT, value: 'eth0' }], // local port 1 only
      [],
      [{ oid: REM_CHASSIS.replace(/\.0\.1\.1$/, '.0.9.2'), value: '00:11:22:33:44:55' }],
      [],
      [],
      [{ oid: REM_SYSNAME.replace(/\.0\.1\.1$/, '.0.9.2'), value: 'x' }],
      [],
      [],
    );
    expect(neighbors).toHaveLength(0);
  });
});

describe('FDB parsing (P0-2)', () => {
  const MAC_OID = '1.3.6.1.2.1.17.4.3.1.1.0.163.150.42.1.2'; // 00a3962a0102
  const PORT_OID = '1.3.6.1.2.1.17.4.3.1.2.0.163.150.42.1.2';
  const DOT1Q_MAC_OID = '1.3.6.1.2.1.17.7.1.2.2.1.1.10.0.163.150.42.1.2'; // vlanId prefix
  const DOT1Q_PORT_OID = '1.3.6.1.2.1.17.7.1.2.2.1.2.10.0.163.150.42.1.2';
  const IFINDEX_OID = '1.3.6.1.2.1.17.1.4.1.2.5'; // port 5 → ifIndex
  const IFNAME_OID = '1.3.6.1.2.1.31.1.1.1.1.5'; // ifIndex 5 → 'GigabitEthernet1/0/5'

  it('extracts the 6-octet MAC key and joins it with the port', () => {
    const entries = parseBridgeFdb(
      [{ oid: MAC_OID, value: '' }],
      [{ oid: PORT_OID, value: '5' }],
      [{ oid: IFINDEX_OID, value: '5' }],
      [{ oid: IFNAME_OID, value: 'GigabitEthernet1/0/5' }],
    );
    expect(entries).toHaveLength(1);
    const e = entries[0]!;
    expect(e.mac).toBe('00a3962a0102');
    expect(e.port).toBe(5);
    expect(e.ifIndex).toBe(5);
    expect(e.ifName).toBe('GigabitEthernet1/0/5');
  });

  it('parses the VLAN-aware dot1q table with the same 6-octet key', () => {
    const entries = parseBridgeFdb(
      [{ oid: DOT1Q_MAC_OID, value: '' }],
      [{ oid: DOT1Q_PORT_OID, value: '3' }],
      [{ oid: IFINDEX_OID.replace(/\.5$/, '.3'), value: '3' }],
      [{ oid: IFNAME_OID.replace(/\.5$/, '.3'), value: 'Ethernet1/0/3' }],
    );
    expect(entries).toHaveLength(1);
    expect(entries[0]!.mac).toBe('00a3962a0102');
    expect(entries[0]!.port).toBe(3);
    expect(entries[0]!.ifName).toBe('Ethernet1/0/3');
  });

  it('drops malformed OIDs instead of crashing', () => {
    // MAC octet 999 is out of range → the 6-octet key is invalid for both the
    // MAC row and its port row, so no entry is produced.
    const entries = parseBridgeFdb(
      [{ oid: '1.3.6.1.2.1.17.4.3.1.1.0.163.999.42.1.2', value: '' }],
      [{ oid: '1.3.6.1.2.1.17.4.3.1.2.0.163.999.42.1.2', value: '5' }],
      [],
      [],
    );
    expect(entries).toEqual([]);
  });

  it('returns [] when the port row is missing', () => {
    const entries = parseBridgeFdb(
      [{ oid: MAC_OID, value: '' }],
      [],
      [],
      [],
    );
    expect(entries).toEqual([]);
  });
});

describe('link matching', () => {
  const inventory = [
    { ip: '192.168.1.1', mac: '00:11:22:33:44:55', hostname: 'router-01', name: 'Router' },
    { ip: '192.168.1.67', mac: 'aa:bb:cc:dd:ee:ff', hostname: 'nas-01', name: 'NAS' },
  ];

  it('matches LLDP neighbors by management address', () => {
    const n: LldpNeighbor = {
      localPortId: 'eth0',
      localPortDescr: 'Ethernet0',
      remoteChassisId: 'aa:bb:cc:dd:ee:ff',
      remotePortId: 'port1',
      remotePortDescr: '',
      remoteSysName: '',
      remoteSysDescr: '',
      remoteManAddr: '192.168.1.67',
    };
    const candidates = matchLldpLinks(new Map([['192.168.1.1', [n]]]), inventory);
    expect(candidates).toHaveLength(1);
    expect(candidates[0]!.sourceIp).toBe('192.168.1.1');
    expect(candidates[0]!.targetIp).toBe('192.168.1.67');
    expect(candidates[0]!.kind).toBe('lldp');
    expect(candidates[0]!.confidence).toBeGreaterThan(0);
  });

  it('matches FDB entries by MAC', () => {
    const fdb: BridgeFdbEntry[] = [
      { mac: 'aabbccddeeff', port: 5, ifIndex: 5, ifName: 'GigabitEthernet1/0/5' },
    ];
    const candidates = matchMacLinks(new Map([['192.168.1.1', fdb]]), inventory);
    expect(candidates).toHaveLength(1);
    expect(candidates[0]!.sourceIp).toBe('192.168.1.1');
    expect(candidates[0]!.targetIp).toBe('192.168.1.67');
    expect(candidates[0]!.kind).toBe('snmp');
  });

  it('never matches a device against itself', () => {
    const fdb: BridgeFdbEntry[] = [
      { mac: '001122334455', port: 5, ifIndex: 5, ifName: 'x' }, // router's own MAC
    ];
    const candidates = matchMacLinks(new Map([['192.168.1.1', fdb]]), inventory);
    expect(candidates).toHaveLength(0);
  });
});
