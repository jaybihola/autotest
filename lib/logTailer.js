import fs from 'node:fs';

// Byte-offset-based tailing: poll-until-match rather than stream-forever, since that's all
// autotest needs — simpler than a general-purpose log-following tool.

function getEOF(logFile) {
  try {
    return fs.statSync(logFile).size;
  } catch {
    return 0;
  }
}

function readNewLines(logFile, fromOffset) {
  let size;
  try {
    size = fs.statSync(logFile).size;
  } catch {
    return { lines: [], newOffset: fromOffset };
  }
  if (size <= fromOffset) {
    return { lines: [], newOffset: fromOffset };
  }

  const length = size - fromOffset;
  const buffer = Buffer.alloc(length);
  const fd = fs.openSync(logFile, 'r');
  try {
    fs.readSync(fd, buffer, 0, length, fromOffset);
  } finally {
    fs.closeSync(fd);
  }

  const text = buffer.toString('utf8');
  const lines = text.split('\n').filter((line) => line.length > 0);
  return { lines, newOffset: size };
}

export { getEOF, readNewLines };
