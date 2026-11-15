/**
 * Minimal type declarations for the pure-JS `net-snmp` package
 * (the upstream package ships without types).
 */
declare module 'net-snmp' {
  export interface SessionOptions {
    timeout?: number;
    retries?: number;
    timeouts?: number[];
    transport?: string;
  }

  export interface V3Options extends SessionOptions {
    authProtocol?: unknown;
    authKey?: string;
    privProtocol?: unknown;
    privKey?: string;
  }

  export interface Var {
    oid: string;
    type: number;
    value: unknown;
  }

  export function createSession(
    host: string,
    community: string,
    options?: SessionOptions,
  ): SnmpSession;

  export function createV3Session(
    host: string,
    user: string,
    options?: V3Options,
  ): SnmpSession;

  export const AuthProtocol: Record<string, unknown>;
  export const PrivProtocol: Record<string, unknown>;

  export interface SnmpSession {
    get(
      oids: string[],
      callback: (error: Error | null, vars?: Var[]) => void,
    ): void;
    close(): void;
  }
}
