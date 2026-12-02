# 训练数据工作台部署

## 构建与访问

在 `dev` 分支使用 Node 24 安装锁定依赖。常规构建同时生成原画布和 `/datablocks/training.html`。训练专用构建仅包含工作台及其浏览器资源，生产服务启动时按清单核验这些文件。

```sh
npm ci
npm run build:training
npm run serve:training
```

服务监听 `0.0.0.0:3000`。工作台路径为 `/datablocks/`，探活路径为 `/datablocks/healthz`。本机可运行 `curl --fail http://127.0.0.1:3000/datablocks/healthz`。Codex 云电脑远程访问需要将 `3000` 加入该环境的 HTTP Previews，应用到当前聊天，然后使用环境发放的认证 URL。云电脑停止后链接会失效。

同时验收应用和 API 路由时应使用 `serve:training`。单独运行 Vite 开发服务器或 GitHub Pages 的静态站点可使用本地数据工作流。

## 阿里百炼

通过运行环境的密钥设置提供以下变量。节流和预算与训练工作台 UI 的批处理限制共同生效。应用网关的 token 与百炼密钥分开管理，仅在浏览器当前会话内输入网关 token。

| 变量                                                                | 用途                                                                                               |
| ------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| `DASHSCOPE_API_KEY`                                                 | 所选百炼地域或工作空间的密钥。                                                                     |
| `DATABLOCKS_AI_ACCESS_TOKEN`                                        | 工作台调用网关的独立 token，至少 24 个字符。                                                       |
| `DATABLOCKS_AI_ALLOWED_ORIGINS`                                     | 用逗号分隔的准确页面 origin，例如本机的 `http://127.0.0.1:3000`。认证预览使用生成的 HTTPS origin。 |
| `DASHSCOPE_BASE_URL`                                                | 百炼 OpenAI 兼容接口。北京默认 `https://dashscope.aliyuncs.com/compatible-mode/v1`。               |
| `DASHSCOPE_MODEL`、`DASHSCOPE_ALLOWED_MODELS`                       | 默认模型与允许模型列表，列表使用逗号分隔。                                                         |
| `DATABLOCKS_AI_REQUESTS_PER_MINUTE`、`DATABLOCKS_AI_MAX_CONCURRENT` | 网关速率与并发上限，默认每分钟 20 次、并发 2。                                                     |
| `DATABLOCKS_AI_DAILY_TOKEN_BUDGET`                                  | 网关按 UTC 日预留的 token 上限，默认 1,000,000，计数随网关进程重启。以百炼账户侧数据核对实际用量。 |
| `DATABLOCKS_AI_REQUEST_TIMEOUT_MS`                                  | 单次请求的超时，默认 30,000 毫秒。                                                                 |

受限云电脑需为所选地域主机开通 HTTPS 出站。使用平台代理时，以 `node --use-env-proxy --use-system-ca server/training.mjs` 启动并保留环境已有的代理设置。配置完成后，先使用设置页连接测试，再用虚构的非敏感样本验证建议与人工复核。第三方数据只应按项目已授权的范围提交给百炼。

## 发版与回滚

在常规 `dist/` 目录之外构建候选版本，避免后续常规构建删除在线产物。启动候选服务时用 `DATABLOCKS_TRAINING_DIST` 指向该版本目录，`DATABLOCKS_TRAINING_HOST=127.0.0.1` 和 `DATABLOCKS_TRAINING_PORT` 选择未占用的本机测试端口。检查探活、页面、导入、人工复核和导出后再切换在线版本。以下命令在 Linux 上构建独立目录并原子替换发布指针。

```sh
runtime_dir="$PWD/tmp/training-runtime"
mkdir -p "$runtime_dir/releases"
release_dir=$(mktemp -d "$runtime_dir/releases/$(git rev-parse --short HEAD).XXXXXX")
npx vite build --mode training --outDir "$release_dir"

# 候选版本通过验收后执行以下两行。
ln -s "$release_dir" "$runtime_dir/current.$BASHPID"
mv -Tf "$runtime_dir/current.$BASHPID" "$runtime_dir/current"
```

