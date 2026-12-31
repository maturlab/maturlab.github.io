// Crossref ve OpenAlex'te lab üyelerinin yeni yayınlarını arar. Künye bilgileri her zaman Crossref'ten alınır.
//   node scripts/yayin-tara.mjs        bulunanları yalnızca ekrana yazar, hiçbir şeyi değiştirmez
//   node scripts/yayin-tara.mjs --pr   her yeni yayın için GitHub'da bir onay isteği (pull request) açar
//
// Kimler taranır: src/content/people içinde "orcid:" bağlantısı yazılı kişiler (ORCID ile).
// Lab yöneticisi (role: pi) ayrıca adıyla da aranır, çünkü birçok dergi ORCID'yi Crossref'e bildirmez.
// OPENALEX_API_KEY tanımlıysa OpenAlex bu anahtarla, değilse anahtarsız (düşük kota) sorgulanır.
import { execFileSync } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { pathToFileURL } from 'node:url';

const PEOPLE = 'src/content/people';
const MAIN_LIST = 'src/data/publications.yaml';
const NEW_DIR = 'src/data/yeni-yayinlar';
// Ön baskılar (posted-content) ve hakem raporları (peer-review) bilerek dışarıda bırakılır.
const TYPES = {
  'journal-article': 'article',
  'book-chapter': 'chapter',
  book: 'book',
  monograph: 'book',
  'edited-book': 'book',
  'proceedings-article': 'conference',
};

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
const decode = (s) =>
  s
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&(amp|lt|gt|quot|apos|nbsp);/g, (_, n) => ENTITIES[n]);

/** Crossref başlığını sitenin biçimine çevirir: <i>Tür adı</i> → _Tür adı_ */
export function cleanTitle(raw) {
  return decode(raw)
    .replace(/<(i|em)>\s*([^<]*?)\s*<\/\1>/gi, ' _$2_ ')
    .replace(/<[^>]+>/g, '')
    .replace(/\s+/g, ' ')
    .replace(/([([“]) _/g, '$1_')
    .replace(/_ ([)\],.:;?!”])/g, '_$1')
    .trim();
}

const fold = (s) =>
  s.toLocaleLowerCase('tr').replace(/ı/g, 'i').normalize('NFD').replace(/\p{M}/gu, '');
export const titleKey = (s) => fold(cleanTitle(s)).replace(/[^\p{L}\p{N}]/gu, '');

const isUpper = (s) => /\p{L}{2}/u.test(s) && s === s.toLocaleUpperCase('tr');
const properCase = (s) =>
  isUpper(s) ? s.toLocaleLowerCase('tr').replace(/(^|[\s-])(\p{L})/gu, (_, a, b) => a + b.toLocaleUpperCase('tr')) : s;

/** { given: "Şakir Önder", family: "ÖZKURT" } → "Özkurt ŞÖ" */
export function formatAuthor(a) {
  if (!a.family) return decode(a.name ?? a.given ?? '').trim();
  const initials = (a.given ?? '')
    .split(/[\s.\-‐]+/)
    .filter(Boolean)
    .map((w) => w[0].toLocaleUpperCase('tr'))
    .join('');
  return `${properCase(decode(a.family).trim())} ${initials}`.trim();
}

export function toRecord(w) {
  const volume = [w.volume, w.issue && `(${w.issue})`].filter(Boolean).join('');
  return {
    type: TYPES[w.type],
    authors: (w.author ?? []).map(formatAuthor).join(', '),
    year: w.issued?.['date-parts']?.[0]?.[0],
    title: cleanTitle(w.title?.[0] ?? ''),
    journal: decode(w['container-title']?.[0] ?? w.publisher ?? ''),
    volume: volume || undefined,
    pages: (w.page ?? w['article-number'])?.replace(/-/g, '–'),
    doi: w.DOI.toLowerCase(),
  };
}

const toYaml = (r) =>
  Object.entries(r)
    .filter(([, v]) => v !== undefined && v !== '')
    .map(([k, v]) => `${k}: ${k === 'type' || k === 'year' ? v : JSON.stringify(v)}`)
    .join('\n') + '\n';

