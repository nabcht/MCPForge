import { randomUUID } from 'node:crypto';
import http, { type Server } from 'node:http';
import { z } from 'zod';
import type {
  OAuthClientProvider,
  OAuthDiscoveryState,
} from '@modelcontextprotocol/sdk/client/auth.js';
import {
  OAuthClientInformationFullSchema,
  OAuthClientInformationSchema,
  OAuthMetadataSchema,
  OAuthProtectedResourceMetadataSchema,
  OAuthTokensSchema,
  type OAuthClientInformationMixed,
  type OAuthTokens,
} from '@modelcontextprotocol/sdk/shared/auth.js';
import type { SecretsStore } from './secrets-store.js';
import { DEFAULT_OAUTH_CALLBACK_PORT, OAuthConfigSchema, type OAuthConfig } from './state-store.js';
import { MCPForgeError } from '../utils/errors.js';
import { isLoopbackHostname } from '../utils/network-policy.js';

const OAUTH_CALLBACK_PATH = '/oauth/callback';
const OAUTH_CALLBACK_TIMEOUT_MS = 10 * 60 * 1000;
export { DEFAULT_OAUTH_CALLBACK_PORT };

const OAuthDiscoveryStateSchema = z.object({
  authorizationServerUrl: z.string(),
  authorizationServerMetadata: OAuthMetadataSchema.optional(),
  resourceMetadata: OAuthProtectedResourceMetadataSchema.optional(),
  resourceMetadataUrl: z.string().optional(),
});

const OAuthPersistedStateSchema = z
  .object({
    clientId: z.string(),
    clientSecret: z.string().optional(),
    clientInformation: z
      .union([OAuthClientInformationSchema, OAuthClientInformationFullSchema])
      .optional(),
    tokens: OAuthTokensSchema.optional(),
    codeVerifier: z.string().optional(),
    discoveryState: OAuthDiscoveryStateSchema.optional(),
  })
  .passthrough();

type OAuthPersistedState = z.infer<typeof OAuthPersistedStateSchema>;

export function getOAuthSecretKey(alias: string): string {
  return `MCPFORGE_OAUTH_${alias}`;
}

function parsePersistedState(raw: string, alias: string): OAuthPersistedState {
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(raw) as unknown;
  } catch (err) {
    throw new MCPForgeError(
      'INTERNAL_ERROR',
      `Invalid stored OAuth state for "${alias}": ${err instanceof Error ? err.message : String(err)}`
    );
  }
  const parsed = OAuthPersistedStateSchema.safeParse(parsedJson);
  if (!parsed.success) {
    throw new MCPForgeError(
      'INTERNAL_ERROR',
      `Invalid stored OAuth state for "${alias}": ${parsed.error.message}`
    );
  }
  return parsed.data;
}

function validateSecureOAuthUrl(value: string, field: string): void {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new MCPForgeError('SECURITY_VIOLATION', `Invalid OAuth ${field}`);
  }
  const loopback = isLoopbackHostname(url.hostname);
  if (
    (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) ||
    url.username.length > 0 ||
    url.password.length > 0
  ) {
    throw new MCPForgeError(
      'SECURITY_VIOLATION',
      `OAuth ${field} must use HTTPS, except for loopback development endpoints`
    );
  }
}

function validateDiscoveryState(state: OAuthDiscoveryState): OAuthDiscoveryState {
  validateSecureOAuthUrl(state.authorizationServerUrl, 'authorization server URL');
  if (state.authorizationServerMetadata) {
    validateSecureOAuthUrl(state.authorizationServerMetadata.issuer, 'authorization server issuer');
    validateSecureOAuthUrl(
      state.authorizationServerMetadata.authorization_endpoint,
      'authorization endpoint'
    );
    validateSecureOAuthUrl(state.authorizationServerMetadata.token_endpoint, 'token endpoint');
  }
  if (state.resourceMetadata) {
    validateSecureOAuthUrl(state.resourceMetadata.resource, 'protected resource URL');
    for (const server of state.resourceMetadata.authorization_servers ?? []) {
      validateSecureOAuthUrl(server, 'authorization server URL');
    }
  }
  if (state.resourceMetadataUrl) {
    validateSecureOAuthUrl(state.resourceMetadataUrl, 'protected resource metadata URL');
  }
  return state;
}

export async function initializeOAuthClientState(
  secretsStore: SecretsStore,
  alias: string,
  clientId: string,
  clientSecret?: string
): Promise<void> {
  const key = getOAuthSecretKey(alias);
  await secretsStore.update(key, (existingRaw) => {
    const existing = existingRaw ? parsePersistedState(existingRaw, alias) : undefined;
    const matching = existing?.clientId === clientId ? existing : undefined;
    const effectiveClientSecret = clientSecret ?? matching?.clientSecret;
    const clientInformation = matching?.clientInformation;
    const nextState: OAuthPersistedState = {
      clientId,
      ...(effectiveClientSecret ? { clientSecret: effectiveClientSecret } : {}),
      ...(clientInformation
        ? {
            clientInformation: {
              ...clientInformation,
              ...(effectiveClientSecret ? { client_secret: effectiveClientSecret } : {}),
            },
          }
        : {}),
      ...(matching?.tokens ? { tokens: matching.tokens } : {}),
      ...(matching?.codeVerifier ? { codeVerifier: matching.codeVerifier } : {}),
      ...(matching?.discoveryState ? { discoveryState: matching.discoveryState } : {}),
    };
    return JSON.stringify(nextState);
  });
}

