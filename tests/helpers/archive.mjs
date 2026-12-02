import { gzipSync } from "node:zlib";
import AdmZip from "adm-zip";

export function zipFiles(entries) {
  const archive = new AdmZip();
  for (const [name, content] of Object.entries(entries)) {
    archive.addFile(name, Buffer.isBuffer(content) ? content : Buffer.from(content));
  }
  return archive.toBuffer();
}

export function readZip(buffer) {
  return new AdmZip(buffer);
}

function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function rarHeader(type, flags, length) {
  const header = Buffer.alloc(length);
  header[2] = type;
  header.writeUInt16LE(flags, 3);
  header.writeUInt16LE(length, 5);
  return header;
}

function sealRarHeader(header) {
  header.writeUInt16LE(crc32(header.subarray(2)) & 0xffff);
  return header;
}

export function rarFiles(entries) {
  // RAR 4 with stored files. No compressor executable is required for these small fixtures.
  const blocks = [
    Buffer.from([0x52, 0x61, 0x72, 0x21, 0x1a, 0x07, 0x00]),
    sealRarHeader(rarHeader(0x73, 0, 13)),
  ];
  for (const [name, content] of Object.entries(entries)) {
    const filename = Buffer.from(name);
    const bytes = Buffer.from(content);
    const header = rarHeader(0x74, 0x8000, 32 + filename.length);
    header.writeUInt32LE(bytes.length, 7);
    header.writeUInt32LE(bytes.length, 11);
    header[15] = 3; // Unix
    header.writeUInt32LE(crc32(bytes), 16);
    header.writeUInt32LE(0x5c210000, 20); // DOS timestamp for 2026-01-01
    header[24] = 20; // Minimum unpacker version 2.0
    header[25] = 0x30; // Store
    header.writeUInt16LE(filename.length, 26);
    header.writeUInt32LE(0o100644, 28);
    filename.copy(header, 32);
    blocks.push(sealRarHeader(header), bytes);
  }
  return Buffer.concat([...blocks, sealRarHeader(rarHeader(0x7b, 0, 7))]);
}

export function smallTarGz() {
  const header = Buffer.alloc(512);
  const content = Buffer.alloc(512);
  content.write("sample");
  header.write("index.js");
  header.write("0000644\0", 100);
  header.write("0000000\0", 108);
  header.write("0000000\0", 116);
  header.write("00000000006\0", 124);
  header.write("00000000000\0", 136);
  header.fill(0x20, 148, 156);
  header.write("0", 156);
  header.write("ustar\0", 257);
  header.write("00", 263);
  const checksum = header.reduce((sum, byte) => sum + byte, 0).toString(8).padStart(6, "0");
  header.write(`${checksum}\0 `, 148);
  return gzipSync(Buffer.concat([header, content, Buffer.alloc(1024)]));
}

export function bufferResponse(request) {
  return request.buffer(true).parse((response, done) => {
    const chunks = [];
    response.on("data", (chunk) => chunks.push(chunk));
    response.once("end", () => done(null, Buffer.concat(chunks)));
  });
}
