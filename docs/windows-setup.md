# Windows 11 x64 使用说明

## 第一次运行

使用普通 Windows 用户和同一用户的正式版 Google Chrome。下载可信版本的完整项目，解压到固定的本地目录，例如 `D:\CBG`。不要复制 Mac 上的 `data`、浏览器配置、`node_modules` 或 AI 登录目录。项目在 Windows 上新建数据库，后续启动继续使用本机数据。

双击根目录的 `setup-windows.cmd`。启动器用 Windows PowerShell 5.1 执行安装，优先复用兼容的 x64 Node 和 npm。缺少时下载固定版本的 Node 24，校验 SHA-256 后安装在 `%LOCALAPPDATA%\CBGHelper`。pnpm 版本来自项目清单，按锁文件安装依赖。启动器使用 Windows 的 .NET Framework 4.8 编译本地工具，无需全局安装 Codex CLI。若企业策略禁止运行脚本，请交由管理员核对来源和策略。

保持窗口开启。未自动打开页面时访问 [本机助手](http://127.0.0.1:5173/analysis-preview)。使用 `Ctrl+C` 正常关闭服务。启动、导入和自检共用一把锁，同时只运行一个入口。遇到端口占用时先确认原服务是否仍在运行。

## 只转移邮箱设置

1. 在配置过邮件通知的 Mac 项目中运行 [export-email.command](../export-email.command)。若在 Git 独立工作树运行，先核对提示中的原项目目录。使用独立下载的新源码时，也可在终端指定旧目录，例如 `CBG_PROJECT_DIR="/原项目的完整路径" bash export-email.command`。原项目需已安装依赖。
2. 设置并再次输入一个独立的迁移口令，长度为 12 到 256 个字符。输入不会回显。授权读取钥匙串后，脚本在 Mac 用户主目录生成 `~/CBG-email.cbgmail`。已有同名文件时会停止，请先移走旧文件。
3. 用可信方式将该文件复制到 Windows 用户主目录 `%USERPROFILE%\CBG-email.cbgmail`。口令单独保管，不要放入项目或聊天。
4. 关闭助手。在 Windows 最终使用的项目目录中双击 [import-email.cmd](../import-email.cmd)，输入迁移口令。已有配置时需输入 `YES` 才会替换。重新运行 `setup-windows.cmd`，在邮件通知面板核对设置。确认成功后删除两端的临时文件。

文件只包含通知开关、发件邮箱、发件名称、收件邮箱和 Google 应用专用密码。导出使用随机盐、scrypt 和 AES-256-GCM，导入后写入 Windows 凭据管理器。凭据按项目实际路径隔离，移动目录前请重新导出。Mac 原设置保留。已发邮件的去重记录、采集历史、估值、任务计划、Cookie 和 AI 登录状态均不会转移。再次采集相同商品可能重复通知。

## 浏览器和分析

- **项目专用 Chrome** 默认为独立配置。首次采集扫码登录，首次 AI 分析在助手中登录。定时采集需要服务运行。Windows 的登录提醒受系统通知设置影响。
- **日常 Chrome** 需在 Chrome 的 `chrome://inspect/#remote-debugging` 开启调试并确认连接。自定义用户数据路径可设 `CBG_CHROME_USER_DATA_DIR`。
- **扩展读取与系统输入** 在工作台打开「扩展安装与权限」，准备组件，核对目录并确认，然后启用检测。到 `chrome://extensions` 开启开发者模式，加载面板指示的 `%LOCALAPPDATA%\CBGAccess\extension`。仅加载这一份。更新组件后重新加载扩展，按 `Ctrl+R` 刷新藏宝阁。
- 安装仅注册当前用户的 `HKCU\Software\Google\Chrome\NativeMessagingHosts\com.cbg.access_bridge`。本地宿主只允许预期扩展 ID，连接使用带预共享密钥的 TLS 命名管道。不要分享 `CBGAccess\host.json`。需要解除注册时，先停用扩展并关闭助手，在已配置 Node 的项目终端运行 `node native/cbg-access/install.mjs --uninstall`。
- 扩展模式需要已解锁的桌面和前台 Chrome。开始任务前将官网页面置于前台，保留可见地址栏。程序检查窗口、页面地址、控件及位置，遇到键鼠接管、切换窗口、锁屏或无法核对目标时停止输入。核对页面后再手动继续。无需管理员权限。

## 自检与验收

在项目目录用 Windows PowerShell 执行以下命令。自检会安装依赖，使用临时目录和模拟输入验证组件，不会操作鼠标键盘、读取邮箱凭据、注册扩展或调用 AI。

```powershell
powershell.exe -NoProfile -ExecutionPolicy RemoteSigned -File .\scripts\setup-windows.ps1 -CheckOnly
```

自检覆盖 CLI 版本、凭据模块加载、本机编译、中文和空格路径、独占锁、文件占用、进程参数和标准输入输出、坐标换算与通信鉴权。维护者还可用兼容版本的 Node 运行 `node --test scripts/windows-compatibility-regression.mjs`。

以下步骤需要真实 Windows 桌面，组件自检通过仍需逐项确认。

- 全新目录启动，确认历史为空。确认邮箱设置、重启后读取及错误口令拒绝覆盖。
- 用专用 Chrome 走完登录、查询、采集单条和落库，暂停后重启继续，核对定时任务与分析登录。
- 切换扩展方式，确认面板显示已连接，逐项核对筛选、排序、翻页、打开详情、浮层和返回列表。验证 100%、125%、150% 显示缩放以及副屏。
- 确认操作键鼠、切换窗口或锁屏会停止输入。恢复后必须核对目标再继续。关闭终端后确认服务、锁和 AI 子进程退出。
