import { headers } from 'next/headers';

const OAUTH2_PROXY_HEADERS = [
  'x-forwarded-user',
  'x-forwarded-email',
  'x-forwarded-preferred-username',
  'x-forwarded-groups',
  'x-forwarded-access-token',
] as const;

function decodeJwtPayload(token: string): Record<string, unknown> | null {
  try {
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    const payload = parts[1];
    const padded = payload + '='.repeat((4 - (payload.length % 4)) % 4);
    const decoded = Buffer.from(padded, 'base64url').toString('utf-8');
    return JSON.parse(decoded) as Record<string, unknown>;
  } catch {
    return null;
  }
}

function extractBearerToken(authHeader: string | undefined): string | null {
  if (!authHeader) return null;
  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  return match ? (match[1] ?? null) : null;
}

export default async function HomePage() {
  const headerStore = await headers();

  const claimsHeaders = OAUTH2_PROXY_HEADERS.map((name) => ({
    name,
    value: headerStore.get(name),
  })).filter((h) => h.value !== null) as { name: string; value: string }[];

  const authHeader = headerStore.get('authorization') ?? undefined;
  const idToken = extractBearerToken(authHeader);
  const idTokenPayload = idToken ? decodeJwtPayload(idToken) : null;

  const accessToken = headerStore.get('x-forwarded-access-token');
  const accessTokenPayload = accessToken ? decodeJwtPayload(accessToken) : null;

  return (
    <div className="container">
      <div className="header">
        <h1>OAuth2 Proxy — Claims Viewer</h1>
        <p>OAuth2 Proxy が転送したヘッダー情報とトークンのクレームを表示しています。</p>
      </div>

      <div className="section">
        <h2>Forwarded Headers</h2>
        {claimsHeaders.length > 0 ? (
          <table className="table">
            <thead>
              <tr>
                <th>Header</th>
                <th>Value</th>
              </tr>
            </thead>
            <tbody>
              {claimsHeaders.map(({ name, value }) => (
                <tr key={name}>
                  <td>{name}</td>
                  <td>{value}</td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
          <div className="empty-state">
            OAuth2 Proxy からのヘッダーが見つかりません。
            直接アクセスしているか、OAuth2 Proxy の設定を確認してください。
          </div>
        )}
      </div>

      {idTokenPayload && (
        <div className="section">
          <h2>ID Token Claims <span className="badge">Authorization: Bearer</span></h2>
          <div className="token-block">
            <pre>{JSON.stringify(idTokenPayload, null, 2)}</pre>
          </div>
        </div>
      )}

      {accessTokenPayload && (
        <div className="section">
          <h2>Access Token Claims <span className="badge">x-forwarded-access-token</span></h2>
          <div className="token-block">
            <pre>{JSON.stringify(accessTokenPayload, null, 2)}</pre>
          </div>
        </div>
      )}

      {!idTokenPayload && !accessTokenPayload && accessToken && (
        <div className="section">
          <h2>Access Token (Raw)</h2>
          <div className="token-block">
            <pre>{accessToken}</pre>
          </div>
        </div>
      )}
    </div>
  );
}
