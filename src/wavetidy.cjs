'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const readline = require('node:readline/promises');
const { isDeepStrictEqual } = require('node:util');
const { preserveCopy, sameFileVersion } = require('./preserve.cjs');

const containers = new Set(['.mp4', '.mov', '.mkv']);
const outputSuffix = '-WaveTidy';
const legacyOutputSuffix = '-音轨修复';
const pcmCodec = /^pcm_(?:[su](?:8|(?:16|24|32)(?:le|be))|f(?:32|64)(?:le|be))$/;
const ffmpeg = process.env.AUDIO_REPAIR_FFMPEG || 'ffmpeg';
const ffprobe = process.env.AUDIO_REPAIR_FFPROBE || 'ffprobe';
const ffplay = process.env.AUDIO_REPAIR_FFPLAY || 'ffplay';
const db = (power) => 10 * Math.log10(Math.max(1e-20, power));

function run(exe, args, { stdout, stderr, playback = false } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(exe, args, { windowsHide: !playback, stdio: ['ignore', 'pipe', 'pipe'] });
    let commandOutput = '';
    let errors = '';
    let parseError;
    function consume(stream, handler) {
      let pending = '';
      stream.setEncoding('utf8');
      stream.on('data', (chunk) => {
        pending += chunk;
        const lines = pending.split(/\r?\n/);
        pending = lines.pop();
        for (const line of lines) deliver(line);
      });
      stream.on('end', () => { if (pending) deliver(pending); });
      function deliver(line) {
        if (parseError) return;
        try { handler(line); } catch (error) { parseError = error; child.kill(); }
      }
    }
    consume(child.stdout, stdout || ((line) => { commandOutput += `${line}\n`; }));
    consume(child.stderr, (line) => {
      if (stderr?.(line)) return;
      errors = `${errors}${line}\n`.slice(-6000);
    });
    child.on('error', (error) => reject(new Error(`${exe} 无法启动：${error.message}`)));
    child.on('close', (code) => {
      if (parseError) reject(parseError);
      else if (code !== 0) reject(new Error(`${exe} 退出码 ${code}\n${errors.trim()}`));
      else resolve(commandOutput);
    });
  });
}

function fraction(value) {
  const [num, den] = String(value).split('/').map(Number);
  return num / (den || 1);
}

async function inspect(file) {
  return JSON.parse(await run(ffprobe, ['-v', 'error', '-show_streams', '-show_chapters',
    '-show_format', '-show_data_hash', 'sha256', '-of', 'json', file]));
}

async function decode(file, stream, destination) {
  const rate = Number(stream.sample_rate);
  const { channels } = stream;
  if (!Number.isInteger(rate) || !Number.isInteger(channels) || channels < 1 || channels > 8) {
    throw new Error(`流 ${stream.index} 的采样率或声道数超出支持范围`);
  }
  const tolerance = Math.max(2, Math.ceil(rate * fraction(stream.time_base) * 1.5));
  let first;
  let count = 0;
  await run(ffmpeg, ['-hide_banner', '-nostats', '-loglevel', 'info', '-xerror', '-nostdin', '-n',
    '-copyts', '-i', file, '-map', `0:${stream.index}`, '-af', 'asettb=1/sr,ashowinfo',
    '-c:a', 'pcm_f64le', '-f', 'f64le', destination], {
    stderr(line) {
      if (!line.includes('Parsed_ashowinfo')) return false;
      const frame = /\bpts:(-?\d+)\b.*\brate:(\d+)\b.*\bnb_samples:(\d+)\b/.exec(line);
      if (!frame) throw new Error(`流 ${stream.index} 缺少可靠的音频时间戳`);
      const [, pts, frameRate, samples] = frame.map(Number);
      if (first === undefined) first = pts;
      if (frameRate !== rate || Math.abs(pts - first - count) > tolerance) {
        throw new Error(`流 ${stream.index} 在 ${(pts / rate).toFixed(3)} 秒附近时间戳不连续，无法安全对齐`);
      }
      count += samples;
      return true;
    },
  });
  if (!count || fs.statSync(destination).size !== count * channels * 8) {
    throw new Error(`流 ${stream.index} 音频样本读取不完整`);
  }
  const declared = Number(stream.duration_ts) * fraction(stream.time_base) * rate;
  if (stream.codec_name === 'aac' && declared > 0 && count >= Math.round(declared)
      && count - declared <= 2048) {
    count = Math.round(declared);
    fs.truncateSync(destination, count * channels * 8);
  }
  return { file: destination, first, count, rate, channels, layout: stream.channel_layout };
}

function rawInput(audio) {
  return ['-f', 'f64le', '-ar', String(audio.rate), '-ac', String(audio.channels),
    ...(audio.layout && audio.layout !== 'unknown' ? ['-channel_layout', audio.layout] : []), '-i', audio.file];
}

async function resample(audio, rate, destination) {
  if (rate === audio.rate) return audio;
  await run(ffmpeg, ['-v', 'error', '-xerror', '-nostdin', '-n', ...rawInput(audio),
    '-af', `aresample=${rate}:resampler=soxr:precision=28`, '-c:a', 'pcm_f64le', '-f', 'f64le', destination]);
  return { ...audio, file: destination, rate, first: audio.first * rate / audio.rate,
    count: fs.statSync(destination).size / (audio.channels * 8) };
}

function readAudio(audio, start, length) {
  const bytes = Buffer.alloc(length * audio.channels * 8);
  const first = Math.max(0, start);
  const frames = Math.min(audio.count, start + length) - first;
  if (frames > 0) {
    const frameSize = audio.channels * 8;
    const size = frames * frameSize;
    const offset = (first - start) * frameSize;
    let read = 0;
    while (read < size) {
      const n = fs.readSync(audio.fd, bytes, offset + read, size - read, first * frameSize + read);
      if (!n) throw new Error('临时音频读取不完整');
      read += n;
    }
  }
  return new Float64Array(bytes.buffer, bytes.byteOffset, length * audio.channels);
}

function lowRate(samples, channels, stride) {
  const count = Math.floor(samples.length / (channels * stride));
  const result = Array.from({ length: channels }, () => new Float64Array(count));
  for (let i = 0; i < count; i++) {
    for (let j = 0; j < stride; j++) {
      for (let c = 0; c < channels; c++) result[c][i] += samples[(i * stride + j) * channels + c] / stride;
    }
  }
  return result;
}

function fft(real, imag, inverse = false) {
  const size = real.length;
  for (let i = 1, j = 0; i < size; i++) {
    let bit = size >> 1;
    while (j & bit) { j ^= bit; bit >>= 1; }
    j ^= bit;
    if (i < j) {
      const a = real[i]; real[i] = real[j]; real[j] = a;
      const b = imag[i]; imag[i] = imag[j]; imag[j] = b;
    }
  }
  for (let width = 2; width <= size; width *= 2) {
    const angle = (inverse ? 2 : -2) * Math.PI / width;
    const cos = Math.cos(angle);
    const sin = Math.sin(angle);
    for (let start = 0; start < size; start += width) {
      let re = 1;
      let im = 0;
      for (let a = start; a < start + width / 2; a++) {
        const b = a + width / 2;
        const x = re * real[b] - im * imag[b];
        const y = re * imag[b] + im * real[b];
        real[b] = real[a] - x; imag[b] = imag[a] - y;
        real[a] += x; imag[a] += y;
        const next = re * cos - im * sin;
        im = re * sin + im * cos;
        re = next;
      }
    }
  }
}

function fftAudio(frames, size) {
  return frames.map((samples) => {
    const re = new Float64Array(size);
    const im = new Float64Array(size);
    const sum = new Float64Array(samples.length + 1);
    const square = new Float64Array(samples.length + 1);
    re.set(samples);
    for (let i = 0; i < samples.length; i++) {
      sum[i + 1] = sum[i] + samples[i];
      square[i + 1] = square[i] + samples[i] ** 2;
    }
    fft(re, im);
    return { re, im, sum, square };
  });
}

