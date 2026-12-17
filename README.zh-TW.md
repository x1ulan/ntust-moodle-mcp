# Moodle MCP

[English](README.md) · 繁體中文

用 Hono 在 Cloudflare Workers 上執行的 Moodle MCP 伺服器。它透過 Streamable HTTP 與 COORDINATOR 提供 28 個工具，可查詢課程、公告、作業期限與成績，也能讀取課程檔案。

## 本機啟動

需要 Node.js 22.19 以上。在專案根目錄執行：

```sh
npm ci
cp -n .dev.vars.example .dev.vars
```

在 `.dev.vars` 設定以下變數：

| 變數 | 說明 |
| --- | --- |
| `MOODLE_URL` | Moodle REST 網址，例如 `https://moodle.example.edu/webservice/rest/server.php` |
| `MOODLE_TOKEN` | Moodle **Mobile web service** 的 token |
| `MCP_ACCESS_TOKEN` | 給 MCP 客戶端用的獨立密鑰，可用 `openssl rand -hex 32` 產生 |

```sh
npm start
```

在支援自訂 HTTP header 的 MCP 客戶端選擇 **Streamable HTTP**，以 `http://localhost:8787/mcp` 為網址，並帶上 `Authorization: Bearer <MCP_ACCESS_TOKEN>`。所有通過驗證的客戶端都會使用同一個 Moodle 帳號。

也可以在另一個終端機呼叫 `get_my_courses`，用實際的 Moodle 帳號測試：

```sh
curl --silent --show-error --fail-with-body http://localhost:8787/mcp \
  -H "Authorization: Bearer $(node --env-file=.dev.vars -p 'process.env.MCP_ACCESS_TOKEN')" \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  --data '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"get_my_courses","arguments":{}}}'
```

成功時，`result.structuredContent.result` 會包含課程清單。HTTP `401` 代表應檢查 `MCP_ACCESS_TOKEN`。若收到 `result.isError: true`，可從 `result.content[0].text` 查看工具錯誤。

## 使用 stdio

本機 MCP 客戶端可直接啟動 Node.js，提供原版 27 個工具。HTTP 入口綁定 COORDINATOR 後另提供原檔下載。

將以下設定的絕對路徑和 Moodle 網址換成實際值。使用 `npm run login` 儲存的權杖，或在 `env` 加入 `MOODLE_TOKEN`。也可以用 `MOODLE_TOKEN_FILE` 指定權杖檔。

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

在終端機可用 `node --env-file=.dev.vars scripts/stdio.js` 啟動。stdio 支援相同的 SSO 帳密設定。設定 `MOODLE_MCP_DEBUG_DIR` 可在本機保存 Moodle API 的原始回應。兩種入口均使用 `MOODLE_MCP_TIMEZONE` 計算日期與週界，預設為 `Asia/Taipei`。

## 取得 Moodle token

先登入 Moodle，開啟 `https://<你的 Moodle 網域>/user/managetoken.php`，複製 **Moodle mobile web service** 的金鑰。若學校隱藏金鑰頁面，可用專案的 Moodle App 登入工具：

```sh
npm run login -- --site https://moodle.example.edu
```

在瀏覽器先開啟開發者工具的 Console，再開啟終端機印出的網址。完成登入後，把包含 `moodlemobile://token=...` 的訊息貼到終端機的隱藏提示。工具會向 Moodle 驗證金鑰，並將 Web Service token 存到 `~/.config/moodle-mcp/token.json`。支援純密碼 SSO 的學校也可以加上 `--sso`。

若要讓 Worker 自動重新登入，可設定 `MOODLE_SSO_USERNAME` 和 `MOODLE_SSO_PASSWORD`。Worker 會用 Durable Object 保存 token 與重試狀態。若學校需要 MFA 或其他互動式驗證，請先在瀏覽器登入，再設定 `MOODLE_TOKEN`。

## 查詢活動與讀取檔案

用 `get_course_content` 查看摘要、日期與限制。將課程 ID 和活動 ID 傳給 `get_activity_details`，可取得完整說明、測驗規則、作答紀錄和最佳成績。

`list_course_files` 包括課程資源、資料夾和作業附件。將 `courseid`、`moduleid`、`filename` 和 `filepath` 傳給 `read_course_file`，可讀取 PDF、DOCX、PPTX、XLSX、XLSM、HTML、字幕、文字、程式碼和圖片。PDF 和簡報可用 `pages` 指定頁碼，例如 `"1,3-5"`。文字可用 `offset` 分段取得。

PDF 設定 `as_images: true` 時，每次最多回傳五頁 JPEG。每個檔案上限 25 MiB，從 Moodle 取得檔案的逾時為 60 秒。stdio 在本機轉圖。`npm start` 使用 `wrangler.local.jsonc`，可在本機測試 Moodle API 和 PDF 文字讀取。完整雲端版的 PDF 全文由 Workers AI 處理，指定頁碼與轉圖使用 Browser Run。

