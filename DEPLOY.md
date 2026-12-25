# 部署到公网（让玩家联网玩）

这份说明把 `lan-game` 部署到互联网上。部署后，玩家不需要和房主连同一个 Wi-Fi，打开一个 `https://...` 链接就能玩。

> 只需要上传 **`lan-game` 这个文件夹**，不要把整个项目上传：项目里的 `.android-build`、`android-sdk` 有 1GB 多，而且 Android 工程与公网网页版无关。

## 先看结论：选哪种方式

| 方式 | 适合谁 | 费用 | 特点 |
|---|---|---|---|
| **A. Render** | 想最快拿到公网链接、暂时不想买服务器 | 免费额度 | 自动 HTTPS，推代码即部署；空闲会休眠，首次打开要等一会儿 |
| **B. 自己的云服务器** | 想长期稳定、用自己域名 | 服务器 + 域名费用 | 最稳，可控；国内服务器用域名需要备案 |
| **C. 临时穿透** | 现在就想和外地朋友玩一局 | 免费 | 房主电脑必须一直开机；链接是临时的 |

如果你想“今天就能发给朋友玩”，先用 **方式 A**。如果访问 Render 很慢或打不开，再用 **方式 B**。

---

## 方式 A：Render（推荐入门）

### 第 1 步：把 `lan-game` 上传到 GitHub

需要一个 GitHub 账号。

1. 在 GitHub 新建一个空仓库，例如 `draw-guess`（推荐设为 Private 或 Public 都可以）。
2. 把这台电脑上的 `lan-game` 文件夹里的**全部内容**上传到这个仓库的根目录：
   - `server.js`、`words.js`、`public/` 是必需的
   - `package.json`、`Dockerfile`、`render.yaml` 是这次新加的部署文件，也一起上传
   - 推荐用 GitHub Desktop：`File → Add Local Repository`，选择 `lan-game` 文件夹，然后 `Publish repository`
   - 也可以直接拖拽上传到 GitHub 网页

> 不要把 `lan-game` 外层的 `android-sdk`、`.android-build`、`lan-game-android` 一起上传。只上传 `lan-game` 里面的内容。

### 第 2 步：在 Render 创建 Web Service

1. 登录 https://render.com ，用 GitHub 账号登录。
2. 点 **New → Web Service**，选择刚才的仓库。
3. 按下面填写：

| 项目 | 填什么 |
|---|---|
| Root Directory | 留空（仓库根目录就是 `lan-game`） |
| Runtime | Node |
| Build Command | `npm install` |
| Start Command | `npm start` |
| Instance Type | Free |
| Health Check Path | `/healthz` |

4. 点 **Create Web Service**，等待部署完成。页面会给出一个地址，类似：

```
https://draw-guess-xxxx.onrender.com
```

5. 打开这个地址，输入昵称、创建房间，把页面显示的邀请链接发给其他玩家即可。**任何人、任何网络都能打开。**

> 如果仓库里放的是**整个项目**（根目录能看到 `lan-game` 文件夹），就把 **Root Directory** 填成 `lan-game`，其余设置不变。
>
> 也可以用 Blueprint：仓库根目录有 `render.yaml` 时，Render 的 **New → Blueprint** 会自动读取这些设置。

### Render 免费版要注意

- 免费实例空闲约 15 分钟后会休眠；下一次有人打开链接需要等 30~60 秒左右才启动。
- 游戏进行中页面会保持 SSE 连接并定时有心跳，不会中途休眠。
- 服务一旦休眠/重新部署，内存里的房间、战绩和自定义词库会清空（这是代码本身用内存存房间导致的）。
- Render 是单进程、只有 1 个实例，正好适合这个游戏：**不要手动开多个实例**，因为房间状态在进程内存里，多实例会互相看不到房间。
- 如果 Render 要求绑定支付方式，或者你所在网络访问不了 Render，直接用方式 B。

---

## 方式 B：自己的云服务器（长期稳定）

适合阿里云/腾讯云轻量应用服务器、香港或海外 VPS。下面以 Ubuntu 22.04/24.04 为例。

### 1. 准备

