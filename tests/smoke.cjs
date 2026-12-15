'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { spawn, spawnSync } = require('node:child_process');

const cli = path.resolve(__dirname, '../src/wavetidy.cjs');
const ffmpeg = process.env.AUDIO_REPAIR_FFMPEG || 'ffmpeg';
const ffprobe = process.env.AUDIO_REPAIR_FFPROBE || 'ffprobe';
const rate = 48000;
const frames = 614400;

function command(exe, args, status = 0) {
  const result = spawnSync(exe, args, { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, windowsHide: true });
  if (result.error) throw result.error;
  assert.equal(result.status, status, `${exe}\n${result.stdout}\n${result.stderr}`);
  return result.stdout;
}

function raw(audio) {
  return ['-f', 'f64le', '-ar', String(rate), '-ac', '2', '-i', audio];
}

function fixtureAudio(temp) {
  const tracks = Object.fromEntries(['reference', 'clean', 'mix', 'second', 'partial']
    .map((name) => [name, new Float64Array(frames * 2)]));
  const { reference, clean, mix, second, partial } = tracks;
  let seed = 314159;
  function noise() {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 2147483648 - 1;
  }
  let a = 0, b = 0, c = 0, d = 0;
  for (let i = 0; i < frames; i++) {
    const t = i / rate;
    a = 0.8 * a + 0.2 * noise(); b = 0.65 * b + 0.35 * noise();
    c = 0.87 * c + 0.13 * noise(); d = 0.84 * d + 0.16 * noise();
    const envelope = 0.7 + 0.25 * Math.sin(3.31 * t) * Math.cos(8.51 * t);
    reference[2 * i] = Math.round(2000000 * a * envelope / 8) * 8 / 8388608;
    reference[2 * i + 1] = Math.round(1600000 * b * envelope / 8) * 8 / 8388608;
    if (t >= 2.7) {
      clean[2 * i] = Math.round(0.07 * (c + 0.4 * Math.sin(2 * Math.PI * (130 + 10 * Math.sin(t)) * t)) * 8388608) / 8388608;
      clean[2 * i + 1] = Math.round(0.065 * (d + 0.5 * Math.sin(2 * Math.PI * (280 + 9 * Math.sin(1.2 * t)) * t)) * 8388608) / 8388608;
    }
  }
  for (let i = 0; i < frames; i++) {
    const j = i - 37;
    const k = i + 123;
    mix[2 * i] = clean[2 * i] + (j < 0 ? 0 : 0.5 * reference[2 * j] + 0.125 * reference[2 * j + 1]);
    mix[2 * i + 1] = clean[2 * i + 1] + (j < 0 ? 0 : -0.25 * reference[2 * j] + 0.5 * reference[2 * j + 1]);
    second[2 * i] = clean[2 * i] + (k >= frames ? 0 : 0.75 * reference[2 * k]);
    second[2 * i + 1] = clean[2 * i + 1] + (k >= frames ? 0 : 0.375 * reference[2 * k + 1]);
    partial[2 * i] = i < rate * 6.4 ? mix[2 * i] : clean[2 * i];
    partial[2 * i + 1] = i < rate * 6.4 ? mix[2 * i + 1] : clean[2 * i + 1];
  }
  for (const [name, samples] of Object.entries(tracks)) {
    fs.writeFileSync(path.join(temp, `${name}.f64`), Buffer.from(samples.buffer));
  }
}

function readReport(file, suffix = '') {
  return JSON.parse(fs.readFileSync(`${file}.wavetidy-report${suffix}.json`, 'utf8'));
}

function repairedName(file) {
  const { dir, name, ext } = path.parse(file);
  return path.join(dir, `${name}-WaveTidy${ext}`);
}

function boxes(buffer, start = 0, end = buffer.length) {
  const found = [];
  for (let position = start; position < end;) {
    let size = buffer.readUInt32BE(position);
    const data = position + (size === 1 ? 16 : 8);
    if (size === 1) size = Number(buffer.readBigUInt64BE(position + 8));
    assert(size >= data - position && position + size <= end);
    found.push({ type: buffer.toString('ascii', position + 4, position + 8), position, data, end: position + size });
    position += size;
  }
  return found;
}

