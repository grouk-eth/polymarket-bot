// Dukascopy .bi5 files are LZMA "alone" streams. Node has no built-in LZMA, so use the
// system xz tool (present on Ubuntu by default; install with `apt-get install xz-utils`).
'use strict';
const { execFileSync } = require('child_process');
function decompressLzma(buf) {
  return execFileSync('xz', ['--format=lzma', '--decompress', '--stdout'], { input: buf, maxBuffer: 64 * 1024 * 1024 });
}
module.exports = { decompressLzma };
