'use strict';
/**
 * A picture as Codes keeps it: only what draws it. A phone's screenshot or photo can say where and when it was taken
 * (EXIF with its location, XMP, a PNG's text), so all of that is taken out here, whatever sent the picture, before Media
 * gets the bytes. The kind of file is read from the bytes, and a file that does not hold together as one is refused.
 *
 *   bare(bytes, mime) → the bytes without what does not draw the picture | null when they are not a whole file of that kind
 */
const PNG_KEEP = new Set(['IHDR', 'PLTE', 'IDAT', 'IEND', 'tRNS', 'gAMA', 'cHRM', 'sRGB', 'iCCP', 'sBIT', 'pHYs', 'bKGD']);
// A JPEG's frame, tables and scans, JFIF (APP0), its colour profile (APP2) and Adobe's colour note (APP14); never APP1 (EXIF, XMP), the other APPs or a comment.
const jpegKeeps = (m) => (m >= 0xc0 && m <= 0xcf) || m === 0xdb || m === 0xdd || m === 0xda || m === 0xe0 || m === 0xe2 || m === 0xee;

function png(b) {
    if (b.length < 8 || b.toString('hex', 0, 8) !== '89504e470d0a1a0a') return null;
    const out = [b.subarray(0, 8)];
    for (let i = 8; ;) {
        if (i + 12 > b.length) return null;
        const type = b.toString('latin1', i + 4, i + 8), end = i + 12 + b.readUInt32BE(i);
        if (end > b.length) return null;
        if (PNG_KEEP.has(type)) out.push(b.subarray(i, end));
        if (type === 'IEND') return Buffer.concat(out);
        i = end;
    }
}

function jpeg(b) {
    if (b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8) return null;
    const out = [b.subarray(0, 2)];
    for (let i = 2; ;) {
        if (b[i] !== 0xff) return null;
        while (b[i + 1] === 0xff) i++;
        const m = b[i + 1];
        if (m === undefined) return null;
        if (m === 0xd9) { out.push(Buffer.from([0xff, 0xd9])); return Buffer.concat(out); }
        if ((m >= 0xd0 && m <= 0xd7) || m === 0x01) { out.push(b.subarray(i, i + 2)); i += 2; continue; }
        if (i + 4 > b.length || b.readUInt16BE(i + 2) < 2) return null;
        const end = i + 2 + b.readUInt16BE(i + 2);
        if (end > b.length) return null;
        if (jpegKeeps(m)) out.push(b.subarray(i, end));
        i = end;
        if (m === 0xda) {   // the scan's data, up to the next marker that is neither a stuffed byte nor a restart
            let j = i;
            while (j + 1 < b.length && !(b[j] === 0xff && b[j + 1] !== 0 && !(b[j + 1] >= 0xd0 && b[j + 1] <= 0xd7))) j++;
            if (j + 1 >= b.length) return null;
            out.push(b.subarray(i, j));
            i = j;
        }
    }
}

function webp(b) {
    if (b.length < 20 || b.toString('latin1', 0, 4) !== 'RIFF' || b.toString('latin1', 8, 12) !== 'WEBP') return null;
    const size = b.readUInt32LE(4) + 8, out = [];
    if (size > b.length) return null;
    for (let i = 12; i < size;) {
        if (i + 8 > size) return null;
        const type = b.toString('latin1', i, i + 4), len = b.readUInt32LE(i + 4), end = i + 8 + len + (len & 1);
        if (end > size) return null;
        if (type !== 'EXIF' && type !== 'XMP ') {
            const chunk = Buffer.from(b.subarray(i, end));
            if (type === 'VP8X' && len >= 1) chunk[8] &= ~0x0c;   // and the header no longer says it has them
            out.push(chunk);
        }
        i = end;
    }
    if (!out.length) return null;
    const body = Buffer.concat(out), head = Buffer.from('RIFF\0\0\0\0WEBP', 'latin1');
    head.writeUInt32LE(body.length + 4, 4);
    return Buffer.concat([head, body]);
}

const KINDS = { 'image/png': png, 'image/jpeg': jpeg, 'image/webp': webp };
function bare(bytes, mime) {
    return Buffer.isBuffer(bytes) && Object.hasOwn(KINDS, mime) ? KINDS[mime](bytes) : null;
}

module.exports = { bare };
