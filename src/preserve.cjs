'use strict';

const fs = require('node:fs');
const { createHash } = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');

function requireLayout(condition, message) {
  if (!condition) throw new Error(`无法保留原封装：${message}`);
}

function readAt(fd, buffer, position) {
  let done = 0;
  while (done < buffer.length) {
    const length = fs.readSync(fd, buffer, done, buffer.length - done, position + done);
    if (!length) throw new Error('读取媒体数据不完整');
    done += length;
  }
  return buffer;
}

function bytesAt(fd, position, length) {
  return readAt(fd, Buffer.allocUnsafe(length), position);
}

function writeAt(fd, bytes, position) {
  let done = 0;
  while (done < bytes.length) {
    const length = fs.writeSync(fd, bytes, done, bytes.length - done, position + done);
    if (!length) throw new Error('写入媒体数据不完整');
    done += length;
  }
}

function field(value, width) {
  const bytes = Buffer.alloc(width);
  if (width === 8) bytes.writeBigUInt64BE(BigInt(value));
  else bytes.writeUInt32BE(value);
  return bytes;
}

function number64(bytes, pos) {
  const number = Number(bytes.readBigUInt64BE(pos));
  requireLayout(Number.isSafeInteger(number), '文件偏移超出可精确表示的范围');
  return number;
}

function boxes(read, start, end) {
  const result = [];
  for (let pos = start; pos < end;) {
    requireLayout(end - pos >= 8, 'MOV/MP4 区块头不完整');
    const header = read(pos, 8);
    const shortSize = header.readUInt32BE();
    const type = header.toString('latin1', 4, 8);
    const headerSize = (shortSize === 1 ? 16 : 8) + (type === 'uuid' ? 16 : 0);
    const size = shortSize === 1 ? number64(read(pos + 8, 8), 0) : shortSize || end - pos;
    requireLayout(size >= headerSize && size <= end - pos, `MOV/MP4 区块 ${type} 的长度无效`);
    result.push({ type, pos, start: pos + headerSize, end: pos + size, toEnd: shortSize === 0 });
    pos += size;
  }
  return result;
}

function one(elements, ...types) {
  const matches = elements.filter((element) => types.includes(element.type));
  requireLayout(matches.length === 1, `需要一个 ${types.join(' / ')} 区块`);
  return matches[0];
}

function requireBody(box, length) {
  requireLayout(box.end - box.start >= length, `MOV/MP4 区块 ${box.type} 的数据不完整`);
}

