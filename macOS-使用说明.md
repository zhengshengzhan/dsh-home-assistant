# macOS 安装与迁移

## 安装

1. 在 Mac 安装兼容的 DSH（`0.3.0-rc.2` 至 `<0.4.0`）。
2. 下载 Release 中的 `local-dsh-home-assistant-portable-1.0.3.tgz`。
3. 在 DSH 对话中请求助手使用 `plugin_manager` 的 `install_bundle` 安装该文件的绝对路径。不是所有版本都提供本地文件选择按钮。安装后按工具的 `nextStep` 操作，必要时重启 DSH。若安装工具要求目录，先在终端执行 `mkdir -p ~/DSH-HA-Plugin && tar -xzf ~/Downloads/local-dsh-home-assistant-portable-1.0.3.tgz -C ~/DSH-HA-Plugin`，再由工具安装 `~/DSH-HA-Plugin/package`。安装时需要能访问依赖仓库。
4. 安装完成后打开左侧 **Home Assistant manager**，填写 HA URL 和安装类型。

## 保存连接信息

- HA 管理员长期访问令牌：在令牌字段输入后点保存，存入本机 DSH 凭据库。
- SSH：勾选启用，输入主机、端口和用户。密码登录需选 password 并填入已核实的 SHA256 主机指纹；私钥登录路径和 known_hosts 路径必须是 Mac 本机路径。
- 密码留空保存时会保留已存在的凭据。更换凭据需重新输入非空值。
- 保存后分别点“测试 HA API”和“测试 SSH”。连接测试会实际访问你配置的 HA/SSH 目标。

## 从 Windows 导入设置

在 Windows 插件页点“导出非秘密配置”，将 JSON 安全传到 Mac 后导入。导入仅预览并填表，不会自动保存或发起连接。检查 URL、SSH 地址、密钥文件路径及备份路径；确认后点击保存。

导出文件不会包含 HA 令牌或 SSH 密码。在 Mac 重新输入这两项。不要复制 Windows 的完整 DSH 凭据库，因为它可能含有其他服务密钥。

Mac 必须能访问 HA 所在网络；若离家使用需先连接可信 VPN。对仅提供 Docker Container 管理的宿主机，`configRoot` 必须是宿主机上容器 `/config` 的真实 bind mount 源路径。更换电脑后不要沿用不存在的 Windows 路径。

首次可继续保留旧的三个本地插件做对照测试；验证新包工作正常后再逐个禁用旧插件，避免工具和侧栏入口重复。旧插件不会随新包自动删除。
