# Terminal Lyric Stage

终端里的歌词演出播放器：英文逐词堆叠打字、中文翻译固定在底部、进度条跟随音频，并按歌曲绝对时间轴叠加终端闪屏、窗口抖动和全屏桌面闪光。为录屏和舞台感设计。

> 仅支持 Windows。音频播放依赖 WPF `MediaPlayer`，全屏闪光依赖 WinForms 叠窗，窗口抖动走 Win32 `SetWindowPos`。

## 效果示意

```text
Glittering tears are falling
Glittering tears are falling down
Glittering tears are falling down on▍
────────────────────────────────────
▏ 晶莹的泪珠洒落于人行道上
▏ ━━━━━━━●──────────  01:07 / 04:40
```

- 每唱完一个词，当前行就定格成完整前缀留在上方，下一行从前缀接着打下一个词。
- 正在输入的底行末尾有闪烁光标；歌词一旦定格，光标立即消失。
- 中文翻译和进度条始终钉在屏幕最底部，不随英文歌词滚走。
- 刺耳/高能段会同时触发终端内彩色闪屏、终端窗口抖动，以及覆盖整个桌面的半透明闪光。

## 特性

- **逐词堆叠打字**：`Things` → `Things I` → `Things I would′ve` → ……，整句唱完时最后一行就是完整歌词。
- **双语字幕**：英文历史向上滚动，中文翻译固定底部，逐字浮现后有一道细光扫过。
- **分段演出**：`normal / intro / faint / glitch / white / chaos / anim / redwhite / redchaos / super` 十种强度，按歌曲秒数切换。
- **全屏叠窗**：无边框、置顶、点击穿透、不抢焦点，半透明覆盖整个虚拟桌面（含多显示器），与终端使用同一组 RGB。
- **时钟校准**：音频位置每 100ms 回报一次，取中位数消除抖动，并做单调钳位，画面不会倒退。
- **零 npm 依赖**：只需要 Node.js 和 Windows 自带的 PowerShell。
- **干净退出**：Ctrl+C 或播完后停音频、还原窗口位置、销毁全屏叠窗、清掉所有闪光定时器。

## 环境要求与验证范围

| 项目 | 要求 / 验证值 |
| --- | --- |
| 操作系统 | 仅 Windows。开发与验证环境为 **Windows 11 专业版 10.0.26300**（`Microsoft Windows NT 10.0.26300.0`）；Windows 10 未逐一验证 |
| Node.js | 18 或更新；验证版本 **v26.13.1** |
| PowerShell | Windows PowerShell **5.1.26100.9818**（系统自带） |
| 终端 | 推荐 Windows Terminal（24 位真彩 + DECSTBM 滚动区）；传统 conhost 未做完整验证 |
| 显示器 | 单屏 / 多屏均可；全屏叠窗按 `SystemInformation.VirtualScreen` 覆盖整个虚拟桌面 |
| 运行时依赖 | 零 npm 依赖；不需要另装播放器或第三方运行库 |
| Python（可选） | 3.10+，仅用于把 SRT 生成为 `show.json`，只使用标准库 |

> 平台是硬约束：音频播放依赖 WPF `MediaPlayer`，全屏闪光依赖 WinForms 叠窗，窗口抖动走 Win32 `SetWindowPos`，因此 macOS / Linux 无法运行。

## 快速开始

```powershell
git clone https://github.com/Shiroko-awaqwq/terminal-lyric-stage.git
cd terminal-lyric-stage
```

直接指定 `show.json` 和音频：

```powershell
node subtitle-player.mjs path\to\show.json path\to\song.mp3
```

或者使用曲目预设：

```powershell
Copy-Item presets.example.json presets.json
```

编辑 `presets.json`（路径相对 `subtitle-player.mjs`）：

```json
{
 "my-song": ["songs/my-song/show.json", "songs/my-song/my-song.mp3"]
}
```

之后只需：

```powershell
node subtitle-player.mjs my-song
```