class OAuthCallbackListener {
  private readonly server: Server;
  private expectedState?: string;
  private resolveCode?: (code: string) => void;
  private rejectCode?: (error: Error) => void;
  private timer?: ReturnType<typeof setTimeout>;

  constructor(
    private readonly alias: string,
    private readonly port: number
  ) {
    this.server = http.createServer((request, response) => {
      let requestUrl: URL;
      try {
        requestUrl = new URL(request.url ?? '/', 'http://127.0.0.1');
      } catch {
        response.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
        response.end('Invalid request URL.');
        return;
      }
      if (request.method !== 'GET' || requestUrl.pathname !== OAUTH_CALLBACK_PATH) {
        response.writeHead(404);
        response.end('Not found');
        return;
      }

      const state = requestUrl.searchParams.get('state');
      const code = requestUrl.searchParams.get('code');
      const authorizationError = requestUrl.searchParams.get('error');
      if (!this.expectedState || state !== this.expectedState || (!code && !authorizationError)) {
        response.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
        response.end('Invalid OAuth callback.');
        return;
      }

      response.writeHead(200, {
        'Cache-Control': 'no-store',
        'Content-Type': 'text/plain; charset=utf-8',
      });
      response.end(
        authorizationError
          ? 'Authorization was not completed. You can close this window.'
          : 'Authorization complete. You can close this window.'
      );

      this.clearTimer();
      if (authorizationError) {
        this.rejectCode?.(
          new MCPForgeError(
            'CONNECTION_ERROR',
            `OAuth authorization failed for "${this.alias}": ${authorizationError}`
          )
        );
      } else if (code) {
        this.resolveCode?.(code);
      }
      void this.close();
    });
  }

  async listenForCode(state: string): Promise<void> {
    this.expectedState = state;
    await new Promise<void>((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(this.port, '127.0.0.1', () => {
        this.server.off('error', reject);
        resolve();
      });
    }).catch((err: unknown) => {
      throw new MCPForgeError(
        'CONNECTION_ERROR',
        `Could not listen on OAuth callback port ${this.port}: ${err instanceof Error ? err.message : String(err)}`
      );
    });
    this.authorizationCodePromise = new Promise<string>((resolve, reject) => {
      this.resolveCode = resolve;
      this.rejectCode = reject;
      this.timer = setTimeout(() => {
        this.rejectCode?.(
          new MCPForgeError(
            'TIMEOUT',
            `OAuth authorization for "${this.alias}" timed out after ${OAUTH_CALLBACK_TIMEOUT_MS}ms`
          )
        );
        void this.close();
      }, OAUTH_CALLBACK_TIMEOUT_MS);
    });
  }

  private authorizationCodePromise?: Promise<string>;

  waitForCode(): Promise<string> {
    if (!this.authorizationCodePromise) {
      throw new MCPForgeError(
        'INTERNAL_ERROR',
        'OAuth callback listener is not waiting for a code'
      );
    }
    return this.authorizationCodePromise;
  }

  async close(): Promise<void> {
    this.clearTimer();
    if (this.server.listening) {
      await new Promise<void>((resolve, reject) => {
        this.server.close((err) => {
          if (err) reject(err);
          else resolve();
        });
      });
    }
  }

  cancel(): void {
    this.rejectCode?.(
      new MCPForgeError('CONNECTION_ERROR', `OAuth authorization for "${this.alias}" was cancelled`)
    );
    void this.close();
  }

  private clearTimer(): void {
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
  }
}

export class MCPForgeOAuthClientProvider implements OAuthClientProvider {
  readonly redirectUrl: string;
  private readonly oauth: OAuthConfig;
  private readonly callbackListener: OAuthCallbackListener;
  private pendingAuthorizationUrl?: URL;
  private authorizationCodePromise?: Promise<string>;
  private authorizationState?: string;

  constructor(
    private readonly alias: string,
    config: OAuthConfig,
    private readonly secretsStore: SecretsStore
  ) {
    this.oauth = OAuthConfigSchema.parse(config);
    this.redirectUrl = `http://127.0.0.1:${this.oauth.redirectPort}${OAUTH_CALLBACK_PATH}`;
    this.callbackListener = new OAuthCallbackListener(alias, this.oauth.redirectPort);
  }

  get authorizationUrl(): URL | undefined {
    return this.pendingAuthorizationUrl;
  }

  get clientMetadata(): OAuthClientProvider['clientMetadata'] {
    return {
      redirect_uris: [this.redirectUrl],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
      client_name: `MCPForge ${this.alias}`,
      ...(this.oauth.scopes.length > 0 ? { scope: this.oauth.scopes.join(' ') } : {}),
    };
  }