将在线服务的 `DATABLOCKS_TRAINING_DIST` 指向 `tmp/training-runtime/current` 的绝对路径。每次服务启动时解析一次发布指针。在常驻主机上由进程管理器以前台模式运行服务、失败后重启，并在切换指针后执行受管重启。云电脑的临时预览可记录专用服务 PID 和日志，通过 `SIGTERM` 停止该进程后启动新版本。在线服务应设 `DATABLOCKS_RELEASE_ID` 为对应的 Git 提交，重启后查询探活确认版本。回滚时把指针原子切换回上一份通过验收的目录，再重启和复查。保留浏览器来源及访问路径可以沿用该来源下已有的本地工作数据。

交付前运行 `npm run check:lockfile`、`npm run format:check`、`npm run lint`、`npm run test:coverage`、`node --test server/*.test.mjs`、`npm run build`、`npm run e2e -- --grep-invert @perf` 和 `npm run build:training`。生产服务上再检查清单资源响应和 `/datablocks/index.html` 返回 `404`。

## 操作员工作流

1. 加载虚构客服样本，或创建文本 SFT、单标签分类或 DPO 偏好对项目并导入 UTF-8 CSV、JSONL 或顶层 JSON 对象数组。
2. 核对字段映射和拒收记录，查看数据画像。选择工单或文档 ID 作为来源组，再预览和应用清洗配方。
3. 在标注审核中筛选待审、冲突、待补全、重复或 AI 失败记录。人工通过后才会进入导出集合。若有百炼，先小批试标并核准发送内容。
4. 抽检已通过的记录。复核失败会退回待审。记录审核工时与返工情况。
5. 下载训练集、验证集和交付清单。留存原始文件和先前验收的交付包。浏览器数据清除后，本地项目会随之移除。

清洗配方可为本地审核和导出选用 IPv4 及显式凭据遮盖，数据画像会列出命中次数。浏览器生成的 AI 发送样本会自动遮盖这些格式、邮箱和中国大陆手机号。发送前仍需核对预览、标注规则和标签。规则覆盖标准 IPv4、授权头中的 Bearer 值以及受支持的带标签赋值，无标签密钥与 IPv6 需人工处理。

DPO 偏好对项目使用 `prompt`、`chosen` 和 `rejected`。导入包含普通文本列或单轮用户、助手消息的记录，在工作台比较两个答案并确认偏好方向。JSONL 采用 TRL 的显式对话偏好格式，交付清单记录输出格式。同一提示的不同配对交由人工处理。偏好对由人工审核。

文本 SFT 支持 ShareGPT 的 `conversations` 列。每轮从 `from` 和 `value` 读取角色及文本，将 `human`、`gpt` 和可选开头的 `system` 转成标准消息。审核可展开清洗后的完整对话，交付为 `messages` JSONL。含工具调用或工具回执的对话要先在源文件中重新制备为纯文本样本，才能通过审核或进入 AI 试标。

可以直接导入 gzip 压缩的 UTF-8 JSONL。接受 `.jsonl.gz`、`.ndjson.gz` 和内容为 JSONL 的 `.json.gz`，解压后的记录仍以 1 MiB 为上限。暂停后重选原始压缩文件，工作台依照压缩文件的 SHA-256 和已提交行续导。交付清单用 `jsonl-gzip` 标明来源格式，字节数记录压缩文件大小。

SFT 交付可以选择一份独立评测提示 JSONL，文件需为 UTF-8，每行是含非空字符串 `prompt` 的对象，上限为 5 MiB 和 25,000 条。工作台将已通过记录中每个清洗后的用户消息与清单做 Unicode NFC 和空白规范化后的全文匹配。命中记录从本次训练集和验证集排除，审核状态继续保留。核对结果和交付清单记录命中数，交付清单另含参考文件的 SHA-256。评测文件保留在当前页面会话中，刷新后需重新选择。改写、同义提示和部分重合需要额外筛查。

## 性能复测

准备生产构建和本地服务后，使用同一台机器重复运行基准。脚本会生成固定的 10 万行合成 CSV，测量可见预览、导入、清洗、翻页、筛选与小批下载，报告写入 `tmp/bench-training.json`。

```sh
TRAINING_CHROMIUM_EXEC_PATH=/usr/bin/chromium node scripts/bench-training.mjs http://127.0.0.1:3000/datablocks/ 3
```

首轮在 Node 24、Chromium 156 的云电脑上测得首屏预览最慢 1.26 秒，导入中位数 7.34 秒，翻页和常用筛选 P95 分别为 89 与 58 毫秒。全量清洗中位数 33.80 秒。下载测量覆盖通过人工确认的 1–5 条样本。
