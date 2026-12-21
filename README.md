<div align="center">

# AI Chat Web Proxy

**Unofficial local OpenAI-compatible proxy for ChatGPT and Gemini Temporary Chat**

![Node.js](https://img.shields.io/badge/Node.js-%3E%3D22.12-339933?logo=nodedotjs&logoColor=white)
![Express](https://img.shields.io/badge/Express-HTTP%20API-000000?logo=express&logoColor=white)
![Puppeteer](https://img.shields.io/badge/Puppeteer-Chrome%20automation-40B5A4?logo=puppeteer&logoColor=white)
![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)

[English](#english) · [Tiếng Việt](#tiếng-việt)

</div>

> [!WARNING]
> This project automates the ChatGPT and Gemini websites using your signed-in browser session. It is not an official OpenAI or Google API client, has no API authentication, and should be used only on a trusted local machine.

## Contents

- [English](#english)
  - [Overview](#overview)
  - [Requirements](#requirements)
  - [Demo video](#demo-video)
  - [Install and run](#install-and-run)
  - [Connect OpenAI-compatible apps](#connect-openai-compatible-apps)
  - [Configuration](#configuration)
  - [HTTP API](#http-api)
  - [Windows launcher](#windows-launcher)
  - [Troubleshooting](#troubleshooting)
  - [Limitations and security](#limitations-and-security)
  - [Project layout](#project-layout)
- [Tiếng Việt](#tiếng-việt)
  - [Tổng quan](#tổng-quan)
  - [Yêu cầu](#yêu-cầu)
  - [Video demo](#video-demo)
  - [Cài đặt và khởi chạy](#cài-đặt-và-khởi-chạy)
  - [Kết nối ứng dụng OpenAI-compatible](#kết-nối-ứng-dụng-openai-compatible)
  - [Cấu hình](#cấu-hình)
  - [HTTP API](#http-api-1)
  - [Launcher Windows](#launcher-windows)
  - [Khắc phục sự cố](#khắc-phục-sự-cố)
  - [Giới hạn và an toàn](#giới-hạn-và-an-toàn)
  - [Cấu trúc dự án](#cấu-trúc-dự-án)

## English

### Overview

This local Node.js service exposes a small, OpenAI-compatible Chat Completions endpoint. It uses Puppeteer to control a Chrome session and returns replies from website Temporary Chats:

- A `model` beginning with `gemini` (case-insensitive) is routed to Gemini Temporary Chat.
- Any other model value, including `gpt-4o`, is routed to ChatGPT Temporary Chat.
- Both providers use the same proxy port and the same Chrome process, but use separate website tabs.
- Text and Base64 image data URLs are supported. Browser work is put through one queue and runs sequentially.

The `model` value selects the provider route only. It does **not** select a model inside ChatGPT or Gemini; the active model on each website is controlled by that website/account.

```mermaid
flowchart LR
    A[OpenAI-compatible app] -->|POST /v1/chat/completions| B[Express :3000]
    B --> C[Sequential request queue]
    C --> D[Puppeteer + shared Chrome]
    D -->|model starts with gemini| E[Gemini Temporary Chat]
    D -->|all other models| F[ChatGPT Temporary Chat]
    E --> D
    F --> D
    D --> B
    B -->|Chat Completions-shaped JSON| A
```

Each request starts a fresh Temporary Chat. System and developer messages are combined into instructions; only the latest user message is sent as the current request. Earlier user and assistant turns are not replayed, so this endpoint does not maintain a multi-turn conversation.

### Requirements

- Windows is the default target because the default Chrome executable and profile paths use Windows environment variables.
- Node.js `22.12.0` or later and npm. The installed Puppeteer version requires this Node.js version or later.
- Google Chrome installed at the configured path.
- A ChatGPT account signed in to the Chrome profile used by the proxy.
- A Gemini account signed in to the same profile if you intend to use Gemini.

The proxy starts Chrome with a dedicated user-data directory by default. Sign in to the provider websites in that Chrome window; signing in to a different Chrome profile will not authenticate this proxy.

### Demo video

https://github.com/user-attachments/assets/0ab10d28-4837-4293-95dd-16a9734917c3

### Install and run

1. Open PowerShell in the project root (the directory containing `package.json` and `server.js`).
2. Install dependencies:

   ```powershell
   npm install
   ```

3. Start the proxy:

   ```powershell
   npm start
   ```

4. Keep the terminal and Chrome window open. On first start, the proxy launches or connects to Chrome and prepares ChatGPT. Sign in to ChatGPT in that window if prompted. Sign in to Gemini in the same profile before sending a Gemini request; its tab is opened when needed.
5. Check readiness and the advertised models:

   ```powershell
   Invoke-RestMethod 'http://127.0.0.1:3000/status' | ConvertTo-Json -Compress
   Invoke-RestMethod 'http://127.0.0.1:3000/status?provider=gemini' | ConvertTo-Json -Compress
   Invoke-RestMethod 'http://127.0.0.1:3000/v1/models' | ConvertTo-Json -Depth 4
   ```

The HTTP API listens on `127.0.0.1:3000` by default. Stop a manually started proxy with `Ctrl+C` in its terminal.

### Connect OpenAI-compatible apps

1. Start the proxy and wait until it is ready **before** opening or refreshing the model list in your application. OpenAI-compatible apps fetch models from the configured server and cannot discover them while the proxy is stopped.
2. Select the OpenAI-compatible provider/API option in the app and set this base URL:

   ```text
   http://localhost:3000/v1
   ```

3. Refresh/load the models. The proxy advertises `gpt-4o` and `gemini`.
4. Choose `gemini` for Gemini Temporary Chat or `gpt-4o` for ChatGPT Temporary Chat, then run your task. Do not configure a second port for Gemini; provider selection is based on the model name.

If the app was opened before the proxy started, refresh the model list or reopen the provider settings after the proxy is ready.

### Configuration

Set environment variables in the process environment before running `npm start`. The Windows launcher described below fixes the API port to `3000`.

| Variable | Default | Description |
| --- | --- | --- |
| `PORT` | `3000` | HTTP API port for direct `node server.js` / `npm start` runs. The server binds to `127.0.0.1`; the Windows launcher always uses `3000`. |
| `CHAT_URL` | `https://chatgpt.com/` | ChatGPT base URL. |
| `GEMINI_URL` | `https://gemini.google.com/app` | Gemini page opened for Gemini requests. |
| `CHROME_PATH` | `C:\Program Files\Google\Chrome\Application\chrome.exe` | Chrome executable used when the proxy needs to start Chrome. |
| `CHROME_PROFILE` | `%LOCALAPPDATA%\KoharuChromeProfile` | Chrome user-data directory used when the proxy starts Chrome. |
| `PROJECT_LINK` | `/g/g-p-6879204074488191b4d06d1b76b5696f-game/project` | ChatGPT project path used by the existing ChatGPT flow. Set this to a project path available to your signed-in account if the default is not yours. |

The Chrome DevTools Protocol endpoint is fixed at `127.0.0.1:9222`; it is not configurable through an environment variable. When running `npm start` directly, the proxy can connect to an existing Chrome browser on that endpoint. The Windows launcher instead fails closed if either port `3000` or `9222` is already occupied; it will not adopt or terminate an existing process.

Example: set a different ChatGPT project path in PowerShell before starting the process:

```powershell
$env:PROJECT_LINK = '/g/your-project-path'
npm start
```

### HTTP API

#### `GET /status`

Initializes/checks the ChatGPT browser tab and returns readiness. Use `GET /status?provider=gemini` to initialize/check Gemini instead. A ready response includes `status: ready`, `mode: temporary`, `provider`, and `queue: enabled`; an unavailable provider returns HTTP `503`.

#### `GET /v1/models`

Returns the static model list `gpt-4o` and `gemini`. These IDs are routing labels, not a list of models fetched from the provider websites.

#### `POST /v1/chat/completions`

Accepts a JSON object with a non-empty `messages` array. The JSON body limit is 20 MB. A simple PowerShell request:

```powershell
$body = @{
    model = 'gpt-4o'
    messages = @(
        @{ role = 'system'; content = 'Answer concisely.' }
        @{ role = 'user'; content = 'Hello!' }
    )
} | ConvertTo-Json -Depth 10

Invoke-RestMethod `
    -Uri 'http://127.0.0.1:3000/v1/chat/completions' `
    -Method Post `
    -ContentType 'application/json' `
    -Body $body
```

Use `model = 'gemini'` to route the same request shape to Gemini. For image input, the latest user message can contain both text and an OpenAI-style `image_url` part:

```json
{
  "model": "gemini",
  "messages": [
    {
      "role": "user",
      "content": [
        { "type": "text", "text": "Describe this image." },
        {
          "type": "image_url",
          "image_url": { "url": "data:image/png;base64,REPLACE_WITH_BASE64_DATA" }
        }
      ]
    }
  ]
}
```

Images must be Base64 data URLs. Supported MIME types are PNG, JPEG, WebP, GIF, BMP, and AVIF. The proxy writes image bytes to temporary files for browser upload and removes those files after the upload attempt. Remote image URLs are not accepted.

The endpoint returns a non-streaming Chat Completions-shaped JSON response. A request with `stream: true` does not produce server-sent events. The response's `usage` token counts are currently zero; measured session usage is logged by the server. Browser operations from both providers share a single sequential queue.

### Windows launcher

The Windows supervisor and shortcut helper are in `start-proxy/`. You can still run the proxy directly with `npm install` followed by `npm start`; these launcher instructions are for the Desktop shortcut workflow.

1. From PowerShell in the project root, run:

   ```powershell
   .\start-proxy\create-proxy-shortcut.ps1
   ```

2. The helper finds the project root by locating `server.js` next to the script's parent directory, then creates or updates `start-proxy-server.lnk` on the current user's Desktop. It does not prompt you to choose a folder.
3. Open the Desktop shortcut. It starts the proxy at `127.0.0.1:3000`, prepares ChatGPT and Gemini Temporary Chat tabs, checks both status endpoints, `/v1/models`, and Chrome DevTools before showing READY, then keeps the terminal open for requests.
4. Proxy stdout and stderr stream into the terminal and are also saved under `%LOCALAPPDATA%\ChatGPTWebProxyLauncher\Logs` alongside launcher logs.
5. Press `Ctrl+C`, close either provider's Chrome session, or close the terminal to stop the launcher session. It requests graceful `POST /shutdown`; when Windows allows Job Object assignment it uses kill-on-close containment, otherwise it revalidates recorded process IDs, creation times, and paths before cleanup. If port `3000` or `9222` is already occupied, startup fails without taking over or stopping that process.

Note: If you rename or move the project folder after creating the Desktop shortcut, the existing shortcut may still point to the old path. From the new project root, run `.\start-proxy\create-proxy-shortcut.ps1` again to update it.

The launcher is Windows-specific, always uses port `3000`, expects `fnm.exe` at `%LOCALAPPDATA%\Microsoft\WinGet\Links\fnm.exe`, and runs Node.js `26.15.0` through `fnm` (which satisfies the package's `>=22.12.0` requirement). Keep the launcher terminal open while using the proxy.

### Troubleshooting

| Symptom | What to check |
| --- | --- |
| An OpenAI-compatible app cannot connect or shows no models | Start the proxy first, confirm `http://127.0.0.1:3000/status` responds, then refresh the app's model list. Verify its base URL is `http://localhost:3000/v1`. |
| `GET /status` returns `503` | Check the proxy console, Chrome window, network access, and ChatGPT sign-in. |
| Gemini reports not ready | Sign in to Gemini in the Chrome profile controlled by the proxy, then check `GET /status?provider=gemini`. Confirm Temporary Chat is available for that account. |
| The Windows launcher reports a port conflict | Check whether another process is already listening on `3000` or `9222`. The launcher intentionally leaves it untouched; close that process yourself only if you know it is safe. |
| Chrome cannot start | Verify `CHROME_PATH` exists and that the configured profile can be opened. When using `npm start` directly, an existing Chrome DevTools endpoint can be used at `127.0.0.1:9222`; the launcher requires that port to be free before starting. |
| A request returns an error or times out | Check the server log and the provider website for sign-in prompts, upload limits, rate limits, or UI changes. |

### Limitations and security

- This is browser automation, not an official OpenAI or Google API. Website UI changes, account features, rate limits, and provider availability can break requests.
- Each request creates a fresh Temporary Chat and sends only the latest user message plus system/developer instructions. The proxy does not replay earlier conversation turns.
- The `model` field routes to a website; it does not set the active model on that website.
- The server has no API authentication. It binds to loopback by default; do not expose the HTTP API or Chrome debugging port to an untrusted network.
- Request logs contain message previews and metadata. Do not send secrets or sensitive personal data unless you accept that they may appear in local logs.
- Canceling a client request does not guarantee that work already submitted to a provider website is canceled.
- Temporary Chat behavior, retention, availability, and usage limits are governed by each provider and account. Follow their terms and applicable policies.

### Project layout

```text
.
├── browser.js                  # Shared Chrome/Puppeteer lifecycle and ChatGPT automation
├── gemini.js                   # Gemini Temporary Chat and image handling
├── server.js                   # Express API, provider routing, queue, and shutdown
├── package.json                # npm metadata, scripts, and dependencies
├── package-lock.json           # Locked npm dependency tree
├── README.md
├── LICENSE
└── start-proxy/
    ├── create-proxy-shortcut.ps1
    ├── start-proxy-server.ps1
```

### License

This project is distributed under the MIT License. See [`LICENSE`](LICENSE).

## Tiếng Việt

### Tổng quan

Đây là dịch vụ Node.js chạy cục bộ, cung cấp endpoint Chat Completions tương thích một phần với OpenAI. Dịch vụ dùng Puppeteer điều khiển phiên Chrome và trả lời từ Temporary Chat trên website:

- `model` bắt đầu bằng `gemini` (không phân biệt chữ hoa/thường) sẽ được chuyển tới Gemini Temporary Chat.
- Các giá trị model khác, bao gồm `gpt-4o`, được chuyển tới ChatGPT Temporary Chat.
- Cả hai provider dùng chung một cổng proxy và một tiến trình Chrome, nhưng sử dụng các tab website riêng.
- Hỗ trợ văn bản và ảnh dạng Base64 data URL. Các thao tác trình duyệt được đưa vào cùng một hàng đợi và chạy tuần tự.

Trường `model` chỉ chọn nhánh provider, **không** chọn model bên trong ChatGPT hoặc Gemini; model thực tế đang hoạt động do website/tài khoản điều khiển.

```mermaid
flowchart LR
    A[Ứng dụng OpenAI-compatible] -->|POST /v1/chat/completions| B[Express :3000]
    B --> C[Hàng đợi tuần tự]
    C --> D[Puppeteer + Chrome dùng chung]
    D -->|model bắt đầu bằng gemini| E[Gemini Temporary Chat]
    D -->|model khác| F[ChatGPT Temporary Chat]
    E --> D
    F --> D
    D --> B
    B -->|JSON dạng Chat Completions| A
```

Mỗi yêu cầu tạo một Temporary Chat mới. Tin nhắn system và developer được ghép thành chỉ dẫn; chỉ tin nhắn user mới nhất được gửi làm yêu cầu hiện tại. Các lượt user và assistant trước đó không được gửi lại, vì vậy endpoint này không duy trì hội thoại nhiều lượt.

### Yêu cầu

- Mặc định hướng đến Windows vì đường dẫn Chrome và hồ sơ Chrome sử dụng biến môi trường của Windows.
- Node.js từ `22.12.0` trở lên và npm. Phiên bản Puppeteer hiện dùng yêu cầu phiên bản Node.js này trở lên.
- Đã cài Google Chrome tại đường dẫn được cấu hình.
- Có tài khoản ChatGPT đăng nhập trong hồ sơ Chrome mà proxy sử dụng.
- Nếu dùng Gemini, có tài khoản Gemini đăng nhập trong cùng hồ sơ đó.

Mặc định proxy khởi chạy Chrome với một thư mục dữ liệu riêng. Hãy đăng nhập các website trong chính cửa sổ Chrome đó; đăng nhập ở hồ sơ Chrome khác sẽ không xác thực cho proxy.

### Video demo

https://github.com/user-attachments/assets/0ab10d28-4837-4293-95dd-16a9734917c3

### Cài đặt và khởi chạy

1. Mở PowerShell tại thư mục gốc dự án (thư mục chứa `package.json` và `server.js`).
2. Cài các thư viện phụ thuộc:

   ```powershell
   npm install
   ```

3. Khởi chạy proxy:

   ```powershell
   npm start
   ```

4. Giữ terminal và cửa sổ Chrome mở. Lần đầu chạy, proxy sẽ mở hoặc kết nối Chrome rồi chuẩn bị ChatGPT. Nếu được yêu cầu, hãy đăng nhập ChatGPT trong cửa sổ đó. Hãy đăng nhập Gemini trong cùng hồ sơ trước khi gửi yêu cầu Gemini; tab Gemini sẽ được mở khi cần.
5. Kiểm tra trạng thái và danh sách model:

   ```powershell
   Invoke-RestMethod 'http://127.0.0.1:3000/status' | ConvertTo-Json -Compress
   Invoke-RestMethod 'http://127.0.0.1:3000/status?provider=gemini' | ConvertTo-Json -Compress
   Invoke-RestMethod 'http://127.0.0.1:3000/v1/models' | ConvertTo-Json -Depth 4
   ```

Mặc định HTTP API lắng nghe tại `127.0.0.1:3000`. Dừng proxy chạy trực tiếp bằng `Ctrl+C` trong terminal.

### Kết nối ứng dụng OpenAI-compatible

1. Khởi chạy proxy và chờ proxy sẵn sàng **trước khi** mở hoặc làm mới danh sách model trong ứng dụng. Các ứng dụng OpenAI-compatible tải model từ máy chủ đã cấu hình và không thể nhận diện model khi proxy chưa chạy.
2. Chọn tùy chọn provider/API OpenAI-compatible trong ứng dụng và nhập Base URL:

   ```text
   http://localhost:3000/v1
   ```

3. Làm mới/tải danh sách model. Proxy công bố `gpt-4o` và `gemini`.
4. Chọn `gemini` để dùng Gemini Temporary Chat hoặc `gpt-4o` để dùng ChatGPT Temporary Chat, sau đó chạy tác vụ. Không cần cấu hình cổng thứ hai cho Gemini; provider được chọn theo tên model.

Nếu ứng dụng được mở trước khi proxy chạy, hãy làm mới danh sách model hoặc mở lại cài đặt provider sau khi proxy đã sẵn sàng.

### Cấu hình

Đặt biến môi trường trong môi trường của tiến trình trước khi chạy `npm start`. Launcher Windows được mô tả bên dưới luôn cố định cổng API là `3000`.

| Biến | Mặc định | Mô tả |
| --- | --- | --- |
| `PORT` | `3000` | Cổng HTTP khi chạy trực tiếp `node server.js` / `npm start`. Server bind vào `127.0.0.1`; launcher Windows luôn dùng `3000`. |
| `CHAT_URL` | `https://chatgpt.com/` | URL gốc ChatGPT. |
| `GEMINI_URL` | `https://gemini.google.com/app` | Trang Gemini được mở khi có yêu cầu Gemini. |
| `CHROME_PATH` | `C:\Program Files\Google\Chrome\Application\chrome.exe` | Đường dẫn chương trình Chrome khi proxy cần tự mở Chrome. |
| `CHROME_PROFILE` | `%LOCALAPPDATA%\KoharuChromeProfile` | Thư mục dữ liệu Chrome được dùng khi proxy khởi chạy Chrome. |
| `PROJECT_LINK` | `/g/g-p-6879204074488191b4d06d1b76b5696f-game/project` | Đường dẫn project ChatGPT mà luồng ChatGPT hiện tại sử dụng. Nếu đường dẫn mặc định không thuộc tài khoản của bạn, hãy đặt đường dẫn project phù hợp. |

Endpoint Chrome DevTools Protocol được cố định tại `127.0.0.1:9222`, không cấu hình được bằng biến môi trường. Khi chạy trực tiếp bằng `npm start`, proxy có thể kết nối Chrome đang lắng nghe ở cổng đó. Launcher Windows sẽ từ chối khởi chạy nếu cổng `3000` hoặc `9222` đã được sử dụng; launcher không nhận quyền sở hữu và không dừng tiến trình có sẵn.

Ví dụ đặt đường dẫn project ChatGPT khác trong PowerShell trước khi khởi chạy:

```powershell
$env:PROJECT_LINK = '/g/duong-dan-project-cua-ban'
npm start
```

### HTTP API

#### `GET /status`

Khởi tạo/kiểm tra tab trình duyệt ChatGPT và trả trạng thái sẵn sàng. Dùng `GET /status?provider=gemini` để khởi tạo/kiểm tra Gemini. Khi sẵn sàng, phản hồi có `status: ready`, `mode: temporary`, `provider` và `queue: enabled`; provider chưa sẵn sàng trả HTTP `503`.

#### `GET /v1/models`

Trả danh sách model cố định `gpt-4o` và `gemini`. Đây là ID dùng để định tuyến, không phải danh sách model được tải trực tiếp từ website.

#### `POST /v1/chat/completions`

Nhận JSON object có mảng `messages` không rỗng. Giới hạn body JSON là 20 MB. Ví dụ gửi yêu cầu PowerShell:

```powershell
$body = @{
    model = 'gpt-4o'
    messages = @(
        @{ role = 'system'; content = 'Hãy trả lời ngắn gọn.' }
        @{ role = 'user'; content = 'Xin chào!' }
    )
} | ConvertTo-Json -Depth 10

Invoke-RestMethod `
    -Uri 'http://127.0.0.1:3000/v1/chat/completions' `
    -Method Post `
    -ContentType 'application/json' `
    -Body $body
```

Đặt `model = 'gemini'` để chuyển cùng định dạng yêu cầu sang Gemini. Tin nhắn user mới nhất có thể chứa đồng thời văn bản và phần `image_url` kiểu OpenAI:

```json
{
  "model": "gemini",
  "messages": [
    {
      "role": "user",
      "content": [
        { "type": "text", "text": "Hãy mô tả ảnh này." },
        {
          "type": "image_url",
          "image_url": { "url": "data:image/png;base64,THAY_BANG_DU_LIEU_BASE64" }
        }
      ]
    }
  ]
}
```

Ảnh phải là Base64 data URL. Các MIME type được hỗ trợ: PNG, JPEG, WebP, GIF, BMP và AVIF. Proxy ghi byte ảnh ra tệp tạm để tải lên qua trình duyệt rồi xóa tệp sau lần thử tải lên. Không hỗ trợ URL ảnh từ xa.

Endpoint trả JSON theo dạng Chat Completions, không trả dữ liệu streaming. Yêu cầu có `stream: true` không tạo luồng server-sent events. Số token trong `usage` hiện được trả về là 0; số liệu sử dụng đo được được ghi vào log server. Các thao tác trình duyệt của cả hai provider dùng chung một hàng đợi tuần tự.

### Launcher Windows

Supervisor Windows và script tạo shortcut nằm trong `start-proxy/`. Bạn vẫn có thể chạy proxy trực tiếp bằng `npm install`, sau đó `npm start`; phần này hướng dẫn cách dùng shortcut Desktop.

1. Mở PowerShell tại thư mục gốc dự án và chạy:

   ```powershell
   .\start-proxy\create-proxy-shortcut.ps1
   ```

2. Script tự tìm thư mục gốc dự án từ vị trí script và `server.js`, sau đó tạo hoặc cập nhật `start-proxy-server.lnk` trên Desktop của người dùng hiện tại. Script không yêu cầu chọn thư mục.
3. Mở shortcut. Proxy sẽ chạy tại `127.0.0.1:3000`, chuẩn bị các tab ChatGPT và Gemini Temporary Chat, kiểm tra hai endpoint status, `/v1/models` và Chrome DevTools trước khi báo READY, rồi giữ terminal mở để nhận request.
4. Stdout/stderr của proxy được stream trực tiếp ra terminal và đồng thời lưu cùng log launcher tại `%LOCALAPPDATA%\ChatGPTWebProxyLauncher\Logs`.
5. Nhấn `Ctrl+C`, đóng phiên Chrome của provider hoặc đóng terminal để dừng phiên launcher. Launcher gọi `POST /shutdown` để dừng graceful; nếu Windows cho phép gán Job Object, launcher dùng cơ chế kill-on-close, nếu không sẽ xác minh lại PID, thời điểm tạo và đường dẫn process đã ghi nhận trước khi dọn dẹp. Nếu cổng `3000` hoặc `9222` đã được sử dụng, launcher báo xung đột và để nguyên tiến trình đó.

Lưu ý: Nếu đổi tên hoặc di chuyển thư mục dự án sau khi tạo shortcut Desktop, shortcut hiện có có thể vẫn trỏ tới đường dẫn cũ. Hãy mở PowerShell tại thư mục gốc dự án mới và chạy lại `.\start-proxy\create-proxy-shortcut.ps1` để cập nhật shortcut.

Launcher chỉ dành cho Windows, luôn dùng cổng `3000`, yêu cầu `fnm.exe` tại `%LOCALAPPDATA%\Microsoft\WinGet\Links\fnm.exe` và chạy Node.js `26.15.0` qua `fnm` (đáp ứng yêu cầu `>=22.12.0` trong package). Giữ terminal launcher mở trong khi sử dụng proxy.

### Khắc phục sự cố

| Hiện tượng | Cần kiểm tra |
| --- | --- |
| Ứng dụng OpenAI-compatible không kết nối hoặc không thấy model | Khởi chạy proxy trước, xác nhận `http://127.0.0.1:3000/status` phản hồi, sau đó làm mới danh sách model trong ứng dụng. Kiểm tra Base URL là `http://localhost:3000/v1`. |
| `GET /status` trả `503` | Kiểm tra console proxy, cửa sổ Chrome, kết nối mạng và trạng thái đăng nhập ChatGPT. |
| Gemini báo chưa sẵn sàng | Đăng nhập Gemini trong hồ sơ Chrome proxy đang điều khiển, sau đó kiểm tra `GET /status?provider=gemini`. Xác nhận tài khoản có Temporary Chat. |
| Launcher Windows báo xung đột cổng | Kiểm tra có tiến trình khác đang lắng nghe ở `3000` hoặc `9222`. Launcher cố ý không đụng tới process đó; chỉ tự đóng nếu bạn biết chắc là an toàn. |
| Chrome không khởi động được | Kiểm tra `CHROME_PATH` có tồn tại và hồ sơ được cấu hình có thể mở. Khi chạy trực tiếp bằng `npm start`, có thể dùng endpoint Chrome DevTools sẵn có tại `127.0.0.1:9222`; launcher yêu cầu cổng này còn trống. |
| Yêu cầu lỗi hoặc timeout | Xem log server và website provider để kiểm tra yêu cầu đăng nhập, giới hạn tải ảnh, hạn mức hoặc thay đổi giao diện. |

### Giới hạn và an toàn

- Đây là tự động hóa trình duyệt, không phải API chính thức của OpenAI hoặc Google. Thay đổi giao diện website, tính năng tài khoản, hạn mức và tình trạng dịch vụ có thể làm yêu cầu thất bại.
- Mỗi yêu cầu tạo Temporary Chat mới và chỉ gửi tin nhắn user mới nhất cùng chỉ dẫn system/developer. Proxy không gửi lại lịch sử hội thoại.
- Trường `model` định tuyến tới website, không đặt model đang hoạt động trên website.
- Server không có xác thực API. Mặc định server chỉ bind loopback; không công khai HTTP API hoặc cổng Chrome debugging ra mạng không đáng tin cậy.
- Log yêu cầu có bản xem trước tin nhắn và metadata. Tránh gửi bí mật hoặc dữ liệu cá nhân nhạy cảm nếu bạn không chấp nhận khả năng chúng xuất hiện trong log cục bộ.
- Hủy yêu cầu ở phía client không đảm bảo thao tác đã gửi tới website provider cũng bị hủy.
- Cách hoạt động, lưu giữ dữ liệu, tính khả dụng và giới hạn của Temporary Chat phụ thuộc nhà cung cấp và tài khoản. Hãy tuân thủ điều khoản của họ và các chính sách áp dụng.

### Cấu trúc dự án

```text
.
├── browser.js                  # Vòng đời Chrome/Puppeteer dùng chung và tự động hóa ChatGPT
├── gemini.js                   # Gemini Temporary Chat và xử lý ảnh
├── server.js                   # Express API, định tuyến provider, hàng đợi và shutdown
├── package.json                # Metadata npm, script và dependencies
├── package-lock.json           # Cây dependencies đã khóa phiên bản
├── README.md
├── LICENSE
└── start-proxy/
    ├── create-proxy-shortcut.ps1
    ├── start-proxy-server.ps1
```

### Giấy phép

Dự án được phân phối theo MIT License. Xem [`LICENSE`](LICENSE).