function coarseMatch(target, reference, first, count, stride, radius) {
  const anchor = first + Math.round(target.first - reference.first);
  const x = lowRate(readAudio(target, first, count), target.channels, stride);
  const y = lowRate(readAudio(reference, anchor - radius * stride, count + 2 * radius * stride),
    reference.channels, stride);
  const n = x[0].length;
  const size = 2 ** Math.ceil(Math.log2(n + y[0].length));
  const xs = fftAudio(x, size);
  const ys = fftAudio(y, size);
  const re = new Float64Array(size);
  const im = new Float64Array(size);
  const best = { score: 0 };
  const peaks = new Float64Array(2 * radius + 1);
  for (const [tc, a] of xs.entries()) {
    const sumX = a.sum[n];
    const varX = a.square[n] - sumX ** 2 / n;
    if (varX < 1e-8 * n) continue;
    for (const [rc, b] of ys.entries()) {
      for (let i = 0; i < size; i++) {
        re[i] = a.re[i] * b.re[i] + a.im[i] * b.im[i];
        im[i] = a.re[i] * b.im[i] - a.im[i] * b.re[i];
      }
      fft(re, im, true);
      for (let k = 0; k < peaks.length; k++) {
        const sumY = b.sum[k + n] - b.sum[k];
        const varY = b.square[k + n] - b.square[k] - sumY ** 2 / n;
        if (varY < 1e-8 * n) continue;
        const score = Math.min(1, Math.abs(re[k] / size - sumX * sumY / n) / Math.sqrt(varX * varY));
        peaks[k] = Math.max(peaks[k], score);
        if (score > best.score) Object.assign(best, { score, tc, rc, k });
      }
    }
  }
  if (best.score < 0.095) return null;
  let alternate = 0;
  for (let k = 0; k < peaks.length; k++) {
    if (Math.abs(k - best.k) * stride > target.rate * 0.004) alternate = Math.max(alternate, peaks[k]);
  }
  if (alternate > best.score * 0.96) return null;
  return { ...best, first, delay: (radius - best.k) * stride };
}

function refineMatch(target, reference, match, count, stride) {
  const anchor = match.first + Math.round(target.first - reference.first);
  const reach = stride * 2 + 2;
  const x = readAudio(target, match.first, count);
  const y = readAudio(reference, anchor - match.delay - reach, count + 2 * reach);
  const scores = [];
  for (let d = 0; d <= reach * 2; d++) {
    let xy = 0, xx = 0, yy = 0, sx = 0, sy = 0, n = 0;
    for (let i = 0; i < count; i += 2) {
      const a = x[i * target.channels + match.tc];
      const b = y[(i + d) * reference.channels + match.rc];
      sx += a; sy += b; xx += a * a; yy += b * b; xy += a * b; n++;
    }
    scores.push(Math.abs(xy - sx * sy / n) / Math.sqrt(Math.max(1e-24, (xx - sx * sx / n) * (yy - sy * sy / n))));
  }
  const k = scores.indexOf(Math.max(...scores));
  let sub = 0;
  if (k > 0 && k + 1 < scores.length) {
    const a = scores[k - 1], b = scores[k], c = scores[k + 1];
    if (a + c < 2 * b) sub = (a - c) / (2 * (a - 2 * b + c));
  }
  return { ...match, score: Math.min(1, scores[k]), delay: match.delay + reach - k - sub };
}

function windows(first, end, size, limit) {
  const span = end - first;
  const count = Math.min(limit, Math.max(1, Math.floor(span / size)));
  return Array.from({ length: count }, (_, i) => first + (count === 1 ? 0 : Math.round(i * (span - size) / (count - 1))));
}

function findDelay(target, reference, [first, end], seconds) {
  const stride = Math.max(1, Math.floor(target.rate / 5200));
  const size = Math.min(Math.round(target.rate * 1.1), Math.floor((end - first) / 2));
  if (size < target.rate * 0.35) throw new Error('用于分析的片段需要至少 0.7 秒');
  const radius = Math.ceil(seconds * target.rate / stride);
  const matches = windows(first, end, size, 22)
    .map((start) => coarseMatch(target, reference, start, size, stride, radius))
    .filter(Boolean)
    .map((match) => refineMatch(target, reference, match, size, stride))
    .filter((match) => match.score >= 0.085);
  const groups = matches.map((match) => matches.filter((point) => Math.abs(match.delay - point.delay) <= 1.25));
  const weight = (group) => group.reduce((sum, match) => sum + match.score ** 2, 0);
  groups.sort((a, b) => weight(b) - weight(a));
  const chosen = groups[0];
  if (!chosen || chosen.length < 2 || Math.max(...chosen.map((m) => m.score)) < 0.14) {
    throw new Error('没有找到重复出现的可靠延迟。可用 --fit 指定串音清楚的片段，或增大 --max-delay');
  }
  const strongest = [...chosen].sort((a, b) => b.score - a.score);
  const other = matches.filter((m) => !chosen.includes(m) && m.score >= 0.2);
  if (other.some((a, i) => other.slice(i + 1).some((b) => Math.abs(a.delay - b.delay) < 2))) {
    throw new Error('不同片段存在不同的延迟。请用 --range 指定延迟稳定的区间');
  }
  const best = strongest.filter((m) => m.score >= strongest[0].score * 0.8);
  const center = best.reduce((sum, m) => sum + m.delay * m.score ** 4, 0)
    / best.reduce((sum, m) => sum + m.score ** 4, 0);
  return { delay: Math.abs(center - Math.round(center)) < 0.16 ? Math.round(center) : center,
    calibration: strongest.map((m) => m.first), size, count: chosen.length, score: strongest[0].score };
}

function alignedReader(target, reference, delay) {
  const offset = Math.round(target.first - reference.first) - delay;
  const integer = Math.floor(offset);
  const residual = offset - integer;
  if (residual === 0) return (first, count) => readAudio(reference, first + integer, count);
  const half = 20;
  const taps = Array.from({ length: 2 * half + 1 }, (_, i) => {
    const t = i - half - residual;
    return Math.sin(Math.PI * t) / (Math.PI * t) * (0.42 + 0.5 * Math.cos(Math.PI * t / (half + 1))
      + 0.08 * Math.cos(2 * Math.PI * t / (half + 1)));
  });
  const gain = taps.reduce((sum, x) => sum + x, 0);
  return (first, count) => {
    const input = readAudio(reference, first + integer - half, count + 2 * half);
    const result = new Float64Array(count * reference.channels);
    for (let i = 0; i < result.length; i++) {
      let sum = 0;
      for (let k = 0; k < taps.length; k++) sum += input[i + k * reference.channels] * taps[k];
      result[i] = sum / gain;
    }
    return result;
  };
}

function fitMatrix(target, reference, aligned, positions, size) {
  const r = reference.channels;
  const t = target.channels;
  const moments = [];
  for (const position of positions) {
    const x = aligned(position, size);
    const y = readAudio(target, position, size);
    const cross = Array.from({ length: r }, () => new Float64Array(r + t));
    const sum = new Float64Array(r + t);
    const z = new Float64Array(r + t);
    let targetEnergy = 0;
    for (let i = 0; i < size; i++) {
      for (let j = 0; j < r; j++) z[j] = x[i * r + j];
      for (let j = 0; j < t; j++) {
        z[r + j] = y[i * t + j];
        targetEnergy += z[r + j] ** 2;
      }
      for (let j = 0; j < z.length; j++) sum[j] += z[j];
      for (let a = 0; a < r; a++) for (let b = 0; b < z.length; b++) cross[a][b] += z[a] * z[b];
    }
    for (let a = 0; a < r; a++) for (let b = 0; b < z.length; b++) cross[a][b] -= sum[a] * sum[b] / size;
    for (let j = 0; j < t; j++) targetEnergy -= sum[r + j] ** 2 / size;
    const energy = cross.reduce((total, row, i) => total + row[i], 0);
    if (energy < 1e-8 * size || targetEnergy < 1e-8 * size) continue;
    const local = solveMatrix(cross.map((row) => row.slice()), r, t);
    let explained = 0;
    for (let a = 0; a < r; a++) for (let b = 0; b < t; b++) explained += cross[a][r + b] * local[b][a];
    moments.push({ cross, energy, error: Math.max(0, (targetEnergy - explained) / targetEnergy) });
  }
  if (!moments.length) throw new Error('标定区间的有效音频不足');
  const minimum = Math.min(...moments.map((item) => item.error));
  // A window explained almost completely by the reference is better calibration than a loud overlap.
  const best = minimum < 0.25 ? moments.filter((item) => item.error <= minimum + 0.055) : moments;
  const cross = Array.from({ length: r }, () => new Float64Array(r + t));
  for (const item of best) {
    for (let a = 0; a < r; a++) for (let b = 0; b < r + t; b++) cross[a][b] += item.cross[a][b] / item.energy;
  }
  return solveMatrix(cross, r, t);
}

function solveMatrix(cross, r, t) {
  const energy = cross.reduce((sum, row, i) => sum + row[i], 0);
  for (let i = 0; i < r; i++) cross[i][i] += energy * 1e-10;
  for (let row = 0; row < r; row++) {
    const pivot = cross[row][row];
    for (let col = row; col < r + t; col++) cross[row][col] /= pivot;
    for (let other = 0; other < r; other++) {
      if (other === row) continue;
      const multiplier = cross[other][row];
      for (let col = row; col < r + t; col++) cross[other][col] -= multiplier * cross[row][col];
    }
  }
  return Array.from({ length: t }, (_, i) => cross.map((row) => row[r + i]));
}