function addPrivateBoxes(file) {
  const original = fs.readFileSync(file);
  const movie = boxes(original).at(-1);
  assert.equal(movie.type, 'moov');
  function box(type, payload) {
    const bytes = Buffer.alloc(8 + payload.length);
    bytes.writeUInt32BE(bytes.length);
    bytes.write(type, 4, 'ascii');
    payload.copy(bytes, 8);
    return bytes;
  }
  const nested = box('uuid', Buffer.concat([Buffer.from('d8efa80f8afe47629c551234df8c27bc', 'hex'),
    Buffer.from('Private metadata inside moov')]));
  const top = box('wvtd', Buffer.from('Private top-level payload\x00\xff', 'latin1'));
  original.writeUInt32BE(movie.end - movie.position + nested.length, movie.position);
  fs.writeFileSync(file, Buffer.concat([original, nested, top]));
}

function assertLocalMovieChanges(file, aacTarget = false) {
  const source = fs.readFileSync(file);
  const repaired = fs.readFileSync(repairedName(file));
  assert(repaired.length >= source.length);
  if (!aacTarget) assert.equal(repaired.length, source.length);
  const { packets } = JSON.parse(command(ffprobe, ['-v', 'error', '-select_streams', '2', '-show_packets',
    '-show_entries', 'packet=pos,size', '-of', 'json', file]));
  const allowed = packets.map(({ pos, size }) => ({ start: Number(pos), end: Number(pos) + Number(size) }));
  if (aacTarget) {
    const child = (parent, type) => boxes(source, parent.data, parent.end).find((box) => box.type === type);
    const movie = boxes(source).find((box) => box.type === 'moov');
    const target = boxes(source, movie.data, movie.end).filter((box) => box.type === 'trak')[2];
    const table = child(child(child(target, 'mdia'), 'minf'), 'stbl');
    const sizes = child(table, 'stsz');
    const offsets = child(table, 'stco');
    allowed.push({ start: sizes.data + 12, end: sizes.end }, { start: offsets.data + 8, end: offsets.end });
    assert(boxes(repaired, source.length).every((box) => box.type === 'mdat'));
  }
  let cursor = 0;
  for (const { start, end } of allowed.sort((a, b) => a.start - b.start)) {
    assert(start >= cursor && end <= source.length);
    assert(source.subarray(cursor, start).equals(repaired.subarray(cursor, start)), `unexpected change before ${start}`);
    cursor = end;
  }
  assert(source.subarray(cursor).equals(repaired.subarray(cursor, source.length)));
  assert(!source.equals(repaired));
}

function decode(file, stream, temp, inputOptions = []) {
  const rawFile = path.join(temp, 'decoded.f64');
  command(ffmpeg, ['-v', 'error', '-y', ...inputOptions, '-i', file, '-map', `0:${stream}`, '-c:a', 'pcm_f64le', '-f', 'f64le', rawFile]);
  return fs.readFileSync(rawFile);
}

function errorEnergy(expected, observed) {
  assert.equal(expected.length, observed.length);
  let error = 0;
  for (let i = 0; i < expected.length; i += 8) error += (expected.readDoubleLE(i) - observed.readDoubleLE(i)) ** 2;
  return error;
}

function assertSamplesEqual(expected, observed) {
  assert.equal(expected.length, observed.length);
  for (let i = 0; i < expected.length; i += 8) {
    // Decoding integer PCM normalizes either sign of a floating-point zero to the same sample.
    if (expected.readDoubleLE(i) !== observed.readDoubleLE(i)) assert.fail(`PCM differs at sample ${i / 8}`);
  }
}

function interact(args, expected) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cli, ...args], { windowsHide: true });
    let step = 0, output = '', pending = '';
    const timer = setTimeout(() => { child.kill(); reject(new Error(`Interactive run timed out\n${output}`)); }, 30000);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (part) => {
      output += part;
      pending += part;
      const action = expected[step];
      const i = action ? pending.indexOf(action[0]) : -1;
      if (i < 0) return;
      pending = pending.slice(i + action[0].length);
      step++;
      child.stdin.write(`${action[1]}\n`);
    });
    child.stderr.on('data', (part) => { output += part; });
    child.on('error', reject);
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0 || step !== expected.length) reject(new Error(`Interactive run failed\n${output}`));
      else resolve(output);
    });
  });
}

