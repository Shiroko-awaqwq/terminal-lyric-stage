#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PLAYER = path.join(HERE, 'subtitle-audio-player.ps1');

// 模板不内置任何曲目：show.json、音频和 presets.json 都由使用者自己准备。
// 直接把 show.json 和音频路径作为参数传入即可，见 README。

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function parseTimestamp(value) {
  const match = /^(\d+):([0-5]\d):([0-5]\d)[,.](\d{3})$/.exec(value.trim());
  if (!match) throw new Error(`无效的字幕时间：${value}`);
  const [, hours, minutes, seconds, milliseconds] = match;
  return Number(hours) * 3600 + Number(minutes) * 60
    + Number(seconds) + Number(milliseconds) / 1000;
}

// 旧的 .srt 输入仍可用：每行都当独立的一句，无翻译、无配色信息。
export function parseSrt(source) {
  const text = source.replace(/^\uFEFF/, '').trim();
  if (!text) return [];

  return text.split(/\r?\n\r?\n/).map((block, index) => {
    const lines = block.split(/\r?\n/);
    const timingIndex = lines.findIndex((line) => line.includes('-->'));
    if (timingIndex < 0) throw new Error(`第 ${index + 1} 个字幕块缺少时间轴`);

    const [startText, endText] = lines[timingIndex].split('-->').map((part) => part.trim());
    const cue = {
      start: parseTimestamp(startText),
      end: parseTimestamp(endText.split(/\s+/)[0]),
      text: lines.slice(timingIndex + 1).join(' ').trim(),
    };
    if (cue.end < cue.start) throw new Error(`第 ${index + 1} 个字幕块的结束时间早于开始时间`);
    return cue;
  }).filter((cue) => cue.text).sort((a, b) => a.start - b.start);
}

export function showFromSrt(srtPath) {
  const cues = parseSrt(fs.readFileSync(srtPath, 'utf8'));
  const lines = [];
  const rows = [];
  let current = null;
  for (const cue of cues) {
    const text = cue.text.replace(/\s+/g, ' ').trim();
    if (!text) continue;
    if (!current || !text.startsWith(current.text)) {
      current = { text, start: cue.start, end: cue.end };
      lines.push(current);
    } else {
      current.text = text;
      current.end = Math.max(current.end, cue.end);
    }
    rows.push({ s: cue.start, e: cue.end, l: lines.length - 1, k: text.split(' ').length - 1 });
  }
  return {
    duration: cues.length ? cues[cues.length - 1].end : 0,
    lines: lines.map((line, i) => ({
      i,
      start: line.start,
      end: line.end,
      text: line.text,
      translation: '',
      mood: 'neutral',
      glitch: false,
      words: line.text.split(' ').map((w) => ({ w, m: 'neutral' })),
    })),
    cues: rows,
  };
}

export function loadShow(filePath) {
  const resolved = path.resolve(filePath);
  const raw = fs.readFileSync(resolved, 'utf8');
  if (/\.json$/i.test(resolved)) {
    const data = JSON.parse(raw);
    if (!Array.isArray(data.lines) || !Array.isArray(data.cues)) {
      throw new Error(`show.json 缺少 lines/cues：${resolved}`);
    }
    return data;
  }
  return showFromSrt(resolved);
}

const GLITCH_HOLD = 0.15;

/**
 * 当前 cue 的下标。两种 cue 要分开处理：
 * - 普通 cue 结束就结束，回到 -1（句与句之间底部保留上一句）；
 * - 杂乱段的 cue 结束后再多留 GLITCH_HOLD 秒：噪音段里检测出的词边界偏早，
 *   要是紧跟下一句，下一句的开头会压掉正在闪的这句，看起来像字符被切掉。
 */