### 長教材與公式

`read_course_file` 每次最多回傳 140,000 字，無需設定字數。若回應有 Truncated，請依標頭設定 `offset` 或 `pages` 續讀。PPTX 支援部分 MathType MTEF 5 格式的內嵌公式。雲端與 stdio 會嘗試為無文字的 PDF 頁面附圖，亦可指定 `pages` 和 `as_images: true` 核對原頁。

### 原檔下載與編輯

一般閱讀、摘要、問答請使用 `read_course_file`。要填寫 DOCX、修改簡報、轉檔或取得原檔時，可透過已驗證的 HTTP MCP 呼叫 `download_course_file`。例如：

```json
{ "courseid": 123, "moduleid": 456, "filename": "學習單.docx", "filepath": "/" }
```

Agent 在 300 秒內用 GET 取得 `structuredContent.download_url` 的檔案，使用自己的編輯環境處理副本。此連結持有人即可下載，請勿分享或交給預覽服務。首次 GET 即消耗授權，失敗需重新申請，HEAD 不消耗。正式環境請使用 HTTPS。若其他代理服務會記錄網址，請遮蔽下載路徑。

Worker 在簽發與下載時查驗 Moodle 權限，並比對帳號、修改時間與大小。檔案上限 25 MiB，直接串流，無原檔快取或回寫。HTTP 使用既有 COORDINATOR 綁定，stdio 不提供下載連結。

## 部署到 Cloudflare Workers

正式設定範本在 `wrangler.jsonc`。請使用 Git 忽略的 `wrangler.production.jsonc` 保存自己的資源 ID。部署前請確認[資料保存方式與用量管理](#免費額度優化)及帳號設定。排程開啟後會每 15 分鐘同步資料。Workers AI、Browser Run 與 Vectorize 的實際消耗由 Cloudflare 帳號統計。R2 需要另行啟用訂閱。

首次部署先安裝依賴和登入，接著只建立尚未存在的資源。已存在的資源要沿用原本的名稱和 ID。

```sh
npm ci
cp -n wrangler.jsonc wrangler.production.jsonc
npx wrangler login
npx wrangler d1 create moodle-mcp-db --location apac --no-update-config
npx wrangler kv namespace create moodle-mcp-cache --no-update-config
npx wrangler r2 bucket create moodle-mcp-documents --no-update-config
npx wrangler queues create moodle-mcp-sync
npx wrangler vectorize create moodle-mcp-materials --dimensions 1024 --metric cosine --no-update-config
```

將 D1 回傳的 UUID 寫入 `wrangler.production.jsonc` 的 `d1_databases[0].database_id`，KV 的 ID 寫入 `kv_namespaces[0].id`。保留原有的綁定名稱、遷移及其他欄位。先套用 D1 遷移，再部署。

```sh
npx wrangler d1 migrations apply moodle-mcp-db --remote --config wrangler.production.jsonc
npm run check:worker -- --config wrangler.production.jsonc
npm run deploy -- --config wrangler.production.jsonc
```

首次設定時，使用以下指令逐一輸入密鑰。若使用相同的既有 Worker，請沿用已設定的密鑰。自動登入可改用上節的 SSO 設定。

```sh
npx wrangler secret put MOODLE_URL --config wrangler.production.jsonc
npx wrangler secret put MOODLE_TOKEN --config wrangler.production.jsonc
npx wrangler secret put MCP_ACCESS_TOKEN --config wrangler.production.jsonc
```

將 Wrangler 顯示的網址加上 `/mcp`，作為 MCP 客戶端的伺服器網址。設定驗證時使用 `MCP_ACCESS_TOKEN`。ChatGPT 自訂 MCP App 若使用 OAuth，需要另外串接 OAuth 驗證。

## 專案結構與測試

- `server/` 放置 Hono 路由、Moodle 工具和檔案處理程式。正式入口是 `server/cloud.js`，本機入口是 `server/index.js`。
- `scripts/` 放置登入工具、stdio 入口與 PDF.js 靜態資產建置腳本。
- `tests/` 放置 JavaScript 測試和本機 Cloudflare Worker 整合測試。

```sh
npm test
npm run test:worker
npm run check:worker
```

測試使用模擬的 Moodle 服務即可執行。工具的完整參數與輸出格式可用 MCP 的 `tools/list` 查詢，也可以查看 [工具定義](server/tools.json)。

Hono 版本依據 [yeyueww/moodle-mcp](https://github.com/yeyueww/moodle-mcp/tree/7672043) 移植。專案源自 [loyaniu/moodle-mcp](https://github.com/loyaniu/moodle-mcp)。

### 免費額度優化

背景同步依截止日與繳交狀態調整查詢頻率，教材索引依 Moodle 開課起訖日期篩選。R2 會保存 PDF 的渲染結果及 JPEG，原始檔案下載仍採即時串流。內部預算使用既有 COORDINATOR，參見[用量設定](server/budget.js)。這些計數只涵蓋本專案。