function predict(samples, matrix, count) {
  const channels = matrix[0].length;
  const mix = new Float64Array(count * matrix.length);
  for (let i = 0; i < count; i++) {
    for (const [t, gains] of matrix.entries()) {
      let sum = 0;
      for (let r = 0; r < channels; r++) sum += samples[i * channels + r] * gains[r];
      mix[i * matrix.length + t] = sum;
    }
  }
  return mix;
}

function projection(y, p, first, end) {
  let yy = 0, pp = 0, yp = 0, sumY = 0, sumP = 0;
  const count = end - first;
  for (let i = first; i < end; i++) {
    sumY += y[i]; sumP += p[i]; yy += y[i] ** 2; pp += p[i] ** 2; yp += y[i] * p[i];
  }
  yy -= sumY ** 2 / count; pp -= sumP ** 2 / count; yp -= sumY * sumP / count;
  return { power: pp / count, ratio: yp / Math.max(1e-20, pp), corr: yp / Math.sqrt(Math.max(1e-40, yy * pp)) };
}

function checkWindows(target, makePrediction, [first, end]) {
  const size = Math.round(target.rate * 0.4);
  const count = Math.max(1, Math.round((end - first) / size));
  return Array.from({ length: count }, (_, i) => {
    const start = first + Math.round((end - first) * i / count);
    const stop = first + Math.round((end - first) * (i + 1) / count);
    const y = readAudio(target, start, stop - start);
    const p = makePrediction(start, stop - start);
    const mid = Math.floor(y.length / 2);
    const [a, b] = [projection(y, p, 0, mid), projection(y, p, mid, y.length)];
    const overall = projection(y, p, 0, y.length);
    const plausible = (x) => x.power < 1e-9 || (x.ratio > 0.35 && x.ratio < 2 && x.corr > 0.05);
    const active = overall.power >= 1e-9 && overall.ratio > 0.5 && overall.ratio < 1.6 && overall.corr > 0.08
      && plausible(a) && plausible(b);
    return { start, stop, active, silent: overall.power < 1e-9, ...overall };
  });
}

function render(target, makePrediction, checked, destination) {
  const fd = fs.openSync(destination, 'wx');
  let peak = 0;
  let frames = 0;
  function write(samples) {
    for (const sample of samples) {
      if (!Number.isFinite(sample)) throw new Error('PCM 包含无效样本');
      peak = Math.max(peak, Math.abs(sample));
    }
    const buffer = Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength);
    if (fs.writeSync(fd, buffer) !== buffer.length) throw new Error('修复音频写入不完整');
    frames += samples.length / target.channels;
  }
  function originalUntil(end) {
    while (frames < end) write(readAudio(target, frames, Math.min(end - frames, target.rate * 2)));
  }
  try {
    const join = Math.round(target.rate * 0.012);
    for (const [index, block] of checked.entries()) {
      if (!block.active) continue;
      originalUntil(block.start);
      const head = block.start > 0 && !checked[index - 1]?.active;
      const tail = block.stop < target.count && !checked[index + 1]?.active;
      const n = block.stop - block.start;
      const x = readAudio(target, block.start, n);
      const p = makePrediction(block.start, n);
      for (let i = 0; i < n; i++) {
        const f = Math.min(1, head ? (i + 1) / join : 1, tail ? (n - i) / join : 1);
        for (let c = 0; c < target.channels; c++) x[i * target.channels + c] -= f * p[i * target.channels + c];
      }
      write(x);
    }
    originalUntil(target.count);
  } finally {
    fs.closeSync(fd);
  }
  return peak;
}

function timeRange(value, audio) {
  if (!value) return [0, audio.count];
  const match = /^(\d+(?:\.\d+)?):(\d+(?:\.\d+)?)$/.exec(value);
  if (!match) throw new Error('时间区间用 起点秒:终点秒，例如 4.0:16.5');
  const first = Math.round(Number(match[1]) * audio.rate);
  const end = Math.min(audio.count, Math.round(Number(match[2]) * audio.rate));
  if (end <= first || Number(match[2]) > audio.count / audio.rate + 0.02) {
    throw new Error('时间区间超出目标音轨的时长');
  }
  return [first, end];
}

async function repair(file, stream, originalRef, options, temp) {
  const base = path.join(temp, `track-${stream.index}`);
  const target = await decode(file, stream, `${base}-original.f64`);
  const reference = await resample(originalRef, target.rate, `${base}-reference.f64`);
  const range = timeRange(options.range, target);
  const fit = options.fit ? timeRange(options.fit, target) : range;
  reference.fd = fs.openSync(reference.file, 'r');
  target.fd = fs.openSync(target.file, 'r');
  try {
    const match = findDelay(target, reference, fit, options.maxDelay);
    const aligned = alignedReader(target, reference, match.delay);
    const candidates = match.calibration.slice(0, 8);
    const fitting = [];
    for (const start of candidates) {
      if (fitting.every((other) => Math.abs(start - other) >= match.size * 0.8)) fitting.push(start);
    }
    const use = options.fit ? fitting : fitting.slice(0, Math.max(2, Math.ceil(fitting.length * 0.67)));
    const matrix = fitMatrix(target, reference, aligned, use, match.size);
    const makePrediction = (start, count) => predict(aligned(start, count), matrix, count);
    const checked = checkWindows(target, makePrediction, range);
    const active = checked.filter((section) => section.active);
    if (!active.length) throw new Error(`流 ${stream.index} 没有通过串音校验的片段`);
    const repaired = { ...target, file: `${base}-repaired.f64` };
    const peak = render(target, makePrediction, checked, repaired.file);
    if (peak > 1.000001 && /^pcm_[su]/.test(stream.codec_name)) {
      throw new Error(`流 ${stream.index} 修复峰值 ${peak.toFixed(4)}，写入原整数 PCM 会削波`);
    }
    const applied = active.reduce((sum, x) => sum + x.stop - x.start, 0) / target.rate;
    const uncertain = checked.filter((x) => !x.active && !x.silent)
      .reduce((sum, x) => sum + x.stop - x.start, 0) / target.rate;
    const audition = (item) => item.power * Math.max(0.05, 1 - item.corr ** 2);
    const sample = active.reduce((best, item) => audition(item) > audition(best) ? item : best);
    const delayMs = 1000 * match.delay / target.rate;
    console.log(`  流 ${stream.index}  延迟 ${delayMs.toFixed(3)} ms（${match.delay.toFixed(2)} 采样）`);
    console.log(`  增益矩阵 ${matrix.map((row) => `[${row.map((gain) => gain.toFixed(5)).join(', ')}]`).join(' ')}`);
    console.log(`  一致的分析片段 ${match.count} 个，最高匹配 ${match.score.toFixed(2)}，处理 ${applied.toFixed(2)} 秒`);
    if (uncertain >= 0.05) console.log(`  保留 ${uncertain.toFixed(2)} 秒参考有声但串音证据不足的片段`);
    if (peak > 1.000001) console.log(`  修复峰值 ${peak.toFixed(4)}，试听时请检查峰值失真`);
    return { stream, target, repaired, sample, statistics: { stream: stream.index, delayMs,
      gainMatrix: matrix, matchingWindows: match.count, maxCorrelation: match.score,
      processedSeconds: applied, uncertainSeconds: uncertain, peak } };
  } finally {
    fs.closeSync(target.fd);
    fs.closeSync(reference.fd);
  }
}

function directionEvidence(target, reference, match) {
  const delta = Math.round(target.first - reference.first) - match.delay;
  const first = Math.max(0, Math.ceil(-delta));
  const end = Math.min(target.count, Math.floor(reference.count - delta));
  const calibration = match.calibration.filter((start) => start >= first && start + match.size <= end).slice(0, 8);
  const evidence = { anchors: 0, stableOverlap: 0, weakProjection: 0, independent: 0, examined: 0 };
  if (calibration.length < 2 || end - first < target.rate * 1.4) return evidence;
  const aligned = alignedReader(target, reference, match.delay);
  const matrix = fitMatrix(target, reference, aligned, calibration, match.size);
  const size = Math.round(target.rate * 0.45);
  const positions = windows(first, end, size, 48);
  // Always include the actual calibration region, including on long recordings.
  for (const start of calibration) {
    for (const at of [start, start + size]) {
      if (at + size <= end && positions.every((p) => Math.abs(p - at) >= size * 0.9)) positions.push(at);
    }
  }
  const observations = positions.map((start) => {
    const y = readAudio(target, start, size);
    const x = aligned(start, size);
    const p = predict(x, matrix, size);
    const stats = projection(y, p, 0, y.length);
    let total = 0, rest = 0, ref = 0;
    for (let i = 0; i < y.length; i++) { total += y[i] ** 2; rest += (y[i] - p[i]) ** 2; }
    for (const sample of x) ref += sample ** 2;
    return { total: total / y.length, residual: rest / Math.max(1e-20, total),
      ref: ref / x.length, ...stats };
  });
  const peakP = Math.max(...observations.map((item) => item.power));
  const peakX = Math.max(...observations.map((item) => item.ref));
  const peakY = Math.max(...observations.map((item) => item.total));
  const activity = Math.max(1e-9, peakP * 0.008);
  for (const item of observations) {
    if (item.power < activity) {
      if (item.ref < Math.max(1e-10, peakX * 0.001) && item.total > Math.max(1e-8, peakY * 0.05)) {
        evidence.independent++;
      }
      continue;
    }
    if (item.ratio >= 0.8 && item.ratio <= 1.2) {
      if (item.residual <= 0.11 && item.corr >= 0.92) evidence.anchors++;
      if (item.residual >= 0.26 && item.corr >= 0.25) evidence.stableOverlap++;
    }
    if (item.ratio < 0.68 && item.residual >= 0.25) evidence.weakProjection++;
  }
  return { ...evidence, examined: positions.length, matrix };
}

