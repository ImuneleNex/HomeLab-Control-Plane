/**
 * Physical link discovery over SNMP:
 *  - LLDP-MIB (IEEE 802.1AB) — direct neighbor records (remote chassis/port/sysName)
 *  - BRIDGE-MIB / Q-BRIDGE-MIB — forwarding database (MAC → port) of switches
 *
 * Discovery never fabricates links: only records backed by actual SNMP data
 * are emitted, and every candidate carries a confidence level and the kind
 * of evidence that produced it ('lldp' | 'snmp').
 *
 * This module is the stable public entry point; the implementation lives in
 * focused siblings:
 *  - links.types.ts  — shared interfaces (candidates, neighbors, FDB entries…)
 *  - links.oids.ts   — MIB object identifiers + OID-string helpers
 *  - links.snmp.ts   — session creation, walk/get helpers, test seam
 *  - links.lldp.ts   — LLDP neighbor discovery + row parser
 *  - links.fdb.ts    — bridge FDB + IF-MIB interface table discovery
 *  - links.match.ts  — inventory matching → link candidates
 */

export * from './links.types.js';
export * from './links.oids.js';
export * from './links.snmp.js';
export * from './links.lldp.js';
export * from './links.fdb.js';
export * from './links.match.js';