function movieLayout(fd, size) {
  const top = boxes((at, length) => bytesAt(fd, at, length), 0, size);
  requireLayout(!top.some((box) => box.type === 'moof'), '暂不支持分片 MOV/MP4 的样本索引');
  const media = top.filter((box) => box.type === 'mdat');
  requireLayout(media.length > 0, '找不到本地媒体数据区');
  const moov = one(top, 'moov');
  const movie = bytesAt(fd, moov.start, moov.end - moov.start);
  const read = (at, length) => movie.subarray(at, at + length);
  const children = (box) => boxes(read, box.start, box.end);
  const tracks = new Map();
  for (const trak of boxes(read, 0, movie.length).filter((box) => box.type === 'trak')) {
    const track = children(trak);
    const header = one(track, 'tkhd');
    requireBody(header, 16);
    const version = movie[header.start];
    requireLayout(version === 0 || version === 1, '无法识别轨道头版本');
    if (version === 1) requireBody(header, 24);
    const id = movie.readUInt32BE(header.start + (version === 0 ? 12 : 20));
    requireLayout(!tracks.has(id), 'MOV/MP4 轨道 ID 重复');
    const mdia = children(one(track, 'mdia'));
    const minf = children(one(mdia, 'minf'));
    const sample = children(one(minf, 'stbl'));
    const description = one(sample, 'stsd');
    const reference = one(children(one(minf, 'dinf')), 'dref');
    requireBody(description, 8);
    requireBody(reference, 8);
    const entries = boxes(read, description.start + 8, description.end);
    const refs = boxes(read, reference.start + 8, reference.end);
    requireLayout(entries.length === movie.readUInt32BE(description.start + 4)
      && refs.length === movie.readUInt32BE(reference.start + 4), '样本描述或数据引用的条目数无效');
    const local = entries.map((entry) => {
      requireBody(entry, 8);
      const ref = refs[movie.readUInt16BE(entry.start + 6) - 1];
      requireLayout(ref, '样本描述找不到数据引用');
      requireBody(ref, 4);
      return Boolean(movie.readUInt32BE(ref.start) & 1);
    });
    const sizes = one(sample, 'stsz', 'stz2');
    requireBody(sizes, 12);
    const compact = sizes.type === 'stz2';
    const bits = compact ? movie[sizes.start + 7] : 32;
    const fixedSize = compact ? 0 : movie.readUInt32BE(sizes.start + 4);
    const sampleCount = movie.readUInt32BE(sizes.start + 8);
    const sizesStart = sizes.start + 12;
    requireLayout([4, 8, 16, 32].includes(bits) && (!compact || bits !== 32), '样本大小表格式不受支持');
    requireLayout(sizesStart + (fixedSize ? 0 : Math.ceil(sampleCount * bits / 8)) === sizes.end, '样本大小表长度无效');
    const sizeOf = (index) => {
      if (fixedSize) return fixedSize;
      if (bits === 32) return movie.readUInt32BE(sizesStart + index * 4);
      if (bits === 16) return movie.readUInt16BE(sizesStart + index * 2);
      if (bits === 8) return movie[sizesStart + index];
      return (movie[sizesStart + Math.floor(index / 2)] >> (index % 2 ? 0 : 4)) & 0xf;
    };
    const table = one(sample, 'stco', 'co64');
    requireBody(table, 8);
    const width = table.type === 'co64' ? 8 : 4;
    const chunkCount = movie.readUInt32BE(table.start + 4);
    const offsetsStart = table.start + 8;
    const groups = one(sample, 'stsc');
    requireBody(groups, 8);
    const groupCount = movie.readUInt32BE(groups.start + 4);
    const groupsStart = groups.start + 8;
    requireLayout(offsetsStart + chunkCount * width === table.end && groupsStart + groupCount * 12 === groups.end,
      '媒体块索引长度无效');
    const changes = Array.from({ length: groupCount }, (_, i) => {
      const at = groupsStart + 12 * i;
      return [movie.readUInt32BE(at), movie.readUInt32BE(at + 4), movie.readUInt32BE(at + 8)];
    });
    requireLayout(chunkCount === 0 ? groupCount === 0 : changes[0]?.[0] === 1, '媒体块索引缺少起点');
    changes.forEach(([chunk, count, entry], i) => {
      requireLayout(chunk > (changes[i - 1]?.[0] || 0) && chunk <= chunkCount && count > 0
        && entry >= 1 && entry <= local.length, '媒体块索引条目无效');
    });
    let index = 0, group = 0;
    const chunks = Array.from({ length: chunkCount }, (_, i) => {
      if (changes[group + 1]?.[0] === i + 1) group++;
      const [, count, entry] = changes[group];
      const first = index;
      index += count;
      requireLayout(index <= sampleCount, '媒体块的样本数超出索引范围');
      let length = fixedSize * count;
      if (!fixedSize) for (let sample = first; sample < index; sample++) length += sizeOf(sample);
      const offsetField = offsetsStart + i * width;
      const at = width === 8 ? number64(movie, offsetField) : movie.readUInt32BE(offsetField);
      requireLayout(!local[entry - 1] || media.some((range) => at >= range.start && at + length <= range.end),
        '本地媒体块超出媒体数据区');
      return { first, length, at, count, offsetField: moov.start + offsetField, local: local[entry - 1] };
    });
    requireLayout(index === sampleCount, '样本表和媒体块索引的总样本数不同');
    const timing = one(sample, 'stts');
    requireBody(timing, 8);
    requireLayout(timing.start + 8 + movie.readUInt32BE(timing.start + 4) * 8 === timing.end, '样本时间表长度无效');
    function pcmLeadIn() {
      const edit = one(children(one(track, 'edts')), 'elst');
      const header = one(mdia, 'mdhd');
      requireBody(edit, 20);
      requireBody(header, 16);
      const wide = movie[edit.start] === 1;
      const scaleAt = header.start + (movie[header.start] === 1 ? 20 : 12);
      requireLayout(movie[edit.start] <= 1 && movie[header.start] <= 1 && scaleAt + 4 <= header.end
        && edit.end - edit.start === (wide ? 28 : 20) && movie.readUInt32BE(edit.start + 4) === 1
        && movie.readInt32BE(edit.end - 4) === 65536, 'PCM 编辑列表需要单段正常速度播放');
      const start = wide ? Number(movie.readBigInt64BE(edit.start + 16)) : movie.readInt32BE(edit.start + 12);
      return { start, scale: movie.readUInt32BE(scaleAt) };
    }
    tracks.set(id, { chunks, entries, sampleCount, width, sizeOf, fixedSize, compact, pcmLeadIn,
      sizeTable: moov.start + sizesStart, timing: movie.subarray(timing.start, timing.end) });
  }
  return { tracks, last: top.at(-1) };
}

