/**
 * MIB object identifiers used by link discovery, plus tiny OID-string
 * helpers. Split out of links.ts.
 */

/** LLDP-MIB OIDs. */
export const OID_LLDP_LOCAL_PORT = '1.0.8802.1.1.2.1.3.7.1.3'; // lldpLocalPortId
export const OID_LLDP_LOCAL_DESCR = '1.0.8802.1.1.2.1.3.7.1.4'; // lldpLocalPortDescr
export const OID_LLDP_REM_CHASSIS = '1.0.8802.1.1.2.1.4.1.1.5'; // lldpRemChassisId
export const OID_LLDP_REM_PORT = '1.0.8802.1.1.2.1.4.1.1.7'; // lldpRemPortId
export const OID_LLDP_REM_PORT_DESCR = '1.0.8802.1.1.2.1.4.1.1.8'; // lldpRemPortDescr
export const OID_LLDP_REM_SYSNAME = '1.0.8802.1.1.2.1.4.1.1.9'; // lldpRemSysName
export const OID_LLDP_REM_SYSDESCR = '1.0.8802.1.1.2.1.4.1.1.10'; // lldpRemSysDescr
export const OID_LLDP_REM_MANADDR = '1.0.8802.1.1.2.1.4.2.1.4'; // lldpRemManAddr

/** BRIDGE-MIB OIDs. */
export const OID_DOT1D_BASE_PORT_IFINDEX = '1.3.6.1.2.1.17.1.4.1.2'; // dot1dBasePortIfIndex
export const OID_DOT1D_TP_FDB_MAC = '1.3.6.1.2.1.17.4.3.1.1'; // dot1dTpFdbAddress
export const OID_DOT1D_TP_FDB_PORT = '1.3.6.1.2.1.17.4.3.1.2'; // dot1dTpFdbPort
export const OID_DOT1Q_TP_FDB_MAC = '1.3.6.1.2.1.17.7.1.2.2.1.1'; // dot1qTpFdbAddress (VLAN-aware switches)
export const OID_DOT1Q_TP_FDB_PORT = '1.3.6.1.2.1.17.7.1.2.2.1.2'; // dot1qTpFdbPort

/** IF-MIB OIDs. */
export const OID_IF_NAME = '1.3.6.1.2.1.31.1.1.1.1'; // ifName
export const OID_IF_HIGH_SPEED = '1.3.6.1.2.1.31.1.1.1.15'; // ifHighSpeed (Mbps)
export const OID_IF_TYPE = '1.3.6.1.2.1.2.2.1.3'; // ifType
export const OID_IF_SPEED = '1.3.6.1.2.1.2.2.1.5'; // ifSpeed (bps)
export const OID_IF_PHYS_ADDR = '1.3.6.1.2.1.2.2.1.6'; // ifPhysAddress
export const OID_IF_OPER_STATUS = '1.3.6.1.2.1.2.2.1.8'; // ifOperStatus

/** Extract the last numeric element of an OID. */
export function lastIndex(oid: string): string | undefined {
  const parts = oid.split('.');
  return parts[parts.length - 1];
}
