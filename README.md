# Moodle MCP

English · [繁體中文](README.zh-TW.md)

Connect an MCP client to your Moodle account to check deadlines, review grades, search course materials and read lecture slides. Run the server locally over stdio or serve it over Streamable HTTP with Hono on Cloudflare Workers.

**One deployment uses one Moodle account.** Anyone with the HTTP bearer token can access the courses, submissions and grades available to that account. Keep the endpoint private and use a separate token for MCP access.

## Choose a transport

| Mode | Start | Tools | File handling |
| --- | --- | ---: | --- |
| Local stdio | `node scripts/stdio.js` | 27 | Local parsing and PDF rendering |
| Local HTTP | `npm start` | 28 | Text extraction and one-time downloads using local Durable Objects |
| Cloudflare HTTP | [Deploy a Worker](#deploy-to-cloudflare-workers) | 28 | PDF conversion, page rendering, cached results, indexed search and one-time downloads |

Local HTTP uses [wrangler.local.jsonc](wrangler.local.jsonc). It connects to Moodle but does not require a Cloudflare account or run the production sync jobs.

## Get Started

Complete steps 1–3 for local HTTP. For remote clients, continue to [Cloudflare login and deployment](#deploy-to-cloudflare-workers). For a desktop client that runs the server itself, see [stdio setup](#moodle-login-and-stdio).

### 1. Install dependencies and create a local configuration

Install Node.js 22.19 or later. Clone the repository or extract the ZIP, then open a terminal in the directory containing `package.json`. The commands below use macOS, Linux or WSL.

```sh
npm ci
cp -n .dev.vars.example .dev.vars
openssl rand -hex 32
```

Save the random string printed by the last command as your `MCP_ACCESS_TOKEN`. Use a different secret from the one Moodle issues.

### 2. Sign in to Moodle and set environment variables

1. Sign in to your school's Moodle site in a browser. If your site is `https://moodle.example.edu`, open `https://moodle.example.edu/user/managetoken.php` and copy the **Moodle mobile web service** token. If the page is hidden, use the [login helper](#moodle-login-and-stdio).
2. If you used the helper, open `~/.config/moodle-mcp/token.json` in a local editor and copy only the `token` value. The HTTP Worker cannot read this local file automatically.
3. Edit `.dev.vars` and replace all three sample values below. Preserve any Moodle subdirectory in the REST endpoint, for example `https://example.edu/moodle/webservice/rest/server.php`.

```dotenv
MOODLE_URL="https://moodle.example.edu/webservice/rest/server.php"
MOODLE_TOKEN="your-moodle-mobile-web-service-token"
MCP_ACCESS_TOKEN="your-random-string-from-step-1"
```

Keep secrets, login callbacks and `token.json` out of GitHub. For automatic SSO, see [login options](#moodle-login-and-stdio).

### 3. Start the server and verify your connection

```sh
npm start
```

In your MCP client, choose **Streamable HTTP**, enter `http://localhost:8787/mcp`, and set the header `Authorization: Bearer <MCP_ACCESS_TOKEN>`. Clients that require OAuth need a separate OAuth integration.

To check the connection from another terminal, request your courses:

```sh
curl --silent --show-error --fail-with-body http://localhost:8787/mcp \
  -H "Authorization: Bearer $(node --env-file=.dev.vars -p 'process.env.MCP_ACCESS_TOKEN')" \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  --data '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"get_my_courses","arguments":{}}}'
```

Look for `result.structuredContent.result`. An HTTP 401 means the bearer token failed validation. For a tool error, check `result.content[0].text`.

### Moodle login and stdio

If your school hides the token page, try the login helper:

```sh
npm run login -- --site https://moodle.example.edu
```

Open the browser developer console before visiting the URL printed by the helper. After login, paste the `moodlemobile://token=...` callback into the hidden terminal prompt. The helper verifies the token and saves it to `~/.config/moodle-mcp/token.json`. Treat the callback and the token file as credentials.

For stdio, replace the path and URL in your client's configuration. The server loads the saved token unless you specify `MOODLE_TOKEN` or set a custom `MOODLE_TOKEN_FILE`.

```json
{
  "mcpServers": {
    "moodle-mcp": {
      "command": "node",
      "args": ["/absolute/path/to/moodle-mcp/scripts/stdio.js"],
      "env": {
        "MOODLE_URL": "https://moodle.example.edu/webservice/rest/server.php"
      }
    }
  }
}
```

To use the local environment file directly, run `node --env-file=.dev.vars scripts/stdio.js`. Both transports default to `Asia/Taipei` for deadlines and week boundaries. Set `MOODLE_MCP_TIMEZONE` to change it.

For compatible password-only SSO, set both `MOODLE_SSO_USERNAME` and `MOODLE_SSO_PASSWORD` in place of the Moodle token. For MFA or interactive login, use a token obtained through the browser. Keep optional stdio debug output (`MOODLE_MCP_DEBUG_DIR`) private because it contains raw Moodle responses.

## Work with course files

Use `list_course_files` to find the course file, then pass its identifiers to the relevant tool. Include `filepath` when multiple files share a name.

```json
{
  "courseid": 123,
  "moduleid": 456,
  "filename": "Worksheet.docx",
  "filepath": "/"
}
```

- **Read or summarize** with `read_course_file`. It supports PDF, DOCX, PPTX, XLSX, XLSM, HTML, subtitles, source code, text and images. Each call returns up to 140,000 characters. Follow the response header to continue with `offset` or `pages`.
- **Inspect a diagram** with `pages: "1,3-5"` and `as_images: true` on a PDF. Cloudflare and stdio can return up to five JPEG pages and attempt to include image-only pages automatically. Some MathType MTEF 5 equations in slides can be recovered. Verify complex formulas against the original.
- **Edit a copy** with `download_course_file` over HTTP. An agent with network access and a document editor can fetch `structuredContent.download_url` and edit the original bytes locally. The server never writes changes back to Moodle.

Files are limited to 25 MiB with a 60-second Moodle fetch timeout. Download URLs grant access to anyone holding the link for up to five minutes. The first GET consumes the grant even if the transfer fails. HEAD does not consume it. Use HTTPS, redact download paths in proxy logs and avoid automatic link previews. The Worker checks access and file version again before streaming the original.

For activity details, start with `get_course_content` and use `get_activity_details` for instructions, quiz rules and attempts. Discover all available tools with MCP `tools/list` or browse the [tool definitions](server/tools.json).

## Deploy to Cloudflare Workers

The production configuration enables background access to your Moodle account. Review the [background jobs and data storage](#what-runs-in-the-background) and your account limits first. R2 requires a subscription. The project uses estimated [usage budgets](server/budget.js) and cannot guarantee zero charges.

### 4. Sign in to Cloudflare and provision resources

Open another terminal in the repository root. When `login` opens the browser, sign in to Cloudflare and authorize Wrangler. Check the account with `whoami`.

```sh
npx wrangler login
npx wrangler whoami
cp -n wrangler.jsonc wrangler.production.jsonc
```

Create only the resources you do not already have.

```sh
npx wrangler d1 create moodle-mcp-db --location apac --no-update-config
npx wrangler kv namespace create moodle-mcp-cache --no-update-config
npx wrangler r2 bucket create moodle-mcp-documents --no-update-config
npx wrangler queues create moodle-mcp-sync
npx wrangler vectorize create moodle-mcp-materials --dimensions 1024 --metric cosine --no-update-config
```

In `wrangler.production.jsonc`, replace `REPLACE_WITH_D1_DATABASE_ID` and `REPLACE_WITH_KV_NAMESPACE_ID` with your own IDs. Keep binding names unchanged. If you reuse an existing configuration, compare it with the template when upgrading.

```sh
npx wrangler d1 migrations apply moodle-mcp-db --remote --config wrangler.production.jsonc
npm run check:worker -- --config wrangler.production.jsonc
```

### 5. Upload environment variables and deploy

Wrangler uses `.dev.vars` for local development. For the first deployment, create a Git-ignored `.env.production` from the template. Fill in the three values from step 2 using production credentials. Generate a separate production `MCP_ACCESS_TOKEN` if possible. Include only Worker secrets and leave Cloudflare login credentials out of the file.

```sh
cp -n .dev.vars.example .env.production
```

After editing and saving `.env.production`, deploy the code and secrets together. Check the names with `secret list`. With token login, expect `MOODLE_URL`, `MOODLE_TOKEN` and `MCP_ACCESS_TOKEN`.

```sh
npm run deploy -- --config wrangler.production.jsonc --secrets-file .env.production
npx wrangler secret list --config wrangler.production.jsonc
```

To rotate a single secret later, run the command below and enter its value at the prompt. Update your local production file too, so the next deployment keeps the new value. Escape literal `$` characters as `\$` in the deployment file or use the interactive prompt. See [Cloudflare Workers secrets](https://developers.cloudflare.com/workers/configuration/secrets/).

```sh
npx wrangler secret put MOODLE_TOKEN --config wrangler.production.jsonc
```

### 6. Connect to the deployed Worker

Append `/mcp` to the deployed Worker URL. Set `Authorization: Bearer <MCP_ACCESS_TOKEN>` with the production value and call `get_my_courses` to confirm access.

### What runs in the background

- A Cron Trigger checks for work every 15 minutes. Queues refresh Moodle data and prioritize outstanding assignments near their deadlines. To stop scheduling new jobs, set `triggers.crons` to `[]` and redeploy. Already queued jobs can still run.
- KV and D1 hold API snapshots. D1 indexes extracted text for keyword search. When no keyword matches, Workers AI and Vectorize can search by meaning. Course dates limit automatic indexing. Courses with missing dates may still qualify.
- R2 caches extracted text, PDF page results and rendered JPEGs. Browser Run handles page rendering. Original downloads stream directly from Moodle. Durable Objects coordinate login, concurrent requests, usage estimates and one-time grants.

## Development

```sh
npm test
npm run test:worker
npm run check:worker
```

Tests use Moodle fixtures. The Worker integration suite uses Miniflare, and the build check performs a dry run. See [server/app.js](server/app.js) for MCP routing and [server/cloud.js](server/cloud.js) for the Cloudflare entry point.

## Credits

This Hono port is based on [yeyueww/moodle-mcp](https://github.com/yeyueww/moodle-mcp/tree/7672043), originally derived from [loyaniu/moodle-mcp](https://github.com/loyaniu/moodle-mcp).
