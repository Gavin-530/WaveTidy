# WaveTidy

WaveTidy 用同一个视频里的独立音轨作参考，尝试减掉其他音轨中误混入的声音。它支持 MP4、MOV 和 MKV，参与修复的音轨支持 AAC 和常规整数或浮点 PCM。原视频会保留，验证通过的结果会存到旁边，文件名为 `原文件名-WaveTidy.扩展名`。

## Windows 用法

把单个视频、多个选中的视频或一个文件夹拖到项目根目录的启动文件。文件夹模式处理当前层的 MP4、MOV 和 MKV。也可以双击启动文件后输入路径。

| 启动文件 | 处理方式 |
| --- | --- |
| `WaveTidy.cmd` | 自动判断参考轨和待修轨。方向清楚就修复，证据不足就跳过。 |
| `WaveTidy-Review.cmd` | 显示自动建议和方向有歧义的轨道。可以接受建议、手动选轨或跳过。导出前可试听原声、修复声和减掉的声音。 |
| `WaveTidy-Report.cmd` | 自动处理，并在每个输入视频旁保存 JSON 分析报告。 |

批量自动模式会逐个判断音轨，所以不同视频的轨道顺序可以不同。单个文件出错后会继续处理余下文件。已有结果会保留。文件夹扫描会略过 WaveTidy 及此前原型默认命名的成品。

需要 PATH 中的 Node.js 20+、FFmpeg 和 ffprobe。试听需要 ffplay。FFmpeg 构建须支持 `libsoxr`，用到 MP4 内的 PCM 时还须支持对应的封装。当前验证使用 Node.js 24、带 `libsoxr` 的 FFmpeg 2026-05-13 构建，项目没有 npm 包依赖。

## 命令行

```powershell
# 自动处理整个文件夹，并写报告
node src/wavetidy.cjs "D:\Recordings" --report

# 查看建议、手动选择或试听，并写报告
node src/wavetidy.cjs "D:\Recordings\capture.mov" --review --report

# 已知道路由时直接修复，流编号以工具显示为准
node src/wavetidy.cjs "D:\Recordings\capture.mov" --reference 1 --targets 2,3 --export

node src/wavetidy.cjs --help
```

`--fit 5:15` 指定估计延迟和增益的目标轨内时间段。`--range 10:40` 只在指定区间尝试相消。两者作用于修复阶段。`--max-delay 4` 把延迟搜索扩展到正负 4 秒。手动批量用 `--direct`，本次选择按音轨顺序套用，轨数或所选轨道的名称、语言不同会跳过。

## 如何看结果

- 自动模式需要在多个片段中识别出稳定的混入方向。重复音轨、多个同样可能的参考轨、一直重叠而缺少方向证据的素材都可能被跳过。
- 第一条新来源的样片适合用 Review 检查。试听「减掉的声音」可以判断是否误删了原本需要保留的内容。声学串音、持续漂移、动态压缩和削波都会限制还原度。
- `*.wavetidy-report.json` 记录每对音轨的匹配结果、两个方向的证据、选轨或跳过原因，以及成功导出后的延迟、增益、处理时长和回读校验。再次运行会产生编号报告，保留上次结果。
- 工具只重新编码目标音轨。未替换流会核对流数据、播放时间、解码配置和常见轨道属性，章节和附件也参与检查。重新封装会重建索引和偏移，容器的私有结构超出校验范围。某些 MP4 章节轨的容器码率提示会随重新封装调整，报告会记录这一项。

## 开发

```powershell
npm run check
npm test
```

`src/` 存放工具，`tests/` 存放能自行生成样片的回归测试，`docs/` 存放版本与算法开发记录。 [开发记录](docs/development-log.md)
