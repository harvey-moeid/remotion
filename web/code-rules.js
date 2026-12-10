// Aturan aset dan jaringan untuk kode kustom: SATU sumber untuk dua pemakai.
//   - worker/src/index.ts : penjaga akhir (permintaan render ditolak bila ada isu)
//   - web/code-check.js   : umpan balik cepat di browser sebelum permintaan dikirim
// Dengan begitu daftar host, batas ukuran, dan aturan <Img>/<Audio>/URL tidak bisa berbeda antara
// browser dan Worker. File ini murni JS tanpa dependensi (web/ statis, tanpa build step); Worker
// mengimpornya lewat bundler bawaan Wrangler.
//
// Catatan: ini pagar pengaman berbasis pola teks, BUKAN sandbox. Pembatas sebenarnya adalah
// ACCESS_CODE dan UPLOAD_TOKEN yang tidak diberikan ke langkah render (lihat render.yml).
// Repo ini publik dan menit GitHub Actions tidak dibatasi, jadi aturan di sini hanya memblokir pola
// yang benar-benar memicu permintaan jaringan atau pasti gagal; URL sebagai teks biasa tidak diblokir.

export const MAX_CODE_CHARS = 100000;
export const MAX_PROPS_CHARS = 20000;
export const MAX_IMAGE_URL_LENGTH = 2048;
// Host gambar eksternal yang boleh dipakai. Ubah di sini saja; prompt di web/prompts/ ikut diperbarui manual.
export const ALLOWED_IMAGE_HOSTS = ['images.unsplash.com', 'images.pexels.com', 'cdn.pixabay.com'];

/**
 * Host harus persis cocok allowlist, jadi IP, localhost, dan host lain otomatis gagal.
 * @param {unknown} value
 * @returns {boolean}
 */
export function isAllowedImageUrl(value) {
  if (typeof value !== 'string' || !value || value.length > MAX_IMAGE_URL_LENGTH) return false;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && ALLOWED_IMAGE_HOSTS.includes(url.hostname.toLowerCase());
  } catch {
    return false;
  }
}

// ---- Pemindai tag JSX ------------------------------------------------------------------------
// Regex /<Img\b([^>]*)>/ berhenti di '>' pertama, termasuk '>' pada "=>" di dalam onError={() => ...}.
// Pemindai ini menghitung kurung kurawal seimbang dan melewati string/template di dalamnya,
// sehingga atribut sesudah onError tetap terbaca. Tag yang tidak bisa dibaca dianggap error (fail-closed).

// Lewati string yang dibuka di indeks i; kembalikan indeks setelah tanda kutip penutup.
// Di dalam {...} string tidak boleh melewati baris; nilai atribut JSX boleh (allowNewline).
function skipQuoted(code, i, allowNewline) {
  const quote = code[i];
  let j = i + 1;
  while (j < code.length && code[j] !== quote) {
    if (!allowNewline && code[j] === '\n') return j;
    if (code[j] === '\\') j++;
    j++;
  }
  return Math.min(j + 1, code.length);
}

function skipTemplate(code, i) {
  let j = i + 1;
  while (j < code.length) {
    const ch = code[j];
    if (ch === '\\') {
      j += 2;
      continue;
    }
    if (ch === '`') return j + 1;
    if (ch === '$' && code[j + 1] === '{') {
      j = skipBraces(code, j + 1);
      continue;
    }
    j++;
  }
  return code.length;
}

// i menunjuk '{'; kembalikan indeks setelah '}' pasangannya (atau code.length bila tidak ditemukan).
function skipBraces(code, i) {
  let depth = 0;
  let j = i;
  while (j < code.length) {
    const ch = code[j];
    if (ch === '"' || ch === "'") {
      j = skipQuoted(code, j, false);
      continue;
    }
    if (ch === '`') {
      j = skipTemplate(code, j);
      continue;
    }
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return j + 1;
    }
    j++;
  }
  return code.length;
}

const isSpace = (ch) => ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r';
const ATTR_NAME_RE = /[A-Za-z_$][\w$:.-]*/y;

/**
 * Baca atribut tingkat atas sebuah tag. `from` = indeks tepat setelah nama tag.
 * Mengembalikan null bila tag tidak lengkap atau bentuknya tidak didukung.
 * @param {string} code
 * @param {number} from
 * @returns {{attrs: Array<{name: string, kind: string, value: string, valueStart: number, valueEnd: number}>, end: number} | null}
 */