  private async readState(): Promise<OAuthPersistedState> {
    const raw = (await this.secretsStore.load()).secrets[getOAuthSecretKey(this.alias)];
    if (!raw) {
      return { clientId: this.oauth.clientId };
    }
    const parsed = parsePersistedState(raw, this.alias);
    return parsed.clientId === this.oauth.clientId ? parsed : { clientId: this.oauth.clientId };
  }

  private async updateState(patch: Partial<OAuthPersistedState>): Promise<void> {
    await this.secretsStore.update(getOAuthSecretKey(this.alias), (raw) => {
      const stored = raw ? parsePersistedState(raw, this.alias) : undefined;
      const state =
        stored?.clientId === this.oauth.clientId ? stored : { clientId: this.oauth.clientId };
      return JSON.stringify(
        OAuthPersistedStateSchema.parse({
          ...state,
          ...patch,
          clientId: this.oauth.clientId,
        })
      );
    });
  }

  async clientInformation(): Promise<OAuthClientInformationMixed> {
    const state = await this.readState();
    if (state.clientInformation?.client_id === this.oauth.clientId) {
      if (
        state.clientInformation.issuer &&
        state.discoveryState?.authorizationServerUrl &&
        state.clientInformation.issuer !== state.discoveryState.authorizationServerUrl
      ) {
        throw new MCPForgeError(
          'INVALID_INPUT',
          `OAuth client "${this.oauth.clientId}" for "${this.alias}" is bound to another authorization server`
        );
      }
      return {
        ...state.clientInformation,
        ...(state.clientSecret ? { client_secret: state.clientSecret } : {}),
      };
    }
    return {
      client_id: this.oauth.clientId,
      ...(state.clientSecret ? { client_secret: state.clientSecret } : {}),
    };
  }

  async saveClientInformation(clientInformation: OAuthClientInformationMixed): Promise<void> {
    await this.updateState({ clientInformation });
  }

  async tokens(): Promise<OAuthTokens | undefined> {
    return (await this.readState()).tokens;
  }

  async saveTokens(tokens: OAuthTokens): Promise<void> {
    await this.updateState({ tokens });
  }

  async state(): Promise<string> {
    this.authorizationState = randomUUID();
    return this.authorizationState;
  }

  async saveCodeVerifier(codeVerifier: string): Promise<void> {
    await this.updateState({ codeVerifier });
  }

  async codeVerifier(): Promise<string> {
    const verifier = (await this.readState()).codeVerifier;
    if (!verifier) {
      throw new MCPForgeError(
        'CONNECTION_ERROR',
        `No OAuth code verifier saved for "${this.alias}"`
      );
    }
    return verifier;
  }

  async saveDiscoveryState(state: OAuthDiscoveryState): Promise<void> {
    await this.updateState({ discoveryState: validateDiscoveryState(state) });
  }

  async discoveryState(): Promise<OAuthDiscoveryState | undefined> {
    const state = (await this.readState()).discoveryState;
    return state ? validateDiscoveryState(state) : undefined;
  }

  async invalidateCredentials(
    scope: 'all' | 'client' | 'tokens' | 'verifier' | 'discovery'
  ): Promise<void> {
    await this.secretsStore.update(getOAuthSecretKey(this.alias), (raw) => {
      const stored = raw ? parsePersistedState(raw, this.alias) : undefined;
      const updated =
        stored?.clientId === this.oauth.clientId
          ? { ...stored }
          : { clientId: this.oauth.clientId };
      if (scope === 'all' || scope === 'client') delete updated.clientInformation;
      if (scope === 'all' || scope === 'tokens') delete updated.tokens;
      if (scope === 'all' || scope === 'verifier') delete updated.codeVerifier;
      if (scope === 'all' || scope === 'discovery') delete updated.discoveryState;
      return JSON.stringify(updated);
    });
  }

  async redirectToAuthorization(authorizationUrl: URL): Promise<void> {
    if (!this.authorizationState) {
      throw new MCPForgeError('INTERNAL_ERROR', 'OAuth state was not generated before redirect');
    }
    validateSecureOAuthUrl(authorizationUrl.toString(), 'authorization endpoint');
    await this.callbackListener.listenForCode(this.authorizationState);
    this.authorizationCodePromise = this.callbackListener.waitForCode();
    void this.authorizationCodePromise.catch(() => undefined);
    this.pendingAuthorizationUrl = authorizationUrl;
  }

  waitForAuthorizationCode(): Promise<string> {
    if (!this.authorizationCodePromise) {
      throw new MCPForgeError(
        'INTERNAL_ERROR',
        `No pending OAuth authorization for "${this.alias}"`
      );
    }
    return this.authorizationCodePromise;
  }

  cancelAuthorization(): void {
    this.callbackListener.cancel();
  }

  clearPendingAuthorization(): void {
    this.authorizationState = undefined;
    this.authorizationCodePromise = undefined;
    this.pendingAuthorizationUrl = undefined;
  }
}