`presets.json` 已被 `.gitignore` 忽略，属于本地配置，不会被提交。

## 命令行参数

```text
node subtitle-player.mjs <show.json> <音频> [--no-color] [--no-fx]
node subtitle-player.mjs <曲目名>       [--no-color] [--no-fx]
```

- `--no-color`：关闭所有 ANSI 颜色，输出可读的纯文本，方便排查。
- `--no-fx`：关闭终端闪屏、窗口抖动和全屏叠窗，只保留字幕。
- `-h` / `--help`：打印用法。

播放期间没有暂停键；按 Ctrl+C 结束。

## show.json 格式

最小示例见 [examples/sample-show.json](examples/sample-show.json)。

```json
{
 "title": "Song",
 "duration": 280,
 "lines": [
  {
   "i": 0,
   "start": 32.0,
   "end": 34.4,
   "text": "Glittering tears are falling down on the sidewalk",
   "translation": "晶莹的泪珠洒落于人行道上",
   "mood": "neutral",
   "glitch": false,
   "fx": "normal",
   "words": [
    { "w": "Glittering", "m": "neutral" }
   ]
  }
 ],
 "cues": [
  { "s": 32.0, "e": 32.5, "l": 0, "k": 0 }
 ],
 "fxTimeline": [
  { "t": 0, "fx": "intro" },
  { "t": 54, "fx": "glitch" },
  { "t": 75, "fx": "white" }
 ]
}
```

| 字段 | 说明 |
| --- | --- |
| `duration` | 总时长（秒）。播放到这里自动结束。 |
| `lines[]` | 每一句歌词。 |
| `lines[].i` | 行下标，必须与 `cues[].l` 对应。 |
| `lines[].start` / `end` | 这句的起止秒数，决定打字机进度。 |
| `lines[].text` | 英文歌词。 |
| `lines[].translation` | 中文翻译，可留空。 |
| `lines[].mood` | 情绪，决定配色与进度条右端的一字标签。 |
| `lines[].glitch` | 是否整句一次亮出并做乱码/缩进/噪点效果。 |
| `lines[].fx` | 旧式行级演出，仅在缺少 `fxTimeline` 时兜底。 |
| `lines[].words[]` | 逐词列表，`w` 是词，`m` 是词级情绪。 |
| `cues[]` | 逐词时间点：`s` 开始、`e` 结束、`l` 行下标、`k` 词下标。 |
| `fxTimeline[]` | 分段演出时间轴：`t` 为歌曲绝对秒数，`fx` 为效果名。 |

`mood` 可选值：`neutral`、`warm`、`pain`、`dream`、`night`、`dark`、`light`、`pill`、`curse`、`pleasure`、`drowned`。进度条右端只在非 `neutral` 时显示“暖 / 痛 / 梦 / 夜 / 暗 / 光 / 药 / 咒 / 愉 / 溺”。

## 分段演出

`fxTimeline` 是演出的唯一依据，按**歌曲绝对时间**切换，与歌词怎么切行无关。没有 `fxTimeline` 的旧数据才退回 `lines[].fx`。

| fx | 用途 | 画面 | 间隔 | 概率 | 停留 | 桌面不透明度 | 窗口抖动 |
| --- | --- | --- | ---: | ---: | ---: | ---: | --- |
| `normal` | 安静 | 完全不闪不抖 | — | — | — | — | 无 |
| `intro` | 前奏 | 深蓝暗底 | 1500ms | 30% | 60ms | 0.10 | 无 |
| `faint` | 微光 | 蓝紫暗底 | 900ms | 35% | 55ms | 0.16 | 无 |
| `glitch` | 花屏 | 彩色实心/负片/雪花 | 260ms | 80% | 50ms | 0.38 | 每 9 tick |
| `white` | 白闪 | 暖金/橙/粉/青 | 240ms | 85% | 45ms | 0.42 | 每 8 tick |
| `chaos` | 混乱 | 七色随机 | 150ms | 90% | 40ms | 0.48 | 每 5 tick |
| `anim` | 动画 | 六色随机 | 130ms | 90% | 40ms | 0.50 | 每 4 tick |
| `redwhite` | 白红闪 | 红/粉/珊瑚 | 200ms | 90% | 45ms | 0.45 | 每 6 tick |
| `redchaos` | 混乱白红 | 红粉为主 | 120ms | 95% | 35ms | 0.55 | 每 4 tick |
| `super` | 超级花屏 | 十色全开 | 100ms | 100% | 35ms | 0.60 | 每 3 tick |