function readAttributes(code, from) {
  const n = code.length;
  const attrs = [];
  let i = from;
  while (i < n) {
    while (i < n && isSpace(code[i])) i++;
    const ch = code[i];
    if (ch === undefined) return null;
    if (ch === '>') return {attrs, end: i + 1};
    if (ch === '/' && code[i + 1] === '>') return {attrs, end: i + 2};
    if (ch === '{') {
      const close = skipBraces(code, i);
      if (code[close - 1] !== '}') return null;
      attrs.push({name: '...', kind: 'spread', value: code.slice(i + 1, close - 1), valueStart: i + 1, valueEnd: close - 1});
      i = close;
      continue;
    }
    ATTR_NAME_RE.lastIndex = i;
    const nameMatch = ATTR_NAME_RE.exec(code);
    if (!nameMatch) return null;
    const name = nameMatch[0];
    i += name.length;
    while (i < n && isSpace(code[i])) i++;
    if (code[i] !== '=') {
      attrs.push({name, kind: 'bool', value: '', valueStart: i, valueEnd: i});
      continue;
    }
    i++;
    while (i < n && isSpace(code[i])) i++;
    const v = code[i];
    if (v === '"' || v === "'") {
      const end = skipQuoted(code, i, true);
      if (end - 1 <= i || code[end - 1] !== v) return null;
      attrs.push({name, kind: 'string', value: code.slice(i + 1, end - 1), valueStart: i + 1, valueEnd: end - 1});
      i = end;
    } else if (v === '{') {
      const end = skipBraces(code, i);
      if (code[end - 1] !== '}') return null;
      attrs.push({name, kind: 'expr', value: code.slice(i + 1, end - 1), valueStart: i + 1, valueEnd: end - 1});
      i = end;
    } else {
      return null;
    }
  }
  return null;
}

const STATIC_FILE_RE = /^\s*staticFile\(\s*(['"])(.*?)\1\s*\)\s*$/s;
const isLocalPathOk = (path) => Boolean(path) && !path.startsWith('/') && !path.includes('..');

/**
 * Semua isu aset/jaringan pada kode kustom, berurutan sesuai kemunculan aturan.
 * Setiap isu bertingkat error (memblokir render). Worker memakai isu pertama; klien menampilkan semuanya.
 * @param {string} code
 * @returns {Array<{message: string, index: number}>}
 */
export function findCustomCodeIssues(code) {
  const issues = [];
  const add = (message, index) => issues.push({message, index});

  const fetchCall = /\bfetch\s*\(/.exec(code);
  if (fetchCall) add('fetch() tidak diizinkan; gunakan <Img> dengan URL gambar allowlist.', fetchCall.index);
  const rawImg = /<img\b/.exec(code);
  if (rawImg) add('Gunakan komponen <Img> dari remotion, bukan elemen <img>.', rawImg.index);

  // Rentang [mulai, akhir) nilai src <Img> bertipe URL; dikecualikan dari pemindaian atribut di bawah.
  const allowedUrlRanges = [];

  for (const match of code.matchAll(/<(Img|Audio)(?![\w$:.-])/g)) {
    const tagName = match[1];
    const tagStart = match.index ?? 0;
    const tag = readAttributes(code, tagStart + match[0].length);
    if (!tag) {
      add(`Tag <${tagName}> tidak lengkap atau terlalu rumit untuk diperiksa; tulis atributnya sederhana dan tutup dengan > atau />.`, tagStart);
      continue;
    }
    const src = tag.attrs.find((attr) => attr.name === 'src');
    const staticPath = src && src.kind === 'expr' ? STATIC_FILE_RE.exec(src.value) : null;

    if (tagName === 'Audio') {
      if (!staticPath || !isLocalPathOk(staticPath[2])) add('<Audio> wajib memakai staticFile() dengan path lokal literal.', tagStart);
      continue;
    }

    if (!src || (src.kind !== 'string' && !staticPath)) {
      add('<Img> wajib memakai URL literal allowlist atau staticFile() dengan path literal.', tagStart);
    } else if (src.kind === 'string' && /^https?:\/\//i.test(src.value)) {
      if (!isAllowedImageUrl(src.value)) {
        add(`URL gambar harus HTTPS dari domain allowlist (${ALLOWED_IMAGE_HOSTS.join(', ')}).`, tagStart);
      }
      allowedUrlRanges.push([src.valueStart, src.valueEnd]);
    } else if (!staticPath || !isLocalPathOk(staticPath[2])) {
      add('Aset lokal <Img> wajib memakai staticFile() dengan path relatif tanpa .. .', tagStart);
    }
  }

  // Referensi jaringan di luar <Img>. Hanya pola yang benar-benar memicu permintaan yang diblokir;
  // URL sebagai teks biasa (CTA, komentar, string konten) tidak lagi ditolak.
  const networkTag = /<(?:iframe|script|link|embed|object)\b/i.exec(code);
  if (networkTag) add('Elemen iframe, script, link, embed, dan object tidak diizinkan.', networkTag.index);
  const dynamicImport = /\bimport\s*\(/.exec(code);
  if (dynamicImport) add('import() dinamis tidak diizinkan; impor react dan remotion di bagian atas file.', dynamicImport.index);
  const cssImport = /@import\b/.exec(code);
  if (cssImport) add('@import CSS tidak diizinkan.', cssImport.index);
  const cssUrl = /\burl\(\s*['"\x60]?\s*(?:https?:)?\/\//i.exec(code);
  if (cssUrl) add('CSS url() ke alamat eksternal tidak diizinkan; pakai <Img> dengan URL allowlist atau staticFile().', cssUrl.index);
  for (const match of code.matchAll(/\b(?:src|srcSet|srcset|href|poster|data)\s*=\s*(?:\{\s*)?['"\x60]\s*(?=(?:https?:)?\/\/)/g)) {
    const position = (match.index ?? 0) + match[0].length;
    if (!allowedUrlRanges.some(([from, to]) => position >= from && position < to)) {
      add('URL eksternal pada atribut src/href hanya boleh di <Img> dengan domain allowlist.', match.index ?? 0);
    }
  }
  return issues;
}