- 一台有公网 IP 的 Linux 服务器（2 核 2G 足够，12 人游戏很轻）
- 安全组/防火墙放行：`22`（SSH）、`80`、`443`
- 如果要用域名 + HTTPS：一个域名，A 记录指向服务器公网 IP
  - 中国大陆服务器使用域名需要完成 ICP 备案；香港/海外服务器不需要
  - 不用域名也可以：直接 `http://公网IP:3000`，但需要在安全组放行 `3000`

### 2. 安装 Node.js

```bash
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt-get install -y nodejs
node -v
```

### 3. 上传文件

把 `lan-game` 整个文件夹传到服务器的 `/opt/draw-guess`，例如用 GitHub 克隆、WinSCP 或 `scp`：

```bash
sudo mkdir -p /opt/draw-guess
# 然后把本机 lan-game 里的 server.js、words.js、public/ 等文件放到这里
cd /opt/draw-guess
sudo npm start
```

看到 `你画我猜 · 联机版 已启动` 后按 Ctrl+C 停掉，改用 systemd 常驻。

### 4. 注册为系统服务

```bash
sudo tee /etc/systemd/system/draw-guess.service > /dev/null <<'EOF'
[Unit]
Description=Draw and Guess
After=network.target

[Service]
Type=simple
WorkingDirectory=/opt/draw-guess
ExecStart=/usr/bin/node server.js
Environment=NODE_ENV=production
Environment=PORT=3000
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
EOF

sudo systemctl daemon-reload
sudo systemctl enable --now draw-guess
sudo systemctl status draw-guess
```

此时用 `http://服务器公网IP:3000` 应该已经能访问（安全组放行 3000 后）。为了让地址更正式、支持 HTTPS，继续下一步。

### 5. 用 Caddy 做反向代理和自动 HTTPS（有域名时）

一条命令安装 Caddy（见 https://caddyserver.com/docs/install#debian-ubuntu-raspbian ）后，编辑 `/etc/caddy/Caddyfile`：

```caddyfile
draw.example.com {
    reverse_proxy 127.0.0.1:3000 {
        flush_interval -1
    }
}
```

把 `draw.example.com` 换成你的域名，然后：

```bash
sudo systemctl reload caddy
```

Caddy 会自动申请 HTTPS 证书。`flush_interval -1` 是为这个游戏的 SSE 实时连接加的，避免反代把消息缓冲起来。

使用 Caddy 后，建议把 systemd 里的监听地址改成只允许本机：

```ini
Environment=HOST=127.0.0.1
```

然后 `sudo systemctl restart draw-guess`。这样公网只能通过 80/443 访问，更安全。

不用 Caddy、直接 `http://公网IP:3000` 也可以玩；只是没有 HTTPS，复制邀请链接会退化到旧版浏览器复制方式。

### 6. 更新代码

把新的 `server.js`、`words.js`、`public/` 覆盖到 `/opt/draw-guess`，然后：

```bash
sudo systemctl restart draw-guess
```

重启会清空当前房间。

---

## 方式 C：临时公网地址（不买服务器）

如果你的电脑已经能用 `start.bat` 正常启动，只想临时让外地朋友连进来：

1. 安装 Cloudflare 的 `cloudflared`（Windows 可以在命令行执行 `winget install Cloudflare.cloudflared`，或从 Cloudflare 官网下载）。
2. 保持 `lan-game/start.bat` 开着（它监听本机 3000 端口）。
3. 另开一个命令行，执行：

```bash
cloudflared tunnel --url http://localhost:3000
```

4. 它会输出一个 `https://xxxx.trycloudflare.com` 的临时地址，把它发给朋友即可。
5. 两个窗口都要保持打开，房主电脑不能关机/休眠；这个免费临时地址每次重新启动都会变化。

> 这个方式只适合临时玩。长期使用请用方式 A 或 B。某些网络环境下 Cloudflare 也可能访问缓慢。

---

## 部署后怎么验证