async function main() {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'wavetidy-test-'));
  try {
    const videos = path.join(temp, 'videos');
    fs.mkdirSync(videos);
    fixtureAudio(temp);
    const subtitle = path.join(temp, 'captions.srt');
    const attachment = path.join(temp, 'attachment.txt');
    const chapters = path.join(temp, 'chapters.txt');
    fs.writeFileSync(subtitle, '1\n00:00:01,000 --> 00:00:02,000\nCaption to preserve\n');
    fs.writeFileSync(attachment, 'Matroska attachment to preserve\n');
    fs.writeFileSync(chapters, ';FFMETADATA1\n[CHAPTER]\nTIMEBASE=1/1000\nSTART=0\nEND=12800\ntitle=Opening\n');
    function mux(name, audio, variant = '', trackNames = []) {
      const dest = path.join(videos, name);
      const extras = [];
      if (variant === 'aac') extras.push('-i', subtitle, '-i', chapters);
      command(ffmpeg, ['-v', 'error', '-n', '-f', 'lavfi', '-i', 'testsrc2=s=96x64:r=25:d=12.8',
        ...audio.flatMap((track) => raw(path.join(temp, `${track}.f64`))), ...extras, '-map', '0:v',
        ...audio.flatMap((_, i) => ['-map', `${i + 1}:a`]), '-c:v', 'libx264',
        ...(variant === 'aac' ? ['-c:a', 'aac', '-b:a', '288k', '-map', `${audio.length + 1}:s`, '-c:s', 'mov_text',
          '-map_chapters', String(audio.length + 2)] : ['-c:a', 'pcm_s24le']),
        ...(variant === 'attachment' ? ['-attach', attachment, '-metadata:s:t:0', 'mimetype=text/plain'] : []),
        ...trackNames.flatMap((title, index) => [`-metadata:s:a:${index}`, `title=${title}`]),
        '-metadata', 'title=Preserve title', '-metadata:s:a:0', 'language=eng', '-copyts',
        '-avoid_negative_ts', 'disabled', dest]);
      return dest;
    }
    const broken = path.join(videos, '00-corrupt.mp4');
    fs.writeFileSync(broken, 'not an MP4');
    const pcm = mux('01-multiple.mkv', ['reference', 'mix', 'second'], 'attachment');
    const trackNames = ['Main (OBS)', '语音（待修轨）'];
    const partial = mux('02-partial.mov', ['reference', 'partial'], '', trackNames);
    const aac = mux('03-aac.mp4', ['reference', 'mix'], 'aac', trackNames);
    const reversed = mux('04-reversed.mov', ['mix', 'reference']);
    const duplicate = mux('05-duplicate.mov', ['reference', 'reference']);
    const unrelated = mux('06-unrelated.mov', ['reference', 'clean']);
    const conflict = mux('07-conflict.mkv', ['reference', 'reference', 'mix', 'clean']);
    for (const file of [partial, aac]) addPrivateBoxes(file);
    const originalHash = createHash('sha256').update(fs.readFileSync(pcm)).digest('hex');

    const batch = command(process.execPath, [cli, videos, '--auto', '--manual-fallback', '--report', '--max-delay', '0.1'], 1);
    assert.match(batch, /成功 4，跳过 3，失败 1/);
    assert.equal(readReport(broken).status, 'failed');
    const multi = readReport(pcm);
    assert.equal(multi.choice.proposal.reference, 1);
    assert.deepEqual(multi.choice.proposal.targets.map((edge) => edge.target), [2, 3]);
    assert.equal(multi.repair.verification.attachmentStreams, 1);
    assert.equal(multi.repair.verification.container.mode, 'copy-patch');
    assert.equal(multi.repair.verification.container.appendedBytes, 0);
    assert(multi.repair.verification.container.checksumFields > 0);
    assert.equal(readReport(aac).repair.verification.chapters, 1);
    const aacPreservation = readReport(aac).repair.verification.container;
    assert(aacPreservation.indexByteRanges > 0);
    assert(aacPreservation.appendedBytes > 0);
    assertLocalMovieChanges(partial);
    assertLocalMovieChanges(aac, true);
    for (const file of [partial, aac]) {
      assert.deepEqual(readReport(file).audio.map((track) => track.name), trackNames);
    }
    assert.equal(readReport(reversed).choice.proposal.reference, 2);
    assert.equal(readReport(reversed).choice.proposal.targets[0].target, 1);
    assert.equal(readReport(duplicate).detection.pairs[0].status, 'ambiguous');
    assert.equal(readReport(unrelated).detection.pairs[0].status, 'unmatched');
    assert.match(readReport(conflict).reason, /多个可能的参考轨/);
    for (const file of [broken, duplicate, unrelated, conflict]) assert(!fs.existsSync(repairedName(file)));
    assert.equal(createHash('sha256').update(fs.readFileSync(pcm)).digest('hex'), originalHash);

    const clean = fs.readFileSync(path.join(temp, 'clean.f64'));
    assertSamplesEqual(clean, decode(repairedName(pcm), 2, temp));
    assertSamplesEqual(clean, decode(repairedName(pcm), 3, temp));
    const tail = 6.4 * rate * 2 * 8;
    assertSamplesEqual(clean.subarray(tail), decode(repairedName(partial), 2, temp).subarray(tail));
    const errorBefore = errorEnergy(clean, decode(aac, 2, temp));
    const errorAfter = errorEnergy(clean, decode(repairedName(aac), 2, temp));
    const improvementDb = 10 * Math.log10(errorBefore / errorAfter);
    assert(improvementDb >= 7, `AAC improvement ${improvementDb.toFixed(2)} dB`);

    const declined = path.join(temp, 'declined.mkv');
    await interact(['--manual-fallback', pcm, '--max-delay', '0.1', '--output', declined],
      [['R 分析后复核', 'R'], ['Enter 按建议开始', 's']]);
    assert(!fs.existsSync(declined));
    await interact(['--manual-fallback', '--review', duplicate, conflict],
      [['Enter 自动分析并复核', 's'], ['Enter 自动分析并复核', 's']]);

    const review = path.join(temp, 'review.mov');
    const reviewOutput = await interact(['--review', '--report', '--max-delay', '0.1', '--output', review],
      [['按 Enter 确认（留空退出）', `"${duplicate}"`], ['Enter 自动分析', 'm'], ['独立参考轨编号', '1'], ['待修轨编号', '2']]);
    assert.doesNotMatch(reviewOutput, /音轨之间的串音关系|Enter 退出/);
    assert.match(reviewOutput, /导出完成[^]*正在校验[^]*已逐字节核对[^]*校验通过/);
    assert.equal(readReport(duplicate, '-2').detection.skipped, true);
    assert(fs.existsSync(review));
    assert.equal(readReport(duplicate, '-2').status, 'repaired');
    assert.equal(readReport(duplicate, '-2').choice.selection, 'manual');
    assert.equal(readReport(duplicate).mode, 'auto');

    const fallback = path.join(temp, 'fallback.mkv');
    const fallbackOutput = await interact([conflict, '--auto', '--manual-fallback', '--report', '--max-delay', '0.1',
      '--output', fallback], [['Enter 自动分析', ''], ['M 手动选轨', 'm'], ['独立参考轨编号', '2'], ['待修轨编号', '3,4'],
      ['Enter 重新选轨', ''], ['独立参考轨编号', '2'], ['待修轨编号', '3']]);
    assert.match(fallbackOutput, /候选参考流 1 → 待修流 3/);
    assert.match(fallbackOutput, /候选参考流 2 → 待修流 3/);
    assert.match(fallbackOutput, /参考轨 2 → 待修轨 4：没有找到重复出现的可靠延迟/);
    const fallbackReport = readReport(conflict, '-2');
    assert.equal(fallbackReport.status, 'repaired');
    assert.deepEqual(fallbackReport.choice, {
      proposal: { reference: 2, targets: [{ target: 3 }] }, selection: 'manual',
    });
    assertSamplesEqual(clean, decode(fallback, 3, temp));

    const manual = path.join(temp, 'manual.mov');
    command(process.execPath, [cli, partial, '--reference', '1', '--targets', '2', '--export',
      '--output', manual, '--max-delay', '0.1']);
    assert(fs.existsSync(manual));

    // Read the published file at the announcement, then simulate an external edit.
    const changed = path.join(temp, 'changed.mov');
    const hook = path.join(temp, 'edit-after-export.cjs');
    fs.writeFileSync(hook, `
      const fs = require('node:fs');
      const log = console.log;
      console.log = (message, ...args) => {
        log(message, ...args);
        if (!String(message).startsWith('导出完成')) return;
        const file = ${JSON.stringify(changed)};
        const data = fs.readFileSync(file);
        require('node:assert/strict')(data.equals(fs.readFileSync(${JSON.stringify(manual)})));
        data[0] ^= 1;
        fs.writeFileSync(file, data);
      };
    `);
    const edited = command(process.execPath, ['--require', hook, cli, partial, '--auto', '--report',
      '--output', changed, '--max-delay', '0.1'], 1);
    assert.match(edited, /校验未通过，请勿继续使用此文件[^]*原封装校验失败/);
    assert.doesNotMatch(edited, /校验通过/);
    assert(fs.existsSync(changed));
    assert.equal(readReport(partial, '-2').status, 'failed');
    assert.equal(readReport(partial, '-2').output, changed);

    // Model OBS replay pre-roll, including a cut inside a PCM packet.
    const replay = path.join(temp, 'replay.mov');
    const bytes = fs.readFileSync(duplicate);
    const movie = boxes(bytes).find((box) => box.type === 'moov');
    const children = (box) => boxes(bytes, box.data, box.end);
    const skip = 20496;
    for (const track of children(movie).filter((box) => box.type === 'trak').slice(1)) {
      const edit = children(children(track).find((box) => box.type === 'edts')).find((box) => box.type === 'elst');
      assert.equal(bytes[edit.data], 0);
      bytes.writeUInt32BE((frames - skip) / 48, edit.data + 8);
      bytes.writeInt32BE(skip, edit.data + 12);
    }
    fs.writeFileSync(replay, bytes);
    command(process.execPath, [cli, replay, '--reference', '1', '--targets', '2', '--export', '--max-delay', '0.1']);
    const visible = decode(repairedName(replay), 2, temp);
    assert.equal(visible.length, (frames - skip) * 16);
    const stored = decode(repairedName(replay), 2, temp, ['-ignore_editlist', '1']);
    const original = decode(duplicate, 2, temp);
    assert(stored.subarray(0, skip * 16).equals(original.subarray(0, skip * 16)));
    assert(stored.subarray(skip * 16).equals(visible));
    assert(!stored.equals(original));
    const remux = path.join(temp, 'remux.mov');
    const remuxOutput = command(process.execPath, [cli, partial, '--reference', '1', '--targets', '2', '--export',
      '--output', remux, '--max-delay', '0.1', '--remux']);
    assert.match(remuxOutput, /重新封装…[^]*导出完成[^]*正在校验[^]*校验通过/);
    assert(fs.existsSync(remux));

    const privateTail = path.join(temp, 'private-tail.mp4');
    const contents = fs.readFileSync(aac);
    const privateBox = boxes(contents).at(-1);
    assert.equal(privateBox.type, 'wvtd');
    contents.writeUInt32BE(0, privateBox.position);
    fs.writeFileSync(privateTail, contents);
    const refused = spawnSync(process.execPath, [cli, privateTail, '--reference', '1', '--targets', '2', '--export',
      '--max-delay', '0.1'], { encoding: 'utf8', windowsHide: true });
    assert.equal(refused.status, 1, refused.stdout + refused.stderr);
    assert.match(refused.stdout + refused.stderr, /无法保留原封装：最后一个区块延伸到文件末尾/);
    assert(!fs.existsSync(repairedName(privateTail)));
    assert(fs.readFileSync(privateTail).equals(contents));
    console.log(`WaveTidy smoke passed. Copy-and-patch, private data, PCM equality, AAC +${improvementDb.toFixed(2)} dB, manual and remux exports.`);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

main().catch((err) => { console.error(err); process.exitCode = 1; });
