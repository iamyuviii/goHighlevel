import { createHash, createPublicKey, randomBytes, verify, type JsonWebKey } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { Response } from 'express';
import { Router } from 'express';
import { config } from './config.js';
import { getRedis } from './redis.js';

const redis = getRedis();
const sessionSeconds = 3600;
const random = () => randomBytes(32).toString('base64url');
const flowCookie = 'switchboard_login';
const sessionCookie = 'switchboard_session';
const cookies = { httpOnly: true, sameSite: 'lax' as const, secure: config.oidc.redirectUri.startsWith('https:'), path: '/' };
const fetchOptions = { redirect: 'error' as const };

type Workspace = { id: string; role: 'admin' | 'agent' };
export type User = { sub: string; name: string; workspaces: Workspace[] };
type Discovery = { issuer: string; authorization_endpoint: string; token_endpoint: string; jwks_uri: string };
type ProviderKey = JsonWebKey & { kid: string };

function cookie(req: IncomingMessage, name: string) {
  const value = req.headers.cookie?.split(';').map((part) => part.trim())
    .find((part) => part.startsWith(name + '='))?.slice(name.length + 1);
  return value && /^[\w-]{43}$/.test(value) ? value : undefined;
}

function putCookie(res: Response, name: string, value: string, seconds: number) {
  res.cookie(name, value, { ...cookies, maxAge: seconds * 1000 });
}

export async function session(req: IncomingMessage): Promise<User | null> {
  const value = cookie(req, sessionCookie);
  const raw = value && await redis.get('switchboard:session:' + value);
  return raw ? JSON.parse(raw) : null;
}

async function providerJson<T>(url: string, options?: RequestInit): Promise<T> {
  const result = await fetch(url, { ...fetchOptions, ...options, signal: AbortSignal.timeout(5000) });
  if (!result.ok) throw new Error('Identity provider request failed');
  return result.json() as Promise<T>;
}

async function discovery() {
  const provider = await providerJson<Discovery>(config.oidc.issuer + '/.well-known/openid-configuration');
  if (provider.issuer !== config.oidc.issuer) throw new Error('Unexpected identity provider issuer');
  return provider;
}

async function identity(provider: Discovery, jwt: string, nonce: string): Promise<User> {
  const [header, payload, signature, extra] = jwt.split('.');
  if (!header || !payload || !signature || extra !== undefined) throw new Error('Malformed ID token');
  const { alg, kid } = JSON.parse(Buffer.from(header, 'base64url').toString());
  const { keys } = await providerJson<{ keys: ProviderKey[] }>(provider.jwks_uri);
  const jwk = keys.find((key) => key.kid === kid && key.kty === 'RSA');
  if (alg !== 'RS256' || !jwk || !verify('RSA-SHA256', Buffer.from(header + '.' + payload),
    createPublicKey({ key: jwk, format: 'jwk' }), Buffer.from(signature, 'base64url'))) {
    throw new Error('Invalid ID token signature');
  }
  const claims = JSON.parse(Buffer.from(payload, 'base64url').toString());
  if (claims.iss !== provider.issuer || claims.aud !== config.oidc.clientId || claims.nonce !== nonce
    || typeof claims.exp !== 'number' || claims.exp <= Date.now() / 1000 || typeof claims.sub !== 'string'
    || !Array.isArray(claims.workspaces)) throw new Error('Invalid ID token claims');
  const workspaces = claims.workspaces.filter((entry: Workspace) => entry && typeof entry.id === 'string'
    && Object.hasOwn(config.pigeon.apiKeys, entry.id) && ['admin', 'agent'].includes(entry.role));
  return { sub: claims.sub, name: typeof claims.name === 'string' ? claims.name : claims.sub, workspaces };
}

export const auth = Router();

auth.get('/login', async (_req, res, next) => {
  try {
    const provider = await discovery();
    const state = random();
    const nonce = random();
    const verifier = random();
    await redis.set('switchboard:login:' + state, JSON.stringify({ verifier, nonce }), 'EX', 300);
    putCookie(res, flowCookie, state, 300);
    const url = new URL(provider.authorization_endpoint);
    url.search = new URLSearchParams({
      response_type: 'code', client_id: config.oidc.clientId, redirect_uri: config.oidc.redirectUri,
      scope: 'openid profile', state, nonce, code_challenge_method: 'S256',
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    }).toString();
    res.redirect(url.href);
  } catch (error) { next(error); }
});

auth.get('/callback', async (req, res) => {
  const state = cookie(req, flowCookie);
  res.clearCookie(flowCookie, cookies);
  if (!state || req.query.state !== state || typeof req.query.code !== 'string') {
    res.status(400).send('Login state expired or invalid. Start again from the inbox.');
    return;
  }
  try {
    const flow = await redis.getdel('switchboard:login:' + state);
    if (!flow) {
      res.status(400).send('Login expired. Start again from the inbox.');
      return;
    }
    const { verifier, nonce } = JSON.parse(flow);
    const provider = await discovery();
    const token = await providerJson<{ id_token: string }>(provider.token_endpoint, {
      method: 'POST',
      body: new URLSearchParams({
        grant_type: 'authorization_code', code: req.query.code, code_verifier: verifier,
        redirect_uri: config.oidc.redirectUri, client_id: config.oidc.clientId, client_secret: config.oidc.clientSecret,
      }),
    });
    const user = await identity(provider, token.id_token, nonce);
    const sid = random();
    await redis.set('switchboard:session:' + sid, JSON.stringify(user), 'EX', sessionSeconds);
    putCookie(res, sessionCookie, sid, sessionSeconds);
    res.redirect(new URL('/', config.webOrigin).href);
  } catch {
    res.status(401).send('Sign-in failed. Start again from the inbox.');
  }
});

auth.post('/logout', async (req, res, next) => {
  try {
    const sid = cookie(req, sessionCookie);
    if (sid) await redis.del('switchboard:session:' + sid);
    res.clearCookie(sessionCookie, cookies).sendStatus(204);
  } catch (error) { next(error); }
});