function moviePatches(source, size, tracks) {
  const layout = movieLayout(source, size);
  const patches = [];
  const openMedia = layout.last.toEnd && layout.last.type === 'mdat';
  const appendStart = size + (openMedia ? 0 : 16);
  let appendAt = appendStart;
  const occupied = [];
  const targetIds = new Set(tracks.map(({ stream }) => Number(stream.id)));
  for (const [id, track] of layout.tracks) {
    for (const chunk of track.chunks) {
      if (chunk.local && chunk.length) occupied.push({ at: chunk.at, length: chunk.length, target: targetIds.has(id) });
    }
  }
  occupied.sort((a, b) => a.at - b.at);
  let end = 0, targetEnd = 0;
  for (const chunk of occupied) {
    requireLayout(chunk.target ? chunk.at >= end : chunk.at >= targetEnd, '目标音轨与其他样本共用文件字节');
    end = Math.max(end, chunk.at + chunk.length);
    if (chunk.target) targetEnd = chunk.at + chunk.length;
  }
  for (const replacement of tracks) {
    const { stream, file, frameBytes, count } = replacement;
    const track = layout.tracks.get(Number(stream.id));
    requireLayout(track?.chunks.length && track.entries.length === 1 && track.chunks.every((chunk) => chunk.local),
      `流 ${stream.index} 缺少可定位的本地样本`);
    if (frameBytes) {
      // OBS replay files can keep pre-roll in mdat that the decoder skips via elst.
      const stored = track.chunks.reduce((sum, chunk) => sum + chunk.length, 0);
      let skip = stored - frameBytes * count;
      if (skip !== 0) {
        const { start, scale } = track.pcmLeadIn();
        const { timing, sampleCount } = track;
        requireLayout(start > 0 && scale === Number(stream.sample_rate) && track.fixedSize === frameBytes
          && timing.length === 16 && timing.readUInt32BE(8) === sampleCount && timing.readUInt32BE(12) === 1
          && start + count === sampleCount, `流 ${stream.index} 的 PCM 样本数量与编辑列表无法对应`);
      }
      let from = 0;
      for (const chunk of track.chunks) {
        requireLayout(chunk.length > 0 && chunk.length % frameBytes === 0, `流 ${stream.index} 的 PCM 块没有完整的采样帧`);
        const offset = Math.min(skip, chunk.length);
        skip -= offset;
        const length = chunk.length - offset;
        if (!length) continue;
        patches.push({ at: chunk.at + offset, length, file, from, kind: 'audio' });
        from += length;
      }
      requireLayout(from === frameBytes * count && from === fs.statSync(file).size,
        `流 ${stream.index} 的 PCM 样本数量无法对应`);
      continue;
    }
    const fd = fs.openSync(file, 'r');
    let encoded;
    try {
      const { tracks: encodedTracks } = movieLayout(fd, fs.fstatSync(fd).size);
      requireLayout(encodedTracks.size === 1, '临时 AAC 文件轨道数异常');
      [encoded] = encodedTracks.values();
    } finally { fs.closeSync(fd); }
    requireLayout(encoded.sampleCount === track.sampleCount && encoded.timing.equals(track.timing)
      && encoded.chunks.every((chunk) => chunk.local), `流 ${stream.index} 的 AAC 帧数或时长无法沿用原时间轴`);
    let chunkIndex = 0, bytesUsed = 0;
    for (const chunk of track.chunks) {
      let length = 0;
      for (let i = chunk.first; i < chunk.first + chunk.count; i++) {
        const size = encoded.sizeOf(i);
        requireLayout(size > 0, `流 ${stream.index} 出现空的 AAC 帧`);
        length += size;
        if (size === track.sizeOf(i)) continue;
        requireLayout(!track.compact && !track.fixedSize, `流 ${stream.index} 样本大小表需要改变结构`);
        patches.push({ at: track.sizeTable + 4 * i, bytes: field(size, 4), length: 4, kind: 'index' });
      }
      let at = chunk.at;
      if (length > chunk.length) {
        requireLayout(!layout.last.toEnd || openMedia, '最后一个区块延伸到文件末尾，无法追加独立媒体数据区');
        at = appendAt;
        appendAt += length;
        requireLayout(track.width === 8 || at <= 0xffffffff, '新音频偏移超出原 32 位索引范围');
        patches.push({ at: chunk.offsetField, bytes: field(at, track.width), length: track.width, kind: 'index' });
      }
      let remaining = length;
      while (remaining > 0) {
        const input = encoded.chunks[chunkIndex];
        requireLayout(input && input.length > bytesUsed, '临时 AAC 数据长度与索引不符');
        const take = Math.min(remaining, input.length - bytesUsed);
        patches.push({ at, length: take, file, from: input.at + bytesUsed, kind: 'audio' });
        bytesUsed += take;
        at += take;
        remaining -= take;
        if (bytesUsed === input.length) { chunkIndex++; bytesUsed = 0; }
      }
    }
    requireLayout(chunkIndex === encoded.chunks.length, '临时 AAC 留有未映射的数据');
  }
  if (!openMedia && appendAt > appendStart) {
    const bytes = Buffer.alloc(16);
    bytes.writeUInt32BE(1);
    bytes.write('mdat', 4, 'ascii');
    bytes.writeBigUInt64BE(BigInt(appendAt - size), 8);
    patches.push({ at: size, bytes, length: bytes.length, kind: 'index' });
  }
  return { patches, checksums: [], size: appendAt > appendStart ? appendAt : size };
}

