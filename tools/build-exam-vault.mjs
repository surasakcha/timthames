#!/usr/bin/env node
/* Build apps/exam-centre/vault.json: the encrypted paper store for the Science Examinations app.

   The papers' own wording belongs to their publisher and this repo is public, so the plain
   papers are NEVER committed. They are kept outside the repo; only the ciphertext is.

     EXAM_VAULT_PASS='the-access-code' node tools/build-exam-vault.mjs build  <papers-dir>
     EXAM_VAULT_PASS='the-access-code' node tools/build-exam-vault.mjs decrypt <out.json>
     node tools/build-exam-vault.mjs check <papers-dir>          (validate only, no passphrase)

   <papers-dir>/<paper-id>/paper.json   questions, answers, explanations (schema: see README)
   <papers-dir>/<paper-id>/figs/<figure-id>.svg   every figure, drawn or composed from photos
   apps/exam-centre/img/*.jpg + *.json  real photos and their credit records (public, CC-licensed)

   Re-building with the same access code keeps the same salt, so devices that are already
   unlocked stay unlocked. A new access code means every device must be unlocked again.
   Crypto: PBKDF2-SHA-256 (600k iterations) -> AES-256-GCM over gzip(JSON). */
import { readFileSync, writeFileSync, existsSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { pbkdf2Sync, randomBytes, createCipheriv, createDecipheriv } from 'node:crypto';
import { gzipSync, gunzipSync } from 'node:zlib';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const APP = join(ROOT, 'apps', 'exam-centre');
const OUT = join(APP, 'vault.json');
const ITER = 600000;
const CODES = {'tedet-2567-p3': '3A', 'tedet-2569-p3': '3B', 'tedet-2566-p4': '4A', 'tedet-2567-p4': '4B', 'tedet-2569-p4': '4C'};
const ORDER = Object.keys(CODES);
const TOPICS = ['bio.plants', 'bio.animals', 'bio.classification', 'bio.body', 'bio.ecology', 'chem.materials',
  'phys.forces', 'phys.energy', 'earth.weather', 'earth.space', 'earth.geology', 'method'];
const rank = id => ORDER.includes(id) ? ORDER.indexOf(id) : ORDER.length;
const normPass = p => p.normalize('NFC').trim().toLowerCase().replace(/\s+/g, '-');

function loadPapers(dir) {
  const ids = readdirSync(dir).filter(d => existsSync(join(dir, d, 'paper.json')))
    .sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
  const errors = [], warnings = [], papers = [];
  for (const id of ids) {
    const p = JSON.parse(readFileSync(join(dir, id, 'paper.json'), 'utf8'));
    const E = m => errors.push(`${id}: ${m}`), W = m => warnings.push(`${id}: ${m}`);
    if (p.id !== id) E(`id "${p.id}" does not match its folder`);
    const figs = {}, credits = new Map();
    const needFig = (fid, where) => {
      const f = join(dir, id, 'figs', fid + '.svg');
      if (!existsSync(f)) { E(`${where}: figure ${fid} has no figs/${fid}.svg`); return; }
      // ids are made unique per paper and figure: several figures share one page (picture options,
      // review, print), and a repeated id="clip1" would make every figure use the first one's clip
      const ns = `${id}-${fid}-`.replace(/[^\w-]/g, '');
      const svg = readFileSync(f, 'utf8').replace(/<\?xml[^>]*>\s*/, '').trim()
        .replace(/\bid="([^"]+)"/g, (m, x) => `id="${ns}${x}"`)
        .replace(/url\(#([^)]+)\)/g, (m, x) => `url(#${ns}${x})`)
        .replace(/((?:xlink:)?href)="#([^"]+)"/g, (m, a, x) => `${a}="#${ns}${x}"`);
      if (!/^<svg[\s>]/.test(svg)) E(`figs/${fid}.svg is not an SVG`);
      if (/<script|on\w+=/i.test(svg)) E(`figs/${fid}.svg contains script`);
      for (const m of svg.matchAll(/href="(img\/[^"]+)"/g)) {
        const img = join(APP, m[1]), rec = img.replace(/\.jpe?g$|\.png$/i, '.json');
        if (!existsSync(img)) E(`figs/${fid}.svg uses missing photo ${m[1]}`);
        else if (!existsSync(rec)) E(`photo ${m[1]} has no credit record`);
        else { const c = JSON.parse(readFileSync(rec, 'utf8')); credits.set(m[1], {src: m[1], ...c}); }
      }
      const spec = (p.figures || {})[fid] || {};
      if (!spec.alt || !spec.alt.th || !spec.alt.en) W(`figure ${fid} has no TH/EN alt text`);
      figs[fid] = {svg, alt: spec.alt || null};
    };
    const bi = (o, where) => { if (!o || !o.th || !o.en) E(`${where}: needs both th and en`); };
    (p.questions || []).forEach((q, i) => {
      const at = `Q${q.no}`;
      if (q.no !== i + 1) W(`${at}: numbered out of order (position ${i + 1})`);
      if (!TOPICS.includes(q.topic)) E(`${at}: unknown topic ${q.topic}`);
      if (!Array.isArray(q.body) || !q.body.length) E(`${at}: empty body`);
      for (const b of q.body || []) {
        if (b.t === 'text' || b.t === 'box') bi(b, `${at} ${b.t}`);
        else if (b.t === 'figure') needFig(b.id, at);
        else if (b.t === 'statements') b.items.forEach(it => bi(it, `${at} statement ${it.label}`));
        else if (b.t === 'table') {
          if (b.head && b.head.th.length !== b.head.en.length) E(`${at}: table head th/en differ in length`);
          b.rows.forEach((r, j) => { if (!r.th || !r.en || r.th.length !== r.en.length) E(`${at}: table row ${j + 1} th/en mismatch`); });
        } else E(`${at}: unknown block type ${b.t}`);
      }
      if (!Array.isArray(q.options) || q.options.length !== 5) E(`${at}: needs 5 options`);
      (q.options || []).forEach((o, j) => {
        if (o.figure) needFig(o.figure, `${at} option ${j + 1}`);
        else bi(o, `${at} option ${j + 1}`);
        if ((o.th && !o.en) || (!o.th && o.en)) E(`${at} option ${j + 1}: th/en only half filled`);
      });
      const a = q.answer || [];
      if (!a.length || a.some(x => !Number.isInteger(x) || x < 1 || x > 5) || new Set(a).size !== a.length) E(`${at}: bad answer ${JSON.stringify(a)}`);
      if (q.multi === false && a.length > 1) W(`${at}: worded as one answer ("ข้อใด") but keyed ${a.join(',')} — re-check`);
      bi(q.why, `${at} why`); if (!q.further) W(`${at}: no "going further" note`); else bi(q.further, `${at} further`);
      if (q.confidence && q.confidence !== 'high') W(`${at}: ${q.confidence} confidence — ${q.notes || ''}`.slice(0, 220));
    });
    const keep = ({id, series, yearBE, yearCE, grade, title, timeLimitMin, instructions, questions}) =>
      ({id, series, yearBE, yearCE, grade, title, timeLimitMin, instructions,
        questions: questions.map(({no, topic, difficulty, multi, body, options, answer, why, further, confidence, notes}) =>
          ({no, topic, difficulty, multi, body, options, answer, why, further, confidence, notes}))});
    papers.push({...keep(p), code: CODES[id] || id, figures: figs, credits: [...credits.values()]});
  }
  return {papers, errors, warnings};
}

