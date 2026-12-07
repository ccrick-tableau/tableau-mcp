import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

import { Client, InMemoryTransport } from '@modelcontextprotocol/client';

import * as activityLog from '../../../activityLog/init.js';
import * as logger from '../../../logging/logger.js';
import { notifier } from '../../../logging/notification.js';
import { RestApi } from '../../../sdks/tableau/restApi.js';
import { WebMcpServer } from '../../../server.web.js';
import { getProductTelemetry } from '../../../telemetry/productTelemetry/telemetryForwarder.js';
import { testProductVersion } from '../../../testShared.js';
import { getMockRequestHandlerExtra, MOCK_SITE_LUID, MOCK_USER_LUID } from '../toolContext.mock.js';
import { webToolGroups } from '../toolName.js';
import { getTableauCaptureUrl, useCaptureApi } from './captureAccess.js';
import { openCaptureBrowser } from './openCaptureBrowser.js';

vi.unmock('@modelcontextprotocol/server');
vi.unmock('../../../sdks/tableau/restApi.js');
vi.mock('./openCaptureBrowser.js', () => ({ openCaptureBrowser: vi.fn() }));
vi.mock('../../../features/init.js', () => ({
  getFeatureGate: () => ({ isFeatureEnabled: async () => false }),
}));

const captureId = 'bb65e349-4975-41f8-9a07-e768dc7b9bb8';
const launchHandle = '55f56d46-351e-4f04-88be-08d1915781f4';
const idempotencyKey = '86fdc138-1847-4276-a7cd-4abc94bded00';
const launchPath = `/vizportal/api/web/v1/capture-poc/${launchHandle}`;
const flowEditorLaunchPath = `/flow-editor/api/capture-poc/${launchHandle}`;
const expiresAt = '2026-12-06T12:00:00Z';
const canary = 'synthetic-capture-secret-canary';
const sessionToken = 'synthetic-rest-session';
const vizportalRoute = `/api/3.29/sites/${MOCK_SITE_LUID}/credential-capture-poc`;
const flowEditorRoute = `/flow-editor/api/capture-poc/rest/sites/${MOCK_SITE_LUID}/credential-capture-poc`;

