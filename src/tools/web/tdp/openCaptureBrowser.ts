import { execFile } from 'node:child_process';
import { win32 } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);

/** Requests the Windows default browser for a launch URL already verified by the start tool. */
export async function openCaptureBrowser(launchUrl: string): Promise<boolean> {
  const windowsDir = process.env.SystemRoot;
  if (process.platform !== 'win32' || !windowsDir) {
    return false;
  }

  try {
    await run(
      win32.join(windowsDir, 'System32', 'rundll32.exe'),
      ['url.dll,FileProtocolHandler', launchUrl],
      { timeout: 5_000, windowsHide: true },
    );
    return true;
  } catch {
    // Launcher errors can include the full URL. Report the manual fallback without logging it.
    return false;
  }
}
