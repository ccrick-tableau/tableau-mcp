import { z } from 'zod';

import { SiteRole } from '../../../sdks/tableau/types/user.js';
import { WebMcpServer } from '../../../server.web.js';
import { WebTool } from '../tool.js';
import { captureDisabled, useCaptureApi } from './captureAccess.js';

const paramsSchema = z.strictObject({});

export function getListCaptureConnectorsTool(server: WebMcpServer): WebTool<typeof paramsSchema> {
  const tool: WebTool<typeof paramsSchema> = new WebTool({
    server,
    name: 'tdp-list-capture-connectors',
    minRequiredRole: SiteRole.VIEWER,
    disabled: captureDisabled,
    description:
      'Reads the current connector catalog from Tableau and returns the connectors available for capture. Use when the user needs to choose a connector.',
    paramsSchema,
    annotations: {
      title: 'List Capture Connectors',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    callback: async (_args, extra) =>
      tool.logAndExecute({
        extra,
        args: {},
        callback: () =>
          useCaptureApi(extra, async (methods, siteId) => {
            const connectors = await methods.list(siteId);
            return {
              connectors: connectors
                .filter(({ captureSupported }) => captureSupported !== false)
                .map(({ connectorId, caption, captureSupported }) => ({
                  connectorId,
                  displayName: caption.replace(/[\p{Cc}\p{Cf}]/gu, '').trim() || connectorId,
                  ...(captureSupported === undefined ? {} : { captureSupported }),
                })),
            };
          }),
        constrainSuccessResult: (result) => ({ type: 'success', result }),
      }),
  });
  return tool;
}
