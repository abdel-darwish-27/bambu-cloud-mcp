import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { FleetManager } from "../fleet-manager.js";
import * as ftp from "../ftp-client.js";
import * as fs from "fs";
import * as path from "path";
import { downloadsDir, realFileWithExt, safeFileName } from "../local-files.js";

/** local_path is accepted only as a bare file name (file_name wins); anything with a path is refused. */
export function legacyFileName(fileName: string | undefined, localPath: string | undefined): string | undefined {
  if (fileName !== undefined || localPath === undefined) return fileName;
  return safeFileName(localPath);
}

export function downloadTarget(remotePath: string, fileName?: string): string {
  return path.join(downloadsDir(), safeFileName(fileName ?? path.posix.basename(remotePath)));
}

export function registerFileTools(
  server: McpServer,
  fleet: FleetManager,
): void {
  server.tool(
    "list_files",
    "List files on a printer's SD card via FTP. Shows cached print files, timelapse videos, etc.",
    {
      printer: z
        .string()
        .optional()
        .describe("Printer ID, 'all', or omit for single printer"),
      path: z
        .string()
        .optional()
        .describe(
          "Remote directory path to list. Default: '/' (SD card root). Common paths: '/', '/timelapse/', '/cache/'",
        ),
    },
    async ({ printer, path: remotePath }) => {
      const dir = remotePath || "/";
      const printers = fleet.resolvePrinters(printer);

      const results = await Promise.allSettled(
        printers.map(async (conn) => {
          const files = await ftp.listFiles(
            conn.config.host,
            conn.config.accessCode,
            dir,
          );

          if (files.length === 0) {
            return printers.length > 1
              ? `[${conn.config.name || conn.config.id}] No files found in ${dir}`
              : `No files found in ${dir}`;
          }

          const header =
            printers.length > 1
              ? `### ${conn.config.name || conn.config.id} — ${dir}\n`
              : `### Files in ${dir}\n`;

          const rows = files.map((f) => {
            const sizeStr =
              f.type === "directory"
                ? "<DIR>"
                : formatSize(f.size);
            return `| ${f.name} | ${sizeStr} | ${f.date} | ${f.type} |`;
          });

          return `${header}| Name | Size | Modified | Type |\n|------|------|----------|------|\n${rows.join("\n")}`;
        }),
      );

      const text = results
        .map((r, i) =>
          r.status === "fulfilled"
            ? r.value
            : `[${printers[i].config.name || printers[i].config.id}] Error: ${(r as PromiseRejectedResult).reason?.message || r.reason}`,
        )
        .join("\n\n");

      return { content: [{ type: "text" as const, text }] };
    },
  );

  server.tool(
    "upload_file",
    "Upload a local file to a printer's SD card via FTP. Supports .3mf, .gcode files. Use start_print after uploading to begin printing.",
    {
      printer: z
        .string()
        .optional()
        .describe("Printer ID, 'all', or omit for single printer"),
      local_path: z
        .string()
        .describe("Absolute path to the local file to upload"),
      remote_path: z
        .string()
        .optional()
        .describe(
          "Remote path on printer. Default: '/<filename>' (SD card root)",
        ),
    },
    async ({ printer, local_path, remote_path }) => {
      let real: string;
      try {
        real = realFileWithExt(local_path, [".3mf", ".gcode", ".stl"]);
      } catch (err: any) {
        return { content: [{ type: "text" as const, text: err.message }] };
      }

      return fleet.executeOnPrinters(printer, async (conn) => {
        await ftp.uploadFile(
          conn.config.host,
          conn.config.accessCode,
          real,
          remote_path || `/${path.basename(local_path)}`,
        );
        const filename = path.basename(local_path);
        return `Uploaded ${filename} to ${conn.config.name || conn.config.id}.`;
      });
    },
  );

  server.tool(
    "delete_file",
    "Delete a file from a printer's SD card via FTP.",
    {
      printer: z
        .string()
        .optional()
        .describe("Printer ID, 'all', or omit for single printer"),
      remote_path: z
        .string()
        .describe("Path of the file to delete on the printer (e.g. '/model.3mf')"),
    },
    async ({ printer, remote_path }) => {
      if (remote_path.includes("..")) {
        return {
          content: [
            {
              type: "text" as const,
              text: "Path traversal not allowed.",
            },
          ],
        };
      }

      return fleet.executeOnPrinters(printer, async (conn) => {
        await ftp.deleteFile(
          conn.config.host,
          conn.config.accessCode,
          remote_path,
        );
        return `Deleted ${remote_path}.`;
      });
    },
  );

  server.tool(
    "download_file",
    "Download a file from a printer's SD card to your local machine via FTP.",
    {
      printer: z
        .string()
        .optional()
        .describe("Printer ID (cannot use 'all' for downloads)"),
      remote_path: z
        .string()
        .describe("Path of the file on the printer (e.g. '/model.3mf')"),
      file_name: z
        .string()
        .optional()
        .describe(
          "Name to save as (default: the remote file's name). Files are saved in ~/.bambu-mcp/work/downloads (BAMBU_WORK_DIR; override the folder with BAMBU_DOWNLOAD_DIR).",
        ),
      local_path: z
        .string()
        .optional()
        .describe("Deprecated: use file_name. A bare file name is treated as file_name; a path returns an error, because downloads always go to the downloads folder."),
    },
    async ({ printer, remote_path, file_name, local_path }) => {
      const text = (t: string) => ({ content: [{ type: "text" as const, text: t }] });
      try {
        file_name = legacyFileName(file_name, local_path);
      } catch {
        return text(`local_path must be a plain file name, not a path. Downloads are saved in ${path.resolve(downloadsDir())}; use file_name to choose the name.`);
      }
      if (remote_path.includes("..")) return text("Path traversal not allowed.");
      let target: string;
      try {
        target = downloadTarget(remote_path, file_name);
      } catch (err: any) {
        return text(err.message);
      }

      const printers = fleet.resolvePrinters(printer);
      if (printers.length > 1) {
        return {
          content: [
            {
              type: "text" as const,
              text: "Download only works with a single printer. Specify a printer ID.",
            },
          ],
        };
      }

      const conn = printers[0];
      try {
        fs.mkdirSync(downloadsDir(), { recursive: true, mode: 0o700 });
        const saved = await ftp.downloadFile(
          conn.config.host,
          conn.config.accessCode,
          remote_path,
          target,
          { replace: true },
        );
        return text(`Downloaded ${remote_path} to ${path.resolve(saved)}.`);
      } catch (err: any) {
        return {
          content: [
            {
              type: "text" as const,
              text: `Download failed: ${err.message}`,
            },
          ],
        };
      }
    },
  );
}

function formatSize(bytes: number): string {
  if (bytes === 0) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  const i = Math.floor(Math.log(bytes) / Math.log(1024));
  const size = (bytes / Math.pow(1024, i)).toFixed(i > 0 ? 1 : 0);
  return `${size} ${units[i]}`;
}
