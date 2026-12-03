import { loadPrivateKey, openTunnel, type SshLogin } from "@tessera/ssh";
import type { KnownHosts } from "../storage/known-hosts";
import type { TunnelOpener } from "./session-manager";

/**
 * Opens SSH tunnels for the session manager: logs in with the key file
 * (the secret is then its passphrase) or the password, and only to servers
 * whose host key the user trusts.
 */
export function sshTunnels(knownHosts: KnownHosts): TunnelOpener {
  return async (ssh, secret, target) => {
    const login: SshLogin = { host: ssh.host, port: ssh.port, username: ssh.username };
    if (ssh.privateKeyPath) {
      login.privateKey = await loadPrivateKey(ssh.privateKeyPath, secret || undefined);
      if (secret) login.passphrase = secret;
    } else if (secret !== undefined) {
      login.password = secret;
    }
    return openTunnel({ login, target, verifyHostKey: knownHosts.verify });
  };
}
