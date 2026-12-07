import { z } from 'zod';

import { luidSchema } from '../../../sdks/routeSafety/ids.js';
import { SiteRole } from '../../../sdks/tableau/types/user.js';
import { WebMcpServer } from '../../../server.web.js';
import { WebTool } from '../tool.js';
import { captureDisabled, useCaptureApi } from './captureAccess.js';

const paramsSchema = z.strictObject({
  captureId: luidSchema.describe(
    'Exact temporary capture ID returned by tdp-start-credential-capture.',
  ),
});

export function getGetCredentialCaptureTool(server: WebMcpServer): WebTool<typeof paramsSchema> {
  const tool: WebTool<typeof paramsSchema> = new WebTool({
    server,
    name: 'tdp-get-credential-capture',
    minRequiredRole: SiteRole.VIEWER,
    disabled: captureDisabled,
    description:
      'Checks the exact Tableau capture once when the user returns from the browser. Ready means Tableau completed the flow. Report a demo_receipt as a demo receipt. The capture ID is temporary and cannot be used as a Tableau data source or connection ID.',
    paramsSchema,
    annotations: {
      title: 'Get Credential Capture Status',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    callback: async ({ captureId }, extra) =>
      tool.logAndExecute({
        extra,
        args: { captureId: '[redacted]' },
        callback: () =>
          useCaptureApi(extra, async (methods, siteId) => {
            const capture = await methods.get(siteId, captureId);
            if (capture.captureId.toLowerCase() !== captureId.toLowerCase()) {
              throw new Error('Unexpected ID in capture response');
            }
            const { connectorId, status, expiresAt, captureMode } = capture;
            return {
              captureId: capture.captureId,
              connectorId,
              status,
              ...(captureMode ? { captureMode } : {}),
              ...(status === 'awaiting_user' && expiresAt ? { expiresAt } : {}),
            };
          }),
        constrainSuccessResult: (result) => ({ type: 'success', result }),
      }),
  });
  return tool;
}
