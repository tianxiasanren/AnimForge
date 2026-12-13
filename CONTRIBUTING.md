# 接力开发 / Contributor handoff

不需要 API 额度也能参与。请先读 README，再运行 `npm ci`、`npm run build`、`npm test`。可在 Issue 标明认领的任务、准备修改的模块和验收方法。一个 PR 解决一个问题，附命令、运行环境、结果和已知限制。欢迎用中文或英文。

## 按难度选择一个任务

### 01 · 自带示例的安装复现（适合首次贡献）

在 Windows、macOS 或 Linux 的新目录安装，记录系统、CPU、Node/npm 版本与首条错误。运行 `npm run test:all`，分别列出通过和失败脚本。请先删去私人路径、账户、令牌和业务内容。不要只写「跑不起来」。

### 02 · MCP 客户端兼容性（无需改内核）

在一个真实的 stdio 宿主完成 `tools/list → anim.capabilities → anim.project create → save → close → open`，确认返回值中的工程句柄和版本对模型可见。提交宿主版本、步骤及脱敏配置，说明能否接收 PNG。不要把模型名当成宿主名称。

### 03 · 主动伸手与抓握（优先 / Active reach and grasp）

入口：`packages/core/src/stage.ts` 的 bakeMotion、`rig.ts`、`acting.ts`。现有道具移动到局部偏移点，手臂不会主动求解。先用原创两节手臂做最小夹具。为旧稿提供兼容的可选模式；可达时在固定机位测量手掌与道具握点误差，目标 ≤3px，连续持有 24 帧不滑动；不可达给明确提示，肢体不拉断。检查镜像、缩放、放手和撤销。不得用硬编码示例坐标替代求解器。

### 04 · 动态分镜 / Animatic

输入已有 StorySpec，返回含镜号、首尾时间码和缩略图的低清分镜预览。空事件镜头也应保留。测试不改变工程版本，并对比单帧预览。不要默认发送全片 PNG 给模型。

### 05 · 原创测试资产

提供可再分发的原创道具或角色，注明来源、许可和预期用途。请勿上传商业影片片段、无授权角色、私人照片或生成服务账单。

## 使用 AI 助手的贡献者

建议把下面这段交给你的编程助手，替换任务号即可：

> 阅读 README、CONTRIBUTING、目标模块和相关测试，只处理任务 03。先写能失败的最小回归用例，再改内核，不为单一例子写死坐标。不要上传素材、读取凭据或购买服务。跑构建和测试，如实报告未测项。提交前由人复查差异。

Use your own model account locally. Contribute a patch, tests or a reproducible issue, not a key. Do not commit `.env`, workspaces, media or generated builds. Use assets you are entitled to distribute. Keep the core independent of any model vendor.
