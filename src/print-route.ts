/**
 * How a print job reaches the printer's storage, decided from a fresh printer report.
 *
 * The local route (start_local_print_with_record) uploads the 3MF over FTPS to the SD card. A printer
 * without an SD card refuses that upload and the plugin returns -2130 (UPLOAD_FTP_FAILED). Printers that
 * can print from internal eMMC (Studio's MachineObject: fun2 bit 0, e.g. the X2D) take the job through
 * Bambu's cloud instead, which is what Bambu Studio does for them. Off the LAN only the cloud route can work.
 */
export type PrintRoute = { emmc: boolean; cloud: boolean } | { error: string };

export function printRoute(status: any, offLan = false): PrintRoute {
  if (status?.sdcard !== false) return { emmc: false, cloud: offLan };
  if (emmcPrintSupported(status?.fun2)) return { emmc: true, cloud: true };
  return { error: "The printer reports no SD card, and support for printing from internal storage is unknown or absent. Insert an SD card. Nothing was submitted." };
}

/** Studio's MachineObject uses fun2 bit 0 for eMMC print support. Undefined when fun2 is missing or malformed. */
export function emmcPrintSupported(fun2: unknown): boolean | undefined {
  const flags = hexDigit(fun2, 0);
  return flags === undefined ? undefined : (flags & 1) === 1;
}

/** The hex digit `offset` places from the right of a firmware flag string such as fun2. */
export function hexDigit(value: unknown, offset: number): number | undefined {
  if (typeof value !== "string") return;
  const digits = value.trim().replace(/^0x/i, "");
  if (digits.length <= offset || !/^[0-9a-f]+$/i.test(digits)) return;
  return parseInt(digits[digits.length - 1 - offset], 16);
}
