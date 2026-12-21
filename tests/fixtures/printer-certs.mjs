// Throw-away printer certificates and a local TLS server, standing in for a printer's port 8883 or 990.
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as tls from 'node:tls';

export const serial = '01P00A000000001';

export const haveOpenssl = (() => {
  try { execFileSync('openssl', ['version'], { stdio: 'ignore' }); return true; } catch { return false; }
})();

/** A test CA, a leaf for `serial` signed by it, a leaf with the wrong CN, and a leaf for `serial` from another CA. */
export function makePrinterCerts() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'printer-ca-test-'));
  const openssl = (...args) => execFileSync('openssl', args, { cwd: dir, stdio: 'ignore' });
  const ca = (name, cn) => openssl('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2',
    '-keyout', `${name}.key`, '-out', `${name}.crt`, '-subj', `/CN=${cn}`);
  const leaf = (name, cn, issuer) => {
    openssl('req', '-newkey', 'rsa:2048', '-nodes', '-keyout', `${name}.key`, '-out', `${name}.csr`, '-subj', `/CN=${cn}`);
    openssl('x509', '-req', '-in', `${name}.csr`, '-CA', `${issuer}.crt`, '-CAkey', `${issuer}.key`,
      '-set_serial', '1', '-days', '2', '-out', `${name}.crt`);
  };
  ca('ca', 'Test Printer CA');
  ca('other-ca', 'Other CA');
  leaf('good', serial, 'ca');
  leaf('wrong', '01P00A000000002', 'ca');
  leaf('stranger', serial, 'other-ca');
  const identity = (name) => ({ key: fs.readFileSync(path.join(dir, `${name}.key`)), cert: fs.readFileSync(path.join(dir, `${name}.crt`)) });
  return { dir, ca: path.join(dir, 'ca.crt'), otherCa: path.join(dir, 'other-ca.crt'), good: identity('good'), wrong: identity('wrong'), stranger: identity('stranger') };
}

/** A TLS server on 127.0.0.1 that closes each connection once the handshake is done. */
export async function tlsServer(identity) {
  const server = tls.createServer(identity, (socket) => socket.end());
  server.on('tlsClientError', () => {});
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return server;
}
