import { Client } from "basic-ftp";
import type { FileInfo } from "./types.js";
import * as path from "path";
import { writeFileAtomic } from "./local-files.js";
import { printerTlsOptions, tlsFailureHint } from "./printer-ca.js";

/** The printer's FTPS endpoint. `port` is only for tests: printers listen on 990. */
export interface FtpPrinter {
  host: string;
  accessCode: string;
  serialNumber: string;
  port?: number;
}

export async function withFtpClient<T>(
  printer: FtpPrinter,
  fn: (client: Client) => Promise<T>,
): Promise<T> {
  const client = new Client();
  client.ftp.verbose = false;
  try {
    await client.access({
      host: printer.host,
      port: printer.port ?? 990,
      user: "bblp",
      password: printer.accessCode,
      secure: "implicit",
      secureOptions: printerTlsOptions(printer.serialNumber),
    });
    return await fn(client);
  } catch (err) {
    const msg = tlsFailureHint(err as Error);
    throw msg === (err as Error).message ? err : new Error(msg, { cause: err });
  } finally {
    client.close();
  }
}

export async function listFiles(
  printer: FtpPrinter,
  remotePath: string = "/",
): Promise<FileInfo[]> {
  return withFtpClient(printer, async (client) => {
    const list = await client.list(remotePath);
    return list.map((f) => ({
      name: f.name,
      size: f.size,
      date: f.modifiedAt?.toISOString() || f.rawModifiedAt || "",
      type: f.isDirectory ? ("directory" as const) : ("file" as const),
    }));
  });
}

export async function uploadFile(
  printer: FtpPrinter,
  localPath: string,
  remotePath?: string,
): Promise<void> {
  const remote = remotePath || `/${path.basename(localPath)}`;
  return withFtpClient(printer, async (client) => {
    await client.uploadFrom(localPath, remote);
  });
}

export async function deleteFile(
  printer: FtpPrinter,
  remotePath: string,
): Promise<void> {
  return withFtpClient(printer, async (client) => {
    await client.remove(remotePath);
  });
}

export async function downloadWith(
  client: { downloadTo(local: string, remote: string): Promise<unknown> },
  remotePath: string,
  localPath: string,
  opts?: { replace?: boolean },
): Promise<string> {
  return writeFileAtomic(localPath, async (tmp) => { await client.downloadTo(tmp, remotePath); }, { replace: opts?.replace ?? false });
}

export async function downloadFile(
  printer: FtpPrinter,
  remotePath: string,
  localPath: string,
  opts?: { replace?: boolean },
): Promise<string> {
  return withFtpClient(printer, (client) => downloadWith(client, remotePath, localPath, opts));
}
