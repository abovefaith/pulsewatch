import type { LookupAddress } from 'node:dns';
import { lookup as dnsLookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { isPublicAddress } from '../lib/ip-policy.ts';

export type Lookup = (hostname: string) => Promise<LookupAddress[]>;

const systemLookup: Lookup = (hostname) => dnsLookup(hostname, { all: true, verbatim: true });

export class BlockedTargetError extends Error {
  readonly code = 'EBLOCKED';

  constructor(hostname: string, address: string) {
    const target = hostname === address ? address : `${hostname} resolves to ${address}, which`;
    super(`${target} is a private or reserved address`);
    this.name = 'BlockedTargetError';
  }
}

export interface TargetGuardDeps {
  /** Turns the guard off, for self-hosted setups that monitor internal services. */
  allowPrivate: boolean;
  lookup?: Lookup;
}

/**
 * SSRF protection. Monitors and webhooks make the server send requests to
 * addresses that API users choose. Without this guard, a user could scan the
 * internal network or read cloud credentials from http://169.254.169.254.
 *
 * Checks happen on *resolved IP addresses*, not hostnames, because a public-looking
 * name can point anywhere (`localhost.example.com` → 127.0.0.1, or encodings such as
 * `0x7f.1` that the system resolver turns into 127.0.0.1).
 */
export class TargetGuard {
  readonly #allowPrivate: boolean;
  readonly #lookup: Lookup;

  constructor({ allowPrivate, lookup = systemLookup }: TargetGuardDeps) {
    this.#allowPrivate = allowPrivate;
    this.#lookup = lookup;
  }

  get allowPrivate(): boolean {
    return this.#allowPrivate;
  }

  /**
   * Resolves a hostname and returns an address that is safe to connect to.
   * Every record must be public: an attacker who controls DNS could otherwise
   * publish one public and one private record and hope the client picks the second.
   * Callers that connect to the returned address directly (TCP, TLS) are also
   * immune to DNS rebinding, because no second lookup happens.
   */
  async resolve(hostname: string): Promise<LookupAddress> {
    const host = hostname.replace(/^\[(.*)\]$/, '$1'); // URL hostnames keep IPv6 brackets
    const family = isIP(host);
    const addresses = family === 0 ? await this.#lookup(host) : [{ address: host, family }];

    const first = addresses[0];
    if (!first) throw new Error(`ENOTFOUND: ${host} has no addresses`);
    if (!this.#allowPrivate) {
      const unsafe = addresses.find((entry) => !isPublicAddress(entry.address));
      if (unsafe) throw new BlockedTargetError(host, unsafe.address);
    }
    return first;
  }

  /** Throws `BlockedTargetError` if the host is not allowed. Free when the guard is off. */
  async assertAllowed(hostname: string): Promise<void> {
    if (!this.#allowPrivate) await this.resolve(hostname);
  }

  /**
   * Validation for the API: returns why a URL is blocked, or `null` if it is allowed.
   * A hostname that does not resolve yet is accepted, because monitoring something
   * that is currently down is legitimate. Probes re-check on every run.
   */
  async reasonBlocked(url: string): Promise<string | null> {
    try {
      await this.assertAllowed(new URL(url).hostname);
      return null;
    } catch (error) {
      return error instanceof BlockedTargetError ? error.message : null;
    }
  }
}