- 终端与桌面叠窗使用同一组 RGB；图案在实心色块、互补色负片块、字符雪花之间随机。
- `normal` 段零闪零抖；`intro` / `faint` 只闪光、不抖窗口。
- 想调整强度，改 [subtitle-player.mjs](subtitle-player.mjs) 里的 `FLASH_STYLE`（颜色、间隔、停留、不透明度）和 `SHAKE_EVERY`（抖动频率）。

## 制作一首新歌

### 1. 准备音频

建议先截取需要的段落，并统一转成 MP3：

```powershell
ffmpeg -i input.mp3 -ss 0 -t 280 -c:a libmp3lame -q:a 2 song.mp3
```

### 2. 准备双语 SRT

格式约定：一条英文歌词，紧跟一条中文翻译，时间戳相同或相近。

```text
1
00:00:32,000 --> 00:00:34,400
Glittering tears are falling down on the sidewalk

2
00:00:32,000 --> 00:00:34,400
晶莹的泪珠洒落于人行道上
```

作词 / 作曲 / `[by ...]` 等头部行会在生成时自动跳过。

### 3. 生成 show.json

```powershell
python build_bilingual_show.py song.srt -o songs/my-song/show.json --title "My Song" --duration 280 --fx 0:intro --fx 54:glitch --fx 75:white --fx 97:chaos --fx 118:anim --fx 141:normal --fx 152:faint --fx 171:glitch --fx 193:redwhite --fx 203:redchaos --fx 214:super --fx 235:anim --fx 258:normal
```

- `--fx 秒:效果` 可重复多次，按秒数排序后写入 `fxTimeline`。
- `--shift 5.4` 可以把所有歌词整体推迟 5.4 秒；演出时间轴不受影响。
- 如果已经有逐词 progressive SRT，也可以用 `python build_show.py words.srt --bilingual bilingual.srt -o show.json`，词级时间会更准。
- `word_srt.py`、`align_ctc.py`、`fuse_words.py` 是更进阶的逐词对齐工具；`align_ctc.py` 需要额外的 PyTorch / Transformers 依赖，按需使用。

### 4. 试听与微调

```powershell
node subtitle-player.mjs songs/my-song/show.json songs/my-song/song.mp3 --no-fx
```

先关掉演出检查字幕是否对齐；歌词整体偏早/偏晚就改 `start` / `end` / `cues`，或重新生成时加 `--shift`。

### 5. 加入预设并录制

把曲目写进 `presets.json`，然后：

```powershell
node subtitle-player.mjs my-song
```

用 OBS 录制时请选 **显示器采集**，不要用窗口采集，否则全屏叠窗不会被录进去。

## 目录结构

```text
.
├─ subtitle-player.mjs        # 主程序：字幕渲染、打字机、演出调度
├─ subtitle-audio-player.ps1  # WPF MediaPlayer 音频子进程（DURATION/READY/POS/DONE）
├─ screen-flash.ps1           # 全屏叠窗（内嵌 C#，覆盖整个虚拟桌面）
├─ window-mover.ps1           # 终端窗口抖动（Win32 SetWindowPos）
├─ build_show.py              # 逐词 SRT + 双语 SRT -> show.json
├─ build_bilingual_show.py    # 双语 SRT -> show.json（含 fxTimeline）
├─ word_srt.py                # SRT 解析与对齐工具库
├─ align_ctc.py               # 可选：CTC 强制对齐
├─ fuse_words.py              # 可选：多来源逐词时间融合
├─ presets.example.json       # 曲目预设示例
├─ examples/sample-show.json  # show.json 格式示例
└─ README.md
```

