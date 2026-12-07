import { makeApi, makeEndpoint, ZodiosEndpointDefinitions } from '@zodios/core';
import { z } from 'zod';

import { luidSchema, pathParam } from '../../routeSafety/ids.js';

export const captureConnectorIdSchema = z.string().regex(/^[A-Za-z][A-Za-z0-9_-]{0,63}$/);
export type CaptureApi = 'vizportal' | 'flow-editor';
export const flowEditorCapturePath = '/flow-editor/api/capture-poc';
const captureMode = z.enum(['oauth', 'demo_receipt']).optional();

const captureConnectorSchema = z.object({
  connectorId: captureConnectorIdSchema,
  caption: z.string().max(160),
  captureSupported: z.boolean().optional(),
  captureMode,
});

export type CaptureConnector = z.infer<typeof captureConnectorSchema>;

const captureSnapshotSchema = z.object({
  captureId: luidSchema,
  connectorId: captureConnectorIdSchema,
  captureMode,
  status: z.enum(['awaiting_user', 'ready', 'cancelled', 'failed', 'expired']),
  expiresAt: z.iso.datetime({ offset: true }).nullish(),
  launchUrl: z.string().max(2048).nullish(),
});

export type CaptureSnapshot = z.infer<typeof captureSnapshotSchema>;

const listCaptureConnectors = makeEndpoint({
  method: 'get',
  path: '/sites/:siteId/credential-capture-poc/connectors',
  alias: 'listCaptureConnectors',
  parameters: [pathParam('siteId', 'segment')],
  response: z.array(captureConnectorSchema),
});

const startCredentialCapture = makeEndpoint({
  method: 'post',
  path: '/sites/:siteId/credential-capture-poc/captures',
  alias: 'startCredentialCapture',
  parameters: [
    pathParam('siteId', 'segment'),
    { name: 'Idempotency-Key', type: 'Header', schema: luidSchema },
    {
      name: 'body',
      type: 'Body',
      schema: z.strictObject({ connectorId: captureConnectorIdSchema }),
    },
  ],
  response: captureSnapshotSchema,
});

const getCredentialCapture = makeEndpoint({
  method: 'get',
  path: '/sites/:siteId/credential-capture-poc/captures/:captureId',
  alias: 'getCredentialCapture',
  parameters: [pathParam('siteId', 'segment'), pathParam('captureId')],
  response: captureSnapshotSchema,
});

const listCredentialCaptures = makeEndpoint({
  method: 'get',
  path: '/sites/:siteId/credential-capture-poc/captures',
  alias: 'listCredentialCaptures',
  parameters: [pathParam('siteId', 'segment')],
  response: z.array(captureSnapshotSchema),
});

export const credentialCaptureApis = [
  ...makeApi([
    listCaptureConnectors,
    startCredentialCapture,
    getCredentialCapture,
    listCredentialCaptures,
  ]),
] as const satisfies ZodiosEndpointDefinitions;
