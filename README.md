# OAuth2 Proxy Test Environment

OAuth2 Proxy の挙動を検証するためのテスト環境です。

- **クラウド構成**: CloudFront + VPC Origin + Internal ALB + ECS Fargate (OAuth2 Proxy + Next.js) + Cognito
- **ローカル構成**: Docker Compose (OAuth2 Proxy + Next.js + Keycloak)

認証後に OAuth2 Proxy がアップストリームへ転送するヘッダー（`X-Forwarded-User`, `X-Forwarded-Email` 等）とトークンのクレームを Next.js アプリで確認できます。

## アーキテクチャ

### クラウド構成（AWS）

```text
Browser
  └─ HTTPS ─► CloudFront (*.cloudfront.net)
                └─ VPC Origin ─► Internal ALB (Private Subnet)
                                  └─► OAuth2 Proxy (:4180) ─► Next.js (:3000)
                                            │
                                            └─ OIDC ─► Cognito User Pool
```

| コンポーネント | 役割 |
|---|---|
| CloudFront | エントリーポイント。デフォルトドメイン使用。Cookie / Authorization ヘッダーをすべて転送 |
| VPC Origin | CloudFront → Internal ALB の接続。ALB のパブリック IP は不要 |
| Internal ALB | プライベートサブネット配置。CloudFront からのみアクセス可能 |
| OAuth2 Proxy | OIDC クライアント。認証後にクレームをヘッダーとして Next.js に転送 |
| Next.js | 転送されたヘッダー・トークンクレームを表示するサンプルアプリ |
| Cognito | OIDC プロバイダー |

### ローカル構成（Docker Compose）

```text
Browser
  └─ HTTP ─► OAuth2 Proxy (:4180) ─► Next.js (:3000)
                    │
                    └─ OIDC ─► Keycloak (:9080)
```

## 前提条件

### 共通

- Docker / Docker Compose
- Node.js 22+
- pnpm

### クラウド構成のみ

- AWS CLI（設定済み）
- AWS CDK v2 CLI: `pnpm add -g aws-cdk`

## ローカル環境での利用方法

### 1. Next.js 依存関係のインストール

```bash
cd app && pnpm install && cd ..
```

### 2. Docker Compose で起動

```bash
docker compose up --build
```

Keycloak の起動に 30〜60 秒かかります。以下のログが表示されたら準備完了です。

```text
keycloak  | Keycloak 26.x.x on JVM
```

### 3. ブラウザでアクセス

<http://localhost:4180> にアクセスすると Keycloak のログイン画面にリダイレクトされます。

**テストユーザー**

| ユーザー名 | パスワード | メールアドレス |
|---|---|---|
| `testuser` | `password` | `testuser@example.com` |

ログイン後、OAuth2 Proxy が転送したヘッダーとトークンクレームが表示されます。

### Keycloak 管理コンソール

<http://localhost:9080> （ユーザー: `admin` / パスワード: `admin`）

### 停止

```bash
docker compose down
```

## AWS クラウド構成のデプロイ方法

### 1. CDK 依存関係のインストール

```bash
cd cdk && pnpm install && cd ..
```

### 2. Bootstrap（初回のみ）

```bash
cd cdk && pnpm cdk bootstrap
```

### 3. デプロイ

```bash
cd cdk && pnpm deploy
```

デプロイ完了後、スタック出力に `AppUrl` が表示されます。

```text
Outputs:
Oauth2ProxyTestStack.AppUrl = https://xxxxxxxxxxxx.cloudfront.net
```

### 4. Cognito にテストユーザーを作成

AWS マネジメントコンソール → Cognito → User Pools → `oauth2-proxy-test-user-pool` → ユーザーを作成してください。

または CLI で作成:

```bash
USER_POOL_ID=$(aws cloudformation describe-stacks \
  --stack-name Oauth2ProxyTestStack \
  --query "Stacks[0].Outputs[?OutputKey=='CognitoUserPoolId'].OutputValue" \
  --output text)

aws cognito-idp admin-create-user \
  --user-pool-id "$USER_POOL_ID" \
  --username testuser@example.com \
  --user-attributes Name=email,Value=testuser@example.com Name=email_verified,Value=true \
  --temporary-password "TempPass123!" \
  --message-action SUPPRESS
```

### 5. 削除

```bash
cd cdk && pnpm destroy
```

## ディレクトリ構成

```text
oauth2-proxy-test/
├── app/                          # Next.js アプリ（クレーム表示）
│   ├── Dockerfile
│   ├── package.json
│   └── src/app/
│       └── page.tsx              # ヘッダー・クレーム表示ページ
├── oauth2-proxy/
│   └── oauth2-proxy-keycloak.cfg # ローカル用 OAuth2 Proxy 設定
├── keycloak/
│   └── realm-export.json         # Keycloak Realm 事前設定（テストユーザー含む）
├── docker-compose.yml            # ローカル環境
└── cdk/                          # AWS CDK v2 スタック
    └── lib/
        └── oauth2-proxy-test-stack.ts
```

## OAuth2 Proxy が転送するヘッダー

| ヘッダー名 | 内容 |
|---|---|
| `X-Forwarded-User` | ユーザー識別子（sub クレーム） |
| `X-Forwarded-Email` | メールアドレス |
| `X-Forwarded-Preferred-Username` | preferred_username クレーム |
| `X-Forwarded-Groups` | グループ一覧（カンマ区切り） |
| `X-Forwarded-Access-Token` | OAuth2 アクセストークン（JWT） |
| `Authorization: Bearer ...` | OIDC ID トークン |
