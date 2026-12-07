import { Ok, Result } from 'ts-results-es';

import { Config, getConfig } from '../../../config.js';
import { McpToolError } from '../../../errors/mcpToolError.js';
import { getFeatureGate } from '../../../features/init.js';
import { useRestApi } from '../../../restApiInstance.js';
import { LUID_PATTERN } from '../../../sdks/routeSafety/core.js';
import {
  CaptureApi,
  flowEditorCapturePath,
} from '../../../sdks/tableau/apis/credentialCaptureApi.js';
import CredentialCaptureMethods from '../../../sdks/tableau/methods/credentialCaptureMethods.js';
import { RestApi } from '../../../sdks/tableau/restApi.js';
import { getHttpStatusCode } from '../../../utils/getHttpStatus.js';
import { Provider } from '../../../utils/provider.js';
import { TableauWebRequestHandlerExtra } from '../toolContext.js';

const MIN_REST_VERSION = '3.25';

function captureOrigin(server: string): URL | undefined {
  const url = URL.canParse(server) ? new URL(server) : undefined;
  if (url?.username || url?.password || url?.pathname !== '/' || url.search || url.hash) {
    return undefined;
  }
  if (
    url.protocol === 'https:' ||
    (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))
  ) {
    return url;
  }
}

async function isCaptureEnabled(config: Config): Promise<boolean> {
  return (
    config.transport === 'stdio' &&
    config.auth === 'pat' &&
    !!captureOrigin(config.server) &&
    RestApi.versionIsAtLeast(MIN_REST_VERSION) &&
    (config.tdpToolsEnabled ?? (await getFeatureGate().isFeatureEnabled('tdp-tools')))
  );
}

export const captureDisabled = new Provider(async () => !(await isCaptureEnabled(getConfig())));

const errorMessages: Partial<Record<number, string>> = {
  400: 'Tableau rejected the capture request. Check the connector or capture ID.',
  401: 'Tableau could not authenticate the REST session. Check the local Tableau PAT setup.',
  403: 'Tableau does not permit capture for this REST session.',
  404: 'The capture endpoint or resource is unavailable for this Tableau user and site.',
  409: 'The capture request conflicts with an existing attempt. Use the original connector with the same key or use a new key for a new attempt.',
  429: 'Tableau is limiting capture requests. Wait before trying again.',
  503: 'The Tableau capture service is temporarily unavailable.',
};

export async function useCaptureApi<T>(
  extra: TableauWebRequestHandlerExtra,
  callback: (methods: CredentialCaptureMethods, siteId: string) => Promise<T>,
): Promise<Result<T, McpToolError>> {
  if (!(await isCaptureEnabled(extra.config)) || extra.tableauAuthInfo) {
    return new McpToolError({
      type: 'tdp-capture-disabled',
      statusCode: 403,
      message: 'TDP capture requires an enabled local stdio MCP with a Tableau REST PAT session.',
    }).toErr();
  }

  try {
    return new Ok(
      await useRestApi({
        ...extra,
        disableLogging: true,
        jwtScopes: [],
        callback: (api) =>
          callback(api.credentialCaptureMethods(extra.config.tdpCaptureApi), api.siteId),
      }),
    );
  } catch (error) {
    const statusCode = getHttpStatusCode(error) ?? 502;
    return new McpToolError({
      type: 'tdp-capture-request-failed',
      statusCode,
      message: errorMessages[statusCode] ?? 'Tableau capture could not complete the request.',
    }).toErr();
  }
}

export function getTableauCaptureUrl(
  urlText: string,
  server: string,
  api: CaptureApi,
): string | undefined {
  const origin = captureOrigin(server)?.origin;
  if (!origin || !URL.canParse(urlText, origin)) {
    return undefined;
  }
  const url = new URL(urlText, origin);
  const absoluteUrl = origin + url.pathname;
  const prefix =
    api === 'flow-editor' ? flowEditorCapturePath + '/' : '/vizportal/api/web/v1/capture-poc/';
  if (
    url.origin !== origin ||
    (urlText !== absoluteUrl && !(api === 'flow-editor' && urlText === url.pathname)) ||
    !url.pathname.startsWith(prefix) ||
    !LUID_PATTERN.test(url.pathname.slice(prefix.length))
  ) {
    return undefined;
  }
  return absoluteUrl;
}