function directionalPair(a, b, maxDelay) {
  const pair = { streams: [a.stream.index, b.stream.index] };
  try {
    const start = Math.max(0, Math.round(b.first - a.first) - Math.round(a.rate * maxDelay));
    const end = Math.min(a.count, Math.round(b.first - a.first) + b.count + Math.round(a.rate * maxDelay));
    const match = findDelay(a, b, [start, end], maxDelay);
    const rate = a.rate;
    const reversed = { ...match, delay: -match.delay,
      calibration: match.calibration.map((at) => at + Math.round(a.first - b.first - match.delay)) };
    const ab = directionEvidence(a, b, match);
    const ba = directionEvidence(b, a, reversed);
    const supports = (evidence, reverse) => evidence.anchors >= 2
      && (evidence.independent >= 2 || (evidence.stableOverlap >= 3 && reverse.weakProjection >= 3));
    const bToA = supports(ab, ba);
    const aToB = supports(ba, ab);
    const delayMs = match.delay * 1000 / rate;
    Object.assign(pair, { status: 'ambiguous', delayMs, matchingWindows: match.count,
      maxCorrelation: match.score, evidence: [
        { reference: b.stream.index, target: a.stream.index, ...ab },
        { reference: a.stream.index, target: b.stream.index, ...ba },
      ] });
    if (bToA !== aToB) {
      pair.status = 'directional';
      pair.edge = bToA ? { reference: b.stream.index, target: a.stream.index, delayMs }
        : { reference: a.stream.index, target: b.stream.index, delayMs: -delayMs };
    } else pair.reason = '有共享信号，但两条轨之间缺少唯一的混入方向证据';
  } catch (error) {
    pair.status = 'unmatched';
    pair.reason = error.message.split('。')[0];
  }
  return pair;
}

function supportedAudio(stream) {
  return stream.codec_name === 'aac' || pcmCodec.test(stream.codec_name);
}

async function detect(source, audio, maxDelay) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'wavetidy-detect-'));
  const rate = 16000;
  const tracks = [];
  const excluded = [];
  const pairs = [];
  try {
    for (const stream of audio) {
      const raw = path.join(temp, `${stream.index}.f64`);
      if (!supportedAudio(stream)) {
        excluded.push({ stream: stream.index, reason: `分析暂不支持 ${stream.codec_name}` });
        continue;
      }
      try {
        const decoded = await decode(source, stream, raw);
        const analysis = await resample(decoded, rate, path.join(temp, `${stream.index}-analysis.f64`));
        const fd = fs.openSync(analysis.file, 'r');
        tracks.push({ ...analysis, fd, stream });
      } catch (error) {
        excluded.push({ stream: stream.index, reason: error.message });
      } finally {
        if (Number(stream.sample_rate) !== rate && fs.existsSync(raw)) fs.unlinkSync(raw);
      }
    }
    for (const [i, a] of tracks.entries()) {
      for (const b of tracks.slice(i + 1)) pairs.push(directionalPair(a, b, maxDelay));
    }
  } finally {
    for (const track of tracks) fs.closeSync(track.fd);
    fs.rmSync(temp, { recursive: true, force: true });
  }
  const edges = pairs.flatMap((pair) => pair.edge ? [pair.edge] : []);
  const roots = new Set(edges.map((edge) => edge.reference));
  const result = { analysisSampleRate: rate, excluded, pairs, proposal: null };
  if (roots.size === 1) result.proposal = { reference: edges[0].reference, targets: edges };
  else if (roots.size > 1) result.reason = '发现多个可能的参考轨，无法确定唯一参考轨';
  else if (tracks.length < 2) result.reason = '可分析的 AAC / PCM 音轨不足两条';
  else result.reason = '没有找到方向明确、可安全自动处理的串音';
  return result;
}

async function preview(item, temp, input) {
  const { stream, target, repaired, sample } = item;
  const first = Math.max(0, sample.start - 2 * target.rate);
  const count = Math.min(target.count - first, 8 * target.rate);
  console.log(`\n试听流 ${stream.index}，轨内 ${(first / target.rate).toFixed(2)} 秒起，共 ${(count / target.rate).toFixed(2)} 秒。`);
  const read = (audio) => {
    const fd = fs.openSync(audio.file, 'r');
    try { return readAudio({ ...audio, fd }, first, count); } finally { fs.closeSync(fd); }
  };
  const original = read(target);
  const restored = read(repaired);
  const removed = original.map((x, i) => x - restored[i]);
  const clips = [original, restored, removed];
  while (true) {
    const answer = (await input.question('试听 1 原音 / 2 修复 / 3 减掉的声音 / Enter 继续 ［Q 取消］ ')).trim().toLowerCase();
    if (answer === 'q') return false;
    if (!answer) return true;
    const clip = clips[Number(answer) - 1];
    if (!clip) continue;
    const media = path.join(temp, `preview-${stream.index}.f64`);
    fs.writeFileSync(media, Buffer.from(clip.buffer, clip.byteOffset, clip.byteLength));
    try {
      const layout = target.layout && target.layout !== 'unknown' ? target.layout : `${target.channels}c`;
      await run(ffplay, ['-v', 'error', '-nodisp', '-autoexit', '-f', 'f64le',
        '-sample_rate', String(target.rate), '-ch_layout', layout, '-i', media], { playback: true });
    } catch (error) {
      console.log(error.message);
      console.log('可按 Enter 跳过试听');
      return true;
    }
  }
}

function disposition(stream) {
  return Object.entries(stream.disposition || {}).filter(([, active]) => active).map(([name]) => name).join('+') || '0';
}

function audioEncoding(stream, specifier) {
  const args = [`-c${specifier}`, stream.codec_name];
  if (stream.codec_name === 'aac') {
    const original = Number(stream.bit_rate) || 0;
    const bitrate = Math.min(Math.max(original, 144000 * stream.channels),
      5.75 * Number(stream.sample_rate) * stream.channels);
    args.push(`-profile${specifier}`, 'aac_low', `-b${specifier}`, String(Math.round(bitrate)),
      `-aac_pns${specifier}`, '0', `-aac_is${specifier}`, '0');
  }
  return args;
}

async function mux(source, meta, items, destination) {
  const iso = path.extname(source).toLowerCase() !== '.mkv';
  const last = meta.streams.at(-1);
  // FFmpeg re-creates the QuickTime chapter-text track from the chapter list.
  // Verification still requires the re-created stream and its packets to match the input.
  const rebuildChapters = iso && meta.chapters.length && last.codec_name === 'bin_data'
    && last.codec_tag_string === 'text';
  const streams = rebuildChapters ? meta.streams.slice(0, -1) : meta.streams;
  const args = ['-v', 'error', '-xerror', '-nostdin', '-n', '-copyts', '-copytb', '1', '-i', source];
  for (const { repaired } of items) args.push('-itsoffset', (repaired.first / repaired.rate).toFixed(6), ...rawInput(repaired));
  for (const stream of streams) {
    const i = items.findIndex((item) => item.stream.index === stream.index);
    args.push('-map', i < 0 ? `0:${stream.index}` : `${i + 1}:a:0`);
  }
  args.push('-map_metadata', '0', '-map_chapters', '0', '-c', 'copy', '-avoid_negative_ts', 'disabled');
  for (const [order, stream] of streams.entries()) {
    args.push(`-map_metadata:s:${order}`, `0:s:${stream.index}`, `-disposition:${order}`, disposition(stream));
    // FFmpeg reads MOV/MP4 track titles as "name" but writes them from "title".
    if (iso && stream.tags?.name) args.push(`-metadata:s:${order}`, `title=${stream.tags.name}`);
    const id = Number(stream.id);
    if (iso && Number.isSafeInteger(id) && id > 0) args.push('-streamid', `${order}:${id}`);
  }
  for (const { stream, repaired } of items) {
    const order = streams.indexOf(stream);
    args.push(...audioEncoding(stream, `:${order}`), `-enc_time_base:${order}`, `1/${repaired.rate}`);
  }
  if (iso) {
    args.push('-use_stream_ids_as_track_ids', '1', '-use_editlist', '1', '-write_tmcd', '0');
    // FFmpeg would append a second bitrate box to copied tx3g configuration.
    if (meta.streams.some((stream) => stream.codec_name === 'mov_text')) args.push('-write_btrt', '0');
    const brand = meta.format.tags?.major_brand;
    if (brand?.length === 4) args.push('-brand', brand);
    const timebases = new Set(meta.streams.filter((s) => s.codec_type === 'video' && !s.disposition?.attached_pic)
      .map((s) => s.time_base));
    if (timebases.size === 1 && [...timebases][0]?.startsWith('1/')) {
      args.push('-video_track_timescale', [...timebases][0].slice(2));
    }
    const standard = new Set(['major_brand', 'minor_version', 'compatible_brands', 'encoder', 'title', 'artist',
      'album_artist', 'composer', 'album', 'date', 'encoding_tool', 'comment', 'genre', 'copyright', 'grouping',
      'lyrics', 'description', 'synopsis', 'show', 'episode_id', 'network', 'episode_sort', 'season_number',
      'media_type', 'hd_video', 'gapless_playback', 'compilation', 'track', 'disc']);
    if (Object.keys(meta.format.tags || {}).some((key) => !standard.has(key))) args.push('-movflags', 'use_metadata_tags');
  }
  await run(ffmpeg, [...args, destination]);
}