function encrypt(bundle, pass, kdf) {
  const salt = kdf ? Buffer.from(kdf.salt, 'base64') : randomBytes(16);
  const key = pbkdf2Sync(normPass(pass), salt, ITER, 32, 'sha256');
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([c.update(gzipSync(Buffer.from(JSON.stringify(bundle)), {level: 9})), c.final(), c.getAuthTag()]);
  return {v: 1, alg: 'AES-GCM', gz: true, kdf: {name: 'PBKDF2', hash: 'SHA-256', iter: ITER, salt: salt.toString('base64')},
    iv: iv.toString('base64'), ct: ct.toString('base64')};
}
function decrypt(v, pass) {
  const key = pbkdf2Sync(normPass(pass), Buffer.from(v.kdf.salt, 'base64'), v.kdf.iter, 32, 'sha256');
  const raw = Buffer.from(v.ct, 'base64'), tag = raw.subarray(raw.length - 16), body = raw.subarray(0, raw.length - 16);
  const d = createDecipheriv('aes-256-gcm', key, Buffer.from(v.iv, 'base64')); d.setAuthTag(tag);
  return JSON.parse(gunzipSync(Buffer.concat([d.update(body), d.final()])).toString('utf8'));
}

const [cmd, arg] = process.argv.slice(2);
const pass = process.env.EXAM_VAULT_PASS || '';
if (cmd === 'check' || cmd === 'build') {
  if (!arg) { console.error('give the papers directory'); process.exit(2); }
  const {papers, errors, warnings} = loadPapers(arg);
  warnings.forEach(w => console.warn('warn  ' + w));
  errors.forEach(e => console.error('ERROR ' + e));
  console.log(`${papers.length} papers, ${papers.reduce((s, p) => s + p.questions.length, 0)} questions, ` +
    `${papers.reduce((s, p) => s + Object.keys(p.figures).length, 0)} figures, ${papers.reduce((s, p) => s + p.credits.length, 0)} photos; ` +
    `${errors.length} errors, ${warnings.length} warnings`);
  if (errors.length) process.exit(1);
  if (cmd === 'build') {
    if (normPass(pass).length < 12) { console.error('Set EXAM_VAULT_PASS (at least 12 characters).'); process.exit(2); }
    let kdf = null;
    if (existsSync(OUT)) {
      const old = JSON.parse(readFileSync(OUT, 'utf8'));
      try { decrypt(old, pass); kdf = old.kdf; console.log('same access code: keeping the salt, unlocked devices stay unlocked'); }
      catch { console.log('NEW access code: every device will need to be unlocked again'); }
    }
    const v = encrypt({built: new Date().toISOString(), papers}, pass, kdf);
    writeFileSync(OUT, JSON.stringify(v));
    decrypt(v, pass);   // round-trip check
    console.log(`wrote ${OUT} (${Math.round(JSON.stringify(v).length / 1024)} KB)`);
  }
} else if (cmd === 'decrypt') {
  const v = JSON.parse(readFileSync(OUT, 'utf8'));
  writeFileSync(arg, JSON.stringify(decrypt(v, pass), null, 1));
  console.log('wrote', arg);
} else {
  console.log(readFileSync(fileURLToPath(import.meta.url), 'utf8').split('*/')[0]);
}