export function cueIndexAt(cues, time, lines = null) {
  let lo = 0;
  let hi = cues.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (cues[mid].s <= time) {
      found = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  if (found < 0) return -1;
  // 只看跨行处的前一个 cue：高音/演出段的句子在时间上可能和下一句重叠。
  // 已经真正轮到下一句（time 到了它的 start）就绝不拦——否则会卡在上一句；
  // 句间空隙里时间还在上一句的 end 之前（下一句尚未开始）时，继续显示上一句，
  // 让正在打的最后一个词有机会打完。
  if (found > 0) {
    const previous = cues[found - 1];
    if (previous.l !== cues[found].l && cues[found].s > time + 0.001 && time < previous.e) {
      return found - 1;
    }
  }
  // 杂乱段刚唱完的这句还在闪，下一句哪怕已经开始了也给它让 GLITCH_HOLD 秒，
  // 但同一句换下一个词时不受影响
  if (found > 0) {
    const previous = cues[found - 1];
    const previousGlitch = Boolean(lines && lines[previous.l] && lines[previous.l].glitch);
    if (previousGlitch && previous.l !== cues[found].l && time < previous.e + GLITCH_HOLD) {
      return found - 1;
    }
  }
  for (let i = found; i >= 0; i -= 1) {
    const cue = cues[i];
    if (time < cue.e) return i;
    // 行内后面已经没有 cue，或者下一个 cue 属于另一行：这句可以收尾
    const next = cues[i + 1];
    const glitch = Boolean(lines && lines[cue.l] && lines[cue.l].glitch);
    if (glitch && (!next || next.l !== cue.l) && time < cue.e + GLITCH_HOLD) return i;
  }
  return -1;
}

const MOOD_COLORS = {
  neutral: 250,
  warm: 209,
  pain: 197,
  dream: 141,
  night: 111,
  dark: 244,
  light: 228,
  pill: 220,
  curse: 196,
  pleasure: 213,
  drowned: 68,
};

// 新词出现瞬间先亮成这个颜色，再落回本色，像一个个字被唱出来
const MOOD_BRIGHT = {
  neutral: 255,
  warm: 229,
  pain: 217,
  dream: 195,
  night: 153,
  dark: 252,
  light: 231,
  pill: 228,
  curse: 210,
  pleasure: 225,
  drowned: 117,
};

// 强烈情绪：新词亮得更久，高音段落一眼看得出来
const STRONG_MOOD = new Set(['pain', 'curse', 'pleasure', 'drowned', 'pill']);

// 翻译行三档：lit 已浮现、dim 尚未浮现、bright 光标与流光（取自 MOOD_BRIGHT）
const TRANSLATION_PALETTE = {
  neutral: { lit: 252, dim: 240 },
  warm: { lit: 223, dim: 238 },
  pain: { lit: 210, dim: 238 },
  dream: { lit: 159, dim: 237 },
  night: { lit: 147, dim: 237 },
  dark: { lit: 250, dim: 238 },
  light: { lit: 229, dim: 236 },
  pill: { lit: 227, dim: 236 },
  curse: { lit: 203, dim: 238 },
  pleasure: { lit: 219, dim: 237 },
  drowned: { lit: 117, dim: 237 },
};

// 顶栏右侧的一字情绪标签
const MOOD_LABEL = {
  neutral: '静',
  warm: '暖',
  pain: '痛',
  dream: '梦',
  night: '夜',
  dark: '暗',
  light: '光',
  pill: '药',
  curse: '咒',
  pleasure: '愉',
  drowned: '溺',
};

const GLITCH_COLORS = [196, 46, 51, 201, 226];

// 分段演出：颜色直接写 RGB（真彩色），终端和桌面叠窗共用同一组色，绝不兜底成白。
// mode 'dim' 只铺一层很暗的底色；'mix' 在实心色块 / 反色块 / 字符雪花之间随机。
// opacity 是桌面叠窗的不透明度，让桌面闪的同时还能看见终端里的歌词。
const FLASH_STYLE = {
  intro:  { gap: 1500, chance: 0.30, hold: 60, opacity: 0.10, mode: 'dim', colors: [[10, 20, 40], [8, 32, 38], [16, 16, 44]] },
  faint:  { gap: 900,  chance: 0.35, hold: 55, opacity: 0.16, mode: 'dim', colors: [[40, 56, 110], [34, 84, 92], [60, 48, 98]] },
  glitch: { gap: 260,  chance: 0.80, hold: 50, opacity: 0.38, mode: 'mix', colors: [[255, 40, 40], [255, 30, 200], [40, 180, 255], [255, 200, 20], [60, 255, 120], [255, 90, 40]] },
  white:  { gap: 240,  chance: 0.85, hold: 45, opacity: 0.42, mode: 'mix', colors: [[255, 220, 80], [255, 140, 40], [255, 90, 160], [120, 240, 255], [255, 245, 170]] },
  chaos:  { gap: 150,  chance: 0.90, hold: 40, opacity: 0.48, mode: 'mix', colors: [[255, 40, 40], [255, 30, 200], [40, 180, 255], [255, 200, 20], [60, 255, 120], [255, 90, 40], [120, 60, 255]] },
  anim:   { gap: 130,  chance: 0.90, hold: 40, opacity: 0.50, mode: 'mix', colors: [[255, 60, 60], [255, 240, 80], [80, 240, 255], [255, 60, 200], [80, 255, 120], [150, 90, 255]] },
  redwhite:{ gap: 200, chance: 0.90, hold: 45, opacity: 0.45, mode: 'mix', colors: [[255, 40, 60], [255, 90, 120], [255, 30, 30], [255, 170, 170], [220, 20, 40]] },
  redchaos:{ gap: 120, chance: 0.95, hold: 35, opacity: 0.55, mode: 'mix', colors: [[255, 30, 30], [255, 60, 80], [255, 0, 90], [230, 20, 20], [255, 120, 120], [255, 200, 40]] },
  super:  { gap: 100,  chance: 1.00, hold: 35, opacity: 0.60, mode: 'mix', colors: [[255, 40, 40], [255, 30, 200], [40, 180, 255], [255, 200, 20], [60, 255, 120], [255, 90, 40], [0, 255, 180], [120, 60, 255], [255, 60, 160], [0, 240, 200]] },
};

// 窗口抖动频率（每几个 20ms tick 蹦一次）；normal / intro / faint 段完全不抖
const SHAKE_EVERY = {
  glitch: 9, white: 8, chaos: 5, anim: 4,
  redwhite: 6, redchaos: 4, super: 3,
};
// OPPO Sans 没有半角片假名与 ※ ░ ▒，只用它覆盖的块字符，免得退回别的字体
const GLITCH_GLYPHS = '▓█▊▋▌▍▎▏◆◇●◎□■▲▼◢◣◤◥';
// 终端底部固定三行：翻译最多两行 + 进度条
const FOOTER_BASE = 3;

const SGR = (code, text) => `\x1b[${code}m${text}\x1b[0m`;
const fg = (color, text) => SGR(`38;5;${color}`, text);
const dim = (text) => SGR('2', text);

// 256 色里把颜色调暗一档：立方体色（16–231）各通道降一级，灰阶（232–255）往暗处走。
// 不用 SGR 2 压暗，是因为有些终端把 256 色 + dim 渲染成灰色，色相会丢掉。
function shade(color, steps = 1) {
  if (color >= 232) return Math.max(232, color + 2 * steps);
  if (color < 16) return color;
  const cube = color - 16;
  const r = Math.max(1, Math.floor(cube / 36) - steps);
  const g = Math.max(1, Math.floor((cube % 36) / 6) - steps);
  const b = Math.max(1, (cube % 6) - steps);
  return 16 + 36 * r + 6 * g + b;
}

const BAR_TRACK = 238;
const BAR_MARK = 240;

// 终端里的显示宽度：中日韩文字与常见符号占两列，其余一列。
// 折行必须按显示宽度算，否则宽字符会把行撑出去触发自动换行、留下残影。
function codeWidthAt(code) {
  if (
    (code >= 0x1100 && code <= 0x115f)
    || code === 0x2329 || code === 0x232a
    || (code >= 0x2e80 && code <= 0xa4cf && code !== 0x303f)
    || (code >= 0xac00 && code <= 0xd7a3)
    || (code >= 0xf900 && code <= 0xfaff)
    || (code >= 0xfe30 && code <= 0xfe6f)
    || (code >= 0xff00 && code <= 0xff60)
    || (code >= 0xffe0 && code <= 0xffe6)
    || (code >= 0x1f300 && code <= 0x1f64f)
    || (code >= 0x1f900 && code <= 0x1f9ff)
    || (code >= 0x20000 && code <= 0x3fffd)
  ) {
    return 2;
  }
  return 1;
}

function strWidth(text) {
  let width = 0;
  for (const ch of text) width += codeWidthAt(ch.codePointAt(0));
  return width;
}

function brightOf(mood) {
  return MOOD_BRIGHT[mood] ?? MOOD_BRIGHT.neutral;
}

const ANSI = /\x1b\[[0-9;]*m/g;
function visibleWidth(row) {
  return strWidth(row.replace(ANSI, ''));
}

function corrupt(word) {
  return [...word].map((ch) => (
    /[A-Za-z]/.test(ch) && Math.random() < 0.45
      ? GLITCH_GLYPHS[Math.floor(Math.random() * GLITCH_GLYPHS.length)]
      : ch
  )).join('');
}

function fmtClock(seconds) {
  const total = Math.max(0, Math.floor(seconds));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

export class ShowRenderer {
  constructor(stream = process.stdout, { color = true, fx = true } = {}) {
    this.stream = stream;
    this.color = Boolean(color);
    this.fx = Boolean(fx);
    this.lastFlash = 0;
    this.lastKey = '';
    this.lastFrame = 0;
    this.layoutReady = false;
    this.liveRegion = 0;
    this.regionRows = 0;
    this.liveLine = -1;
    this.liveLines = [];
    this.liveHeight = 0;
    this.drawnFooter = null;
    this.footerRows = FOOTER_BASE;
    // 全屏叠窗回调：每次终端内闪屏触发时，让外层桌面同步闪一下
    this.onFlash = null;
    // 闪光还原用的定时器：退出时全部清掉，免得退出后还往终端写东西
    this.flashTimers = [];
    // 逐词堆叠：已画进滚动区的每一行（闪光后按这份记录还原整屏）
    this.historyRows = [];
    this.activeRowStart = -1;
    this.activeRowHeight = 0;
    // 当前正在长的那一句：已定格的词数、是否有正在打字的底行
    this.stageLine = -1;
    this.stageRows = 0;
    this.rowOpen = false;
    this.rowReserve = 1;
    this.rowDrawn = '';
  }

  get columns() {
    const width = Number(this.stream.columns);
    return Number.isFinite(width) && width > 10 ? width : 80;
  }

  paint(color, text) {
    if (!this.color) return text;
    const code = Number(color) || MOOD_COLORS.neutral;
    return fg(code, text);
  }

  paintFaint(color, text, steps = 1) {
    if (!this.color) return text;
    const code = Number(color) || MOOD_COLORS.neutral;
    return fg(shade(code, steps), text);
  }

  wrapWords(parts) {
    // parts: [{text, color, faint}]，按显示宽度折行，保留每段自己的颜色
    const width = Math.max(12, this.columns - 2);
    const lines = [];
    let line = [];
    let length = 0;
    for (const part of parts) {
      const pieces = part.text.split(/(?<= )/);
      for (const piece of pieces) {
        const pieceWidth = strWidth(piece);
        if (length + pieceWidth > width && line.length) {
          lines.push(line);
          line = [];
          length = 0;
          if (piece.trim() === '') continue;
        }
        line.push({ ...part, text: piece });
        length += pieceWidth;
      }
    }
    if (line.length) lines.push(line);
    return lines.map((segments) => segments
      .map((segment) => (segment.faint
        ? this.paintFaint(segment.color, segment.text)
        : this.paint(segment.color, segment.text))).join(''));
  }

  layoutCells(cells, width) {
    const rows = [];
    let row = [];
    let length = 0;
    for (const cell of cells) {
      const chWidth = codeWidthAt(cell.ch.codePointAt(0));
      if (length + chWidth > width && row.length) {
        rows.push(row);
        row = [];
        length = 0;
      }
      row.push(cell);
      length += chWidth;
    }
    if (row.length) rows.push(row);
    return rows;
  }

  translationRow(line, time, glitch) {
    if (!line.translation) return null;
    const width = Math.max(12, this.columns - 2);
    const palette = TRANSLATION_PALETTE[line.mood] ?? TRANSLATION_PALETTE.neutral;
    const bright = brightOf(line.mood);

    // 先按显示宽度折行：首行带 ▏ 引文记号，续行缩进对齐。
    // 自己折行而不是交给终端，避免自动换行把底部的固定字幕挤出一行。
    const rows = [];
    let row = [{ ch: '▏', raw: bright }, { ch: ' ', key: 'lit' }];
    let rowWidth = 3;
    rows.push(row);
    let count = 0;
    for (const ch of line.translation) {
      const cell = { ch, key: 'dim', idx: count };
      count += 1;
      const chWidth = codeWidthAt(ch.codePointAt(0));
      if (rowWidth + chWidth > width && row.length > 1) {
        row = [{ ch: ' ', key: 'lit' }, { ch: ' ', key: 'lit' }, { ch: ' ', key: 'lit' }];
        rowWidth = 3;
        rows.push(row);
        if (ch === ' ') continue;
      }
      row.push(cell);
      rowWidth += chWidth;
    }
    const cells = rows.flat();

    if (glitch) {
      // 杂乱段：翻译跟着坏掉——随机换成乱码、颜色乱跳
      for (const cell of cells) {
        if (cell.idx === undefined || /\s/.test(cell.ch)) continue;
        if (Math.random() < 0.22) {
          cell.ch = GLITCH_GLYPHS[Math.floor(Math.random() * GLITCH_GLYPHS.length)];
          cell.raw = GLITCH_COLORS[Math.floor(Math.random() * GLITCH_COLORS.length)];
        } else if (Math.random() < 0.35) {
          cell.key = Math.random() < 0.55 ? 'lit' : 'faint';
        }
      }
    } else {
      const span = Math.max(0.05, line.end - line.start);
      // 翻译在句子唱到 55% 时全部浮现，留出时间让人读完；不等唱完
      const local = Math.min(1, Math.max(0, (time - line.start) / span / 0.55));
      const visible = Math.floor(local * count);
      for (const cell of cells) {
        if (cell.idx === undefined) continue;
        cell.key = cell.idx < visible ? 'lit' : 'dim';
      }
      // 笔尖：边浮现边往前推的三个字最亮
      const head = Math.min(count - 1, visible);
      for (const cell of cells) {
        if (cell.idx === undefined) continue;
        if (cell.idx <= head && cell.idx > head - 3) cell.key = 'head';
      }
      if (visible >= count) {
        // 整句浮现完之后，一道细光从左到右再扫一遍，然后安静下来
        const sweep = (time - line.start - span * 0.55) / 0.9;
        if (sweep >= 0 && sweep <= 1) {
          const pos = Math.floor(sweep * (count + 6)) - 3;
          for (const cell of cells) {
            if (cell.idx === undefined) continue;
            if (cell.idx >= pos - 1 && cell.idx <= pos + 1) cell.key = 'head';
          }
        }
      }
    }

    return rows.map((cellsOfRow) => cellsOfRow
      .map((cell) => {
        if (cell.raw !== undefined) return this.paint(cell.raw, cell.ch);
        if (cell.key === 'head') return this.paint(bright, cell.ch);
        if (cell.key === 'faint') return this.paintFaint(palette.lit, cell.ch);
        return this.paint(palette[cell.key], cell.ch);
      }).join(''));
  }

  /** 底部进度条那一行；没有字幕的间隙也能画出来，让底部从一开始就是满的。 */
  barRow(show, time, { mood = 'neutral', glitch = false } = {}) {
    const ratio = show.duration ? Math.min(1, Math.max(0, time / show.duration)) : 0;
    const moodColor = MOOD_COLORS[mood] ?? MOOD_COLORS.neutral;
    const label = mood === 'neutral' ? '' : (MOOD_LABEL[mood] ?? '');
    // 杂乱段落里连读数都跟着闪，和歌词一起坏掉
    const meterColor = glitch
      ? GLITCH_COLORS[Math.floor(Math.random() * GLITCH_COLORS.length)]
      : moodColor;
    const clock = `${fmtClock(time)} / ${fmtClock(show.duration)}`;
    // 终端太窄时不画进度条。
    // 整行宽度 = 2（▏）+ barWidth + 15（  00:00 / 00:00）+ 2 + 2（情绪字）
    // ▏ ● ━ ─ 这些块字符在终端里占两列，要把它们本身也算进去。
    const barWidth = Math.min(this.columns - 23 - 3, 46);
    if (barWidth < 10) return '';
    const head = Math.min(barWidth - 1, Math.round(ratio * (barWidth - 1)));
    const filled = this.paintFaint(moodColor, '━'.repeat(head));
    const mark = this.paint(moodColor, '●');
    const rest = this.paint(BAR_TRACK, '─'.repeat(Math.max(0, barWidth - head - 1)));
    return this.paint(BAR_MARK, ' ▏') + filled + mark + rest
      + this.paint(shade(meterColor, 1), `  ${clock}`)
      + (label ? this.paint(BAR_MARK, '  ') + this.paint(meterColor, label) : '');
  }

  /**
   * 当前时刻的演出分级。show.fxTimeline 是歌曲时间轴（用户按看视频的时间点给的），
   * 有它就严格按时间走，跟歌词行怎么切无关；没有时间轴时才退回行上的 fx。
   */
  fxAt(show, time) {
    const timeline = show.fxTimeline;
    if (Array.isArray(timeline) && timeline.length) {
      let fx = 'normal';
      for (const seg of timeline) {
        if (typeof seg.t !== 'number' || !seg.fx) continue;
        if (time >= seg.t) fx = seg.fx;
        else break;
      }
      return fx;
    }
    const cueIdx = cueIndexAt(show.cues, time, show.lines);
    const line = cueIdx >= 0 ? show.lines[show.cues[cueIdx].l] : null;
    if (!line) {
      return (show.lines.length && time < show.lines[0].start - 0.2) ? 'intro' : 'normal';
    }
    return line.fx ?? (line.glitch ? 'glitch' : 'normal');
  }

  /**
   * 按给定的字母可见数构建一句的渲染片段：完整的词 + 正在打的那一截。
   * 堆叠行和整句模式共用它，颜色/乱码规则只留一份。
   */
  lineParts(line, visibleLetters, { glitch = false, flare = false } = {}) {
    const glitchColor = () => GLITCH_COLORS[Math.floor(Math.random() * GLITCH_COLORS.length)];
    const offsets = [];
    let cursor = 0;
    for (let i = 0; i < line.words.length; i += 1) {
      if (i > 0) cursor += 1;
      offsets.push(cursor);
      cursor += [...line.words[i].w].length;
    }
    let completeWords = 0;
    for (let i = 0; i < line.words.length; i += 1) {
      if (offsets[i] + [...line.words[i].w].length <= visibleLetters) completeWords += 1;
    }
    const parts = [];
    // 杂乱段：整行偶尔向右抖一下，像信号在错位
    if (glitch && Math.random() < 0.35) {
      parts.push({ text: ' '.repeat(1 + Math.floor(Math.random() * 3)), color: glitchColor() });
    }
    for (let i = 0; i < line.words.length; i += 1) {
      const word = line.words[i];
      const chars = [...word.w];
      const visible = Math.min(chars.length, Math.max(0, visibleLetters - offsets[i]));
      if (visible <= 0) continue;
      let text = chars.slice(0, visible).join('');
      const color = MOOD_COLORS[word.m] ?? MOOD_COLORS.neutral;
      const space = i === 0 ? '' : ' ';
      const complete = visible === chars.length;
      if (glitch) {
        const age = completeWords - 1 - i;
        if (Math.random() < 0.5) text = corrupt(text);
        parts.push({
          text: space + text,
          color: Math.random() < 0.6 ? glitchColor() : color,
          faint: age > 1 || Math.random() < 0.2,
        });
        continue;
      }
      // 最新一词先亮一档，往后的词依次沉下去，整行是一条被唱过去的轨迹
      if (!complete) parts.push({ text: space + text, color: brightOf(word.m) });
      else {
        const age = completeWords - 1 - i;
        if (age === 0) parts.push({ text: space + text, color: flare ? brightOf(word.m) : color });
        else if (age === 1) parts.push({ text: space + text, color: flare ? shade(brightOf(word.m), 1) : color });
        else parts.push({ text: space + text, color, faint: true });
      }
    }
    // 杂乱段：行尾偶尔溅上两块噪点
    if (glitch && Math.random() < 0.35) parts.push({ text: ' ▓▒', color: glitchColor() });
    return { parts, offsets, completeWords };
  }

  /** 一句歌词在某个字母进度下的整块文本（已折行、已上色）。 */
  lineBlock(line, visibleLetters, options = {}) {
    const { parts } = this.lineParts(line, visibleLetters, options);
    // 光标只属于正在打字的底行；定格历史行调用时不传 cursor，不会留下 ▍。
    if (options.cursor && options.cursorOn) parts.push({ text: '▍', color: MOOD_BRIGHT.neutral });
    return this.wrapWords(parts);
  }

  frame(show, time, { glitchPhase = 0 } = {}) {
    const cueIdx = cueIndexAt(show.cues, time, show.lines);
    const fx = this.fxAt(show, time);
    if (cueIdx < 0) {
      return {
        block: [], trans: [], bar: this.barRow(show, time, {}),
        key: `blank:${glitchPhase}`, cueIdx: -1, glitch: false, fx,
      };
    }
    const cue = show.cues[cueIdx];
    const line = show.lines[cue.l];
    if (!line) {
      return {
        block: [], trans: [], bar: this.barRow(show, time, {}),
        key: `blank:${glitchPhase}`, cueIdx: -1, glitch: false, fx,
      };
    }

    // 非 TTY（重定向到文件）时不打乱码、不做闪烁，输出可读的纯文本
    const glitch = Boolean(line.glitch) && this.stream.isTTY;
    // 新词亮起后落回本色；强烈情绪（高音、咒、溺、药）的句子亮得更久
    const since = Math.max(0, time - cue.s);
    const flare = since < (STRONG_MOOD.has(line.mood) ? 0.9 : 0.5);
    // 整句字母进度：字母一个个长出来，只在词完整时才定格成一行
    const totalLetters = line.words.reduce((sum, word) => sum + [...word.w].length, 0)
      + Math.max(0, line.words.length - 1);
    const span = Math.max(0.05, line.end - line.start);
    const progress = Math.min(1, Math.max(0, (time - line.start) / span));
    const shownLetters = glitch
      ? totalLetters
      : Math.min(totalLetters, Math.floor(progress * totalLetters) + 1);
    const { parts, offsets, completeWords } = this.lineParts(line, shownLetters, { glitch, flare });
    const block = this.wrapWords(parts);

    // 英文行跟着歌词滚上去，翻译固定在底部（像字幕软件的下沿字幕）
    let trans = [];
    let translationPhase = 0;
    if (line.translation) {
      const span = Math.max(0.05, line.end - line.start);
      const reveal = span * 0.55;
      const elapsed = time - line.start;
      if (elapsed < reveal) {
        translationPhase = Math.floor(Math.max(0, elapsed) / reveal * 12);
      } else if (elapsed < reveal + 0.9) {
        translationPhase = 12 + Math.floor((elapsed - reveal) / 0.9 * 12);
      } else {
        translationPhase = 24;
      }
      if (glitch) translationPhase = 0;
      trans = this.translationRow(line, time, glitch);
    }

    const bar = this.barRow(show, time, { mood: line.mood, glitch });
    // 演出分级已在 frame 开头按时间轴算好（见 fxAt）

    // 这句子在终端里最终占几行：句内高度固定，逐词/逐字母长出来时不再滚动，
    // 历史里只会留下完整的句子，而不是一行行的半成品
    let blockRows = block.length;
    const whole = line.words.map((word, i) => ({
      text: (i === 0 ? '' : ' ') + word.w,
      color: MOOD_COLORS[word.m] ?? MOOD_COLORS.neutral,
    }));
    // 杂乱段多留一行，缩进和行尾噪点不会再把块顶出去
    blockRows = Math.max(block.length, this.wrapWords(whole).length + (glitch ? 1 : 0));

    // glitch 行每帧重绘做闪烁；普通行按堆叠状态决定是否重绘
    const key = glitch
      ? `${cueIdx}:${glitchPhase}`
      : `cue:${cueIdx}:${translationPhase}:${flare ? 1 : 0}:${shownLetters}`;
    return {
      block, blockRows, trans, bar, key, cueIdx, glitch, line, lineIdx: cue.l, fx,
      shownLetters, offsets, completeWords, totalLetters, flare,
    };
  }

  render(show, time, options = {}) {
    const {
      cueIdx, block, blockRows, trans, bar, key, line, lineIdx, glitch, fx,
      shownLetters, offsets, completeWords, flare,
    } = this.frame(show, time, options);

    if (!this.stream.isTTY) {
      // 重定向到文件时不要每帧都写：只在句子变化时输出一次纯文本
      const lineKey = key.split(':')[1] ?? key;
      if (lineKey === this.lastKey) return;
      this.lastKey = lineKey;
      const plain = [...block, '', ...trans].join('\n').replace(ANSI, '').trim();
      if (plain) this.stream.write(`${plain}\n`);
      return;
    }

    const now = Date.now();
    // 每帧都按真实宽度与行数检查：终端被拉窄、拉高时折行会变，不能还用旧的分配
    const resized = this.layoutReady && this.columns !== this.regionCols;
    if (!this.layoutReady || this.screenRows !== this.regionRows) this.setupLayout(show);
    else if (resized) {
      // 宽度变了：清屏后当前句按新宽度重画，然后照常走后面的追加/更新
      const live = this.liveRegion;
      const rows = Math.min(live, Math.max(blockRows, block.length));
      let out = `\x1b[1;${live}r\x1b[2J`;
      const top = live - rows + 1;
      for (let i = 0; i < rows; i += 1) out += `\x1b[${top + i};1H\x1b[2K${block[i] ?? ''}`;
      out += '\x1b[H';
      this.stream.write(out);
      this.regionCols = this.columns;
      this.liveLine = lineIdx;

      this.liveLines = block.slice();
      this.liveHeight = rows;
      // 整屏重画后历史区只剩当前这一行，堆叠状态跟着重置
      this.historyRows = block.slice(0, rows);
      while (this.historyRows.length < rows) this.historyRows.push('');
      this.activeRowStart = 0;
      this.activeRowHeight = rows;
      this.stageLine = lineIdx;
      this.stageRows = completeWords;
      this.rowOpen = !glitch;
      this.rowReserve = rows;
      this.rowDrawn = block.join('\n');
      this.drawnFooter = Array(this.footerRows).fill(null);
    }

    // 句子之间的间隙：底部保持上一句的翻译，进度条照走；演出照样按时间轴走
    if (cueIdx < 0) {
      if (this.fx) this.maybeFlash(fx);
      this.pinFooter(null, bar);
      this.lastKey = key;
      this.lastFrame = now;
      return;
    }

    if (glitch) {
      // 杂乱段整句一次亮出：噪音里没法逐词打字，只做坏掉的整句
      if (lineIdx !== this.liveLine) {
        this.appendBlock(block, blockRows);
        this.liveLine = lineIdx;
        this.stageLine = -1;
        this.rowOpen = false;
      } else if (key !== this.lastKey) {
        this.updateBlock(block, blockRows);
      }
    } else {
      // 逐词堆叠：每唱完一个词，这一行就定格成完整前缀；下一行从前缀接着打下一个词
      if (lineIdx !== this.stageLine) {
        this.stageLine = lineIdx;
        this.stageRows = completeWords;
        this.rowOpen = false;
        this.rowDrawn = '';
        this.liveLine = lineIdx;
      }
      // 正在打的底行里又有词唱完了：先按完整前缀定格，残缺的半截词绝不留在历史里
      if (this.rowOpen && completeWords > this.stageRows) {
        const frozenShown = completeWords > 0
          ? offsets[completeWords - 1] + [...line.words[completeWords - 1].w].length
          : 0;
        const frozen = this.lineBlock(line, frozenShown, { flare });
        this.updateBlock(frozen, Math.max(this.rowReserve, frozen.length));
        this.stageRows = completeWords;
        this.rowOpen = false;
        this.rowDrawn = frozen.join('\n');
      }
      // 下一个词已经开出字母：追加一行，内容是已定格的前缀 + 正在打的词
      const committedEnd = this.stageRows > 0
        ? offsets[this.stageRows - 1] + [...line.words[this.stageRows - 1].w].length
        : 0;
      const cursorOn = Math.floor(Date.now() / 400) % 2 === 0;
      if (!this.rowOpen && this.stageRows < line.words.length && shownLetters > committedEnd) {
        const nextEnd = offsets[this.stageRows] + [...line.words[this.stageRows].w].length;
        // 预留高度时始终计入光标，避免它在行尾折行时把历史顶走。
        const reserveBlock = this.lineBlock(line, nextEnd, { flare, cursor: true, cursorOn: true });
        this.rowReserve = Math.max(1, reserveBlock.length);
        const growing = this.lineBlock(line, shownLetters, { flare, cursor: true, cursorOn });
        this.rowOpen = true;
        this.appendBlock(growing, Math.max(this.rowReserve, growing.length));
        this.rowDrawn = growing.join('\n');
      } else if (this.rowOpen) {
        const growing = this.lineBlock(line, shownLetters, { flare, cursor: true, cursorOn });
        const joined = growing.join('\n');
        if (joined !== this.rowDrawn) {
          this.updateBlock(growing, this.rowReserve);
          this.rowDrawn = joined;
        }
      }
    }
    // 分段演出：按时间轴的分级闪屏，normal 段一帧都不闪
    if (this.fx) this.maybeFlash(fx);
    this.pinFooter(trans, bar);
    this.lastKey = key;
    this.lastFrame = now;
  }

  get screenRows() {
    const value = Number(this.stream.rows);
    return Number.isFinite(value) && value > 8 ? value : 30;
  }

  /**
   * 终端里把英文区设成滚动区（顶部到倒数第四行），最后三行留给翻译和进度条。
   * DECSTBM 让英文行在区内自然上滚，底部三行永远钉在原处。
   */
  setupLayout(show) {
    // 翻译可能折成几行：底部按最长的那句预留，任何宽度下都能完整显示
    let maxTrans = 1;
    for (const line of show.lines) {
      if (!line.translation) continue;
      const rowsOfText = this.translationRow(line, line.start, false);
      if (rowsOfText) maxTrans = Math.max(maxTrans, rowsOfText.length);
    }
    this.footerRows = Math.min(4, Math.max(1, maxTrans)) + 1;
    const live = this.screenRows - this.footerRows;
    const rows = this.screenRows;
    let out = `\x1b[1;${live}r`;
    // 底部三行先清出来，翻译/进度条从一开始就占住这个位置
    for (let i = 0; i < this.footerRows; i += 1) out += `\x1b[${live + 1 + i};1H\x1b[2K`;
    out += `\x1b[${live};1H`;
    this.stream.write(out);
    this.liveRegion = live;
    this.regionRows = rows;
    this.regionCols = this.columns;
    this.liveLine = -1;
    this.liveLines = [];
    this.liveHeight = 0;
    this.historyRows = [];
    this.activeRowStart = -1;
    this.activeRowHeight = 0;
    this.stageLine = -1;
    this.stageRows = 0;
    this.rowOpen = false;
    this.rowReserve = 1;
    this.rowDrawn = '';
    this.drawnFooter = Array(this.footerRows).fill(null);
    this.layoutReady = true;
  }

  /** 底部钉在屏幕上：翻译（按最长的一句预留行数，靠底对齐）+ 最后一行进度条。 */
  pinFooter(trans, bar) {
    const rows = this.screenRows;
    const transRows = this.footerRows - 1;
    const lines = [];
    for (let i = 0; i < transRows; i += 1) {
      if (trans === null) lines.push(this.drawnFooter[i] ?? '');
      else {
        const idx = trans.length - transRows + i;
        lines.push(idx >= 0 ? trans[idx] : '');
      }
    }
    lines.push(bar);
    let out = '';
    for (let i = 0; i < this.footerRows; i += 1) {
      if (lines[i] !== this.drawnFooter[i]) {
        out += `\x1b[${rows - this.footerRows + 1 + i};1H\x1b[2K${lines[i]}`;
      }
    }
    out += '\x1b[H';
    this.stream.write(out);
    this.drawnFooter = lines.slice();
  }

  /** 新行追加：旧行留在上方；新行按预留高度占位，行内打字不再滚动。 */
  appendBlock(block, height) {
    const live = this.liveRegion;
    const rows = Math.min(live, Math.max(height, block.length));
    let out = `\x1b[${live};1H`;
    if (this.historyRows.length) out += '\n';
    for (let i = 0; i < rows; i += 1) {
      out += '\r\x1b[2K' + (block[i] ?? '');
      if (i < rows - 1) out += '\n';
    }
    out += '\x1b[H';
    this.stream.write(out);
    for (let i = 0; i < rows; i += 1) this.historyRows.push(block[i] ?? '');
    // 只保留屏幕容得下的近况，避免整首歌的文本一直堆在内存里
    if (this.historyRows.length > live * 3) {
      this.historyRows = this.historyRows.slice(-live * 2);
    }
    this.activeRowStart = this.historyRows.length - rows;
    this.activeRowHeight = rows;
    this.liveLines = block.slice();
    this.liveHeight = rows;
  }

  /** 同一条堆叠行内更新：占位高度固定，只在原地重写，不向上滚动。 */
  updateBlock(block, height) {
    const live = this.liveRegion;
    const rows = this.liveHeight || Math.min(live, Math.max(height, block.length));
    // 块内容可能比预留高度长：只写能放下的行，绝不向上滚动
    const top = live - rows + 1;
    let out = '';
    for (let i = 0; i < rows; i += 1) {
      out += `\x1b[${top + i};1H\x1b[2K${block[i] ?? ''}`;
    }
    out += '\x1b[H';
    this.stream.write(out);
    // 历史记录的最后 rows 行就是这条正在更新的堆叠行
    const start = Math.max(0, this.historyRows.length - rows);
    this.historyRows.length = start;
    for (let i = 0; i < rows; i += 1) this.historyRows.push(block[i] ?? '');
    this.activeRowStart = start;
    this.activeRowHeight = rows;
    this.liveLines = block.slice();
    this.liveHeight = rows;
  }

  /**
   * 分段整屏闪光：按 fx 决定颜色、频率与持续时间。
   * 终端和桌面叠窗用同一组 RGB：实心色块 / 反色块 / 字符雪花随机切，
   * 安静段的 fx 是 normal，一次都不闪。
   */
  maybeFlash(fx = 'glitch') {
    if (fx === 'normal') return;
    const style = FLASH_STYLE[fx] ?? FLASH_STYLE.glitch;
    const now = Date.now();
    if (now - this.lastFlash < style.gap) return;
    this.lastFlash = now;
    if (Math.random() > style.chance) return;
    const [r, g, b] = style.colors[Math.floor(Math.random() * style.colors.length)];
    if (typeof this.onFlash === 'function') {
      // 桌面叠窗比终端多停留一点，DWM 才来得及把这一帧合成出来
      try { this.onFlash(r, g, b, Math.max(70, style.hold), style.opacity); } catch { /* 回调失败不影响终端内演出 */ }
    }
    const rows = this.screenRows;
    const width = Math.max(1, this.columns - 1);
    const glyph = GLITCH_GLYPHS[Math.floor(Math.random() * GLITCH_GLYPHS.length)];
    const fg = `38;2;${r};${g};${b}`;
    const bg = `48;2;${r};${g};${b}`;
    // dim：只铺一层很暗的底；mix：实心色块 / 反色块 / 字符雪花三选一
    const pattern = style.mode === 'dim'
      ? 0
      : [0, 1, 1, 2][Math.floor(Math.random() * 4)];
    let out = '\x1b7';
    for (let i = 0; i < rows; i += 1) {
      let row;
      if (pattern === 0) {
        row = `\x1b[${bg}m` + ' '.repeat(width) + '\x1b[0m';
      } else if (pattern === 1) {
        // 负片色块：互补色底配原色字形，像终端被瞬间反转
        row = `\x1b[48;2;${255 - r};${255 - g};${255 - b};${fg}m` + glyph.repeat(width) + '\x1b[0m';
      } else {
        const snow = glyph.repeat(width);
        row = (i % 2
          ? `\x1b[7;${fg}m${snow}\x1b[0m`
          : `\x1b[${bg};38;2;15;15;15m${snow}\x1b[0m`);
      }
      out += `\x1b[${i + 1};1H` + row;
    }
    out += '\x1b8\x1b[H';
    this.stream.write(out);
    // 全屏都被盖住了，footer 下一帧必须重画
    this.drawnFooter = Array(this.footerRows).fill(null);
    const timer = setTimeout(() => {
      const live = this.liveRegion;
      // 闪光把滚动区盖没了：按历史记录把整屏可见的堆叠行原样写回去，不只是当前一行
      const tail = this.historyRows.slice(Math.max(0, this.historyRows.length - live));
      const pad = Math.max(0, live - tail.length);
      let back = '\x1b7';
      for (let i = 0; i < live; i += 1) {
        back += `\x1b[${i + 1};1H\x1b[2K` + (i >= pad ? tail[i - pad] : '');
      }
      back += '\x1b8\x1b[H';
      this.stream.write(back);
      this.drawnFooter = Array(this.footerRows).fill(null);
    }, style.hold);
    this.flashTimers.push(timer);
    if (this.flashTimers.length > 8) this.flashTimers.shift();
    if (typeof timer.unref === 'function') timer.unref();
  }

  close() {
    if (this.stream.isTTY) {
      let out = '';
      if (this.layoutReady) {
        out += '\x1b[r';
        for (let i = 0; i < this.footerRows; i += 1) {
          out += `\x1b[${this.liveRegion + 1 + i};1H\x1b[2K`;
        }
        out += `\x1b[${this.liveRegion};1H\x1b[2K`;
      }
      out += '\n';
      this.stream.write(out);
    }
    for (const timer of this.flashTimers) clearTimeout(timer);
    this.flashTimers = [];
    this.layoutReady = false;
    this.liveRegion = 0;
    this.liveLine = -1;
    this.liveLines = [];
    this.historyRows = [];
    this.stageLine = -1;
    this.stageRows = 0;
    this.rowOpen = false;
    this.drawnFooter = null;
    this.lastKey = '';
  }
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2
    ? sorted[middle]
    : (sorted[middle - 1] + sorted[middle]) / 2;
}

export class WpfAudio {
  constructor(filePath, { volume = 1 } = {}) {
    this.filePath = filePath;
    this.volume = volume;
    this.proc = null;
    this.ready = false;
    this.exited = false;
    this.failed = null;
    this.duration = 0;
    this.epoch = null;
    this.readyMs = 0;
    this.samples = [];
    this.buffer = '';
    this.stderr = '';
    this.lastPosition = 0;
  }

  async start() {
    this.proc = spawn('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-STA',
      '-File', PLAYER, '-Path', this.filePath, '-Volume', String(this.volume),
    ], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });

    this.proc.stdout.setEncoding('utf8');
    this.proc.stdout.on('data', (chunk) => this.onData(chunk));
    this.proc.stderr.setEncoding('utf8');
    this.proc.stderr.on('data', (chunk) => { this.stderr += chunk; });
    this.proc.on('error', (error) => { this.failed = error.message; });
    this.proc.on('close', () => {
      this.exited = true;
      if (!this.ready && !this.failed) this.failed = this.stderr.trim() || '播放器提前退出';
    });

    const deadline = Date.now() + 25000;
    while (!this.ready && !this.failed && !this.exited && Date.now() < deadline) {
      await sleep(20);
    }
    if (!this.ready) {
      this.stop();
      throw new Error(this.failed || '播放器启动超时');
    }

    const positionDeadline = Date.now() + 3000;
    while (this.epoch === null && !this.exited && Date.now() < positionDeadline) {
      await sleep(10);
    }
    if (this.epoch === null) this.epoch = this.readyMs;
  }

  onData(chunk) {
    this.buffer += chunk;
    let newline;
    while ((newline = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, newline).replace(/\r$/, '');
      this.buffer = this.buffer.slice(newline + 1);
      this.onLine(line);
    }
  }

  onLine(line) {
    const [tag, ...parts] = line.split(' ');
    const value = parts.join(' ');
    if (tag === 'DURATION') {
      const duration = Number(value);
      if (Number.isFinite(duration) && duration > 0) this.duration = duration;
    } else if (tag === 'READY') {
      this.readyMs = Number(value);
      this.ready = true;
    } else if (tag === 'POS') {
      const [wallMs, position] = parts.map(Number);
      if (!Number.isFinite(wallMs) || !Number.isFinite(position)) return;
      this.samples.push(wallMs - position * 1000);
      if (this.samples.length > 24) this.samples.shift();
      this.epoch = median(this.samples.length >= 2 ? this.samples.slice(1) : this.samples);
    } else if (tag === 'ERROR') {
      this.failed = value;
    }
  }

  position() {
    const value = this.epoch === null ? 0 : Math.max(0, (Date.now() - this.epoch) / 1000);
    // 校准抖动可能让估算位置回跳，回跳会让画面退回上一句
    this.lastPosition = Math.max(this.lastPosition, value);
    return this.lastPosition;
  }

  stop() {
    if (this.proc && this.proc.exitCode === null) this.proc.kill();
    this.proc = null;
  }
}

const MOVER_SCRIPT = path.join(HERE, 'window-mover.ps1');
const FLASH_SCRIPT = path.join(HERE, 'screen-flash.ps1');

/** 噪音段让终端窗口蹦一下：常驻的 PowerShell 小进程读 stdin 的 jitter / restore / stop。 */
export class WindowMover {
  constructor() {
    this.proc = null;
    this.failed = false;
  }

  start() {
    if (!fs.existsSync(MOVER_SCRIPT)) return;
    try {
      this.proc = spawn('powershell.exe', [
        '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
        '-File', MOVER_SCRIPT, '-ParentProcessId', String(process.pid),
      ], { stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true });
      this.proc.on('error', () => { this.failed = true; });
      this.proc.on('close', () => { this.proc = null; });
      this.proc.stdin.on('error', () => { this.failed = true; });
    } catch {
      this.failed = true;
    }
  }

  jitter() {
    if (this.failed || !this.proc || !this.proc.stdin.writable) return;
    this.proc.stdin.write('jitter\n');
  }

  stop() {
    const proc = this.proc;
    if (!proc) return;
    this.proc = null;
    // 先让它把窗口放回正中再退出；stdin 关闭后脚本的 ReadLine 也会返回 null
    try { proc.stdin.write('stop\n'); proc.stdin.end(); } catch { /* 进程已经退出 */ }
    const timer = setTimeout(() => { try { proc.kill(); } catch { /* 已经退出 */ } }, 300);
    if (typeof timer.unref === 'function') timer.unref();
  }
}

/** 全屏叠窗：常驻 PowerShell 窗口，flash <r> <g> <b> <ms> <opacity> 让整块桌面同色闪一下。 */
export class ScreenFlash {
  constructor() {
    this.proc = null;
    this.failed = false;
    this.ready = false;
    this.stderr = '';
  }

  start() {
    if (!fs.existsSync(FLASH_SCRIPT)) return;
    try {
      this.proc = spawn('powershell.exe', [
        '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-STA',
        '-File', FLASH_SCRIPT, '-ParentProcessId', String(process.pid),
      ], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
      // 叠窗脚本编译完、窗口句柄就绪后回一条 READY；命令在管道里排队，不会丢
      this.proc.stdout.setEncoding('utf8');
      this.proc.stdout.on('data', (chunk) => {
        if (chunk.includes('READY')) this.ready = true;
      });
      this.proc.stderr.setEncoding('utf8');
      this.proc.stderr.on('data', (chunk) => {
        this.stderr = (this.stderr + chunk).slice(-400);
      });
      this.proc.on('error', () => { this.failed = true; });
      this.proc.on('close', () => { this.proc = null; });
      this.proc.stdin.on('error', () => { this.failed = true; });
    } catch {
      this.failed = true;
    }
  }

  flash(r, g, b, holdMs, opacity) {
    if (this.failed || !this.proc || !this.proc.stdin.writable) return;
    try {
      this.proc.stdin.write(`flash ${r} ${g} ${b} ${holdMs} ${opacity.toFixed(2)}\n`);
    } catch { /* 进程退出 */ }
  }

  stop() {
    const proc = this.proc;
    if (!proc) return;
    this.proc = null;
    // 全屏窗口归这个进程所有：直接结束进程，窗口必然消失，绝不残留盖住桌面
    try { proc.kill(); } catch { /* 已经退出 */ }
  }
}

export async function play(showPath, audioPath, { volume = 1, color = true, fx = true } = {}) {
  const show = loadShow(showPath);
  audioPath = path.resolve(audioPath);
  if (!fs.statSync(audioPath).isFile()) throw new Error(`音频不是文件：${audioPath}`);

  const display = new ShowRenderer(process.stdout, { color, fx });
  const audio = new WpfAudio(audioPath, { volume });
  const mover = fx ? new WindowMover() : null;
  if (mover) mover.start();
  const screenFlash = fx ? new ScreenFlash() : null;
  if (screenFlash) screenFlash.start();
  if (screenFlash) {
    display.onFlash = (r, g, b, hold, opacity) => screenFlash.flash(r, g, b, hold, opacity);
  }
  let interrupted = false;
  const interrupt = () => {
    interrupted = true;
    audio.stop();
    if (mover) mover.stop();
    if (screenFlash) screenFlash.stop();
  };
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK'];
  for (const signal of signals) process.on(signal, interrupt);
  process.on('exit', interrupt);

  try {
    await audio.start();
    const duration = show.duration || audio.duration;
    let tick = 0;
    while (!interrupted) {
      const time = audio.position();
      if (time >= duration + 0.05) break;
      tick += 1;
      // 20ms 一循环；glitch 每 6 帧（约 120ms）重绘一次，闪而不抖
      display.render(show, time, { glitchPhase: Math.floor(tick / 6) });
      if (mover) {
        const every = SHAKE_EVERY[display.fxAt(show, time)];
        // 分段的窗口抖动：normal / intro / faint 段完全不抖，super 段几乎每 60ms 蹦一下
        if (every && tick % every === 0 && Math.random() < 0.65) mover.jitter();
      }
      await sleep(20);
    }
  } catch (error) {
    if (interrupted) return 130;
    throw error;
  } finally {
    for (const signal of signals) process.removeListener(signal, interrupt);
    process.removeListener('exit', interrupt);
    audio.stop();
    if (mover) mover.stop();
    if (screenFlash) screenFlash.stop();
    display.close();
  }
  return interrupted ? 130 : 0;
}

// 曲目预设：presets.json 里写 { "名字": ["show.json", "音频"] }，路径相对本文件。
// 模板只带 presets.example.json；真正的 presets.json 是个人的，不入库。
function loadPresets() {
  const file = path.join(HERE, 'presets.json');
  if (!fs.existsSync(file)) return {};
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    const presets = {};
    for (const [name, value] of Object.entries(raw)) {
      if (!Array.isArray(value) || value.length < 2) continue;
      presets[name] = [path.resolve(HERE, value[0]), path.resolve(HERE, value[1])];
    }
    return presets;
  } catch (error) {
    process.stderr.write(`presets.json 读取失败：${error.message}\n`);
    return {};
  }
}

const PRESETS = loadPresets();

async function main(argv) {
  if (argv.includes('--help') || argv.includes('-h')) {
    process.stdout.write(
      '用法：node subtitle-player.mjs <show.json> <音频> [--no-color] [--no-fx]\n'
      + '  或：node subtitle-player.mjs <曲目名> [--no-color] [--no-fx]\n'
      + '  --no-color  关掉颜色\n'
      + '  --no-fx     关掉闪屏、窗口抖动和全屏叠窗\n'
      + `  曲目名来自 presets.json：${Object.keys(PRESETS).join(' / ') || '（未配置）'}\n`,
    );
    return 0;
  }
  const preset = PRESETS[argv[0]];
  if (preset) {
    return play(preset[0], preset[1], {
      color: !argv.includes('--no-color'),
      fx: !argv.includes('--no-fx'),
    });
  }
  const noColor = argv.includes('--no-color');
  const noFx = argv.includes('--no-fx');
  const positional = argv.filter((arg) => arg !== '--no-color' && arg !== '--no-fx');
  if (positional.length > 2) throw new Error('参数过多；只接受字幕路径和音频路径');
  if (positional.length < 2) {
    process.stderr.write('缺少参数。用法：node subtitle-player.mjs <show.json> <音频>\n');
    return 2;
  }
  return play(positional[0], positional[1], { color: !noColor, fx: !noFx });
}

const isMain = process.argv[1]
  && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  }).catch((error) => {
    process.stderr.write(`字幕播放失败：${error.message}\n`);
    process.exitCode = 1;
  });
}