function packetFields(line) {
  return Object.fromEntries(line.split(/(?<!\\)\|/).map((field) => {
    const equals = field.indexOf('=');
    return [field.slice(0, equals), field.slice(equals + 1)];
  }));
}

async function exportPreserving(source, items, destination, temp, sourceVersion) {
  const matroska = path.extname(source).toLowerCase() === '.mkv';
  const tracks = [];
  for (const { stream, repaired } of items) {
    const pcm = stream.codec_name !== 'aac';
    const format = pcm ? stream.codec_name.slice(4) : 'mp4';
    const file = path.join(temp, `replacement-${stream.index}.${pcm ? 'pcm' : 'm4a'}`);
    const inputTime = pcm ? [] : ['-itsoffset', String(repaired.first / repaired.rate)];
    const muxOptions = pcm ? [] : ['-avoid_negative_ts', 'disabled', '-use_editlist', '1'];
    await run(ffmpeg, ['-v', 'error', '-xerror', '-nostdin', '-n', '-copyts', ...inputTime, ...rawInput(repaired),
      '-map', '0:a:0', ...audioEncoding(stream, ':a'), '-enc_time_base:a', `1/${repaired.rate}`,
      ...muxOptions, '-f', format, file]);
    if (!pcm) {
      const [encoded] = (await inspect(file)).streams;
      const keys = ['codec_name', 'profile', 'sample_rate', 'channels', 'channel_layout', 'time_base', 'extradata_hash'];
      if (!encoded || !stream.extradata_hash || keys.some((key) => encoded[key] !== stream[key])) {
        throw new Error(`无法保留原封装：流 ${stream.index} 的 AAC 解码配置与原样本描述不兼容`);
      }
    }
    tracks.push({ stream, file, count: repaired.count,
      frameBytes: pcm ? Number(format.match(/\d+/)[0]) / 8 * repaired.channels : 0 });
  }
  let packets;
  if (matroska) {
    packets = [];
    const selected = new Set(tracks.map(({ stream }) => stream.index));
    await run(ffprobe, ['-v', 'error', '-select_streams', 'a', '-show_packets', '-show_data_hash', 'sha256',
      '-show_entries', 'packet=stream_index,pos,size,data_hash', '-of', 'compact=p=0:nk=0', source], {
      stdout(line) {
        if (!line) return;
        const fields = packetFields(line);
        const index = Number(fields.stream_index);
        if (selected.has(index)) packets.push({ index, pos: Number(fields.pos), size: Number(fields.size), hash: fields.data_hash });
      },
    });
  }
  return preserveCopy(source, destination, tracks, packets, sourceVersion);
}

function tags(value, scope) {
  const structural = new Set(['encoder', 'major_brand', 'minor_version', 'compatible_brands']);
  return Object.fromEntries(Object.entries(value || {}).filter(([key]) => {
    const name = key.toLowerCase();
    if (scope === 'format' && structural.has(name)) return false;
    if (scope === 'stream' && (name === 'duration' || /^_statistics_/.test(name))) return false;
    if (scope === 'replaced' && (name === 'encoder' || name === 'duration'
        || /^(?:bps|number_of_frames|number_of_bytes|_statistics_)(?:-|$)/.test(name))) return false;
    return true;
  }).map(([key, val]) => [key.toLowerCase(), val]));
}

function verifyTags(before, after, label, scope) {
  const expected = tags(before, scope);
  const actual = tags(after, scope);
  for (const [key, value] of Object.entries(expected)) {
    if (value !== actual[key]) throw new Error(`${label} 标签 ${key} 未保留`);
  }
}

function tick(value, timeBase) {
  if (!value || value === 'N/A') return '-';
  const [n, d] = timeBase.split('/').map(BigInt);
  return String(BigInt(value) * n * 1000000000000n / d);
}

async function packetSignatures(file, streams, excluded) {
  const states = new Map(streams.filter((stream) => !excluded.has(stream.index))
    .map((stream) => [String(stream.index), { stream, count: 0, payload: crypto.createHash('sha256'),
      timeline: crypto.createHash('sha256'), side: crypto.createHash('sha256'), pcmFirst: null, pcmLength: 0,
      pcmFrameBytes: Number(stream.bits_per_sample) / 8 * stream.channels,
      continuousPcm: pcmCodec.test(stream.codec_name) && stream.time_base === `1/${stream.sample_rate}` }]));
  await run(ffprobe, ['-v', 'error', '-show_packets', '-show_data_hash', 'sha256',
    '-show_entries', 'packet=stream_index,pts,dts,duration,size,flags,data_hash:packet_side_data',
    '-of', 'compact=p=0:nk=0', file], {
    stdout(line) {
      if (!line) return;
      const fields = packetFields(line);
      const state = states.get(fields.stream_index);
      if (!state) return;
      if (!fields.data_hash) throw new Error(`无法校验流 ${fields.stream_index} 的包内容`);
      state.count++;
      state.payload.update(`${fields.data_hash}\n`);
      state.timeline.update(['pts', 'dts', 'duration'].map((key) => tick(fields[key], state.stream.time_base)).join('|') + '\n');
      const sideData = Object.entries(fields).filter(([key]) => key.startsWith('side_datum'))
        .sort().map(([key, value]) => `${key}=${value}`);
      state.side.update([fields.flags, ...sideData].join('|') + '\n');
      if (state.continuousPcm) {
        const pts = Number(fields.pts);
        const length = Number(fields.duration);
        if (state.pcmFirst === null) state.pcmFirst = pts;
        state.continuousPcm = Number.isSafeInteger(pts) && pts === state.pcmFirst + state.pcmLength
          && fields.pts === fields.dts && Number.isSafeInteger(length) && length > 0
          && length * state.pcmFrameBytes === Number(fields.size) && fields.flags === 'K__' && !sideData.length;
        state.pcmLength += length;
      }
    },
  });
  return Array.from(states.values(), (state) => ({ index: state.stream.index, count: state.count,
    payload: state.payload.digest('hex'), timeline: state.timeline.digest('hex'), side: state.side.digest('hex'),
    pcmSpan: state.continuousPcm && state.pcmLength > 0 ? [state.pcmFirst, state.pcmLength, state.stream.sample_rate] : null }));
}

async function identicalPcm(source, destination, before, after) {
  // MOV/MP4 may change the packet boundaries of interleaved PCM without changing samples.
  if (!before.pcmSpan || !isDeepStrictEqual(before.pcmSpan, after.pcmSpan)) return false;
  const hash = (file, index) => run(ffmpeg, ['-v', 'error', '-xerror', '-nostdin', '-i', file,
    '-map', `0:${index}`, '-c', 'copy', '-f', 'hash', '-hash', 'sha256', 'pipe:1']);
  const [a, b] = await Promise.all([hash(source, before.index), hash(destination, after.index)]);
  return /^SHA256=[\da-f]{64}$/i.test(a.trim()) && a === b;
}

async function onlyChapterRateBoxChanged(source, destination, before, after) {
  const extra = async (file, index) => {
    const output = await run(ffprobe, ['-v', 'error', '-select_streams', String(index), '-show_streams',
      '-show_entries', 'stream=extradata', '-show_data', '-data_dump_format', 'base64', '-of', 'json', file]);
    const data = JSON.parse(output).streams[0]?.extradata;
    return data ? Buffer.from(data, 'base64') : Buffer.alloc(0);
  };
  const [a, b] = await Promise.all([extra(source, before.index), extra(destination, after.index)]);
  // The regenerated chapter text stream can omit FFmpeg's computed bitrate hint when write_btrt is disabled.
  const box = a.subarray(a.length - 20);
  return b.length > 0 && a.length === b.length + 20 && a.subarray(0, b.length).equals(b)
    && box.readUInt32BE(0) === 20 && box.toString('ascii', 4, 8) === 'btrt'
    && box.readUInt32BE(8) === 0 && box.readUInt32BE(12) === box.readUInt32BE(16);
}

