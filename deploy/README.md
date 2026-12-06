# 单机部署

Node 24 应用与 Caddy 共用 Compose 内网。只有 Caddy 发布 80/443，应用的 4174 不发布到宿主机。本配置不会连接原 iLands 后端。

应用容器的运行条件：

- 以非 root 的 `node` 用户（uid 1000）运行，根文件系统只读。
- 可写位置只有数据卷 `world_data`（挂在 `/app/.data`）和内存盘 `/tmp`。
- `/tmp` 默认上限 1 GB，由 `.env` 的 `TMP_SIZE` 调整。恢复检查要把一份备份复制到这里，所以它要大于最大的一份备份。

以下命令都在 `deploy/` 目录运行。

## 首次启动

```sh
cp .env.example .env
docker compose --env-file .env config
```

`config` 只展开并校验配置，不启动容器、不申请证书。示例域名是占位符；实际启动前选定服务器和自己控制的域名，把 `DOMAIN` 改为该域名，并保证 `APP_ORIGIN=https://${DOMAIN}`，不带路径或末尾斜杠。域名 DNS 应指向这台服务器，80/443 应能到达 Caddy。

确认要公开运行后启动：

```sh
docker compose --env-file .env up -d --build --wait
```

首次启动得到一个新空世界，不会导入本机 `.data`。应用生成私有初始化码，由主机管理员查看：

```sh
docker compose --env-file .env exec app cat /app/.data/owner-setup.code
```

你用它先注册首个所有者账号，再向朋友分享 `APP_ORIGIN`。普通用户随后直接注册自己的账号，不需要初始化码。不要公开该码。

模型地址、模型名和密钥由各账号在设置页配置，平台积分与模型服务账单分开。普通账号只能连接 HTTPS 公网模型地址，全部 DNS 结果经验证并固定给连接；私网、回环、保留地址、重定向会被阻止。所有者账号可以使用私网 HTTPS 地址和本机回环地址（回环可用 http）。

Caddy 把配置的域名作为上游 `Host`。应用只接受这个 Host/Origin，HTTPS 会话 Cookie 带 `Secure`；不信任 `Forwarded` 或 `X-Forwarded-*`。容器内健康检查访问本机 `/api/health`，同时发送这个 Host。共享代理 IP 的登录限流允许 1000 次/10 分钟，同时对每个账号及账号/IP 组合分别限制 60 和 20 次。

## 数据与备份

`world_data` 保存数据库、`master.key`、上传文件和默认备份。丢失 `master.key` 后无法解密已存的模型密钥。`docker compose down` 保留卷，`down -v` 会删除数据。`caddy_data` 与 `caddy_config` 保存 TLS 和 Caddy 状态。

应用每 24 小时自动备份一次，放在卷内 `/app/.data/backups`，保留最新 14 份；升级迁移前的备份另外保留最新 3 份。所有者也可以在后台手动备份。每份备份是一个校验过的文件夹，服务不用停。

**卷内备份和数据在同一台机器上。邀请真实用户前，要定期把备份导出到另一台机器或对象存储。** 备份里有 `master.key` 和全部用户数据，导出位置必须私有，最好加密。

列出备份、检查并导出一份（把 `<备份名>` 换成实际名字）：

```sh
docker compose --env-file .env exec app ls /app/.data/backups
docker compose --env-file .env exec app node restore-check.mjs /app/.data/backups/<备份名>
docker compose --env-file .env cp app:/app/.data/backups/<备份名> ./<备份名>
```

`restore-check.mjs` 在 `/tmp` 里打开备份副本，核对完整性和行数，并逐个解密已存的模型密钥，不改动备份。

## 恢复

```sh
./restore-backup.sh /path/to/<备份名>
```

脚本先做恢复检查，通过后才停用当前数据：停止应用，把当前数据库、密钥和上传文件移到卷内 `pre-restore-<时间>/`，放入备份，再启动并等待健康检查。卷是空的也可以，新机器上先运行 `docker compose --env-file .env create --no-build app`（需已构建镜像）。

备份之后写入的数据不会保留在服务中，只留在 `pre-restore-<时间>/`。确认恢复无误后，用 `docker compose --env-file .env exec app rm -rf /app/.data/pre-restore-<时间>` 删除，它同样含密钥。

## 升级与回退

```sh
docker tag ilands-independent:local ilands-independent:previous
docker compose --env-file .env exec app node restore-check.mjs /app/.data/backups
docker compose --env-file .env up -d --build --wait
```

升级前先在后台手动备份并导出。第二条命令检查最新一份备份。启动时如有数据库迁移，应用会先自动备份，每个迁移都在事务里执行；迁移失败时回滚并拒绝启动，容器会反复重启，直到你回退。

新版本启动失败时，回到旧镜像：

```sh
ILANDS_IMAGE=ilands-independent:previous docker compose --env-file .env up -d --no-build --wait app
```

只有迁移没有成功时才能直接这样回退。迁移已经成功、新版本已经写入数据时，不要假定旧代码能读新数据：先恢复升级前的备份，再启动旧镜像，并接受备份之后的数据会退出服务。

每次发布记录代码版本、数据变更、检查结果和所用备份。

## 验证

```sh
node deploy/verify/image-check.mjs
node deploy/verify/upgrade-drill.mjs
(cd deploy/verify && npm ci && npx playwright install chromium)
node deploy/verify/browser-check.mjs
```

在仓库根目录运行，需要 Docker。`browser-check.mjs` 用真实浏览器和隔离会话走界面，只有它需要安装 Playwright。两者用独立的 Compose 项目、临时卷、模拟模型和 Caddy 的本机证书，结束后自动清理，不碰正式数据。结果记在 `ROADMAP.md`。

还没有在真实服务器上验证：公网 DNS、证书签发、镜像拉取和云主机上的卷权限。这是单服务器、单应用进程配置。

## 临时体验入口

还没有服务器、域名时可用官方 Cloudflare Quick Tunnel。安装 `cloudflared` 后，在仓库根目录运行 `node deploy/quick-share.mjs`，或设置 `CLOUDFLARED_PATH`。脚本使用回环端口 4178、生成的网址作为应用地址、轮询同步。Quick Tunnel 不支持 SSE，因此使用轮询。关闭进程、Mac 休眠或断网都会导致无法访问，重启网址也会变化，不适合长期托管。
