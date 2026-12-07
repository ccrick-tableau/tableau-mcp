import { z } from 'zod';

import type { CaptureSnapshot } from '../../../sdks/tableau/apis/credentialCaptureApi.js';
import { SiteRole } from '../../../sdks/tableau/types/user.js';
import { WebMcpServer } from '../../../server.web.js';
import { WebTool } from '../tool.js';
import { captureDisabled, getTableauCaptureUrl, useCaptureApi } from './captureAccess.js';

const paramsSchema = z.strictObject({
  includePending: z
    .boolean()
    .default(false)
    .describe('Also include unfinished captures with a usable link to complete them in Tableau.'),
});

type AvailableCapture = {
  captureId: string;
  connectorId: string;
  captureMode?: CaptureSnapshot['captureMode'];
} & ({ status: 'ready' } | { status: 'awaiting_user'; expiresAt: string; launchUrl: string });

export function getListCredentialCapturesTool(server: WebMcpServer): WebTool<typeof paramsSchema> {
  const tool: WebTool<typeof paramsSchema> = new WebTool({
    server,
    name: 'tdp-list-credential-captures',
    minRequiredRole: SiteRole.VIEWER,
    disabled: captureDisabled,
    description:
      'Lists ready credential captures for the current Tableau user and site. Set includePending to true to also find captures the user can complete in their browser. Each pending capture has a Tableau link and deadline. Use tdp-get-credential-capture with the same ID after the user returns.',
    paramsSchema,
    annotations: {
      title: 'List Credential Captures',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    callback: async ({ includePending }, extra) =>
      tool.logAndExecute({
        extra,
        args: { includePending },
        callback: () =>
          useCaptureApi(extra, async (methods, siteId) => {
            const records = await methods.listCaptures(siteId);
            const captures: AvailableCapture[] = [];
            for (const {
              captureId,
              connectorId,
              status,
              expiresAt,
              launchUrl,
              captureMode,
            } of records) {
              const summary = { captureId, connectorId, ...(captureMode ? { captureMode } : {}) };
              if (status === 'ready') {
                captures.push({ ...summary, status });
              } else if (includePending && status === 'awaiting_user' && expiresAt && launchUrl) {
                const url = getTableauCaptureUrl(
                  launchUrl,
                  extra.config.server,
                  extra.config.tdpCaptureApi,
                );
                if (url) {
                  captures.push({ ...summary, status, expiresAt, launchUrl: url });
                }
              }
            }
            return { captures };
          }),
        constrainSuccessResult: (result) => ({ type: 'success', result }),
      }),
  });
  return tool;
}