async function verify(source, meta, destination, items, temp, copyPatched = false) {
  const output = await inspect(destination);
  if (output.streams.length !== meta.streams.length) throw new Error('流总数发生变化');
  const excluded = new Set(items.map((item) => item.stream.index));
  const excludedOutput = new Set();
  let regeneratedChapterRateHint = false;
  for (const [i, before] of meta.streams.entries()) {
    const after = output.streams[i];
    const replaced = excluded.has(before.index);
    if (replaced) excludedOutput.add(after.index);
    const keys = ['codec_name', 'codec_type', 'width', 'height', 'sample_rate', 'channels', 'channel_layout',
      'color_range', 'color_space', 'color_transfer', 'color_primaries', 'field_order', 'sample_aspect_ratio'];
    if (!replaced) keys.push('extradata_hash', 'profile', 'codec_tag_string', 'pix_fmt', 'side_data_list');
    for (const key of keys) {
      if (isDeepStrictEqual(before[key], after[key])) continue;
      if (key === 'extradata_hash' && meta.chapters.length && i === meta.streams.length - 1
          && before.codec_name === 'bin_data' && before.codec_tag_string === 'text'
          && await onlyChapterRateBoxChanged(source, destination, before, after)) {
        regeneratedChapterRateHint = true;
        continue;
      }
      throw new Error(`流 ${before.index} 的 ${key} 发生变化`);
    }
    if (before.id !== after.id || disposition(before) !== disposition(after)) {
      throw new Error(`流 ${before.index} 的轨道 ID 或标记发生变化`);
    }
    verifyTags(before.tags, after.tags, `流 ${before.index}`, replaced ? 'replaced' : 'stream');
  }
  verifyTags(meta.format.tags, output.format.tags, '文件', 'format');
  if (meta.chapters.length !== output.chapters.length) throw new Error('章节数发生变化');
  for (const [i, before] of meta.chapters.entries()) {
    const after = output.chapters[i];
    if (tick(String(before.start), before.time_base) !== tick(String(after.start), after.time_base)
        || tick(String(before.end), before.time_base) !== tick(String(after.end), after.time_base)) {
      throw new Error(`章节 ${i + 1} 的时间发生变化`);
    }
    verifyTags(before.tags, after.tags, `章节 ${i + 1}`, 'chapter');
  }
  const [before, after] = await Promise.all([packetSignatures(source, meta.streams, copyPatched ? new Set() : excluded),
    packetSignatures(destination, output.streams, copyPatched ? new Set() : excludedOutput)]);
  let repacketized = 0;
  for (const [i, entry] of before.entries()) {
    const test = after[i];
    if (copyPatched && excluded.has(entry.index)) {
      if (entry.count !== test.count || entry.timeline !== test.timeline || entry.side !== test.side) {
        throw new Error(`修复流 ${entry.index} 沿用的包时间戳、标记或附带信息发生变化`);
      }
      continue;
    }
    if (entry.count !== test.count || entry.payload !== test.payload) {
      if (copyPatched || !await identicalPcm(source, destination, entry, test)) {
        throw new Error(`未替换流 ${entry.index} 的媒体包发生变化`);
      }
      repacketized++;
      continue;
    }
    if (entry.timeline !== test.timeline) throw new Error(`未替换流 ${entry.index} 的包时间戳发生变化`);
    if (entry.side !== test.side) throw new Error(`未替换流 ${entry.index} 的包标记或附带信息发生变化`);
  }
  const verifiedAudio = [];
  for (const { stream, repaired } of items) {
    const afterStream = output.streams[meta.streams.indexOf(stream)];
    const verifiedFile = path.join(temp, `verified-${stream.index}.f64`);
    const actual = await decode(destination, afterStream, verifiedFile);
    const tolerance = Math.max(1, Math.ceil(repaired.rate * fraction(afterStream.time_base)));
    if (Math.abs(actual.first - repaired.first) > tolerance || Math.abs(actual.count - repaired.count) > tolerance) {
      throw new Error(`流 ${stream.index} 的播放起点或长度未保留（差 ${actual.first - repaired.first} / ${actual.count - repaired.count} 采样）`);
    }
    const aacReadbackErrorDb = verifyWaveform(repaired, actual, stream);
    verifiedAudio.push({ stream: stream.index, samples: actual.count, startOffsetSamples: actual.first - repaired.first,
      lengthDifferenceSamples: actual.count - repaired.count, aacReadbackErrorDb });
    fs.unlinkSync(verifiedFile);
  }
  const unchangedPacketStreams = meta.streams.length - excluded.size - repacketized;
  console.log(`  ${unchangedPacketStreams} 条未替换流通过逐包 SHA-256、时间戳和轨道属性校验。`);
  if (repacketized) console.log(`  ${repacketized} 条 PCM 流的分包边界重建，原始样本字节和连续播放时间完全一致。`);
  if (regeneratedChapterRateHint) console.log('  章节数据逐包匹配。重封装省略了章节轨的容器码率提示。');
  return { unchangedPacketStreams, repacketizedPcmStreams: repacketized,
    chapters: output.chapters.length, attachmentStreams: output.streams.filter((stream) => stream.codec_type === 'attachment').length,
    regeneratedChapterRateHint, repairedAudio: verifiedAudio };
}

function verifyWaveform(repaired, actual, stream) {
  const bits = Number(/^pcm_[us](\d+)/.exec(stream.codec_name)?.[1]) || 0;
  const count = Math.min(repaired.count, actual.count);
  const limit = bits ? 2 ** (1 - bits) : (stream.codec_name === 'pcm_f32le' || stream.codec_name === 'pcm_f32be') ? 1.2e-7 : 1e-12;
  const a = { ...repaired, fd: fs.openSync(repaired.file, 'r') };
  const b = { ...actual, fd: fs.openSync(actual.file, 'r') };
  let signal = 0, error = 0;
  try {
    for (let start = 0; start < count; start += repaired.rate) {
      const length = Math.min(repaired.rate, count - start);
      const x = readAudio(a, start, length);
      const y = readAudio(b, start, length);
      for (let i = 0; i < x.length; i++) {
        const delta = x[i] - y[i];
        if (!Number.isFinite(y[i]) || (stream.codec_name !== 'aac' && Math.abs(delta) > limit * 1.01)) {
          throw new Error(`流 ${stream.index} 回读发现样本不一致`);
        }
        signal += x[i] ** 2;
        error += delta ** 2;
      }
    }
  } finally {
    fs.closeSync(a.fd);
    fs.closeSync(b.fd);
  }
  if (stream.codec_name === 'aac') {
    const difference = db(error / Math.max(1e-20, signal));
    if (difference > -10 && error / (count * repaired.channels) > 1e-8) {
      throw new Error(`流 ${stream.index} AAC 回读与修复音频差异过大（${difference.toFixed(1)} dB），可能存在时间偏移或编码问题`);
    }
    console.log(`  流 ${stream.index} AAC 回读误差能量 ${difference.toFixed(1)} dB（相对待编码音频）。`);
    return difference;
  }
  return null;
}

const help = `WaveTidy | 参考音轨相消

拖单个视频到 WaveTidy.cmd 自动修复，选轨不明确时可手动选轨和试听。
WaveTidy-Review.cmd 可在导出前检查自动建议或手动选轨。
可传入一个或多个文件，也可传入文件夹（扫描当前层）。

命令行选项
  --auto              自动选轨并导出（默认），方向不明确时跳过
  --manual-fallback   自动处理单个视频时，选轨不明确即可手动选择并试听
  --review            自动分析，用户选择音轨并试听后决定是否导出
  --report            保存自动分析与处理详情，报告为 JSON 文件
  --direct            选完轨直接处理，可处理多个视频
  --reference 1       参考流编号，以第一个可用视频所列编号为准
  --targets 2,3       待修流编号，可指定多个
  --fit 3:12          用这段估计延迟和增益，单位为目标轨内秒数
  --range 0:35        只在这段尝试相消，单位为目标轨内秒数
  --max-delay 2       搜索的最大正负延迟秒数，默认 2，范围 0.01 到 10
  --output 路径       指定单个视频的输出路径，扩展名与源文件相同
  --export            直接处理，需明确提供路径、--reference 与 --targets
  --remux             允许重建容器结构，使用普通重新封装导出
  --help              显示帮助
`;

