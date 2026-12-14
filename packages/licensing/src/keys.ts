import type { TrustedKey } from "./licence.js";

/**
 * The public keys whose licences the app accepts. Empty until the licence service (#28) has
 * its signing key: then add its public key here (from `generateSigningKey`) and keep the private
 * key in the service's secret store, never in this repository. Old keys stay listed, so
 * licences already sold keep working after a key change.
 */
export const TRUSTED_KEYS: readonly TrustedKey[] = [];

/**
 * Whether paid functionality is locked on remote databases without a licence. Off until
 * licences can be bought (#28): locking earlier would take features away with no way to get
 * them back. Turn it on together with adding the first key above.
 */
export const LICENCES_ON_SALE = false;
