// 测试辅助：构造 pdf-lib 无法直接生成的边界 PDF（标准安全处理器加密、零页）。
import crypto from 'node:crypto';

export function buildRawPdf(objects) {
  let out = '%PDF-1.4\n%\xE2\xE3\xCF\xD3\n';
  const offsets = [0];
  objects.forEach((o, i) => {
    offsets.push(Buffer.byteLength(out, 'latin1'));
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = Buffer.byteLength(out, 'latin1');
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objects.length; i += 1) out += String(offsets[i]).padStart(10, '0') + ' 00000 n \n';
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

/** 零页 PDF：Catalog → Pages(Kids=[], Count 0)，pdf-lib 与 pdfjs 都能解析。 */
export function makeZeroPagePdf() {
  return buildRawPdf([
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [] /Count 0 >>',
  ]);
}

// PDF 标准安全处理器（V=1 / R=2，40-bit RC4，空用户密码 + 所有者密码）。
// 用于验证各工具对“已加密 PDF”的一致拒绝；不用于任何真实数据。
const PAD = Buffer.from([
  0x28, 0xbf, 0x4e, 0x5e, 0x4e, 0x75, 0x8a, 0x41, 0x64, 0x00, 0x4e, 0x56, 0xff, 0xfa, 0x01, 0x08,
  0x2e, 0x2e, 0x00, 0xb6, 0xd0, 0x68, 0x3e, 0x80, 0x2f, 0x0c, 0xa9, 0xfe, 0x64, 0x53, 0x69, 0x7a,
]);

function rc4(key, data) {
  const S = new Uint8Array(256);
  for (let i = 0; i < 256; i += 1) S[i] = i;
  let j = 0;
  for (let i = 0; i < 256; i += 1) {
    j = (j + S[i] + key[i % key.length]) & 255;
    [S[i], S[j]] = [S[j], S[i]];
  }
  const out = Buffer.alloc(data.length);
  let i = 0;
  j = 0;
  for (let k = 0; k < data.length; k += 1) {
    i = (i + 1) & 255;
    j = (j + S[i]) & 255;
    [S[i], S[j]] = [S[j], S[i]];
    out[k] = data[k] ^ S[(S[i] + S[j]) & 255];
  }
  return out;
}

const md5 = (buf) => crypto.createHash('md5').update(buf).digest();
function padPw(pw) {
  const b = Buffer.from(pw, 'latin1');
  return b.length >= 32 ? b.subarray(0, 32) : Buffer.concat([b, PAD.subarray(0, 32 - b.length)]);
}

/** RC4-40 加密的 2 页 PDF（空用户密码，能用空密码被 pdfjs 打开）。 */
export function makeEncryptedPdf({ pages = 2 } = {}) {
  const userPw = '';
  const ownerPw = 'zhijian-fixture-owner';
  const fileId = Buffer.from('0123456789abcdef0123456789abcdef', 'hex');
  const P = -4;
  const O = rc4(md5(padPw(ownerPw)).subarray(0, 5), padPw(userPw));
  const pBuf = Buffer.alloc(4);
  pBuf.writeInt32LE(P, 0);
  const key = md5(Buffer.concat([padPw(userPw), O, pBuf, fileId])).subarray(0, 5);
  const U = rc4(key, PAD);
  const objKey = (n) => {
    const b = Buffer.alloc(5);
    b.writeUIntLE(n, 0, 3);
    b.writeUInt16LE(0, 3);
    return md5(Buffer.concat([key, b])).subarray(0, 16);
  };
  const encStr = (n, s) => `<${rc4(objKey(n), Buffer.from(s, 'latin1')).toString('hex')}>`;

  const pageIds = [];
  const objects = [null, null, null, null, null]; // 1 catalog, 2 pages, 5 font, 6 encrypt
  let nextPage = 3; // 页对象 3,4,5…
  let nextContent = 7; // 内容流从 7 开始（避开 6 号 Encrypt 对象）
  for (let p = 0; p < pages; p += 1) {
    const pageNo = nextPage;
    const contentNo = nextContent;
    nextPage += 1;
    nextContent += 1;
    pageIds.push(pageNo);
    objects[pageNo - 1] = `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Resources << /Font << /F1 5 0 R >> >> /Contents ${contentNo} 0 R >>`;
    // 内容流整体按对象密钥加密；流内的文本字面量是明文。
    const streamText = `BT /F1 24 Tf 40 100 Td (Encrypted page ${p + 1}) Tj ET`;
    const enc = rc4(objKey(contentNo), Buffer.from(streamText, 'latin1'));
    objects[contentNo - 1] = Buffer.concat([
      Buffer.from(`<< /Length ${enc.length} >>\nstream\n`, 'latin1'),
      enc,
      Buffer.from('\nendstream', 'latin1'),
    ]);
  }
  objects[0] = '<< /Type /Catalog /Pages 2 0 R >>';
  objects[1] = `<< /Type /Pages /Kids [${pageIds.map((n) => `${n} 0 R`).join(' ')}] /Count ${pages} >>`;
  objects[4] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>';
  objects[5] = `<< /Filter /Standard /V 1 /R 2 /O <${O.toString('hex')}> /U <${U.toString('hex')}> /P ${P} >>`;

  let out = Buffer.from('%PDF-1.4\n%\xE2\xE3\xCF\xD3\n', 'latin1');
  const offsets = [0];
  objects.forEach((o, i) => {
    offsets.push(out.length);
    const body = Buffer.isBuffer(o) ? o : Buffer.from(o, 'latin1');
    out = Buffer.concat([out, Buffer.from(`${i + 1} 0 obj\n`, 'latin1'), body, Buffer.from('\nendobj\n', 'latin1')]);
  });
  const xref = out.length;
  let tail = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objects.length; i += 1) tail += String(offsets[i]).padStart(10, '0') + ' 00000 n \n';
  tail += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R /Encrypt 6 0 R /ID [<${fileId.toString('hex')}> <${fileId.toString('hex')}>] >>\nstartxref\n${xref}\n%%EOF\n`;
  out = Buffer.concat([out, Buffer.from(tail, 'latin1')]);
  return out;
}