function vint(header, at, keepMarker = false) {
  let width = 1, mask = 0x80;
  while (mask && !(header[at] & mask)) { width++; mask >>= 1; }
  requireLayout(mask && at + width <= header.length, '无法读取 Matroska 元素头');
  let value = BigInt(keepMarker ? header[at] : header[at] & (mask - 1));
  for (let i = 1; i < width; i++) value = (value << 8n) | BigInt(header[at + i]);
  if (!keepMarker && value === (1n << BigInt(7 * width)) - 1n) return { width, value: null };
  requireLayout(value <= BigInt(Number.MAX_SAFE_INTEGER), 'Matroska 长度超出可精确表示的范围');
  return { width, value: Number(value) };
}

function ebmlElements(fd, start, end, allowSegment = false) {
  const list = [];
  for (let pos = start; pos < end;) {
    const header = bytesAt(fd, pos, Math.min(12, end - pos));
    const id = vint(header, 0, true);
    requireLayout(id.width <= 4, 'Matroska 元素 ID 长度无效');
    const length = vint(header, id.width);
    const data = pos + id.width + length.width;
    requireLayout(length.value !== null || (allowSegment && id.value === 0x18538067), '暂不支持这个未知长度的 Matroska 元素');
    const stop = length.value === null ? end : data + length.value;
    requireLayout(stop <= end, 'Matroska 元素超出父区块');
    list.push({ type: id.value, pos, start: data, end: stop });
    pos = stop;
  }
  return list;
}

