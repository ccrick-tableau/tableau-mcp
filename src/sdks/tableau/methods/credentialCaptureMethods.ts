import { AxiosRequestConfig } from '../../../utils/axios.js';
import { createGuardedZodios } from '../../routeSafety/zodios.js';
import {
  CaptureConnector,
  CaptureSnapshot,
  credentialCaptureApis,
} from '../apis/credentialCaptureApi.js';
import type { RestApiCredentials } from '../restApi.js';
import AuthenticatedMethods from './authenticatedMethods.js';

export default class CredentialCaptureMethods extends AuthenticatedMethods<
  typeof credentialCaptureApis
> {
  constructor(baseUrl: string, creds: RestApiCredentials, axiosConfig: AxiosRequestConfig) {
    super(
      createGuardedZodios(baseUrl, credentialCaptureApis, {
        axiosConfig: { ...axiosConfig, maxRedirects: 0 },
      }),
      creds,
    );
  }

  list = (siteId: string): Promise<CaptureConnector[]> =>
    this._apiClient.listCaptureConnectors({ params: { siteId }, ...this.authHeader });

  start = (siteId: string, connectorId: string, idempotencyKey: string): Promise<CaptureSnapshot> =>
    this._apiClient.startCredentialCapture(
      { connectorId },
      {
        params: { siteId },
        headers: { ...this.authHeader.headers, 'Idempotency-Key': idempotencyKey },
      },
    );

  get = (siteId: string, captureId: string): Promise<CaptureSnapshot> =>
    this._apiClient.getCredentialCapture({ params: { siteId, captureId }, ...this.authHeader });

  listCaptures = (siteId: string): Promise<CaptureSnapshot[]> =>
    this._apiClient.listCredentialCaptures({ params: { siteId }, ...this.authHeader });
}
