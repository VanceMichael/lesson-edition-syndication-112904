import { readFile, writeFile, mkdir, rename } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const COLLECTIONS = [
  'authors', 'groups', 'materials', 'sections', 'publications', 'applicability',
  'adoption', 'lessons', 'revisions', 'receipts', 'reviews', 'assessments',
  'notices', 'events',
];

export const DEFAULT_GROUPS = {
  alliance: { parent: null, kind: 'alliance' },
  west: { parent: 'alliance', kind: 'district' },
  'school-f': { parent: 'west', kind: 'school' },
  'school-j': { parent: 'west', kind: 'school' },
};

const SEED_FILE = fileURLToPath(new URL('../records.json', import.meta.url));

function idFactory(prefix, taken) {
  let index = 1;
  while (taken.has(`${prefix}${index}`)) index += 1;
  return `${prefix}${index}`;
}

export function normalizeRecords(input) {
  const records = structuredClone(input);
  for (const name of COLLECTIONS) if (!Array.isArray(records[name])) records[name] = [];

  const groupMap = new Map(records.groups.map(group => [group.id, group]));
  for (const [id, group] of Object.entries(DEFAULT_GROUPS)) {
    if (!groupMap.has(id)) groupMap.set(id, { id, ...group });
  }
  const known = new Set([
    ...groupMap.keys(),
    ...records.adoption.map(row => row.school),
    ...records.materials.flatMap(row => row.allowed ?? []),
  ].filter(Boolean));
  for (const id of known) {
    if (groupMap.has(id)) continue;
    const parent = id.startsWith('school-') && groupMap.has('west')
      ? 'west'
      : groupMap.has('alliance') ? 'alliance' : null;
    const kind = id.startsWith('school-') ? 'school' : parent === 'alliance' ? 'district' : 'alliance';
    groupMap.set(id, { id, parent, kind });
  }
  records.groups = [...groupMap.values()];
  for (const group of records.groups) {
    group.parent ??= null;
    group.kind ??= group.parent === null ? 'alliance' : group.id.startsWith('school-') ? 'school' : 'district';
    group.active ??= true;
  }

  for (const author of records.authors) {
    author.active ??= true;
  }
  for (const material of records.materials) {
    material.allowed = [...new Set(material.allowed ?? [])];
    material.allow_derivative = Boolean(material.allow_derivative);
    material.topics ??= {};
    material.active ??= true;
    material.body ??= null;
  }
  for (const section of records.sections) {
    section.ref = [...new Set(section.ref ?? [])];
    section.uses ??= {};
    section.pages ??= {};
    section.grade ??= null;
    const author = records.authors.find(item => item.id === section.author);
    if (section.school === undefined) {
      section.school = author?.group?.startsWith('school-') ? author.group : null;
    }
    section.signed_by ??= section.school ? section.author : null;
    section.active ??= null;
    section.version = Number(section.version ?? 1);
  }
  for (const adoption of records.adoption) {
    adoption.grade ??= null;
    adoption.include ??= null;
    if (adoption.include !== null) adoption.include = [...new Set(adoption.include)];
  }
  for (const lesson of records.lessons) {
    lesson.grade ??= null;
    lesson.distributions ??= [];
    lesson.switches ??= [];
    if (lesson.distributed && lesson.actual_section && lesson.distributions.length === 0) {
      lesson.distributions.push({
        id: `${lesson.id}-D1`,
        section: lesson.actual_section,
        date: lesson.distributed,
        mode: lesson.mode,
        copies: lesson.copies,
        source: 'reported',
        replaceable: lesson.mode !== 'paper',
        replaced_by: null,
      });
    }
    for (const distribution of lesson.distributions) {
      distribution.replaceable ??= distribution.mode !== 'paper';
      distribution.replaced_by ??= null;
      distribution.replaces ??= null;
    }
  }
  for (const revision of records.revisions) {
    revision.pages ??= {};
    revision.scope = [...new Set(revision.scope ?? [])];
    revision.page ??= null;
  }
  for (const receipt of records.receipts) {
    receipt.copies ??= 0;
    receipt.proposed_section ??= null;
    receipt.confirmed_date ??= null;
    receipt.corrections = [
      ...new Set([receipt.correction, ...(receipt.corrections ?? [])].filter(Boolean)),
    ];
    receipt.correction ??= receipt.corrections[0] ?? null;
  }
  for (const notice of records.notices) notice.acknowledged ??= false;
  return records;
}

export async function loadSeedRecords() {
  return normalizeRecords(JSON.parse(await readFile(SEED_FILE, 'utf8')));
}

export class Store {
  constructor(records, { file = null } = {}) {
    this.records = normalizeRecords(records);
    this.file = file ? resolve(file) : null;
    this.saving = Promise.resolve();
  }

  all(name) {
    return this.records[name];
  }

  find(name, id) {
    return this.records[name].find(row => row.id === id) ?? null;
  }

  filter(name, predicate) {
    return this.records[name].filter(predicate);
  }

  insert(name, row) {
    const taken = new Set(this.records[name].map(item => item.id));
    const id = row.id ?? idFactory(prefixFor(name), taken);
    if (taken.has(id)) throw new Error(`编号重复：${name}.${id}`);
    const stored = { ...row, id };
    this.records[name].push(stored);
    return stored;
  }

  update(name, id, patch) {
    const row = this.find(name, id);
    if (!row) return null;
    Object.assign(row, patch);
    return row;
  }

  event(actor, action, target, details = undefined) {
    this.records.events.push({
      id: `EV${this.records.events.length + 1}`,
      at: new Date().toISOString(),
      actor,
      action,
      target,
      ...(details === undefined ? {} : { details }),
    });
  }

  snapshot() {
    return structuredClone(this.records);
  }

  async save() {
    if (!this.file) return;
    const body = `${JSON.stringify(this.records, null, 2)}\n`;
    this.saving = this.saving.then(async () => {
      await mkdir(dirname(this.file), { recursive: true });
      const temporary = `${this.file}.${process.pid}.${Date.now()}.tmp`;
      await writeFile(temporary, body, 'utf8');
      await rename(temporary, this.file);
    }).catch(error => {
      this.saving = Promise.resolve();
      throw error;
    });
    return this.saving;
  }
}

export function prefixFor(collection) {
  return {
    materials: 'MAT',
    sections: 'S',
    publications: 'PUB',
    applicability: 'APP',
    adoption: 'AD',
    lessons: 'CLASS',
    revisions: 'ERR',
    receipts: 'E',
    reviews: 'RV',
    assessments: 'ASMT',
    notices: 'NOTICE',
    authors: 'AUTH',
    groups: 'GRP',
    events: 'EV',
  }[collection] ?? 'ROW';
}

export async function loadStoreFromFile(file) {
  try {
    const records = JSON.parse(await readFile(file, 'utf8'));
    return new Store(records, { file });
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    const records = await loadSeedRecords();
    return new Store(records, { file });
  }
}
