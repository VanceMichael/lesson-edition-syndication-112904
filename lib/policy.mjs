import { compareDate, isIsoDate } from './dates.mjs';

export const HANDLINGS = new Set([
  'paper_insert',
  'supplementary',
  'pending_replace',
  'replace_proposed',
  'replaced',
  'no_action',
  'not_applicable',
]);

export const ASSESSMENT_VERDICTS = new Set(['safe', 'pending', 'rejected']);

export const DISTRIBUTION_PURPOSES = new Set(['classwork', 'homework']);

export function todayIso(clock = () => new Date()) {
  return clock().toISOString().slice(0, 10);
}

export function createPolicy(store, { clock = () => new Date() } = {}) {
  const r = store.records;
  const groups = new Map(r.groups.map(row => [row.id, row]));
  const authors = new Map(r.authors.map(row => [row.id, row]));
  const materials = new Map(r.materials.map(row => [row.id, row]));
  const sections = new Map(r.sections.map(row => [row.id, row]));
  const adoptions = new Map(r.adoption.map(row => [row.id, row]));
  const lessons = new Map(r.lessons.map(row => [row.id, row]));
  const revisions = new Map(r.revisions.map(row => [row.id, row]));
  const terms = new Map(r.terms.map(row => [row.id, row]));
  const termOrder = r.terms.map(row => row.id);

  const children = new Map();
  for (const group of r.groups) {
    if (!group.parent) continue;
    if (!children.has(group.parent)) children.set(group.parent, []);
    children.get(group.parent).push(group.id);
  }

  // ---------- 组别、身份 ----------

  function group(id) {
    return groups.get(id) ?? null;
  }

  function groupChain(id) {
    const chain = [];
    const seen = new Set();
    let current = group(id);
    while (current && !seen.has(current.id)) {
      seen.add(current.id);
      chain.push(current);
      current = current.parent ? group(current.parent) : null;
    }
    return chain;
  }

  function isWithin(target, ancestor) {
    return groupChain(target).some(item => item.id === ancestor);
  }

  function descendants(id) {
    const output = [];
    const queue = [...(children.get(id) ?? [])];
    while (queue.length > 0) {
      const next = queue.shift();
      if (output.includes(next)) continue;
      output.push(next);
      queue.push(...(children.get(next) ?? []));
    }
    return output;
  }

  function groupActive(id) {
    return group(id)?.active !== false;
  }

  function author(id) {
    return authors.get(id) ?? null;
  }

  function material(id) {
    return materials.get(id) ?? null;
  }

  function section(id) {
    return sections.get(id) ?? null;
  }

  function revision(id) {
    return revisions.get(id) ?? null;
  }

  function lesson(id) {
    return lessons.get(id) ?? null;
  }

  function adoptionRow(id) {
    return adoptions.get(id) ?? null;
  }

  function term(id) {
    return terms.get(id) ?? null;
  }

  function termRank(id) {
    const index = termOrder.indexOf(id);
    return index === -1 ? Number.POSITIVE_INFINITY : index;
  }

  function termForDate(date) {
    if (!isIsoDate(date)) return null;
    return r.terms.find(row => date >= row.starts && date < row.ends)?.id ?? null;
  }

  function isSchoolGroup(id) {
    return group(id)?.kind === 'school';
  }

  function allSchoolIds() {
    return r.groups.filter(row => row.kind === 'school').map(row => row.id);
  }

  function actorGroup(actorId) {
    return authors.get(actorId)?.group ?? (groups.has(actorId) ? actorId : null);
  }

  function actorRole(actorId) {
    return authors.get(actorId)?.role ?? (groups.has(actorId) ? 'staff' : null);
  }

  function isAllianceActor(actorId) {
    const id = actorGroup(actorId);
    return Boolean(id && group(id)?.kind === 'alliance');
  }

  function isEditor(actorId) {
    return actorRole(actorId) === 'editor';
  }

  function canReadSchool(actorId, school) {
    const id = actorGroup(actorId);
    if (!id || !group(school)) return false;
    if (isSchoolGroup(id)) return id === school;
    if (isAllianceActor(actorId)) {
      // 联盟只读授权范围内的修订事实和匿名课次汇总，不进入各校内部安排。
      return false;
    }
    if (isEditor(actorId)) return isWithin(school, id);
    return false;
  }

  function canActForSchool(actorId, school) {
    const id = actorGroup(actorId);
    if (!id || !group(school)) return false;
    if (isSchoolGroup(id)) return id === school;
    if (isAllianceActor(actorId)) return false;
    return isEditor(actorId) && isWithin(school, id);
  }

  function isMaterialOwner(actorId, materialId) {
    return material(materialId)?.owner === actorId;
  }

  function canEditSection(actorId, sectionItem) {
    const person = author(actorId);
    if (!person || person.active === false) return false;
    if (sectionItem.author === actorId) return true;
    if (sectionItem.school) {
      if (person.role !== 'editor') return false;
      return isWithin(sectionItem.school, person.group);
    }
    return person.role === 'editor' && isWithin(person.group, actorGroup(actorId));
  }

  // ---------- 学期、适用 ----------

  function isSectionApplicable(sectionItem, { grade = null, term = null } = {}) {
    if (!sectionItem) return false;
    if (term && sectionItem.active && termRank(sectionItem.active) > termRank(term)) return false;
    const rows = r.applicability.filter(row => row.section === sectionItem.id);
    if (rows.length === 0) return true;
    const match = row => {
      // 年级或学期未指明时不拿它排除版本；指明了才按教研员登记的范围核对。
      const gradeOk = grade === null || grade === undefined ||
        row.grade === null || row.grade === undefined || row.grade === grade;
      const termOk = term === null || term === undefined ||
        row.term === null || row.term === undefined || row.term === term;
      return gradeOk && termOk;
    };
    if (rows.some(row => row.kind === 'withdrawn' && match(row))) return false;
    return rows.some(row => row.kind !== 'withdrawn' && match(row));
  }

  // ---------- 发布范围、许可、收回 ----------

  function publicationsFor(sectionId) {
    return r.publications.filter(row => row.section === sectionId);
  }

  function sectionVisible(sectionItem, consumerGroup) {
    if (!sectionItem || !group(consumerGroup)) return false;
    if (sectionItem.school) return sectionItem.school === consumerGroup;
    const published = publicationsFor(sectionItem.id);
    if (published.length > 0) {
      return published.some(row => row.audiences.some(aud => isWithin(consumerGroup, aud)));
    }
    const authorRow = authors.get(sectionItem.author);
    if (!authorRow) return false;
    return isWithin(consumerGroup, authorRow.group);
  }

  function sectionOffered(sectionItem, consumerGroup) {
    if (!sectionVisible(sectionItem, consumerGroup)) return false;
    // 校本节由学校签发并持有；学校仍在、材料仍获授权就继续提供，
    // 不因母版作者或片区教研组退出而停课。
    if (sectionItem.school) {
      return Boolean(sectionItem.signed_by) && groupActive(sectionItem.school);
    }
    const authorRow = authors.get(sectionItem.author);
    if (!authorRow || authorRow.active === false) return false;
    if (!groupActive(authorRow.group)) return false;
    return true;
  }

  function canSetApplicability(actorId, sectionItem) {
    const person = author(actorId);
    if (!person || person.role !== 'editor' || person.active === false) return false;
    if (sectionItem.school) return isWithin(sectionItem.school, actorGroup(actorId));
    return sectionVisible(sectionItem, actorGroup(actorId)) ||
      isWithin(sectionItem.author ? author(sectionItem.author)?.group : null, actorGroup(actorId));
  }

  function sourceOf(sectionItem) {
    if (!sectionItem) return null;
    if (sectionItem.school) return sectionItem.school;
    return authors.get(sectionItem.author)?.group ?? null;
  }

  function revisionsUpTo(date = null) {
    const boundary = date ?? todayIso(clock);
    return r.revisions.filter(row => compareDate(row.date, boundary) <= 0);
  }

  function withdrawnMaterials(date = null) {
    const revoked = new Set();
    for (const rev of revisionsUpTo(date)) {
      if (rev.kind !== 'withdrawal') continue;
      for (const id of revisionTargets(rev).materials) revoked.add(id);
    }
    return revoked;
  }

  function materialRevoked(materialId, asOf = null) {
    return withdrawnMaterials(asOf).has(materialId);
  }

  function topicMode(item, topicCode) {
    if (item?.topics && topicCode && Object.hasOwn(item.topics, topicCode)) {
      return item.topics[topicCode];
    }
    return item.allow_derivative ? 'adapt' : 'original';
  }

  function materialAccess(materialId, consumerGroup, { topic = null, asOf = null, allowRevoked = false } = {}) {
    const item = material(materialId);
    if (!item) return { ok: false, reason: 'unknown_material' };
    if (item.active === false) return { ok: false, reason: 'withdrawn_material' };
    if (!allowRevoked && materialRevoked(materialId, asOf)) {
      return { ok: false, reason: 'withdrawn_material' };
    }
    if (!group(consumerGroup)) return { ok: false, reason: 'unknown_group' };
    if (!item.allowed.some(allowed => isWithin(consumerGroup, allowed))) {
      return { ok: false, reason: 'not_allowed' };
    }
    const mode = topicMode(item, topic);
    return { ok: true, mode, derivative: mode === 'adapt' };
  }

  function usesMode(sectionItem, materialId) {
    return sectionItem?.uses?.[materialId] ?? 'original';
  }

  // 材料被收回后，只有教研人员明确评定为 safe 的版本才可转用；rejected 或未评定都不能自动发。
  function withdrawalClearance(sectionItem, materialId, asOf = null) {
    const revs = r.revisions.filter(rev =>
      rev.kind === 'withdrawal' &&
      (!asOf || compareDate(rev.date, asOf) <= 0) &&
      revisionTargets(rev).materials.has(materialId));
    if (revs.length === 0) return 'clear';
    let allSafe = true;
    for (const rev of revs) {
      const verdict = assessmentVerdict(rev, sectionItem.id);
      if (verdict === 'rejected') return 'rejected';
      if (verdict !== 'safe') allSafe = false;
    }
    return allSafe ? 'safe' : 'pending';
  }

  function sectionMaterialChecks(sectionItem, consumerGroup, { topic = sectionItem?.code, asOf = null } = {}) {
    return (sectionItem?.ref ?? []).map(materialId => {
      const access = materialAccess(materialId, consumerGroup, { topic, asOf });
      const used = usesMode(sectionItem, materialId);
      let ok = access.ok;
      let reason = access.reason ?? null;
      let allowedMode = access.mode ?? null;
      if (!access.ok && access.reason === 'withdrawn_material') {
        const clearance = withdrawalClearance(sectionItem, materialId, asOf);
        if (clearance === 'safe') {
          ok = true;
          reason = 'assessed_safe';
          allowedMode = topicMode(material(materialId), topic);
        } else if (clearance === 'rejected') {
          reason = 'assessment_rejected';
        }
      }
      if (ok && used === 'adapt' && !(allowedMode === 'adapt')) {
        ok = false;
        reason = 'derivative_not_allowed';
      }
      return { material: materialId, used, allowed_mode: allowedMode, ok, reason };
    });
  }

  function sectionAllowed(sectionItem, consumerGroup, { asOf = null } = {}) {
    const ref = sectionItem?.ref ?? [];
    if (!sectionItem) return { ok: false, checks: [], reasons: ['unknown_section'] };
    // 没有引用任何共享材料的节（常见于本校自编）不需要材料许可，只看发布范围。
    if (ref.length === 0) return { ok: true, checks: [], reasons: [] };
    const checks = sectionMaterialChecks(sectionItem, consumerGroup, { asOf });
    return {
      ok: checks.every(check => check.ok),
      checks,
      reasons: checks.filter(check => !check.ok).map(check => check.reason),
    };
  }

  // ---------- 版本沿革、订阅解析 ----------

  function sectionCandidates({ code = null, school = null, grade = null, term = null, asOf = null, includeLocal = false, ignoreLicense = false }) {
    return r.sections
      .filter(row => (code === null ? true : row.code === code))
      .filter(row => (includeLocal ? row.school === null || row.school === school : row.school === null))
      .filter(row => sectionOffered(row, school))
      .filter(row => isSectionApplicable(row, { grade, term }))
      .filter(row => ignoreLicense || sectionAllowed(row, school, { asOf }).ok)
      .sort((a, b) => a.version - b.version);
  }

  // 同一 code 的最新可见版本优先。若最新版因材料范围不被允许或依赖被收回的材料，
  // 可退回该校仍能合法使用的较旧版；全都不可用时停在最新版上并标明原因，
  // 由教务看到“哪版有安全材料、哪版待评定”，而不是静默消失。
  function latestEdition({ code, school, grade = null, term = null, asOf = null }) {
    const rows = r.sections
      .filter(row => row.code === code && row.school === null)
      .filter(row => sectionOffered(row, school))
      .filter(row => isSectionApplicable(row, { grade, term }))
      .sort((a, b) => a.version - b.version);
    let fallback = null;
    for (let index = rows.length - 1; index >= 0; index -= 1) {
      const row = rows[index];
      const license = sectionAllowed(row, school, { asOf });
      if (license.ok) return { section: row, license };
      fallback ??= { section: row, license };
    }
    return fallback;
  }

  function adoptionBase(adoption) {
    return adoption.section ? section(adoption.section) : null;
  }

  function adoptionCode(adoption) {
    return adoption.code ?? adoptionBase(adoption)?.code ?? null;
  }

  function adoptionTerm(adoption, term) {
    return term ?? adoption.term ?? null;
  }

  function adoptionGrade(adoption, grade) {
    return grade ?? adoption.grade ?? null;
  }

  function resolveAdoption(adoption, { term = null, grade = null, asOf = null } = {}) {
    if (!adoption) return null;
    const school = adoption.school;
    const atTerm = adoptionTerm(adoption, term);
    const atGrade = adoptionGrade(adoption, grade);
    const base = adoptionBase(adoption);
    const code = adoptionCode(adoption);

    if (adoption.mode === 'local') {
      if (!base || base.school !== school) return null;
      if (!isSectionApplicable(base, { grade: atGrade, term: atTerm })) return null;
      const license = sectionAllowed(base, school, { asOf });
      // 校本节即使许可暂不成立也保留在学校计划里，交给教务看到原因，
      // 不能因为作者退出或材料收回就把本校已写的部分悄悄删掉。
      return { section: base, license, source: 'local', mode: 'local' };
    }

    if (!code) return null;
    if (adoption.include !== null && adoption.include !== undefined) {
      const included = adoption.include.some(id => id === code || id === base?.id);
      if (!included) return null;
    }

    // 指名继承某一节（样本里的采用都带 section）：跟着这一节走，不自动跳到同
    // code 的其它版本。学校想换新版要另登记采用，这样才说得清“本校用哪一版”。
    if (base && adoption.section) {
      if (!sectionOffered(base, school)) return null;
      if (!isSectionApplicable(base, { grade: atGrade, term: atTerm })) return null;
      const license = sectionAllowed(base, school, { asOf });
      return { section: base, license, source: sourceOf(base), mode: 'follow' };
    }

    // 只订整份教案（只给 code）时，领该 code 当前最新的可用版本。
    const latest = latestEdition({ code, school, grade: atGrade, term: atTerm, asOf });
    if (latest) {
      return {
        section: latest.section,
        // 若最新版许可不成立，保留它并让计划显示原因；不假装可发。
        license: latest.license,
        source: sourceOf(latest.section),
        mode: 'follow',
      };
    }
    return null;
  }
  function appliesToTerm(adoption, term) {
    if (!term) return true;
    if (adoption.term === term) return true;
    if (termRank(adoption.term) > termRank(term)) return false;
    const code = adoptionCode(adoption);
    const grade = adoption.grade ?? null;
    const later = r.adoption.filter(row =>
      row.school === adoption.school &&
      row.id !== adoption.id &&
      adoptionCode(row) === code &&
      (row.grade ?? null) === grade &&
      termRank(row.term) > termRank(adoption.term) &&
      termRank(row.term) <= termRank(term));
    return later.length === 0;
  }

  // 同一教案在不同年级可以分别采用；分组键必须带年级，
  // 否则一个年级换版会把别的年级一起改掉。
  function schoolPlan(school, { term = null, grade = null, asOf = null } = {}) {
    const rows = r.adoption.filter(row => row.school === school && appliesToTerm(row, term));
    const byKey = new Map();
    for (const row of rows) {
      const code = adoptionCode(row);
      if (!code) continue;
      const gradeId = row.grade ?? null;
      // 未登记年级的采用覆盖所有年级；登记了年级的只服务该年级。
      if (grade !== null && grade !== undefined && gradeId !== null && gradeId !== grade) continue;
      const key = `${code}:${gradeId ?? '*'}`;
      const current = byKey.get(key);
      if (!current) {
        byKey.set(key, row);
        continue;
      }
      if (row.mode === 'local' && current.mode !== 'local') byKey.set(key, row);
      else if (row.mode === current.mode && termRank(row.term) > termRank(current.term)) {
        byKey.set(key, row);
      }
    }
    const result = [];
    for (const row of byKey.values()) {
      const code = adoptionCode(row);
      const resolved = resolveAdoption(row, { term, grade: row.grade ?? grade, asOf });
      if (resolved) {
        result.push({
          code,
          adoption: row,
          ...resolved,
          grade: row.grade ?? null,
          available: resolved.license.ok,
        });
      } else {
        // 订阅还在，但当前没有合法可领的版本：留给教务看到原因，不能静默消失。
        result.push({
          code,
          adoption: row,
          section: null,
          grade: row.grade ?? null,
          license: { ok: false, checks: [], reasons: ['no_licensed_edition'] },
          source: null,
          mode: row.mode,
          available: false,
        });
      }
    }
    // 查询了具体年级时，该年级的专门采用优先于覆盖全年级的采用；
    // 未指定年级时：某年级已有专门采用，就不再重复列出覆盖全年级的那条。
    if (grade !== null && grade !== undefined) {
      const byCode = new Map();
      for (const row of result) {
        const current = byCode.get(row.code);
        if (!current) {
          byCode.set(row.code, row);
          continue;
        }
        if (row.adoption.grade !== null && current.adoption.grade === null) {
          byCode.set(row.code, row);
        }
      }
      return [...byCode.values()].sort((a, b) => a.code.localeCompare(b.code));
    }
    const special = new Set(result
      .filter(row => row.adoption.grade !== null)
      .map(row => row.code));
    return result
      .filter(row => row.adoption.grade !== null || !special.has(row.code))
      .sort((a, b) =>
        a.code.localeCompare(b.code) || String(a.grade).localeCompare(String(b.grade)));
  }

  // ---------- 课次、发放 ----------

  function lessonSchool(lessonRow) {
    return adoptionRow(lessonRow?.adoption)?.school ?? null;
  }

  function lessonTerm(lessonRow) {
    return termForDate(lessonRow.assigned_lesson);
  }

  function lessonGrade(lessonRow) {
    return lessonRow.grade ?? adoptionRow(lessonRow.adoption)?.grade ?? null;
  }

  function topicCodeForLesson(lessonRow) {
    const actual = lessonRow.actual_section ? section(lessonRow.actual_section) : null;
    if (actual) return actual.code;
    const resolved = resolveAdoption(adoptionRow(lessonRow.adoption), {
      term: lessonTerm(lessonRow),
      grade: lessonGrade(lessonRow),
    });
    return resolved?.section.code ?? adoptionRow(lessonRow.adoption)?.code ?? null;
  }

  function distributionsOf(lessonRow) {
    return (lessonRow.distributions ?? []).map(row => ({ ...row }));
  }

  function activeDistributions(lessonRow) {
    return distributionsOf(lessonRow).filter(row => row.replaced_by === null || row.replaced_by === undefined);
  }

  function lessonRowDate(lessonRow) {
    return lessonRow.assigned_lesson;
  }

  // ---------- 勘误作用面 ----------

  function revisionTargets(rev) {
    const materialIds = new Set();
    const sectionIds = new Set();
    for (const item of rev.scope ?? []) {
      if (materials.has(item)) materialIds.add(item);
      else if (sections.has(item)) {
        sectionIds.add(item);
        for (const ref of sections.get(item).ref) materialIds.add(ref);
      }
    }
    return { materials: materialIds, sections: sectionIds };
  }

  function pageFor(rev, materialId) {
    return rev.pages?.[materialId] ?? rev.page ?? null;
  }

  function sectionsAffectedBy(rev) {
    const targets = revisionTargets(rev);
    return r.sections.filter(row =>
      targets.sections.has(row.id) || row.ref.some(id => targets.materials.has(id)));
  }

  function revisionsAffectingSection(sectionItem) {
    return r.revisions.filter(rev => {
      const targets = revisionTargets(rev);
      return sectionItem.ref.some(id => targets.materials.has(id)) || targets.sections.has(sectionItem.id);
    });
  }

  // 页号取截至该日的最新一次修正：后续的补充修正应覆盖早先的页号，
  // 只按日期先后取最后一条，不依赖记录里的排序。
  function latestCorrectionsFor(sectionItem, asOf = null) {
    const map = new Map();
    const revs = r.revisions
      .filter(row => row.kind === 'correction')
      .filter(row => !asOf || compareDate(row.date, asOf) <= 0)
      .filter(rev => sectionsAffectedBy(rev).some(row => row.id === sectionItem.id))
      .sort((a, b) => compareDate(a.date, b.date));
    for (const rev of revs) {
      const targets = revisionTargets(rev);
      for (const materialId of sectionItem.ref) {
        if (!targets.materials.has(materialId)) continue;
        const page = pageFor(rev, materialId);
        if (page === null || page === undefined) {
          // 没写页号的补充修正不覆盖已知页号。
          if (!map.has(materialId)) {
            map.set(materialId, { revision: rev.id, date: rev.date, material: materialId, page: null });
          }
          continue;
        }
        map.set(materialId, { revision: rev.id, date: rev.date, material: materialId, page });
      }
    }
    return map;
  }

  function pagesForSection(sectionItem, { asOf = null } = {}) {
    const corrections = latestCorrectionsFor(sectionItem, asOf);
    const output = {};
    for (const materialId of sectionItem.ref) {
      const corrected = corrections.get(materialId);
      const page = corrected?.page ?? sectionItem.pages?.[materialId] ?? null;
      output[materialId] = {
        page,
        revision: corrected?.revision ?? null,
        page_known: page !== null && page !== undefined,
      };
    }
    return output;
  }

  function pagesToSupplement(lessonRow) {
    const distributed = distributionsOf(lessonRow);
    if (distributed.length === 0) return [];
    const boundary = distributed
      .map(row => row.date)
      .filter(isIsoDate)
      .sort(compareDate)
      .at(-1) ?? null;
    const sectionIds = new Set(distributed.map(row => row.section).filter(Boolean));
    const output = [];
    for (const id of sectionIds) {
      const item = section(id);
      if (!item) continue;
      for (const rev of revisionsAffectingSection(item)) {
        if (rev.kind !== 'correction') continue;
        if (boundary && compareDate(rev.date, boundary) <= 0) continue;
        for (const materialId of item.ref) {
          if (!revisionTargets(rev).materials.has(materialId)) continue;
          output.push({
            revision: rev.id,
            section: item.id,
            material: materialId,
            page: pageFor(rev, materialId),
            date: rev.date,
          });
        }
      }
    }
    return output;
  }

  // ---------- 课次影响、替换 ----------

  function distributionsForSection(lessonRow, sectionId) {
    return distributionsOf(lessonRow).filter(row => row.section === sectionId);
  }

  function lessonsForSection(school, sectionId) {
    return r.lessons.filter(row => {
      if (lessonSchool(row) !== school) return false;
      if (row.actual_section === sectionId) return true;
      return distributionsOf(row).some(item => item.section === sectionId);
    });
  }

  function revisionImpactForSection(rev, school, sectionItem, { asOf = null } = {}) {
    const targets = revisionTargets(rev);
    const dependency = sectionItem.ref.filter(id => targets.materials.has(id));
    if (dependency.length === 0 && !targets.sections.has(sectionItem.id)) return null;
    const license = sectionAllowed(sectionItem, school, { asOf: asOf ?? rev.date });
    const lessons = lessonsForSection(school, sectionItem.id);
    const distributed = lessons.flatMap(row =>
      distributionsForSection(row, sectionItem.id).map(item => ({
        lesson: row.id,
        date: item.date,
        mode: item.mode,
        copies: item.copies,
        purpose: item.purpose ?? 'classwork',
        replaceable: item.replaceable !== false,
        replaced_by: item.replaced_by ?? null,
        after_revision: compareDate(item.date, rev.date) >= 0,
      })));
    const homework = distributed.filter(item => item.purpose === 'homework');
    const pages = dependency
      .map(materialId => ({ material: materialId, page: pageFor(rev, materialId) }))
      .filter(item => item.page !== null && item.page !== undefined);
    const local = Boolean(sectionItem.school);
    const withdrawn = rev.kind === 'withdrawal';
    // 权限与材料收回的区分：作者未授权、被收回、被评定拒绝要分别说明，
    // 校方才能知道是重新申请范围还是等教研人员。
    const blockedByOwner = license.reasons.includes('not_allowed');
    return {
      section: sectionItem.id,
      code: sectionItem.code,
      version: sectionItem.version,
      source: sourceOf(sectionItem),
      school_section: local,
      mode: local ? 'local' : 'follow',
      dependency,
      license,
      pages,
      lessons: lessons.map(row => row.id),
      distributed,
      homework,
      auto_apply: !local && !withdrawn,
      requires_action: withdrawn
        ? true
        : local
          ? distributed.length > 0 || license.ok === false
          : pages.length > 0 || distributed.length > 0,
      reason: withdrawn
        ? 'material_withdrawn'
        : license.ok === false
          ? blockedByOwner ? 'license_not_allowed' : 'license_affected'
          : local
            ? 'local_adaptation_review'
            : 'material_corrected',
      // 本节在本次勘误下对学校是否仍可领用。
      usable: license.ok,
    };
  }

  function historicalSectionsForSchool(school, { grade = undefined } = {}) {
    const ids = new Set();
    for (const row of r.lessons.filter(item => lessonSchool(item) === school)) {
      if (!gradeMatches(lessonGrade(row), grade)) continue;
      if (row.actual_section) ids.add(row.actual_section);
      for (const dist of distributionsOf(row)) if (dist.section) ids.add(dist.section);
    }
    return [...ids].map(section).filter(Boolean);
  }

  // 实际采用 + 已发历史都要算；不能因为学校已换版就抹掉旧课次。
  // 逐个采用（含年级）核对，已换版的年级不会被无关年级拉回来。
  function revisionImpactForSchool(rev, school, { term = undefined, grade = null, asOf = null } = {}) {
    const atTerm = term === undefined ? termForDate(rev.date) : term;
    const reference = asOf ?? rev.date;
    const seen = new Set();
    const impacts = [];
    const adoptions = r.adoption
      .filter(row => row.school === school)
      .filter(row => appliesToTerm(row, atTerm))
      .filter(row => grade === null || grade === undefined ||
        (row.grade ?? null) === grade);
    for (const adoption of adoptions) {
      const resolved = resolveAdoption(adoption, {
        term: adoption.term,
        grade: adoption.grade,
        asOf: reference,
      });
      if (!resolved) continue;
      const key = `${adoption.id}:${resolved.section.id}`;
      if (seen.has(key)) continue;
      const row = revisionImpactForSection(rev, school, resolved.section, { asOf: reference });
      if (!row) continue;
      seen.add(key);
      impacts.push({
        ...row,
        adoption: adoption.id,
        grade: adoption.grade ?? null,
        current: true,
      });
    }
    for (const sectionItem of historicalSectionsForSchool(school, { grade: grade ?? undefined })) {
      const row = revisionImpactForSection(rev, school, sectionItem, { asOf: reference });
      if (!row) continue;
      const key = `historical:${sectionItem.id}`;
      if (seen.has(key)) continue;
      // 同一节已在当前采用里出现时，只在它没有出现在当前计划中才补历史。
      if (impacts.some(item => item.section === sectionItem.id)) continue;
      seen.add(key);
      impacts.push({
        ...row,
        adoption: null,
        grade: null,
        current: false,
        historical: true,
      });
    }
    return impacts;
  }

  // 通知里要明示哪些版本可安全转用、哪些仍在等评定：
  // 同一教案下所有对该校可见、且引用了受影响材料的版本都列出评定状态。
  function editionStatusesForSchool(rev, school, codes, { term = null, grade = null } = {}) {
    const targets = revisionTargets(rev);
    const rows = [];
    for (const code of codes) {
      for (const row of r.sections) {
        if (row.school !== null && row.school !== school) continue;
        if (row.code !== code) continue;
        if (!sectionOffered(row, school)) continue;
        if (!isSectionApplicable(row, { grade, term })) continue;
        const dependency = row.ref.filter(id => targets.materials.has(id));
        if (dependency.length === 0 && !targets.sections.has(row.id)) continue;
        const verdict = assessmentVerdict(rev, row.id);
        const license = sectionAllowed(row, school, { asOf: rev.date });
        rows.push({
          section: row.id,
          code: row.code,
          version: row.version,
          source: sourceOf(row),
          scope: row.school === school ? 'school' : 'shared',
          dependency,
          verdict,
          usable: license.ok,
          state: rev.kind !== 'withdrawal'
            ? 'corrected'
            : verdict === 'safe'
              ? 'safe'
              : verdict === 'rejected'
                ? 'rejected'
                : 'pending',
        });
      }
    }
    return rows.sort((a, b) => a.version - b.version);
  }

  function assessmentsFor(rev, sectionId = null) {
    return r.assessments.filter(row =>
      row.revision === rev.id && (sectionId === null || row.section === sectionId));
  }

  function assessmentVerdict(rev, sectionId) {
    return assessmentsFor(rev, sectionId).at(-1)?.verdict ?? null;
  }

  function safeAlternatives(rev, school, sectionItem, { term = null, grade = null } = {}) {
    if (rev.kind !== 'withdrawal') return [];
    const revoked = withdrawnMaterials(rev.date);
    return r.sections
      .filter(row => row.code === sectionItem.code && row.id !== sectionItem.id)
      .filter(row => row.school === null || row.school === school)
      .filter(row => row.ref.every(id => !revoked.has(id)))
      .filter(row => sectionOffered(row, school))
      .filter(row => isSectionApplicable(row, { grade, term }))
      .filter(row => sectionAllowed(row, school, { asOf: rev.date }).ok)
      .map(row => ({
        section: row.id,
        code: row.code,
        version: row.version,
        source: sourceOf(row),
        scope: row.school === school ? 'school' : 'shared',
        materials: row.ref,
      }))
      .sort((a, b) => a.version - b.version);
  }

  function transferability(rev, school, sectionItem, { term = null, grade = null } = {}) {
    const verdict = assessmentVerdict(rev, sectionItem.id);
    if (rev.kind !== 'withdrawal') {
      const license = sectionAllowed(sectionItem, school, { asOf: rev.date });
      return {
        state: license.ok ? 'safe' : 'pending',
        reason: license.ok ? 'correction_applies_in_place' : 'license_not_allowed',
        safe: license.ok
          ? [{ section: sectionItem.id, code: sectionItem.code, version: sectionItem.version, source: sourceOf(sectionItem), scope: sectionItem.school ? 'school' : 'shared' }]
          : [],
        pending: license.ok ? [] : [sectionItem.id],
      };
    }
    // 收回后原节本身只有经教研人员评定为 safe 才能继续用；
    // 未评定或 rejected 都要等，不能凭其它版本存在就默认原节可发。
    if (verdict === 'safe') {
      return {
        state: 'safe',
        reason: 'assessed_safe',
        safe: [{
          section: sectionItem.id,
          code: sectionItem.code,
          version: sectionItem.version,
          source: sourceOf(sectionItem),
          scope: sectionItem.school ? 'school' : 'shared',
        }],
        pending: [],
      };
    }
    const alternatives = safeAlternatives(rev, school, sectionItem, { term, grade });
    const alternativesNote = verdict === 'rejected' ? 'assessment_rejected' : 'awaiting_assessment';
    return {
      state: alternatives.length > 0 ? 'safe' : 'pending',
      reason: alternatives.length > 0 ? 'alternate_version_available' : alternativesNote,
      safe: alternatives,
      // 原节始终留在待确认里：替代版本可用不等于原版可发。
      pending: [sectionItem.id],
    };
  }

  function unaffectedLocalSections(rev, school, { term = null, grade = null } = {}) {
    const targets = revisionTargets(rev);
    return schoolPlan(school, { term, grade, asOf: rev.date })
      .filter(plan => plan.section?.school === school)
      .filter(plan => plan.section && !plan.section.ref.some(id => targets.materials.has(id)) &&
        !targets.sections.has(plan.section.id))
      .map(plan => plan.section.id);
  }

  function noticeForRevision(rev, school) {
    const stored = r.notices.filter(row => row.school === school && row.revision === rev.id).at(-1);
    const impacts = revisionImpactForSchool(rev, school, { asOf: rev.date });
    if (impacts.length === 0 && !stored) return null;
    const corrected = [];
    const safe = [];
    const pending = [];
    const actions = [];
    for (const impact of impacts) {
      const sectionItem = section(impact.section);
      const transfer = transferability(rev, school, sectionItem, {
        term: termForDate(rev.date),
        grade: null,
      });
      if (rev.kind === 'correction') {
        corrected.push({
          section: impact.section,
          code: impact.code,
          version: impact.version,
          source: impact.source,
          pages: impact.pages,
          auto_apply: impact.auto_apply,
          distributed_copies: impact.distributed.reduce((sum, row) => sum + row.copies, 0),
        });
        if (transfer.state === 'safe') {
          safe.push(...transfer.safe.map(row => ({ ...row, for_section: impact.section })));
        } else {
          pending.push({ section: impact.section, reason: transfer.reason });
        }
      } else if (transfer.state === 'safe') {
        safe.push(...transfer.safe.map(row => ({ ...row, for_section: impact.section })));
        if (!transfer.safe.some(row => row.section === impact.section)) {
          pending.push({ section: impact.section, reason: transfer.reason });
        }
      } else {
        pending.push({ section: impact.section, reason: transfer.reason });
      }
      actions.push({
        section: impact.section,
        code: impact.code,
        action: rev.kind === 'correction'
          ? impact.auto_apply ? 'issue_corrected_page' : 'review_local_adaptation'
          : transfer.state === 'safe' ? 'switch_to_safe_version' : 'await_assessment',
        pages: impact.pages,
        licensed: impact.license.ok,
        license_reasons: [...new Set(impact.license.reasons)],
        homework_affected: impact.homework.length > 0,
        homework_copies: impact.homework.reduce((sum, row) => sum + row.copies, 0),
        distributed_copies: impact.distributed.reduce((sum, row) => sum + row.copies, 0),
        supplement_required: impact.distributed.length > 0,
        candidates: transfer.safe,
      });
    }
    // 靠本校自编内容继续上课的节单列出来，不因作者/教研组退出被误标成待替换。
    const continuing = unaffectedLocalSections(rev, school, { term: termForDate(rev.date) });
    // 明示同一教案下各版的评定状态：哪些可安全转用、哪些还要等教研人员评定。
    // 这份清单是提示，不改变上面按实际采用算出的替换/待确认范围。
    const codes = [...new Set(impacts.map(impact => impact.code))];
    const editions = editionStatusesForSchool(rev, school, codes, {
      term: termForDate(rev.date),
      grade: null,
    });
    // 只有收回才需要”替换/待确认”；勘误只补页或复核，不把校本节整体列为替换。
    const replacement = rev.kind === 'withdrawal'
      ? schoolPlan(school, { term: termForDate(rev.date), asOf: rev.date })
        .filter(plan => plan.section?.school === school)
        .filter(plan => plan.section && !continuing.includes(plan.section.id))
        .map(plan => plan.section.id)
      : [];
    return {
      id: stored?.id ?? `NOTICE-${school}-${rev.id}`,
      school,
      revision: rev.id,
      kind: rev.kind,
      date: rev.date,
      scope: [...rev.scope],
      affected_sections: impacts.map(row => row.section),
      corrected_sections: corrected,
      safe_versions: safe,
      pending_sections: pending,
      editions,
      continuing_local_sections: continuing,
      replacement_sections: replacement,
      impacted_lessons: [...new Set(impacts.flatMap(row => row.lessons))],
      actions,
      acknowledged: stored?.acknowledged ?? false,
      acknowledged_at: stored?.acknowledged_at ?? null,
      acknowledged_by: stored?.acknowledged_by ?? null,
    };
  }

  // 联盟修一道题时，已按母版完成课后题的学校要收到题页变动；
  // 已把本校题换掉的学校只按本校实际引用核对，不因标题相同被覆盖。
  function noticesForSchool(school, { asOf = null } = {}) {
    const output = [];
    for (const rev of r.revisions) {
      if (asOf && compareDate(rev.date, asOf) > 0) continue;
      const notice = noticeForRevision(rev, school);
      if (notice) output.push(notice);
    }
    return output;
  }

  function replacementAssessment(lessonRow, proposedSection) {
    const school = lessonSchool(lessonRow);
    const topic = topicCodeForLesson(lessonRow);
    const term = lessonTerm(lessonRow);
    const grade = lessonGrade(lessonRow);
    const base = {
      lesson: lessonRow.id,
      school,
      topic,
      assigned_lesson: lessonRow.assigned_lesson,
      proposed_section: proposedSection?.id ?? null,
      copies: lessonRow.copies,
      distributions: distributionsOf(lessonRow).map(row => ({
        id: row.id,
        section: row.section,
        date: row.date,
        mode: row.mode,
        copies: row.copies,
        purpose: row.purpose ?? 'classwork',
        replaceable: row.replaceable !== false,
        replaced_by: row.replaced_by ?? null,
      })),
    };
    const fail = reason => ({
      ...base,
      ok: false,
      reason,
      can_change: false,
      supplement_required: false,
      awaiting_confirmation: false,
      students_received: false,
    });
    if (!proposedSection) return fail('unknown_section');
    if (proposedSection.code !== topic) return fail('topic_mismatch');
    if (!sectionVisible(proposedSection, school)) return fail('not_published_to_school');
    // 替页先按课次实际采用的专题核对素材许可，学期只作适用检查。
    const license = sectionAllowed(proposedSection, school);
    if (!license.ok) return { ...fail('material_license'), license };
    if (!isSectionApplicable(proposedSection, { grade, term })) return fail('not_applicable');

    const current = activeDistributions(lessonRow);
    if (current.length === 0) {
      return {
        ...base,
        ok: true,
        license,
        can_change: true,
        supplement_required: false,
        awaiting_confirmation: false,
        action: 'replace_before_class',
        students_received: false,
        classroom_copies: lessonRow.copies,
      };
    }
    const paper = current.filter(row => row.mode === 'paper');
    const replaceableDigital = current.filter(row => row.mode === 'digital' && row.replaceable !== false);
    const fixedDigital = current.filter(row => row.mode === 'digital' && row.replaceable === false);
    return {
      ...base,
      ok: true,
      license,
      can_change: paper.length === 0 && fixedDigital.length === 0,
      supplement_required: paper.length > 0 || fixedDigital.length > 0,
      awaiting_confirmation: replaceableDigital.length > 0,
      action: paper.length > 0
        ? 'paper_insert'
        : replaceableDigital.length > 0
          ? 'confirm_digital_replacement'
          : 'supplement_only',
      supplement_copies: paper.reduce((sum, row) => sum + row.copies, 0) +
        fixedDigital.reduce((sum, row) => sum + row.copies, 0),
      digital_confirmation_required: replaceableDigital.length > 0,
      students_received: false,
      history: current.map(row => ({
        id: row.id,
        section: row.section,
        mode: row.mode,
        date: row.date,
        copies: row.copies,
      })),
    };
  }

  // ---------- 未来课次 ----------

  function plannedStatus(lessonRow, resolved, { asOf = null } = {}) {
    if (!resolved) return { status: 'pending_assessment', reason: 'no_licensed_edition' };
    const license = resolved.license;
    if (!license.ok) {
      return {
        status: license.reasons.includes('withdrawn_material') ? 'pending_assessment' : 'not_licensed',
        reason: [...new Set(license.reasons)].join(','),
      };
    }
    const revoked = withdrawnMaterials(asOf ?? lessonRow.assigned_lesson);
    if (resolved.section.ref.some(id => revoked.has(id))) {
      return { status: 'pending_assessment', reason: 'depends_on_withdrawn_material' };
    }
    return { status: 'ok', reason: null };
  }

  // 未登记年级的课次视为覆盖所有年级；查询某年级时不会被漏掉。
  function gradeMatches(lessonGradeId, grade) {
    return grade === null || grade === undefined ||
      lessonGradeId === null || lessonGradeId === undefined || lessonGradeId === grade;
  }

  // 未来课次按“上课那天”核对版次和材料：新节在学期中生效时，旧课次仍按当时合法版本领取；
  // 被收回的材料则标为待评定，不能发。
  function futurePlan(school, { from = null, to = null, term = null, grade = null, asOf = null } = {}) {
    const rows = r.lessons.filter(row => {
      if (lessonSchool(row) !== school) return false;
      if (!gradeMatches(lessonGrade(row), grade)) return false;
      if (term !== null && lessonTerm(row) !== term) return false;
      if (from && compareDate(lessonRowDate(row), from) < 0) return false;
      if (to && compareDate(lessonRowDate(row), to) > 0) return false;
      return true;
    });
    return rows
      .sort((a, b) => compareDate(a.assigned_lesson, b.assigned_lesson))
      .map(row => {
        const termId = lessonTerm(row);
        const gradeId = lessonGrade(row);
        const atDate = row.assigned_lesson;
        // 学校实际换过的版本优先：替页之后，未来课次的计划版本应反映本校的选择。
        const actual = row.actual_section ? section(row.actual_section) : null;
        const effective = actual &&
          (actual.school === null || actual.school === school) &&
          sectionOffered(actual, school)
          ? {
            section: actual,
            license: sectionAllowed(actual, school, { asOf: atDate }),
            source: sourceOf(actual),
          }
          : resolveAdoption(adoptionRow(row.adoption), {
            term: termId,
            grade: gradeId,
            asOf: atDate,
          });
        const codes = new Set([
          effective?.section.code,
          topicCodeForLesson(row),
          adoptionRow(row.adoption)?.code,
        ].filter(Boolean));
        const editions = [];
        for (const code of codes) {
          const candidates = sectionCandidates({
            code,
            school,
            grade: gradeId,
            term: termId,
            asOf: atDate,
            includeLocal: true,
            ignoreLicense: true,
          });
          for (const candidate of candidates) {
            if (editions.some(item => item.section === candidate.id)) continue;
            const license = sectionAllowed(candidate, school, { asOf: atDate });
            editions.push({
              section: candidate.id,
              code: candidate.code,
              version: candidate.version,
              source: sourceOf(candidate),
              scope: candidate.school ? 'school' : 'shared',
              available: license.ok,
              license,
              pages: pagesForSection(candidate, { asOf: atDate }),
            });
          }
        }
        const status = plannedStatus(row, effective, { asOf: atDate });
        return {
          lesson: row.id,
          assigned_lesson: row.assigned_lesson,
          term: termId,
          grade: gradeId,
          mode: row.mode,
          classroom_copies: row.copies,
          adoption: row.adoption,
          status: status.status,
          status_reason: status.reason,
          planned_section: effective ? {
            section: effective.section.id,
            code: effective.section.code,
            version: effective.section.version,
            source: effective.source,
            license: effective.license,
            pages: pagesForSection(effective.section, { asOf: atDate }),
          } : null,
          editions,
          distributions: distributionsOf(row),
          pages_to_supplement: pagesToSupplement(row),
          receipts: r.receipts.filter(item => item.lesson === row.id).map(item => ({
            id: item.id,
            corrections: item.corrections,
            handling: item.handling,
            state: item.state ?? null,
            confirmed_date: item.confirmed_date ?? null,
            proposed_section: item.proposed_section ?? null,
          })),
        };
      });
  }

  // ---------- 联盟 review、匿名汇总、脱敏 ----------

  function coveredSectionsForReview(rev, { school = null, schools: allowed = null } = {}) {
    const targets = revisionTargets(rev);
    const schools = school ? [school] : (allowed ?? allSchoolIds());
    const covered = [];
    for (const schoolId of schools) {
      const seen = new Set();
      for (const row of r.adoption.filter(item => item.school === schoolId)) {
        const resolved = resolveAdoption(row, { term: row.term, grade: row.grade, asOf: rev.date });
        if (!resolved) continue;
        const item = resolved.section;
        if (!item.ref.some(id => targets.materials.has(id)) && !targets.sections.has(item.id)) continue;
        const key = `${row.id}:${item.id}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const related = r.lessons.filter(lessonRow =>
          lessonRow.adoption === row.id &&
          (lessonRow.actual_section === item.id ||
            distributionsOf(lessonRow).some(dist => dist.section === item.id)));
        covered.push({
          school: schoolId,
          adoption: row.id,
          section: item.id,
          code: item.code,
          version: item.version,
          adopted_mode: row.mode,
          actual_mode: item.school ? 'local' : 'follow',
          source: sourceOf(item),
          term: row.term,
          lessons: related.map(lessonRow => lessonRow.id),
          distributed: related.flatMap(lessonRow =>
            distributionsOf(lessonRow)
              .filter(dist => dist.section === item.id)
              .map(dist => ({
                lesson: lessonRow.id,
                date: dist.date,
                copies: dist.copies,
                mode: dist.mode,
                replaced_by: dist.replaced_by ?? null,
              }))),
        });
      }
      // 换版之后才补报的旧讲义：旧课次、旧节都要出现在回执里。
      for (const lessonRow of r.lessons.filter(item => lessonSchool(item) === schoolId)) {
        for (const dist of distributionsOf(lessonRow)) {
          if (!dist.section) continue;
          const item = section(dist.section);
          if (!item) continue;
          if (!item.ref.some(id => targets.materials.has(id)) && !targets.sections.has(item.id)) continue;
          const key = `${lessonRow.adoption}:${item.id}`;
          if (seen.has(key)) continue;
          seen.add(key);
          covered.push({
            school: schoolId,
            adoption: lessonRow.adoption,
            section: item.id,
            code: item.code,
            version: item.version,
            adopted_mode: 'historical_distribution',
            actual_mode: 'historical_distribution',
            source: sourceOf(item),
            term: termForDate(dist.date),
            lessons: [lessonRow.id],
            distributed: [{
              lesson: lessonRow.id,
              date: dist.date,
              copies: dist.copies,
              mode: dist.mode,
              replaced_by: dist.replaced_by ?? null,
            }],
          });
        }
      }
    }
    return covered;
  }

  // 联盟 review 按勘误单列：将勘误与其涉及的素材、作者允许的使用方式一起看，
  // 不按节标题猜测覆盖范围。
  function reviewFor(rev, { school = null, schools = null } = {}, actorId = null) {
    const covered = coveredSectionsForReview(rev, { school, schools });
    const scopeSchools = school ? [school] : schools;
    const receipts = r.receipts
      .filter(item => item.corrections.includes(rev.id))
      .filter(item => !scopeSchools || scopeSchools.includes(lessonSchool(lesson(item.lesson))))
      .map(item => ({
        receipt: item.id,
        lesson: item.lesson,
        school: lessonSchool(lesson(item.lesson)),
        handling: item.handling,
        state: item.state ?? null,
        copies: item.copies,
        confirmed_date: item.confirmed_date ?? null,
        proposed_section: item.proposed_section ?? null,
      }));
    return {
      revision: rev.id,
      kind: rev.kind,
      date: rev.date,
      scope: [...rev.scope],
      targets: {
        materials: [...revisionTargets(rev).materials],
        sections: [...revisionTargets(rev).sections],
      },
      pages: { ...rev.pages },
      schools: [...new Set(covered.map(row => row.school))],
      covered_sections: covered,
      receipts,
      confirmed: receipts.filter(row => row.state === 'confirmed'),
      pending_confirmation: receipts.filter(row => row.state !== 'confirmed' &&
        ['replace_proposed', 'pending_replace'].includes(row.handling)),
      generated_at: new Date(clock()).toISOString(),
      generated_by: actorId,
      note: '按勘误单列实际采用的节；同一校已换版后补报的旧课次仍保留。',
    };
  }

  function anonymizedLessons({ from = null, to = null, grade = null, term = null } = {}) {
    const schoolIds = allSchoolIds();
    const bucket = new Map(schoolIds.map((id, index) => [id, `school-${index + 1}`]));
    const rows = r.lessons.filter(row => {
      const date = row.assigned_lesson;
      if (from && compareDate(date, from) < 0) return false;
      if (to && compareDate(date, to) > 0) return false;
      if (!gradeMatches(lessonGrade(row), grade)) return false;
      if (term !== null && lessonTerm(row) !== term) return false;
      return true;
    });
    const grouped = new Map();
    for (const row of rows) {
      const school = lessonSchool(row);
      if (!school) continue;
      const key = `${school}:${lessonGrade(row) ?? ''}:${lessonTerm(row) ?? ''}`;
      if (!grouped.has(key)) {
        grouped.set(key, {
          school: bucket.get(school),
          grade: lessonGrade(row),
          term: lessonTerm(row),
          lessons: 0,
          planned_copies: 0,
          distributed_copies: 0,
          modes: { paper: 0, digital: 0 },
          corrections: new Set(),
          pending_replacements: 0,
        });
      }
      const item = grouped.get(key);
      item.lessons += 1;
      item.planned_copies += row.copies;
      item.modes[row.mode] = (item.modes[row.mode] ?? 0) + 1;
      for (const dist of distributionsOf(row)) item.distributed_copies += dist.copies;
      for (const receipt of r.receipts.filter(rec => rec.lesson === row.id)) {
        for (const id of receipt.corrections) item.corrections.add(id);
        if (receipt.handling === 'replace_proposed' || receipt.handling === 'pending_replace') {
          item.pending_replacements += 1;
        }
      }
    }
    return [...grouped.values()]
      .map(item => ({ ...item, corrections: [...item.corrections] }))
      .sort((a, b) => a.school.localeCompare(b.school));
  }

  // 联盟只能拿到修订事实：范围内受影响的学校/版本计数，不含各校课次与正文。
  function authorizedRevisions(actorId) {
    const id = actorGroup(actorId);
    if (!id) return [];
    const schools = allSchoolIds().filter(school => {
      if (isSchoolGroup(id)) return id === school;
      return isWithin(school, id);
    });
    return r.revisions.map(rev => {
      const impacts = schools.flatMap(school =>
        revisionImpactForSchool(rev, school).map(row => ({ ...row, school })));
      return {
        id: rev.id,
        kind: rev.kind,
        date: rev.date,
        scope: [...rev.scope],
        pages: { ...rev.pages },
        affected_schools: [...new Set(impacts.map(row => row.school))],
        affected_sections: [...new Set(impacts.map(row => row.section))],
        affected_editions: [...new Set(impacts.map(row => `${row.code}@v${row.version}`))],
      };
    });
  }

  function redactSection(sectionItem, actorId) {
    if (!sectionItem) return null;
    const output = structuredClone(sectionItem);
    const actorGroupId = actorGroup(actorId);
    const isLocal = Boolean(sectionItem.school);
    const own = sectionItem.author === actorId ||
      (isLocal && actorGroupId === sectionItem.school) ||
      (isEditor(actorId) && isLocal && isWithin(sectionItem.school, actorGroupId));
    if (isLocal && !own) {
      delete output.body;
      output.body_redacted = true;
    }
    return output;
  }

  function redactMaterial(item, actorId) {
    if (!item) return null;
    const output = structuredClone(item);
    const actorGroupId = actorGroup(actorId);
    const owner = item.owner === actorId;
    const licensed = Boolean(actorGroupId) &&
      item.allowed.some(allowed => isWithin(actorGroupId, allowed));
    if (!owner && !licensed) {
      delete output.body;
      output.body_redacted = true;
    }
    return output;
  }

  return {
    records: r,
    today: () => todayIso(clock),
    group,
    groupChain,
    isWithin,
    descendants,
    groupActive,
    author,
    material,
    section,
    revision,
    lesson,
    adoptionRow,
    term,
    termRank,
    termForDate,
    isSchoolGroup,
    allSchoolIds,
    actorGroup,
    actorRole,
    isAllianceActor,
    isEditor,
    canReadSchool,
    canActForSchool,
    isMaterialOwner,
    canEditSection,
    canSetApplicability,
    isSectionApplicable,
    publicationsFor,
    sectionVisible,
    sectionOffered,
    sourceOf,
    revisionsUpTo,
    withdrawnMaterials,
    materialRevoked,
    topicMode,
    materialAccess,
    usesMode,
    sectionMaterialChecks,
    sectionAllowed,
    sectionCandidates,
    latestEdition,
    adoptionCode,
    resolveAdoption,
    appliesToTerm,
    schoolPlan,
    lessonSchool,
    lessonTerm,
    lessonGrade,
    topicCodeForLesson,
    distributionsOf,
    activeDistributions,
    revisionTargets,
    pageFor,
    sectionsAffectedBy,
    revisionsAffectingSection,
    latestCorrectionsFor,
    pagesForSection,
    pagesToSupplement,
    distributionsForSection,
    lessonsForSection,
    revisionImpactForSection,
    revisionImpactForSchool,
    historicalSectionsForSchool,
    assessmentsFor,
    assessmentVerdict,
    safeAlternatives,
    transferability,
    unaffectedLocalSections,
    noticesForSchool,
    noticeForRevision,
    replacementAssessment,
    plannedStatus,
    futurePlan,
    coveredSectionsForReview,
    reviewFor,
    anonymizedLessons,
    authorizedRevisions,
    redactSection,
    redactMaterial,
  };
}