function parse(args) {
  const options = { maxDelay: 2, files: [] };
  const names = new Map([['--reference', 'reference'], ['--targets', 'targets'], ['--fit', 'fit'],
    ['--range', 'range'], ['--max-delay', 'maxDelay'], ['--output', 'output']]);
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--help' || arg === '-h') options.help = true;
    else if (arg === '--auto') options.auto = true;
    else if (arg === '--manual-fallback') options.manualFallback = true;
    else if (arg === '--review') options.review = true;
    else if (arg === '--report') options.report = true;
    else if (arg === '--direct') options.direct = true;
    else if (arg === '--export') options.export = true;
    else if (arg === '--remux') options.remux = true;
    else if (names.has(arg)) {
      const value = args[++i];
      if (!value || value.startsWith('--')) throw new Error(`${arg} 缺少参数`);
      options[names.get(arg)] = value;
    } else if (!arg.startsWith('-')) options.files.push(arg);
    else throw new Error(`无法识别的参数 ${arg}`);
  }
  options.maxDelay = Number(options.maxDelay);
  if (!(options.maxDelay >= 0.01 && options.maxDelay <= 10)) throw new Error('--max-delay 取 0.01 到 10 秒');
  if (options.export && (!options.files.length || !options.reference || !options.targets)) {
    throw new Error('--export 需要文件路径、--reference 和 --targets');
  }
  if ([options.auto, options.review, options.direct, options.export].filter(Boolean).length > 1) {
    throw new Error('--auto、--review、--direct、--export 请选择一种模式');
  }
  if (!options.review && !options.direct && !options.export && !options.reference && !options.targets) options.auto = true;
  if ((options.auto || options.review) && (options.reference || options.targets)) {
    throw new Error('命令行指定轨号请使用 --direct 或 --export。交互选轨可用 --review');
  }
  if (options.manualFallback && !options.auto) throw new Error('--manual-fallback 用于自动模式');
  if (options.report && !options.auto && !options.review) throw new Error('--report 用于 --auto 或 --review');
  return options;
}

function cleanPath(value) {
  return value.trim().replace(/^(?:"(.*)"|'(.*)')$/, '$1$2');
}

function typedPaths(line) {
  const whole = cleanPath(line);
  if (!whole || fs.existsSync(whole)) return whole ? [whole] : [];
  const paths = line.trim().match(/"[^"]+"|'[^']+'|[^\s]+/g)?.map(cleanPath) || [];
  return paths.length > 1 && paths.some((file) => fs.existsSync(file)) ? paths : [whole];
}

function gather(paths, direct) {
  const entries = new Map();
  const sort = new Intl.Collator('zh-CN', { numeric: true });
  for (const value of paths) {
    let source = path.resolve(value);
    try {
      source = fs.realpathSync(source);
      const stat = fs.statSync(source);
      if (stat.isDirectory()) {
        if (!direct) throw new Error('请把文件夹拖到 WaveTidy.cmd 来批量处理');
        const videos = fs.readdirSync(source, { withFileTypes: true }).filter((entry) => {
          const { ext, name } = path.parse(entry.name);
          return entry.isFile() && containers.has(ext.toLowerCase()) && !name.endsWith(outputSuffix)
            && !name.endsWith(legacyOutputSuffix);
        });
        if (!videos.length) throw new Error('文件夹当前层没有待处理的 MP4、MOV 或 MKV');
        videos.sort((a, b) => sort.compare(a.name, b.name));
        for (const entry of videos) {
          const video = path.join(source, entry.name);
          entries.set(video, { source: video, fromDirectory: true });
        }
      } else {
        if (!stat.isFile() || !containers.has(path.extname(source).toLowerCase())) {
          throw new Error('请选择 MP4、MOV 或 MKV 文件');
        }
        entries.set(source, { source });
      }
    } catch (error) {
      entries.set(source, { source, error: error.code === 'ENOENT' ? '找不到该路径' : error.message });
    }
  }
  return [...entries.values()];
}

function trackLabel(stream) {
  const { title, name, handler_name: handler, language } = stream.tags || {};
  const customHandler = /^(?:SoundHandler|Core Media Audio|AudioHandler)$/i.test(handler || '') ? '' : handler;
  return [(title || name || customHandler || '').trim(), language === 'und' ? '' : (language || '')];
}

async function selectTracks(source, audio, options, input) {
  console.log(`\n${path.basename(source)} 音轨列表（流编号）`);
  for (const stream of audio) {
    const [name, language] = trackLabel(stream);
    const labels = [name, language].filter(Boolean).join('  ');
    console.log(`  ${stream.index}  ${stream.codec_name}  ${stream.sample_rate} Hz  ${stream.channels} 声道  ${labels}`.trimEnd());
  }
  const ref = (options.reference ?? await input.question('独立参考轨编号 ')).trim();
  const targets = (options.targets ?? await input.question('待修轨编号，多个用逗号隔开 ')).trim().split(/[,，\s]+/);
  const reference = audio.findIndex((stream) => String(stream.index) === ref);
  const selected = [...new Set(targets)].map((id) => audio.findIndex((stream) => String(stream.index) === id));
  if (reference < 0 || selected.some((index) => index < 0 || index === reference)) {
    throw new Error('请输入列表中的音轨编号，参考轨和待修轨需要分开');
  }
  const slots = [reference, ...selected];
  return { slots, count: audio.length, labels: slots.map((slot) => trackLabel(audio[slot])) };
}

function routingDifference(route, audio) {
  if (route.count !== audio.length) return `音轨数量 ${audio.length} 与样板的 ${route.count} 不同`;
  for (const [i, slot] of route.slots.entries()) {
    if (!isDeepStrictEqual(route.labels[i], trackLabel(audio[slot]))) {
      return `第 ${slot + 1} 条音轨的名称或语言与样板不同`;
    }
  }
  return '';
}

async function processVideo(source, meta, reference, selected, destination, options, previewInput, expected = []) {
  for (const stream of [reference, ...selected]) {
    if (!supportedAudio(stream)) {
      throw new Error(`流 ${stream.index} 的 ${stream.codec_name} 超出 AAC / 常规整数与浮点 PCM 范围`);
    }
  }
  const ext = path.extname(source);
  if (path.extname(destination).toLowerCase() !== ext.toLowerCase()) throw new Error('输出需要使用原封装扩展名');
  if (!options.remux && ext.toLowerCase() === '.mkv' && selected.some((stream) => stream.codec_name === 'aac')) {
    throw new Error('无法保留原封装：目前 Matroska 局部替换只支持定长 PCM');
  }
  const sourceVersion = options.remux ? null : fs.statSync(source, { bigint: true });
  let temp;
  let staging;
  try {
    temp = fs.mkdtempSync(path.join(os.tmpdir(), 'wavetidy-repair-'));
    console.log('\n解码并分析参考轨…');
    const clean = await decode(source, reference, path.join(temp, 'reference.f64'));
    const items = [];
    for (const stream of selected) {
      console.log(`分析流 ${stream.index}…`);
      const item = await repair(source, stream, clean, options, temp);
      const edge = expected.find((candidate) => candidate.target === stream.index);
      if (edge && Math.abs(edge.delayMs - item.statistics.delayMs) > 0.4) {
        throw new Error(`流 ${stream.index} 的全采样率复核与自动分析延迟不一致`);
      }
      items.push(item);
      if (previewInput && !await preview(item, temp, previewInput)) return null;
    }
    if (previewInput) {
      console.log(`\n输出到 ${destination}`);
      if (!/^(y|yes|是)$/i.test((await previewInput.question('导出修复视频？［y / Enter 取消］ ')).trim())) return null;
    }
    console.log(options.remux ? '\n重新封装并校验…' : '\n复制原文件，局部替换音轨并校验…');
    staging = fs.mkdtempSync(path.join(path.dirname(destination), '.wavetidy-'));
    const candidate = path.join(staging, `candidate${ext}`);
    let container;
    if (options.remux) {
      await mux(source, meta, items, candidate);
      container = { mode: 'remux' };
    } else {
      container = await exportPreserving(source, items, candidate, temp, sourceVersion);
      console.log('  已逐字节核对局部写入范围以外的原文件数据。');
    }
    const verification = await verify(source, meta, candidate, items, temp, !options.remux);
    if (sourceVersion && !sameFileVersion(sourceVersion, fs.statSync(source, { bigint: true }))) {
      throw new Error('源文件在导出验证期间发生变化');
    }
    verification.container = container;
    try {
      fs.linkSync(candidate, destination);
    } catch (error) {
      if (!['EPERM', 'ENOSYS', 'ENOTSUP', 'EXDEV'].includes(error.code)) throw error;
      fs.copyFileSync(candidate, destination, fs.constants.COPYFILE_EXCL);
    }
    console.log(`修复完成\n${destination}`);
    return { tracks: items.map((item) => item.statistics), verification };
  } finally {
    if (staging) fs.rmSync(staging, { recursive: true, force: true });
    if (temp) fs.rmSync(temp, { recursive: true, force: true });
  }
}