音频、歌词 SRT、`presets.json`、`songs/`、`out/` 默认都不入库。

## 常见问题

**中文或块字符显示成方框**

在 Windows Terminal 设置里换一个覆盖中文和制表符的字体（微软雅黑、Sarasa、OPPO Sans 等）。`▓█▊▋▌▍▎▏◆◇●◎□■▲▼◢◣◤◥` 这些字形也需要字体覆盖。

**看不到全屏闪光**

1. 确认没有加 `--no-fx`。
2. 录屏时使用显示器采集。
3. 叠窗是半透明的，安静段本来就不闪；先挑 `glitch` / `super` 段观察。
4. 脚本异常退出时，叠窗有 watchdog 和进程销毁兜底；如果仍有残留，重新运行会创建新窗口。

**按 Ctrl+C 后卡住**

程序会停止音频、还原窗口并销毁叠窗。若某个 PowerShell 子进程没有及时退出，等约 1 秒会强制结束；必要时在任务管理器里结束多余的 PowerShell。

**音频没声音 / 打不开**

WPF `MediaPlayer` 依赖系统解码器。MP3、WAV 最稳；FLAC、部分 M4A 可能不支持，建议先转成 MP3。

**字幕整体偏早或偏晚**

重新生成时加 `--shift 秒数`（正数推迟），或直接改 `show.json` 里 `lines[].start/end` 和 `cues[].s/e`。演出 `fxTimeline` 是按绝对时间给的，不需要跟着平移。

**终端太窄**

底部进度条在宽度不足时会自动隐藏；建议至少 40 列、12 行。

**闪得太快 / 太刺眼**

改 `FLASH_STYLE` 里对应效果的 `gap`（间隔）、`chance`（概率）、`hold`（停留）和 `opacity`（桌面不透明度），或者用 `--no-fx` 关掉全部演出。

## 参考项目与致谢

显示风格参考了 [miku-remove](https://github.com/miaowu104-gif/miku-remove)（《初音未来的消失》，但是 `winget uninstall`）：英文歌词逐行累积、当前行原地补全、底部固定信息的排版思路来自它。

需要说明的是：

- 参考项目**没有提供任何开源许可证**（仓库中没有 LICENSE 文件，GitHub 元数据 license 为 `null`），其代码处于“保留所有权利”状态，不能复制、修改后再发布。
- 本项目**没有复制或改写参考项目的代码**，所有源码均为独立实现：`src/` 中的导出符号与本项目零重合，逐行比对后只剩通用的 ESM / PowerShell 调用样板（例如 `import { spawn } from 'node:child_process'`）；功能层面的相似（逐行歌词、终端排版、读取真实播放位置）属于不受版权保护的思想。
- 参考项目通过可配置地址在运行时下载音频；本项目不下载任何音频，仓库内也不含音源、歌词或字体。

## 代码检查

仓库没有构建步骤，改完源码可以只做静态检查：

```powershell
node --check subtitle-player.mjs
python -m py_compile build_bilingual_show.py build_show.py word_srt.py fuse_words.py align_ctc.py
powershell -NoProfile -Command "[void][System.Management.Automation.Language.Parser]::ParseFile('screen-flash.ps1',[ref]$null,[ref]$null); 'PS_OK'"
```

`screen-flash.ps1` 内嵌的 C# 在首次运行时由 `Add-Type` 编译；修改该脚本后，建议按“制作一首新歌”的流程实际跑一遍带 `fxTimeline` 的短样例。

## 许可证

本项目源码以 [MIT License](LICENSE) 发布，可自由使用、修改和再分发，保留版权声明即可。

音源、歌词文本、翻译与第三方字体**不在许可证范围内**，仓库也不包含这些内容。使用者需自行准备并确保拥有相应版权或授权，请勿分发受版权保护的音源与歌词。
