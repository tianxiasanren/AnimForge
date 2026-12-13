# AnimForge · 让 AI 当动画导演，让软件算关键帧

**An editable 2D animation engine for MCP clients.** TypeScript · Node.js 22+ · local rendering · P10.3 preview

如果你对 AI 说「把第二个镜头里的眼神提前六帧」，为什么要把整段视频再生成一遍？

AnimForge 让 AI 提交分镜、动作和道具事件，在本地把它们编译成能继续编辑的关键帧。改眼神可以复用其他镜头；改走路距离时，后面的落点也要跟着变。我们用逐帧 PNG 对照检查这些变化。

## 一封接力邀请

我一个人把这个想法做到了能跑的原型。现在我的 API 预算和算力有限，决定先停一停，等条件允许，我会回来继续做。

如果你有 **GPT-6.3 API 的可用额度**，或能用其他编程模型、本地算力，欢迎用自己的环境认领一个小任务，提交代码和可复现的结果。**请不要给我发密钥，不用共享账号，也不必为参加这个项目购买 API。** 跑测试、提供原创角色、指出动作哪里不自然，都能帮到项目。

第一件最值得做的事：让角色的手主动伸向包裹，而不是让包裹自己飞到手边。具体任务和验收方法见 [贡献指南](CONTRIBUTING.md)。欢迎在 Issues 留言，或直接发一个小 PR。维护者暂时无法保证及时审查。

**Contributors welcome.** The maintainer is taking a break due to compute costs. No paid model is required to build, test or contribute. Please use your own environment and never share credentials. Start with the [handoff tasks](CONTRIBUTING.md).

## 五分钟了解项目

这是一个无图形界面的动画引擎和本地 MCP 服务，不是视频生成模型。你可以从 [三镜头导演稿](examples/stage.story.json) 开始：A 拿起包裹，B 接过它，切到另一个场景放下。`<A>`、`<B>` 需要替换成已有角色的 root ID。`tests/story.mjs` 会自动创角、替换占位符并运行该例子。

```bash
npm ci
npm run build
npm test
# 运行公开版的全部 7 个测试脚本
npm run test:all
```

使用 Node.js 22+ 与 npm。Skia Canvas 和 FFmpeg 涉及平台相关二进制依赖；安装需要可用的网络及支持的平台。`npm test` 拉起真实 stdio 服务，测试目录结束时清理。完整套件会写入本地工程与输出目录。运行测试无需模型或 API Key。

## 接入 MCP

构建后将下例合并到支持本地 stdio 的宿主配置中。将入口和可写工作区改为绝对路径；Windows 可用正斜杠。请只连接可信宿主，工作区参数不等于操作系统级沙箱。不要把服务直接暴露到公网。

```json
{
  "mcpServers": {
    "animforge": {
      "command": "node",
      "args": ["/absolute/path/AnimForge/dist/packages/cli/src/index.js", "--stdio", "--workspace", "/absolute/path/animation-workspace"]
    }
  }
}
```

重启宿主，先检查 `tools/list` 和 `anim.capabilities`。再按 **建工程与角色 → plan → compile → preview → previewPatch → patch → save** 试一次。软件不直接理解剧情自然语言，结构化导演稿由宿主模型或人提供。不同宿主兼容性仍需实测。

| 从哪里开始 | 文件 |
|---|---|
| 导演稿校验、镜头增量编译、改稿 | [story.ts](packages/core/src/story.ts) |
| 场景分层、道具归属、跟随与交接 | [stage.ts](packages/core/src/stage.ts) |
| 动作与骨骼 | [acting.ts](packages/core/src/acting.ts) · [rig.ts](packages/core/src/rig.ts) |
| MCP 工具、预览和渲染 | [server.ts](packages/mcp/src/server.ts) · [render.ts](packages/render/src/render.ts) |
| 真实 MCP 测试 | [story.mjs](tests/story.mjs) |
| 调用手册 | [导演接口](docs/19-P10导演工具首版实用指南.md) · [布景与道具](docs/20-P10.3场景与道具导演.md) |

## 哪些还没做完？

- 当前拿取是部件坐标跟随，不是完整的手臂 IK 抓取。场景和道具只支持基础形状。
- 增量编译复用的是角色轨，不是视频编码。布景和道具仍重建。
- 暂不支持多人并发写同一工程。自动审片、动态分镜、专业资产库及桌面编辑器待开发。
- [产品目标](docs/16-AI原生动画产品规格与实施门槛.md) 和 [功能台账](docs/18-原规格逐项验收台账.md) 是历史规划，不是完成清单。部分历史文档编号指向未随公开版分发的材料，当前行为以源码、测试及 19/20 手册为准。

公开版仅含原型所需源码、示例和不依赖私人视频的测试。不含私人工程、参考影片、第三方角色示例或相应测试。`private: true` 用于防止误发布到 npm，不限制 GitHub 仓库可见性。

## 许可证 / License

[MIT](LICENSE) © 2026 AnimForge contributors. 第三方依赖按各自许可证分发。
