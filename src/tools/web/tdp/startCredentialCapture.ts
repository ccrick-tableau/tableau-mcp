import { z } from 'zod';

import { luidSchema } from '../../../sdks/routeSafety/ids.js';
import { captureConnectorIdSchema } from '../../../sdks/tableau/apis/credentialCaptureApi.js';
import { SiteRole } from '../../../sdks/tableau/types/user.js';
import { WebMcpServer } from '../../../server.web.js';
import { ExpiringMap } from '../../../utils/expiringMap.js';
import { defaultSuccessResult, WebTool } from '../tool.js';
import { captureDisabled, getTableauCaptureUrl, useCaptureApi } from './captureAccess.js';
import { openCaptureBrowser } from './openCaptureBrowser.js';

const paramsSchema = z.strictObject({
  connectorId: captureConnectorIdSchema.describe('Connector ID, for example postgres.'),
  idempotencyKey: luidSchema.describe(
    'New UUID for this attempt. Reuse the same UUID if retrying an ambiguous or lost response.',
  ),
});

export function getStartCredentialCaptureTool(server: WebMcpServer): WebTool<typeof paramsSchema> {
  const browserLaunches = new ExpiringMap<string, true>({
    defaultExpirationTimeMs: 10 * 60_000,
    maxSize: 100,
  });
  const tool: WebTool<typeof paramsSchema> = new WebTool({
    server,
    name: 'tdp-start-credential-capture',
    minRequiredRole: SiteRole.VIEWER,
    disabled: captureDisabled,
    description:
      'Starts a temporary Tableau credential capture. Call only after the user asks or agrees to connect. Start directly when the connector ID is known, such as snowflake. On a configured local MCP the tool requests a browser launch. Always provide the returned Tableau link as a fallback. Ask the user to complete the form in the browser and return to chat. Call tdp-get-credential-capture with the same capture ID on return. Keep credentials and source settings in the Tableau browser.',
    paramsSchema,
    annotations: {
      title: 'Start Credential Capture',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    callback: async ({ connectorId, idempotencyKey }, extra) =>
      tool.logAndExecute({
        extra,
        args: { connectorId: '[redacted]', idempotencyKey: '[redacted]' },
        callback: () =>
          useCaptureApi(extra, async (methods, siteId) => {
            const capture = await methods.start(siteId, connectorId, idempotencyKey);
            if (capture.connectorId !== connectorId) {
              throw new Error('Unexpected connector in capture response');
            }
            const { captureId, status, expiresAt, captureMode } = capture;
            const summary = {
              captureId,
              connectorId,
              status,
              ...(captureMode ? { captureMode } : {}),
            };
            if (status !== 'awaiting_user') {
              return summary;
            }
            const launchUrl = getTableauCaptureUrl(
              capture.launchUrl ?? '',
              extra.config.server,
              extra.config.tdpCaptureApi,
            );
            if (!launchUrl || !expiresAt) {
              throw new Error('Incomplete Tableau capture handoff');
            }
            const handoff = { ...summary, expiresAt, launchUrl };
            if (!extra.config.tdpOpenCaptureBrowser) {
              return handoff;
            }
            // useCaptureApi serializes requests using the same PAT, so a replay reuses the launch.
            const browserLaunchRequested =
              browserLaunches.has(captureId) || (await openCaptureBrowser(launchUrl));
            if (browserLaunchRequested) {
              browserLaunches.set(captureId, true);
            }
            return { ...handoff, browserLaunchRequested };
          }),
        constrainSuccessResult: (result) => ({ type: 'success', result }),
        getSuccessResult: (result) => {
          const response = defaultSuccessResult(result);
          if ('launchUrl' in result && result.launchUrl) {
            const browserLaunchRequested =
              'browserLaunchRequested' in result && result.browserLaunchRequested;
            const link = `[Open the Tableau connection form](${result.launchUrl})`;
            response.content.unshift({
              type: 'text',
              text: browserLaunchRequested
                ? `I requested the Tableau form in your default browser. If it did not open, use this link. ${link}. Complete the form and return here when you're done.`
                : `${link}. Complete the form in your browser, then return here when you're done.`,
            });
          }
          return response;
        },
      }),
  });
  return tool;
}
