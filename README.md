# Moodle MCP

用 Hono 在 Cloudflare Workers 上執行的 Moodle MCP 伺服器。它透過 Streamable HTTP 提供 27 個工具，可查詢課程、公告、作業期限與成績，也能讀取課程文件或下載原檔。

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

## 取得 Moodle token

先登入 Moodle，開啟 `https://<你的 Moodle 網域>/user/managetoken.php`，複製 **Moodle mobile web service** 的金鑰。若學校隱藏金鑰頁面，可用專案的 Moodle App 登入工具：

```sh
npm run login -- --site https://moodle.example.edu
```

在瀏覽器先開啟開發者工具的 Console，再開啟終端機印出的網址。完成登入後，把包含 `moodlemobile://token=...` 的訊息貼到終端機的隱藏提示。工具會向 Moodle 驗證金鑰，並將 Web Service token 存到 `~/.config/moodle-mcp/token.json`。支援純密碼 SSO 的學校也可以加上 `--sso`。

若要讓 Worker 自動重新登入，可設定 `MOODLE_SSO_USERNAME` 和 `MOODLE_SSO_PASSWORD`。Worker 會用 Durable Object 保存 token 與重試狀態。若學校需要 MFA 或其他互動式驗證，請先在瀏覽器登入，再設定 `MOODLE_TOKEN`。

## 讀取與下載課程檔案

先用 `get_my_courses` 找到 `courseid`，再用 `list_course_files` 找到 `moduleid`、`filename` 和 `filepath`。

| 工具 | 用途 | 檔案上限 |
| --- | --- | --- |
| `read_course_file` | 將 PDF、DOCX、PPTX 或純文字的內容回傳給模型，也能回傳支援的圖片。 | Worker 內建解析 25 MiB；啟用額外解析服務後，文件可到 100 MiB。 |
| `get_course_file_download` | 產生有效期限為 5 分鐘的原檔下載連結。可用瀏覽器下載，再把檔案附到 ChatGPT。 | 512 MiB |

PDF 和投影片可用 `pages` 指定頁碼，例如 `1` 或 `2-5`。其他文字可用 `offset` 接續讀取，並用 `max_chars` 控制回傳長度。PDF 需要文字層才能擷取文字。持有下載連結的人可在有效期限內取得該檔案。

### 在本機測試大檔解析

在 `.dev.vars` 加入：

```dotenv
MOODLE_FILE_READER_URL="http://127.0.0.1:8080/read"
MOODLE_FILE_READER_TOKEN="自訂的解析服務密鑰"
```

在另一個終端機啟動解析服務，並重新啟動 `npm start`，讓 Worker 讀取設定：

```sh
node --env-file=.dev.vars scripts/file-reader.js
```

用 MCP 客戶端呼叫 `read_course_file`，例如：

```json
{
  "courseid": 123,
  "moduleid": 456,
  "filename": "講義.pdf",
  "filepath": "/",
  "pages": "1",
  "max_chars": 3000
}
```

Worker 會將大檔原始資料串流給解析服務，再把擷取的內容回傳給模型。下載與解析流程都可以直接串流，R2 可省略。

## 部署到 Cloudflare Workers

```sh
npm ci
npx wrangler login
npm run deploy
npx wrangler secret put MOODLE_URL
npx wrangler secret put MOODLE_TOKEN
npx wrangler secret put MCP_ACCESS_TOKEN
```

將 Wrangler 顯示的網址加上 `/mcp`，作為 MCP 客戶端的伺服器網址。設定驗證時使用 `MCP_ACCESS_TOKEN`。ChatGPT 自訂 MCP App 若使用 OAuth，需要另外串接 OAuth 驗證。

若需在正式環境解析大型文件，請在自己管理的 Node.js 服務上用 `npm run file-reader` 啟動解析器。服務預設監聽 `8080`，可由 `PORT` 調整，建議至少配置 1 GiB 記憶體。服務需要 HTTPS 並能接收最多 100 MiB 的串流請求，且兩端的 `MOODLE_FILE_READER_TOKEN` 必須一致：

```sh
npx wrangler secret put MOODLE_FILE_READER_URL
npx wrangler secret put MOODLE_FILE_READER_TOKEN
```

`MOODLE_FILE_READER_URL` 填入 `https://<你的解析服務>/read`。解析服務只會收到檔案內容與讀取參數，Moodle 憑證保存在 Worker。

## 專案結構與測試

- `server/` 放置 Hono 路由、Moodle 工具和檔案處理程式。Worker 入口是 `server/index.js`。
- `scripts/` 放置取得 token 與啟動大檔解析服務的命令。
- `tests/` 放置 JavaScript 測試和本機 Cloudflare Worker 整合測試。

```sh
npm test
npm run test:worker
npm run check:worker
```

測試使用模擬的 Moodle 服務即可執行。工具的完整參數與輸出格式可用 MCP 的 `tools/list` 查詢，也可以查看 [工具定義](server/tools.json)。

專案源自 [loyaniu/moodle-mcp](https://github.com/loyaniu/moodle-mcp)。