function outputPath(source, options) {
  const ext = path.extname(source);
  return path.resolve(options.output || `${source.slice(0, -ext.length)}${outputSuffix}${ext}`);
}

function writeReport(source, report) {
  const body = `${JSON.stringify(report, null, 2)}\n`;
  let number = 1;
  while (true) {
    const suffix = number === 1 ? '' : `-${number}`;
    const file = `${source}.wavetidy-report${suffix}.json`;
    try {
      fs.writeFileSync(file, body, { flag: 'wx' });
      return file;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      number++;
    }
  }
}

async function chooseManualTracks(source, audio, detection, options, input) {
  console.log('参考轨提供要减掉的声音，待修轨是要从中减掉这段声音的音轨。');
  for (;;) {
    const route = await selectTracks(source, audio, options, input);
    const [reference, ...targets] = route.slots.map((slot) => audio[slot].index);
    const unmatched = detection.pairs.filter((pair) => pair.status === 'unmatched'
      && pair.streams.includes(reference) && targets.some((target) => pair.streams.includes(target)));
    if (unmatched.length) {
      console.log('自动分析未找到以下组合的可靠匹配：');
      for (const { streams, reason } of unmatched) {
        const target = streams.find((stream) => stream !== reference);
        console.log(`  参考轨 ${reference} → 待修轨 ${target}：${reason}`);
      }
      const answer = (await input.question('Enter 重新选轨 / T 仍然尝试 / S 跳过 ')).trim().toLowerCase();
      if (answer === 's') return null;
      if (answer !== 't') continue;
    }
    return { proposal: { reference, targets: targets.map((target) => ({ target })) }, selection: 'manual' };
  }
}

async function chooseAction(source, audio, detection, options, input) {
  const { proposal } = detection;
  if (proposal) console.log(`建议参考流 ${proposal.reference}，待修流 ${proposal.targets.map((item) => item.target).join(', ')}`);
  else console.log(detection.reason);
  if (options.auto && proposal) return { proposal, selection: 'automatic' };
  if (!input || audio.length < 2) return null;
  for (const pair of detection.pairs) {
    if (!proposal && pair.edge) {
      console.log(`  候选参考流 ${pair.edge.reference} → 待修流 ${pair.edge.target}`);
    } else if (pair.status === 'ambiguous') {
      console.log(`  流 ${pair.streams.join('、')} 有共享信号（最高相关 ${pair.maxCorrelation.toFixed(2)}），方向不确定。`);
    }
  }
  const question = proposal ? 'Enter 使用建议 / M 手动选轨 / S 跳过 ' : 'M 手动选轨 / Enter 跳过 ';
  for (;;) {
    const answer = (await input.question(question)).trim().toLowerCase();
    if (answer === 's' || (!answer && !proposal)) return null;
    if (!answer) return { proposal, selection: 'suggested' };
    if (answer === 'm') return chooseManualTracks(source, audio, detection, options, input);
  }
}

async function automatic(entries, options, input) {
  const results = [];
  let reportErrors = 0;
  for (const [index, { source, error }] of entries.entries()) {
    console.log(`\n[${index + 1}/${entries.length}] ${source}`);
    const result = { schema: 1, project: 'WaveTidy', source, mode: options.auto ? 'auto' : 'review',
      settings: { maxDelaySeconds: options.maxDelay, fit: options.fit ?? null, range: options.range ?? null }, status: 'skipped' };
    results.push(result);
    try {
      if (error) throw new Error(error);
      const meta = await inspect(source);
      const audio = meta.streams.filter((stream) => stream.codec_type === 'audio');
      result.audio = audio.map((stream) => ({ stream: stream.index, codec: stream.codec_name,
        sampleRate: Number(stream.sample_rate), channels: stream.channels, name: trackLabel(stream)[0],
        language: trackLabel(stream)[1] }));
      const destination = outputPath(source, options);
      if (fs.existsSync(destination)) {
        result.reason = `输出已存在：${destination}`;
        continue;
      }
      console.log(`分析 ${audio.length} 条音轨之间的串音关系…`);
      result.detection = await detect(source, audio, options.maxDelay);
      const choice = await chooseAction(source, audio, result.detection, options, input);
      if (!choice) {
        result.reason = input && audio.length >= 2 ? '用户跳过' : result.detection.reason;
        continue;
      }
      result.choice = choice;
      const [reference, ...targets] = [choice.proposal.reference, ...choice.proposal.targets.map((item) => item.target)]
        .map((streamIndex) => audio.find((stream) => stream.index === streamIndex));
      const expected = choice.selection === 'manual' ? [] : choice.proposal.targets;
      const repaired = await processVideo(source, meta, reference, targets, destination, options,
        choice.selection === 'automatic' ? null : input, expected);
      if (!repaired) { result.reason = '用户取消导出'; continue; }
      result.status = 'repaired';
      result.output = destination;
      result.repair = repaired;
    } catch (error) {
      result.status = 'failed';
      result.reason = error.message;
    } finally {
      if (result.reason) console.log(`${result.status === 'failed' ? '失败' : '跳过'}：${result.reason}`);
      if (options.report && !error) {
        try { console.log(`报告 ${writeReport(source, result)}`); }
        catch (error) { console.error(`报告保存失败：${error.message}`); reportErrors++; }
      }
    }
  }
  const count = (status) => results.filter((result) => result.status === status).length;
  console.log(`\n处理结束。成功 ${count('repaired')}，跳过 ${count('skipped')}，失败 ${count('failed')}。`);
  for (const result of results) {
    if (result.reason) console.log(`  ${path.basename(result.source)} · ${result.reason.split('\n')[0]}`);
  }
  if (count('failed') || reportErrors) process.exitCode = 1;
}

async function main() {
  const options = parse(process.argv.slice(2));
  if (options.help) { console.log(help); return; }
  const direct = options.direct || options.export;
  const scanning = options.auto || options.review;
  const openInput = () => readline.createInterface({ input: process.stdin, output: process.stdout });
  let input;
  try {
    if (!options.files.length) input = openInput();
    const values = options.files.length ? options.files : typedPaths(await input.question(direct || scanning
      ? '拖入或输入视频或文件夹路径 ［Enter 退出］ ' : '拖入或输入视频路径 ［Enter 退出］ '));
    if (!values.length) return;
    const entries = gather(values, direct || scanning);
    const batch = entries.length > 1;
    if (batch && options.output) throw new Error('--output 只用于单个视频');
    if (scanning) {
      const singleVideo = values.length === 1 && entries.length === 1 && !entries[0].fromDirectory;
      if (options.review || (options.manualFallback && singleVideo)) input ??= openInput();
      else {
        input?.close();
        input = null;
      }
      await automatic(entries, options, input);
      return;
    }
    if (!options.export) input ??= openInput();
    if (batch && !direct) throw new Error('批量处理请使用 WaveTidy.cmd 或 --direct');
    let route;
    let success = 0;
    const issues = [];
    function record(kind, source, message) {
      if (!batch && kind === '失败') throw new Error(message);
      console.log(`${kind}：${message}`);
      issues.push({ kind, source, message: message.split('\n')[0] });
    }
    for (const [index, { source, error }] of entries.entries()) {
      if (batch) console.log(`\n[${index + 1}/${entries.length}] ${source}`);
      if (error) { record('失败', source, error); continue; }
      let meta, audio;
      try {
        meta = await inspect(source);
        audio = meta.streams.filter((stream) => stream.codec_type === 'audio');
        if (audio.length < 2) throw new Error('视频至少需要一条独立参考轨和一条待修轨');
      } catch (error) { record('失败', source, error.message); continue; }
      if (!route) {
        if (batch) console.log('本次按音轨顺序套用到其他视频。有名称或语言的音轨也会检查标签。');
        route = await selectTracks(source, audio, options, input);
        if (direct) input?.close();
      } else {
        const difference = routingDifference(route, audio);
        if (difference) { record('跳过', source, difference); continue; }
      }
      const [reference, ...targets] = route.slots.map((slot) => audio[slot]);
      const destination = outputPath(source, options);
      if (fs.existsSync(destination)) { record('跳过', source, `输出已存在：${destination}`); continue; }
      if (batch) console.log(`  参考流 ${reference.index}，待修流 ${targets.map((stream) => stream.index).join(', ')}`);
      try {
        if (await processVideo(source, meta, reference, targets, destination, options, direct ? null : input)) success++;
      } catch (error) { record('失败', source, error.message); }
    }
    const failed = issues.filter((issue) => issue.kind === '失败').length;
    if (batch) {
      console.log(`\n批量结束。成功 ${success}，跳过 ${issues.length - failed}，失败 ${failed}。`);
      for (const { kind, source, message } of issues) console.log(`  ${kind} ${source} · ${message}`);
    }
    if (failed || (!batch && issues.length)) process.exitCode = 1;
  } finally {
    input?.close();
  }
}

main().catch((error) => { console.error(`\n${error.message}`); process.exitCode = 1; });