const slug = (doi) => doi.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

/** "full": tam ad, "initial": yalnızca baş harf (başka biri olabilir), null: eşleşme yok */
export function nameMatch(a, person) {
  if (fold(a.family ?? '') !== person.family) return null;
  const given = fold(a.given ?? '').split(/[\s.\-]+/).filter(Boolean);
  if (given[0] === person.given) return 'full';
  if (given.length === 1 && given[0] === person.given[0]) return 'initial';
  return null;
}

function readPeople() {
  return readdirSync(PEOPLE)
    .filter((f) => f.endsWith('.md'))
    .map((f) => {
      const text = readFileSync(`${PEOPLE}/${f}`, 'utf8');
      const name = text.match(/^name:\s*["']?(.+?)["']?\s*(?:#.*)?$/m)?.[1] ?? '';
      const parts = fold(name).split(/\s+/).filter((p) => !p.endsWith('.'));
      return {
        name,
        given: parts[0],
        family: parts.at(-1),
        pi: /^role:\s*pi\b/m.test(text),
        orcid: text.match(/^\s+orcid:.*?(\d{4}-\d{4}-\d{4}-\d{3}[\dX])/m)?.[1],
      };
    })
    .filter((p) => p.orcid);
}

function readExisting() {
  const files = [MAIN_LIST, ...readdirSync(NEW_DIR).filter((f) => f.endsWith('.yaml')).map((f) => `${NEW_DIR}/${f}`)];
  const text = files.map((f) => readFileSync(f, 'utf8')).join('\n');
  const values = (key) =>
    [...text.matchAll(new RegExp(`^\\s*${key}:\\s*(.+?)\\s*$`, 'gm'))].map((m) => {
      try {
        return JSON.parse(m[1]);
      } catch {
        return m[1].replace(/^['"]|['"]$/g, '');
      }
    });
  return { dois: new Set(values('doi').map((d) => String(d).toLowerCase())), titles: new Set(values('title').map((t) => titleKey(String(t)))) };
}

async function getJson(url, headers = {}) {
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': 'MICE-LAB-yayin-tarama/1.0 (https://maturlab.github.io)', ...headers },
        signal: AbortSignal.timeout(60_000),
      });
      if (res.status === 404) return null;
      if (!res.ok) throw new Error(`${new URL(url).host} ${res.status}`);
      return await res.json();
    } catch (err) {
      if (attempt === 4) throw err;
      await new Promise((r) => setTimeout(r, attempt * 5000));
    }
  }
}

const crossref = async (params) =>
  (await getJson(`https://api.crossref.org/works?${new URLSearchParams(params)}`)).message.items;

/** OpenAlex'in bu ORCID'ye bağladığı yayınların DOI'leri */
async function openAlexDois(orcid) {
  const key = process.env.OPENALEX_API_KEY;
  const dois = [];
  for (let page = 1, total = 1; (page - 1) * 100 < total; page++) {
    const params = new URLSearchParams({ filter: `author.orcid:${orcid}`, select: 'doi', per_page: 100, page });
    const data = await getJson(`https://api.openalex.org/works?${params}`, key ? { Authorization: `Bearer ${key}` } : {});
    total = data.meta.count;
    dois.push(...data.results.filter((w) => w.doi).map((w) => w.doi.replace('https://doi.org/', '').toLowerCase()));
  }
  return dois;
}

export async function findNew() {
  const { dois, titles } = readExisting();
  const found = new Map();
  for (const person of readPeople()) {
    const items = await crossref({ filter: `orcid:${person.orcid}`, rows: 200 });
    if (person.pi) items.push(...(await crossref({ 'query.author': person.name.replace(/\S+\.\s*/g, ''), rows: 200 })));
    try {
      const seen = new Set(items.map((w) => w.DOI.toLowerCase()));
      for (const doi of await openAlexDois(person.orcid)) {
        if (seen.has(doi) || dois.has(doi)) continue;
        // Crossref'te olmayan DOI'ler (ör. Zenodo veri setleri) burada elenir.
        const work = (await getJson(`https://api.crossref.org/works/${encodeURIComponent(doi)}`))?.message;
        if (work) items.push({ ...work, viaOpenAlex: true });
      }
    } catch (err) {
      console.log(`::warning::OpenAlex taranamadı, yalnızca Crossref kullanıldı: ${err.message}`);
    }
    for (const w of items) {
      const doi = w.DOI.toLowerCase();
      if (!TYPES[w.type] || !w.title?.[0] || found.has(doi)) continue;
      const byOrcid = (w.author ?? []).some((a) => a.ORCID?.endsWith(person.orcid));
      const byName = (w.author ?? []).map((a) => nameMatch(a, person));
      const match = byOrcid ? 'orcid' : byName.includes('full') ? 'full' : byName.includes('initial') ? 'initial' : w.viaOpenAlex ? 'openalex' : null;
      const key = titleKey(w.title[0]);
      if (!match || dois.has(doi) || titles.has(key)) continue;
      const record = toRecord(w);
      if (!record.year || !record.authors) continue;
      titles.add(key);
      found.set(doi, { person: person.name, match, record });
    }
  }
  return [...found.values()].sort((a, b) => b.record.year - a.record.year);
}

const REASON = {
  orcid: 'ORCID numarası eşleşti.',
  full: 'Ad ve soyad eşleşti (kayıtta ORCID yok).',
  initial: '**Dikkat:** yalnızca soyad ve adın baş harfi eşleşti, başka bir araştırmacı olabilir.',
  openalex: '**Dikkat:** yalnızca OpenAlex eşleştirdi, Crossref yazar listesinde ad doğrulanamadı.',
};

function openRequests(list) {
  const run = (cmd, ...args) => execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] }).trim();
  const repo = process.env.GITHUB_REPOSITORY;
  run('git', 'config', 'user.name', 'github-actions[bot]');
  run('git', 'config', 'user.email', '41898282+github-actions[bot]@users.noreply.github.com');
  const base = run('git', 'rev-parse', 'HEAD');
  for (const { person, match, record } of list) {
    const branch = `yayin/${slug(record.doi)}`;
    // Daha önce açılmış istek varsa (açık, onaylanmış veya kapatılmış) yeniden önerilmez.
    if (JSON.parse(run('gh', 'pr', 'list', '--state', 'all', '--head', branch, '--json', 'number')).length) continue;
    const file = `${NEW_DIR}/${slug(record.doi)}.yaml`;
    run('git', 'checkout', '-q', '-B', branch, base);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, toYaml(record));
    run('git', 'add', file);
    run('git', 'commit', '-q', '-m', `Yeni yayın: ${record.doi}`);
    run('git', 'push', '-q', '--force', 'origin', branch);
    const body = [
      `**${record.title}**`,
      record.authors,
      `${record.journal}${record.volume ? `, ${record.volume}` : ''}${record.pages ? `: ${record.pages}` : ''} (${record.year})`,
      `https://doi.org/${record.doi}`,
      `Bulunan kişi: ${person}. ${REASON[match]}`,
      '---',
      '- **Siteye eklemek için:** Merge pull request → Confirm merge',
      '- **Eklememek için:** Close pull request (bir daha önerilmez)',
      `- **Düzeltmek için:** [dosyayı düzenleyin](https://github.com/${repo}/edit/${branch}/${file}), sonra onaylayın`,
    ].join('\n\n');
    const title = `Yeni yayın: ${record.title.replaceAll('_', '')}`.slice(0, 200);
    console.log(run('gh', 'pr', 'create', '--base', 'main', '--head', branch, '--title', title, '--body', body));
  }
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const list = await findNew();
  console.log(`Sitede olmayan ${list.length} yayın bulundu.`);
  for (const { match, record } of list) console.log(`\n# eşleşme: ${match}\n${toYaml(record)}`);
  if (process.argv.includes('--pr')) openRequests(list);
}
