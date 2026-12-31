# apps/desktop AGENTS.md

本目录是独立的 Electron 桌面连接中心，不是现有 DSH Connect Connector，也不接入 Rust Server、protocol v1 或 PostgreSQL。

## 工程边界

- 使用独立 `package.json` 与 `package-lock.json`，在本目录执行 npm 命令；不是根 npm workspace。
- `src/main/` 持有连接状态机、固定回环监听、SSH supervisor client、Profile Store 和 Web 策略。
- `src/preload/` 只暴露窄 Shell IPC；远端 DSH Web 不使用 Preload。
- `src/renderer/` 只实现本地壳 UI；`src/shared/` 只能是平台无关类型和纯逻辑，不能导入 Node/Electron。
- `native/ssh-supervisor/` 是独立 Rust crate，负责所有 OpenSSH 子进程与父死清理，不得用 `shell: true`。
- 相对 TypeScript 导入沿用 `.js` 后缀；启用严格 TypeScript 和 `noUncheckedIndexedAccess`。

## 安全约束

- 本地 Origin 端口由 Electron Main 固定持有，重连不得释放；禁止 OpenSSH 直接 `-L` 持有该 Origin。
- OpenSSH 只能由 supervisor 启动，Master 与 `-W` slave 参数分离，slave 不得继承 Askpass 环境。
- 不自动切换本地端口，不在日志/诊断中记录密码、Token、Cookie、完整登录 URL 或会话正文。
- 远程内容必须 `nodeIntegration: false`、`contextIsolation: true`、`sandbox: true`、`webSecurity: true`，且无特权 IPC。
- 不为通过测试关闭主机密钥校验、Web 安全、library validation 或证书检查。

## 验证

```sh
npm run typecheck
npm run test:unit
npm run build
npm run test:rust
npm run test:smoke  # 需要可用 macOS GUI 会话
npm run test:real-sshd  # 显式启动隔离 Docker sshd 验收
npm run test:packaged-helpers # 最终 App 内签名 helper + 真实 sshd + 20 次回收
npm run test:package-baseline # 最终 App 0/1/2 资源基线 + Main SIGKILL 清理
```

`test:real-sshd` 需要 Docker；只使用临时容器、专用测试密钥和虚拟密码，禁止读取用户真实 SSH 凭据或修改宿主 SSH 配置。容器内 DSH HTTP fixture 不等于真实 DSH。

假 OpenSSH、单元测试和构建不等于真实 DSH 双实例、真实 sshd、Developer ID 签名、公证或打包验收。未执行的项目必须在交付中明确列出。