const crcTable = Uint32Array.from({ length: 256 }, (_, value) => {
  for (let bit = 0; bit < 8; bit++) value = (value >>> 1) ^ (value & 1 ? 0xedb88320 : 0);
  return value;
});

function crc32(fd, parent, crc) {
  let value = 0xffffffff;
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  for (const [start, end] of [[parent.start, crc.pos], [crc.end, parent.end]]) {
    for (let at = start; at < end;) {
      const bytes = readAt(fd, buffer.subarray(0, Math.min(buffer.length, end - at)), at);
      for (const byte of bytes) value = (value >>> 8) ^ crcTable[(value ^ byte) & 0xff];
      at += bytes.length;
    }
  }
  return (value ^ 0xffffffff) >>> 0;
}

function matroskaPatches(fd, size, tracks, packets) {
  const byIndex = new Map(tracks.map((track) => [track.stream.index, { ...track, from: 0 }]));
  const blocks = new Map();
  for (const packet of packets) {
    const audio = byIndex.get(packet.index);
    requireLayout(audio && Number.isSafeInteger(packet.pos) && Number.isSafeInteger(packet.size)
      && packet.pos >= 0 && packet.size > 0 && packet.size % audio.frameBytes === 0 && packet.hash,
    'Matroska 音频包无法映射到定长 PCM 样本');
    if (!blocks.has(packet.pos)) blocks.set(packet.pos, []);
    blocks.get(packet.pos).push({ ...packet, file: audio.file, from: audio.from });
    audio.from += packet.size;
  }
  for (const track of byIndex.values()) {
    requireLayout(track.from === track.frameBytes * track.count && track.from === fs.statSync(track.file).size,
      `流 ${track.stream.index} 的 PCM 样本不能与原音频块一一对应`);
  }
  const patches = [], checksums = [];
  function scan(parent, childType, visit) {
    const before = patches.length;
    const children = ebmlElements(fd, parent.start, parent.end);
    for (const child of children) {
      if (child.type === childType) visit(child);
      if (child.type === 0xa0 && childType === 0xa3) scan(child, 0xa1, visit);
    }
    if (patches.length === before) return;
    const crc = children.find((child) => child.type === 0xbf);
    if (!crc) return;
    requireLayout(crc === children[0] && crc.end - crc.start === 4
      && children.filter((child) => child.type === 0xbf).length === 1, 'Matroska 校验字段位置或大小无效');
    requireLayout(bytesAt(fd, crc.start, 4).readUInt32LE() === crc32(fd, parent, crc), '源 Matroska 区块 CRC-32 无效');
    checksums.push({ parent, crc });
  }
  function patchBlock(block) {
    const parts = blocks.get(block.start);
    if (!parts) return;
    const header = bytesAt(fd, block.start, Math.min(12, block.end - block.start));
    const number = vint(header, 0);
    const flags = header[number.width + 2];
    const laced = flags & 6;
    const headSize = number.width + 3;
    const payload = parts.reduce((total, part) => total + part.size, 0);
    let at = block.end - payload;
    requireLayout(number.value > 0 && flags !== undefined && (laced
      ? header[headSize] + 1 === parts.length && at > block.start + headSize
      : parts.length === 1 && at === block.start + headSize), '无法定位 Matroska 音频块中的帧边界');
    for (const part of parts) {
      const hash = createHash('sha256').update(bytesAt(fd, at, part.size)).digest('hex');
      requireLayout(part.hash.toLowerCase() === `sha256:${hash}`, 'Matroska 包与磁盘上的样本字节不同');
      patches.push({ at, length: part.size, file: part.file, from: part.from, kind: 'audio' });
      at += part.size;
    }
    blocks.delete(block.start);
  }
  for (const segment of ebmlElements(fd, 0, size, true).filter((element) => element.type === 0x18538067)) {
    scan(segment, 0x1f43b675, (cluster) => scan(cluster, 0xa3, patchBlock));
  }
  requireLayout(blocks.size === 0 && patches.length > 0, '找不到目标音轨的全部 Matroska 音频块');
  return { patches, checksums, size };
}

function sameFileVersion(before, after) {
  return ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'].every((key) => before[key] === after[key]);
}