describe('TDP credential capture over MCP', () => {
  const originalVersion = RestApi.version;
  let origin: string;
  let client: Client | undefined;
  let api: ReturnType<typeof createServer>;
  let requests: string[];
  let startUrl: string;
  let started: boolean;
  let ready: boolean;
  let captureRoute: string;
  let additionalConnectors: unknown[];
  let retainedCaptures: unknown[];

  beforeEach(async () => {
    requests = [];
    started = false;
    ready = false;
    additionalConnectors = [];
    retainedCaptures = [];
    vi.mocked(openCaptureBrowser).mockReset();
    captureRoute = vizportalRoute;
    api = createServer(async (request, response) => {
      const send = (status: number, body: unknown): void => {
        response.writeHead(status, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify(body));
      };
      const route = request.url ?? '';
      if (route.endsWith('/serverinfo')) {
        return send(200, {
          serverInfo: { productVersion: testProductVersion, restApiVersion: '3.29' },
        });
      }
      if (route.endsWith('/auth/signin')) {
        return send(200, {
          credentials: {
            site: { id: MOCK_SITE_LUID },
            user: { id: MOCK_USER_LUID },
            token: sessionToken,
          },
        });
      }
      if (request.headers['x-tableau-auth'] !== sessionToken) {
        return send(401, { detail: canary });
      }
      if (route.endsWith('/auth/signout')) {
        response.writeHead(204).end();
        return;
      }
      if (route.endsWith('/sessions/current')) {
        return send(200, {
          session: {
            site: { id: MOCK_SITE_LUID, name: 'Fixture' },
            user: { id: MOCK_USER_LUID, name: 'Fixture user', siteRole: 'Viewer' },
          },
        });
      }

      requests.push(`${request.method} ${route}`);
      if (route === `${captureRoute}/connectors` && request.method === 'GET') {
        return send(200, [
          {
            connectorId: 'postgres',
            caption: 'PostgreSQL\n',
            hasDriver: true,
            password: canary,
            ...(captureRoute === flowEditorRoute ? { captureSupported: true } : {}),
          },
          ...additionalConnectors,
        ]);
      }
      if (route === `${captureRoute}/captures` && request.method === 'GET') {
        return send(200, retainedCaptures);
      }
      if (route === `${captureRoute}/captures` && request.method === 'POST') {
        const body = await new Promise<string>((resolve) => {
          let text = '';
          request.setEncoding('utf8');
          request.on('data', (chunk) => (text += chunk));
          request.on('end', () => resolve(text));
        });
        if (
          body !== '{"connectorId":"postgres"}' ||
          request.headers['idempotency-key'] !== idempotencyKey
        ) {
          return send(400, { detail: canary });
        }
        const status = started ? 200 : 201;
        started = true;
        return send(status, {
          captureId,
          connectorId: 'postgres',
          status: 'awaiting_user',
          launchUrl: startUrl,
          expiresAt,
          accessToken: canary,
        });
      }
      if (route === `${captureRoute}/captures/${captureId}` && started) {
        return send(200, {
          captureId,
          connectorId: 'postgres',
          status: ready ? 'ready' : 'awaiting_user',
          expiresAt,
          launchUrl: ready ? null : startUrl,
          credentialId: canary,
        });
      }
      return send(404, { message: canary });
    });
    api.listen(0, '127.0.0.1');
    await once(api, 'listening');
    origin = `http://127.0.0.1:${(api.address() as AddressInfo).port}`;
    startUrl = origin + launchPath;
    RestApi.host = origin;
    vi.stubEnv('SERVER', origin);
    vi.stubEnv('AUTH', 'pat');
    vi.stubEnv('TRANSPORT', 'stdio');
    vi.stubEnv('INCLUDE_TOOLS', 'tdp-tools');
    vi.stubEnv('ENABLE_MCP_SITE_SETTINGS', 'false');
    vi.stubEnv('TDP_CAPTURE_API', undefined);
    vi.stubEnv('TDP_OPEN_CAPTURE_BROWSER', undefined);
  });

  afterEach(async () => {
    await client?.close();
    client = undefined;
    api.closeAllConnections();
    await new Promise<void>((resolve) => api.close(() => resolve()));
    RestApi.version = originalVersion;
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  async function connect(): Promise<Client> {
    const server = new WebMcpServer();
    await server.registerTools();
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    client = new Client({ name: 'tdp-test', version: '0.0.0' });
    await Promise.all([server.mcpServer.connect(serverTransport), client.connect(clientTransport)]);
    return client;
  }

  it.each([
    ['false', 'stdio'],
    ['true', 'http'],
  ])('hides the group with opt-in=%s and transport=%s', async (enabled, transport) => {
    vi.stubEnv('TDP_TOOLS_ENABLED', enabled);
    vi.stubEnv('TRANSPORT', transport);
    vi.stubEnv('DANGEROUSLY_DISABLE_OAUTH', 'true');
    const connected = await connect();
    expect((await connected.listTools()).tools.map((tool) => tool.name)).toEqual([]);
  });

  it('rejects passthrough credentials at the callback boundary', async () => {
    vi.stubEnv('TDP_TOOLS_ENABLED', 'true');
    RestApi.version = '3.29';
    const extra = getMockRequestHandlerExtra({
      tableauAuthInfo: {
        type: 'Passthrough',
        username: 'fixture',
        userId: MOCK_USER_LUID,
        siteId: MOCK_SITE_LUID,
        siteName: 'fixture',
        server: origin,
        raw: sessionToken,
      },
    });
    const callback = vi.fn();
    const result = await useCaptureApi(extra, callback);
    expect(result.isErr()).toBe(true);
    expect(callback).not.toHaveBeenCalled();
  });

  it.each(['vizportal', 'flow-editor'] as const)('checks the %s API', async (captureApi) => {
    vi.stubEnv('TDP_TOOLS_ENABLED', 'true');
    vi.stubEnv('TDP_CAPTURE_API', captureApi);
    if (captureApi === 'flow-editor') {
      captureRoute = flowEditorRoute;
      startUrl = flowEditorLaunchPath;
    }
    const expectedLaunchUrl = captureApi === 'flow-editor' ? origin + startUrl : startUrl;
    const connected = await connect();
    const log = vi.spyOn(logger, 'log');
    const notify = vi.spyOn(notifier, 'debug');
    const telemetry = vi.spyOn(getProductTelemetry(), 'send');
    const activity = vi.spyOn(activityLog, 'recordToolCall');
    const { tools } = await connected.listTools();
    expect(tools.map((tool) => tool.name)).toEqual([...webToolGroups['tdp-tools']]);
    expect(
      JSON.stringify(tools.find((tool) => tool.name === 'tdp-start-credential-capture')),
    ).toContain('idempotencyKey');

    const list = await connected.callTool({ name: 'tdp-list-capture-connectors' });
    expect(JSON.stringify(list)).toContain('PostgreSQL');
    expect(JSON.stringify(list)).not.toContain('hasDriver');
    if (captureApi === 'flow-editor') {
      expect(JSON.stringify(list)).toContain('captureSupported');
    }

    const startRequest = {
      name: 'tdp-start-credential-capture',
      arguments: { connectorId: 'postgres', idempotencyKey },
    };
    const start = await connected.callTool(startRequest);
    expect(start.isError).toBe(false);
    expect(JSON.stringify(start)).toContain(expectedLaunchUrl);
    expect(JSON.stringify(start)).toContain(captureId);
    expect(await connected.callTool(startRequest)).toEqual(start);
    expect(openCaptureBrowser).not.toHaveBeenCalled();

    const getRequest = { name: 'tdp-get-credential-capture', arguments: { captureId } };
    const pending = await connected.callTool(getRequest);
    expect(JSON.stringify(pending)).toContain('awaiting_user');
    expect(JSON.stringify(pending)).not.toContain(launchHandle);
    ready = true;
    const outcome = await connected.callTool(getRequest);
    expect(JSON.stringify(outcome)).toContain('ready');
    expect(JSON.stringify(outcome)).not.toContain('expiresAt');
    expect(JSON.stringify([list, start, pending, outcome])).not.toContain(canary);
    expect(log).toHaveBeenCalled();
    expect(notify).toHaveBeenCalled();
    expect(telemetry).toHaveBeenCalledWith(
      'tool_call',
      expect.objectContaining({ tool_name: 'tdp-start-credential-capture', success: true }),
    );
    expect(activity).toHaveBeenCalled();
    const events = JSON.stringify([
      log.mock.calls.map(([event]) => event),
      notify.mock.calls.map(([, event]) => event),
      telemetry.mock.calls,
      activity.mock.calls,
    ]);
    for (const privateValue of [canary, sessionToken, idempotencyKey, captureId, launchHandle]) {
      expect(events).not.toContain(privateValue);
    }
    expect(requests).toEqual([
      `GET ${captureRoute}/connectors`,
      `POST ${captureRoute}/captures`,
      `POST ${captureRoute}/captures`,
      `GET ${captureRoute}/captures/${captureId}`,
      `GET ${captureRoute}/captures/${captureId}`,
    ]);
  });

  it('fails closed for an off-origin URL and redacts backend error bodies', async () => {
    vi.stubEnv('TDP_TOOLS_ENABLED', 'true');
    vi.stubEnv('TDP_OPEN_CAPTURE_BROWSER', 'true');
    const connected = await connect();
    startUrl = 'https://untrusted.example' + launchPath;
    const start = await connected.callTool({
      name: 'tdp-start-credential-capture',
      arguments: { connectorId: 'postgres', idempotencyKey },
    });
    expect(start.isError).toBe(true);
    expect(JSON.stringify(start)).not.toContain('untrusted.example');
    expect(openCaptureBrowser).not.toHaveBeenCalled();

    const missing = await connected.callTool({
      name: 'tdp-get-credential-capture',
      arguments: { captureId: launchHandle },
    });
    expect(missing.isError).toBe(true);
    expect(JSON.stringify(missing)).toContain('unavailable for this Tableau user and site');
    expect(JSON.stringify(missing)).not.toContain(canary);
  });

  it.each([true, false])('keeps the link when browser dispatch returns %s', async (requested) => {
    vi.stubEnv('TDP_TOOLS_ENABLED', 'true');
    vi.stubEnv('TDP_OPEN_CAPTURE_BROWSER', 'true');
    vi.stubEnv('TDP_CAPTURE_API', 'flow-editor');
    captureRoute = flowEditorRoute;
    startUrl = flowEditorLaunchPath;
    vi.mocked(openCaptureBrowser).mockResolvedValue(requested);
    const connected = await connect();
    const startRequest = {
      name: 'tdp-start-credential-capture',
      arguments: { connectorId: 'postgres', idempotencyKey },
    };
    const start = await connected.callTool(startRequest);
    expect(start.isError).toBe(false);
    expect(start.content).toContainEqual(
      expect.objectContaining({
        text: expect.stringContaining(`"browserLaunchRequested":${requested}`),
      }),
    );
    expect(JSON.stringify(start)).toContain(origin + flowEditorLaunchPath);
    expect(openCaptureBrowser).toHaveBeenCalledWith(origin + flowEditorLaunchPath);

    const replayed = await connected.callTool(startRequest);
    expect(replayed).toEqual(start);
    expect(openCaptureBrowser).toHaveBeenCalledTimes(requested ? 1 : 2);

    ready = true;
    await connected.callTool({ name: 'tdp-get-credential-capture', arguments: { captureId } });
    expect(openCaptureBrowser).toHaveBeenCalledTimes(requested ? 1 : 2);
  });

  it('returns the current catalog with the reported capture support for each connector', async () => {
    vi.stubEnv('TDP_TOOLS_ENABLED', 'true');
    vi.stubEnv('TDP_CAPTURE_API', 'flow-editor');
    captureRoute = flowEditorRoute;
    additionalConnectors.push({
      connectorId: 'preview',
      caption: 'Preview only',
      captureSupported: false,
    });
    const connected = await connect();
    const listRequest = { name: 'tdp-list-capture-connectors' };
    const first = await connected.callTool(listRequest);
    expect(first.content).toContainEqual({
      type: 'text',
      text: JSON.stringify({
        connectors: [
          { connectorId: 'postgres', displayName: 'PostgreSQL', captureSupported: true },
          { connectorId: 'preview', displayName: 'Preview only', captureSupported: false },
        ],
      }),
    });

    additionalConnectors.push({
      connectorId: 'snowflake',
      caption: 'Snowflake',
      captureSupported: true,
      captureMode: 'oauth',
    });
    const next = await connected.callTool(listRequest);
    expect(next.content).toContainEqual({
      type: 'text',
      text: JSON.stringify({
        connectors: [
          { connectorId: 'postgres', displayName: 'PostgreSQL', captureSupported: true },
          { connectorId: 'preview', displayName: 'Preview only', captureSupported: false },
          {
            connectorId: 'snowflake',
            displayName: 'Snowflake',
            captureSupported: true,
            captureMode: 'oauth',
          },
        ],
      }),
    });
    expect(requests).toEqual([
      `GET ${flowEditorRoute}/connectors`,
      `GET ${flowEditorRoute}/connectors`,
    ]);
  });

  it('lists ready captures by default and validates resume links when pending is requested', async () => {
    vi.stubEnv('TDP_TOOLS_ENABLED', 'true');
    vi.stubEnv('TDP_CAPTURE_API', 'flow-editor');
    vi.stubEnv('TDP_OPEN_CAPTURE_BROWSER', 'true');
    captureRoute = flowEditorRoute;
    const completed = { captureId, connectorId: 'snowflake', status: 'ready' };
    const pending = {
      captureId: idempotencyKey,
      connectorId: 'postgres',
      status: 'awaiting_user',
      expiresAt,
    };
    retainedCaptures.push(
      { ...completed, launchUrl: null, credentialId: canary },
      { ...pending, launchUrl: flowEditorLaunchPath },
      {
        ...pending,
        captureId: launchHandle,
        launchUrl: 'https://untrusted.example' + flowEditorLaunchPath,
      },
      { ...pending, status: 'expired', expiresAt: null },
      { ...pending, status: 'cancelled', expiresAt: null },
      { ...pending, status: 'failed', expiresAt: null, error: canary },
    );
    const connected = await connect();
    const name = 'tdp-list-credential-captures';

    const readyOnly = await connected.callTool({ name, arguments: {} });
    expect(readyOnly.isError).toBe(false);
    expect(readyOnly.content).toContainEqual({
      type: 'text',
      text: JSON.stringify({ captures: [completed] }),
    });
    const all = await connected.callTool({ name, arguments: { includePending: true } });
    expect(all.isError).toBe(false);
    expect(all.content).toContainEqual({
      type: 'text',
      text: JSON.stringify({
        captures: [completed, { ...pending, launchUrl: origin + flowEditorLaunchPath }],
      }),
    });
    expect(openCaptureBrowser).not.toHaveBeenCalled();
  });
});

describe('Tableau capture launch URL', () => {
  const origin = 'https://tableau.example';
  it('allows the exact Tableau route and the same loopback HTTP origin', () => {
    expect(getTableauCaptureUrl(origin + launchPath, origin, 'vizportal')).toBe(
      origin + launchPath,
    );
    const loopback = 'http://localhost:32100';
    expect(getTableauCaptureUrl(loopback + launchPath, loopback, 'vizportal')).toBe(
      loopback + launchPath,
    );
  });

  it('resolves a relative Flow Editor launch URL on the configured origin', () => {
    expect(getTableauCaptureUrl(flowEditorLaunchPath, origin, 'flow-editor')).toBe(
      origin + flowEditorLaunchPath,
    );
    expect(getTableauCaptureUrl(flowEditorLaunchPath, origin, 'vizportal')).toBeUndefined();
    expect(getTableauCaptureUrl(launchPath, origin, 'flow-editor')).toBeUndefined();
  });

  it.each([
    'https://user@tableau.example' + launchPath,
    'https://tableau.example:8080' + launchPath,
    origin + launchPath + '?token=secret',
    origin + launchPath + '#fragment',
    origin + '/not-a-capture',
    origin + '/other/..' + launchPath,
  ])('rejects a link outside the capture contract', (url) => {
    expect(getTableauCaptureUrl(url, origin, 'vizportal')).toBeUndefined();
  });

  it.each([
    '//untrusted.example' + flowEditorLaunchPath,
    flowEditorLaunchPath + '?secret=1',
    '/other/..' + flowEditorLaunchPath,
  ])('rejects a noncanonical Flow Editor launch link', (url) => {
    expect(getTableauCaptureUrl(url, origin, 'flow-editor')).toBeUndefined();
  });
});
