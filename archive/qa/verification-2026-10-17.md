# 2026-10-17 多人互联网体验验证

正式客户端：https://nations-enforcement-affecting-pledge.trycloudflare.com/#/home

该地址由临时 Cloudflare Quick Tunnel 提供，连接本机 127.0.0.1:4178，使用原项目 `.data`。本机、应用和通道进程需要保持运行；没有服务器或自定义域名。重启通道后网址会改变。

- `npm test`：31/31 通过。原有后端及新增网络、多人社交、初始化保护、模型网络测试均通过。
- 真正通过公网 HTTPS 用两个虚构账号验证注册、登录、Secure Cookie、邀请归属、共享帖子与界面资源。
- 浏览器已登录临时 owner；另一个临时用户发帖，页面无需刷新便显示帖子，确认轮询跨账号同步。控制台没有 error。
- 上述公网测试使用独立临时数据库，测试实例已停止并清理。正式数据库未导入测试用户或内容。
- 正式服务只读复核：authenticated=false、setupRequired=true、ownerSetupRequired=true、transport=poll。正式账号为 0，由用户本人先创建所有者账号；初始化码仅保存在 `.data/owner-setup.code`，0600。
- 临时 Node 调试进程已停止；目前正式服务无 Inspector。
- Docker Compose 配置校验通过；Docker 守护进程未运行，未声称完成镜像构建或容器部署。

画面：`public-ready.png` 为正式初始注册页；`public-poll-qa.png`、`public-invite-qa.png` 为临时公网测试；`profile-multiplayer.png`、`invite-multiplayer.png` 为本地多人测试。

iCloud 曾把源码变成云占位并阻塞读取。通过 Finder 下载完成后，全部原文件、测试和原加密密钥均恢复可读。已将新改动合回 `reconstruction/independent`；原 `.data` 未重建。运行时恢复副本及合并前源码备份暂存在 `/private/tmp`，不作为长期备份。