function verifyCopy(sourcePath, destinationPath, originalSize, patches) {
  const buffers = [Buffer.allocUnsafe(1024 * 1024), Buffer.allocUnsafe(1024 * 1024)];
  function equalBetween(start, end) {
    for (let at = start; at < end;) {
      const size = Math.min(buffers[0].length, end - at);
      const a = readAt(source, buffers[0].subarray(0, size), at);
      const b = readAt(destination, buffers[1].subarray(0, size), at);
      if (!a.equals(b)) throw new Error(`原封装校验失败：允许写入范围外的字节发生变化（偏移 ${at}）`);
      at += size;
    }
  }
  const source = fs.openSync(sourcePath, 'r');
  let destination;
  try {
    destination = fs.openSync(destinationPath, 'r');
    let position = 0;
    for (const patch of patches) {
      if (patch.at >= originalSize) break;
      equalBetween(position, patch.at);
      position = patch.at + patch.length;
    }
    equalBetween(position, originalSize);
  } finally {
    if (destination !== undefined) fs.closeSync(destination);
    fs.closeSync(source);
  }
}

function preserveCopy(sourcePath, destination, tracks, packets, sourceVersion) {
  const source = fs.openSync(sourcePath, 'r');
  const files = new Map();
  let output;
  try {
    const version = fs.fstatSync(source, { bigint: true });
    requireLayout(sameFileVersion(sourceVersion, version), '源文件在分析过程中发生变化');
    const size = fs.fstatSync(source).size;
    const plan = packets ? matroskaPatches(source, size, tracks, packets) : moviePatches(source, size, tracks);
    const ordered = [...plan.patches, ...plan.checksums.map(({ crc }) => ({ at: crc.start, length: 4, kind: 'checksum' }))]
      .sort((a, b) => a.at - b.at);
    let end = 0;
    for (const patch of ordered) {
      requireLayout(patch.at >= end && patch.length > 0 && !(patch.at < size && patch.at + patch.length > size)
        && (patch.at < size || patch.at === Math.max(size, end)), '导出的写入范围交叠或越界');
      end = patch.at + patch.length;
    }
    requireLayout(end <= plan.size && (plan.size === size || end === plan.size), '追加的数据长度与索引不同');
    fs.copyFileSync(sourcePath, destination, fs.constants.COPYFILE_EXCL);
    output = fs.openSync(destination, 'r+');
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    for (const patch of ordered) {
      if (patch.kind === 'checksum') continue;
      if (patch.bytes) { writeAt(output, patch.bytes, patch.at); continue; }
      if (!files.has(patch.file)) files.set(patch.file, fs.openSync(patch.file, 'r'));
      for (let offset = 0; offset < patch.length;) {
        const chunk = buffer.subarray(0, Math.min(buffer.length, patch.length - offset));
        readAt(files.get(patch.file), chunk, patch.from + offset);
        writeAt(output, chunk, patch.at + offset);
        offset += chunk.length;
      }
    }
    for (const { parent, crc } of plan.checksums) {
      const bytes = Buffer.alloc(4);
      bytes.writeUInt32LE(crc32(output, parent, crc));
      writeAt(output, bytes, crc.start);
    }
    requireLayout(fs.fstatSync(output).size === plan.size, '输出大小与局部写入计划不同');
    requireLayout(sameFileVersion(version, fs.statSync(sourcePath, { bigint: true })), '源文件在导出过程中发生变化');
    const container = {
      mode: 'copy-patch',
      originalBytes: size,
      appendedBytes: plan.size - size,
      audioByteRanges: ordered.filter((patch) => patch.kind === 'audio' && patch.at < size).length,
      indexByteRanges: ordered.filter((patch) => patch.kind === 'index' && patch.at < size).length,
      checksumFields: plan.checksums.length,
    };
    return { container, verifyBytes: (file) => verifyCopy(sourcePath, file, size, ordered) };
  } finally {
    for (const fd of files.values()) fs.closeSync(fd);
    if (output !== undefined) fs.closeSync(output);
    fs.closeSync(source);
  }
}

module.exports = { preserveCopy, sameFileVersion };