1. 浏览器打开 `https://你的地址/healthz`，应返回 `ok`。
2. 打开首页，页面「访问地址」卡片应该显示公网地址，而不是 `192.168.x.x` 或 `127.0.0.1`。
3. 用手机**关掉 Wi-Fi、用 4G/5G** 打开同一个地址，创建一个 / 加入一个房间，确认能互相看到。
4. 复制邀请链接，在另一台设备/浏览器无痕窗口打开，确认能自动进入房间（浏览器有保存昵称时会直接加入，没有昵称时会提示先输入昵称）。

### 如果页面仍显示内网地址

正常情况下，通过 `https://xxx.onrender.com`、域名或公网 IP 访问会自动进入公网模式。如果页面「访问地址」仍显示 `192.168.x.x` 或 `127.0.0.1`，说明反向代理没有把 `Host` / `X-Forwarded-Host` 传过来，可以显式设置：

- 推荐：`PUBLIC_URL=https://你的公网域名`（Render 在服务的 Environment 里添加；Caddy 部署可在 systemd 的 `Environment=` 里加）
- 或：`PUBLIC_MODE=1`

设置后重新部署/重启服务。`PUBLIC_URL` 会同时用于首页显示和大厅邀请链接。

## 公网版要注意的事项

- **房间和自定义词库都在服务进程内存里**：服务重启、平台休眠后重新部署，数据就没了。目前没有数据库。
- **只运行一个实例**：不要把 Render/Railway 的实例数调高，也不要同时开多个进程。房间状态不共享。
- **房间列表是公开的**：首页会列出当前所有开放的房间，任何访问该网站的人都能看到并凭房间号加入。如果只想让拿到邀请链接的人加入，需要在代码里再加开关（目前没有做到）。
- **没有内容审核和限流**：公网开放后，任何人都可以建房、聊天、导入自定义词。如果面向陌生人开放，建议后续加房间密码、敏感词过滤和频率限制。
- 服务器需要保持在线；本地 `start.bat` 那套只适合自己和朋友在同一个 Wi-Fi 下用。
- 这个游戏只需要 Web 服务，**不要部署到 Vercel/Netlify 的 Serverless Functions**：它们不适合常驻进程和 SSE 长连接。Render、Railway、Fly.io、普通 VPS 这类能跑长驻 Node 进程的才合适。

## 这次代码改了什么

- `server.js`
  - 自动识别：通过公网域名或公网 IP 访问时进入公网模式；`/api/info` 不再返回内网 IP，改为返回 `isPublic` 和 `publicUrl`
  - 支持 `PUBLIC_URL`（显式指定对外网址）、`PUBLIC_MODE`、`HOST`、`PORT`、`CHAIN_REVEAL_MS` 环境变量
  - 支持 `X-Forwarded-Proto / X-Forwarded-Host`，能正确工作在 Caddy / Nginx / Render 等反向代理后面
  - 新增 `GET /healthz` 健康检查
  - 加了基础安全响应头（`X-Content-Type-Options`、`Referrer-Policy`、`X-Frame-Options`）
  - 支持 `SIGTERM/SIGINT` 优雅关闭（方便云平台重新部署）
- `public/index.html`、`public/app.js`
  - 页面标题、文案从「局域网版」改为「联机版」
  - 公网模式下：「访问地址」卡片、复制邀请链接、大厅邀请链接都只使用公网地址，不再出现服务器内网 IP
  - 局域网模式行为保持不变
- 新增
  - `package.json`（`npm start`）
  - `Dockerfile`（可选，用容器部署时用）
  - `render.yaml`（Render Blueprint）
  - `DEPLOY.md`（本文件）

## 环境变量

| 变量 | 默认 | 说明 |
|---|---|---|
| `PORT` | `3000` | 监听端口；Render/Railway 等平台会自动设置 |
| `HOST` | `0.0.0.0` | 监听地址；配合 Caddy 可设 `127.0.0.1` |
| `PUBLIC_URL` | 空 | 显式指定对外网址，如 `https://draw.example.com`；设置后强制公网模式，邀请链接使用它 |
| `PUBLIC_MODE` | 自动 | 一般不用设置；`1` 强制公网模式，`0` 强制局域网模式 |
| `CHAIN_REVEAL_MS` | `60000` | 传话画猜逐条揭晓每条链的展示毫秒数 |
