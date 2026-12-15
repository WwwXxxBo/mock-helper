# Mock Helper

当后端尚未启动时，在 Chrome 当前标签页为同源接口返回自定义 JSON。不用修改前端代码，也不用先请求一次真实接口。

## 安装

需要 Chrome 126+ 和 Node.js 22.18+。

```bash
npm ci
npm run build
```

打开 `chrome://extensions`，开启「开发者模式」，点击「加载已解压的扩展程序」，选择本项目的 `dist/`。修改源码并重新构建后，在扩展管理页点击刷新按钮。

## 功能与使用

1. 打开本地或测试环境中的前端页面，点工具栏中的 **Mock Helper**。
2. 点击「新建」，填写方法（如 `GET`）、路径（如 `/api/items`）、HTTP 状态码及 JSON（如 `{"items": []}`）。可选填 0 到 10,000 毫秒延迟。
3. 规则保存后，点击「在当前标签页启用」，再刷新页面或重新触发请求。弹窗会显示命中次数和最近命中时间。
4. 在弹窗右上角打开「规则管理」，可按站点查看、新建、编辑、启停或删除规则。规则只存在本机；关闭标签页不会删除规则。
5. 后端就绪后，在弹窗点「停止当前标签页的 Mock」。同站点刷新继续保持启用，离开站点或关闭标签页会停止；Chrome 重启后不会自动启用。

**匹配规则：** 站点由协议、域名和端口决定。同一站点内，按请求方法和路径精确匹配；不比较查询参数。例如 `GET /api/items?page=2` 命中 `GET /api/items`，`POST /api/items` 不命中。仅处理当前标签页顶层页面的同源 `fetch` 和 XHR；Vite 等开发代理属于同源场景。首版不模拟直接跨域调用、子框架、Worker、WebSocket 或原生 `EventSource`；暂不支持按 query / 请求体区分、录制响应或团队同步。

**调试提示：** Chrome 会显示调试连接提示。打开同一标签页的 DevTools 可能使 Mock 停止，弹窗会提示连接断开。请关闭该页 DevTools 后再手动开启。已接管的请求在停止时会尽力恢复，后续请求直接走真实网络。请只在开发或测试页面启用。

## 技术方案

- **工程：** Chrome Manifest V3，TypeScript + Vite；弹窗、规则页和后台 Service Worker 分别构建，扩展不依赖在线脚本。
- **持久化：** `chrome.storage.local` 保存规则。规则编辑由后台串行写入；标签页会话、延迟队列和命中统计不跨浏览器启动持久化。
- **拦截：** 通过 `chrome.debugger` 附加当前标签页，只暂停指定站点的 `Fetch` / `XHR` 请求，并用 CDP 网络事件确认它来自顶层文档。匹配则用 CDP `Fetch.fulfillRequest` 返回 UTF-8 JSON、状态码及 `Cache-Control: no-store`；未匹配则 `Fetch.continueRequest`。不会保存真实请求的头、请求体或响应。
- **权限：** `activeTab` 用于读取用户点开扩展时的标签页地址，`debugger` 用于 CDP，`webNavigation` 用于确认顶层站点及在离开时停止拦截，`storage` 用于规则与断开提示。不申请 `<all_urls>`。

## 验证

```bash
npm test
npx playwright install chromium --no-shell
npm run test:e2e
```

端到端测试在临时 Chrome 测试配置中加载扩展，验证后端不可用时的 Mock、隔离、延迟、刷新和恢复，不需要真实后端。
