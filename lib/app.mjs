import { createPolicy, HANDLINGS, ASSESSMENT_VERDICTS, DISTRIBUTION_PURPOSES, todayIso } from './policy.mjs';
import { isIsoDate, compareDate } from './dates.mjs';
import { badRequest, conflict, forbidden, notFound, unauthorized, ServiceError } from './errors.mjs';

const MODES = new Set(['paper', 'digital']);
const ADOPTION_MODES = new Set(['follow', 'local']);
const REVISION_KINDS = new Set(['correction', 'withdrawal']);

function fail(status, code, message, details) {
  throw new ServiceError(status, code, message, details);
}

function text(value, field, { required = true, max = 200 } = {}) {
  if (value === undefined || value === null || value === '') {
    if (!required) return null;
    fail(400, 'invalid_field', `${field} 不能为空`);
  }
  if (typeof value !== 'string' || value.length > max) {
    fail(400, 'invalid_field', `${field} 必须是长度不超过 ${max} 的文本`);
  }
  return value;
}

function stringList(value, field) {
  if (!Array.isArray(value) || value.length === 0) {
    fail(400, 'invalid_field', `${field} 必须是非空数组`);
  }
  const seen = new Set();
  for (const item of value) {
    if (typeof item !== 'string' || !item) fail(400, 'invalid_field', `${field} 只能包含标识`);
    if (seen.has(item)) fail(400, 'invalid_field', `${field} 含重复标识：${item}`);
    seen.add(item);
  }
  return [...seen];
}

function integer(value, field, { min = 0 } = {}) {
  if (!Number.isInteger(value) || value < min) {
    fail(400, 'invalid_field', `${field} 必须是不小于 ${min} 的整数`);
  }
  return value;
}

function date(value, field) {
  if (!isIsoDate(value)) fail(400, 'invalid_field', `${field} 必须是 YYYY-MM-DD`);
  return value;
}

function oneOf(value, allowed, field) {
  if (!allowed.has(value)) {
    fail(400, 'invalid_field', `${field} 只能是 ${[...allowed].join('、')}`);
  }
  return value;
}

export function createApp(store, { clock = () => new Date() } = {}) {
  const policyFor = () => createPolicy(store, { clock });

  function actorOf(request) {
    const value = request.headers?.['x-actor'] ?? request.query?.actor ?? request.body?.actor;
    if (!value) throw unauthorized('请提供 x-actor 或 actor');
    if (typeof value !== 'string') throw unauthorized('身份必须是文本');
    return value;
  }

  async function persisted(result) {
    await store.save();
    return result;
  }

  function requireActor(request) {
    const actorId = actorOf(request);
    const p = policyFor();
    if (!p.author(actorId) && !p.group(actorId)) throw unauthorized(`未知身份：${actorId}`);
    if (p.author(actorId)?.active === false) throw forbidden(`身份已退出：${actorId}`);
    return actorId;
  }

  function requireSchoolReader(request, school) {
    const actorId = requireActor(request);
    const p = policyFor();
    if (!p.group(school) || !p.isSchoolGroup(school)) throw notFound('school_not_found', `学校不存在：${school}`);
    if (!p.canReadSchool(actorId, school)) throw forbidden(`无权查看 ${school} 的校内安排`);
    return { actorId, p };
  }

  function requireSchoolWriter(request, school) {
    const actorId = requireActor(request);
    const p = policyFor();
    if (!p.group(school) || !p.isSchoolGroup(school)) throw notFound('school_not_found', `学校不存在：${school}`);
    if (!p.canActForSchool(actorId, school)) throw forbidden(`无权替 ${school} 登记`);
    return { actorId, p };
  }

  function requireEditor(request) {
    const actorId = requireActor(request);
    const p = policyFor();
    if (!p.isEditor(actorId)) throw forbidden('该操作需要教研员身份');
    return { actorId, p };
  }

  function sectionOr404(p, id) {
    const row = p.section(id);
    if (!row) throw notFound('section_not_found', `节不存在：${id}`);
    return row;
  }

  function materialOr404(p, id) {
    const row = p.material(id);
    if (!row) throw notFound('material_not_found', `材料不存在：${id}`);
    return row;
  }

  function lessonOr404(p, id) {
    const row = p.lesson(id);
    if (!row) throw notFound('lesson_not_found', `课次不存在：${id}`);
    return row;
  }

  function revisionOr404(p, id) {
    const row = p.revision(id);
    if (!row) throw notFound('revision_not_found', `勘误不存在：${id}`);
    return row;
  }

  const routes = [];
  function route(method, pattern, handler) {
    const segments = pattern.split('/').filter(Boolean);
    routes.push({ method, segments, handler });
  }

  function match(method, pathname) {
    const parts = pathname.split('/').filter(Boolean);
    for (const candidate of routes) {
      if (candidate.method !== method) continue;
      if (candidate.segments.length !== parts.length) continue;
      const params = {};
      let ok = true;
      for (const [index, segment] of candidate.segments.entries()) {
        if (segment.startsWith(':')) params[segment.slice(1)] = decodeURIComponent(parts[index]);
        else if (segment !== parts[index]) {
          ok = false;
          break;
        }
      }
      if (ok) return { handler: candidate.handler, params };
    }
    return null;
  }

  // ---------- 查询：作者、材料、节 ----------

  route('GET', '/health', async () => ({ status: 200, body: { ok: true, today: todayIso(clock) } }));

  route('GET', '/groups', async () => {
    const p = policyFor();
    return { status: 200, body: p.records.groups };
  });

  route('GET', '/authors', async () => {
    const p = policyFor();
    return {
      status: 200,
      body: p.records.authors.map(row => ({
        id: row.id,
        group: row.group,
        role: row.role,
        active: row.active !== false,
      })),
    };
  });

  route('GET', '/terms', async () => ({ status: 200, body: policyFor().records.terms }));

  route('GET', '/materials/:id', async ({ params, request }) => {
    const p = policyFor();
    const actorId = requireActor(request);
    const row = materialOr404(p, params.id);
    return { status: 200, body: p.redactMaterial(row, actorId) };
  });

  route('GET', '/sections/:id', async ({ params, request }) => {
    const p = policyFor();
    const actorId = requireActor(request);
    const row = sectionOr404(p, params.id);
    const actorGroupId = p.actorGroup(actorId);
    const visible = p.sectionVisible(row, actorGroupId);
    const own = row.author === actorId ||
      (row.school && actorGroupId === row.school) ||
      (p.isEditor(actorId) && row.school && p.isWithin(row.school, actorGroupId));
    if (!visible && !own) throw forbidden('该节未向你的组别发布');
    const output = p.redactSection(row, actorId);
    output.materials = row.ref.map(id => p.redactMaterial(p.material(id), actorId));
    output.publications = p.publicationsFor(row.id);
    output.applicability = p.records.applicability.filter(item => item.section === row.id);
    output.pages = p.pagesForSection(row);
    if (actorGroupId) {
      output.license = row.school && actorGroupId !== row.school && !p.isEditor(actorId)
        ? null
        : p.sectionAllowed(row, actorGroupId);
    }
    return { status: 200, body: output };
  });

  route('GET', '/sections', async ({ query, request }) => {
    const p = policyFor();
    const actorId = requireActor(request);
    const actorGroupId = p.actorGroup(actorId);
    if (!actorGroupId) throw forbidden('身份没有组别');
    const code = query.code ? text(query.code, 'code') : null;
    const rows = p.records.sections
      .filter(row => (code ? row.code === code : true))
      .filter(row => p.sectionVisible(row, actorGroupId) || row.author === actorId ||
        (row.school && actorGroupId === row.school))
      .map(row => p.redactSection(row, actorId));
    return { status: 200, body: rows };
  });

  route('GET', '/revisions', async ({ request }) => {
    const p = policyFor();
    const actorId = requireActor(request);
    // 联盟只看到授权范围内的修订事实：范围、日期、页号，不含本校正文。
    return { status: 200, body: p.authorizedRevisions(actorId) };
  });

  route('GET', '/revisions/:id', async ({ params, request }) => {
    const p = policyFor();
    const actorId = requireActor(request);
    const rev = revisionOr404(p, params.id);
    const actorGroupId = p.actorGroup(actorId);
    const related = [...p.revisionTargets(rev).materials].map(id => p.material(id)).filter(Boolean);
    if (!related.some(item => item.allowed.some(allowed => p.isWithin(actorGroupId, allowed)) ||
      item.owner === actorId) && !p.isEditor(actorId)) {
      throw forbidden('该勘误不在你的授权范围内');
    }
    return {
      status: 200,
      body: {
        id: rev.id,
        kind: rev.kind,
        date: rev.date,
        scope: [...rev.scope],
        pages: { ...rev.pages },
        targets: {
          materials: [...p.revisionTargets(rev).materials],
          sections: [...p.revisionTargets(rev).sections],
        },
      },
    };
  });

  // ---------- 学校：采用与计划 ----------

  route('GET', '/schools/:school/plan', async ({ params, query, request }) => {
    const { p } = requireSchoolReader(request, params.school);
    const term = query.term ? text(query.term, 'term') : null;
    const grade = query.grade ?? null;
    const plan = p.schoolPlan(params.school, { term, grade, asOf: query.asOf ?? null });
    return {
      status: 200,
      body: plan.map(row => ({
        code: row.code,
        adoption: row.adoption.id,
        adopted_mode: row.adoption.mode,
        term: row.adoption.term,
        grade: row.adoption.grade ?? null,
        section: row.section?.id ?? null,
        version: row.section?.version ?? null,
        source: row.source,
        mode: row.mode,
        available: row.available ?? row.license?.ok ?? false,
        status: row.section && (row.available ?? row.license?.ok) ? 'ok' : 'pending_assessment',
        active_from: row.section?.active ?? null,
        ref: row.section?.ref ?? [],
        license: row.license,
        pages: row.section ? p.pagesForSection(row.section, { asOf: query.asOf ?? null }) : {},
        publications: row.section ? p.publicationsFor(row.section.id) : [],
        applicability: row.section
          ? p.records.applicability.filter(item => item.section === row.section.id)
          : [],
      })),
    };
  });

  route('GET', '/schools/:school/notices', async ({ params, request }) => {
    const { p } = requireSchoolReader(request, params.school);
    return { status: 200, body: p.noticesForSchool(params.school) };
  });

  route('GET', '/schools/:school/notices/:revision', async ({ params, request }) => {
    const { p } = requireSchoolReader(request, params.school);
    const rev = revisionOr404(p, params.revision);
    const notice = p.noticeForRevision(rev, params.school);
    if (!notice) throw notFound('notice_not_found', '该勘误不影响这所学校');
    return { status: 200, body: notice };
  });

  route('GET', '/schools/:school/future', async ({ params, query, request }) => {
    const { p } = requireSchoolReader(request, params.school);
    const from = query.from ? date(query.from, 'from') : null;
    const to = query.to ? date(query.to, 'to') : null;
    return {
      status: 200,
      body: p.futurePlan(params.school, {
        from,
        to,
        term: query.term ? text(query.term, 'term') : null,
        grade: query.grade ?? null,
        asOf: query.asOf ?? todayIso(clock),
      }),
    };
  });

  route('GET', '/schools/:school/lessons/:lesson', async ({ params, request }) => {
    const { p } = requireSchoolReader(request, params.school);
    const lessonRow = lessonOr404(p, params.lesson);
    if (p.lessonSchool(lessonRow) !== params.school) {
      throw notFound('lesson_not_found', '该课次不属于这所学校');
    }
    const adoption = p.adoptionRow(lessonRow.adoption);
    const resolved = p.resolveAdoption(adoption, {
      term: p.lessonTerm(lessonRow),
      grade: p.lessonGrade(lessonRow),
    });
    return {
      status: 200,
      body: {
        ...lessonRow,
        school: params.school,
        grade: p.lessonGrade(lessonRow),
        term: p.lessonTerm(lessonRow),
        planned: resolved ? {
          section: resolved.section.id,
          code: resolved.section.code,
          version: resolved.section.version,
          source: resolved.source,
          license: resolved.license,
          pages: p.pagesForSection(resolved.section),
        } : null,
        pages_to_supplement: p.pagesToSupplement(lessonRow),
        receipts: p.records.receipts.filter(item => item.lesson === lessonRow.id),
      },
    };
  });

  route('GET', '/schools/:school/lessons/:lesson/replacement', async ({ params, query, request }) => {
    const { p } = requireSchoolReader(request, params.school);
    const lessonRow = lessonOr404(p, params.lesson);
    if (p.lessonSchool(lessonRow) !== params.school) {
      throw notFound('lesson_not_found', '该课次不属于这所学校');
    }
    const proposedId = query.section ? text(query.section, 'section') : null;
    if (!proposedId) throw badRequest('invalid_field', '缺少 proposed section');
    const proposed = sectionOr404(p, proposedId);
    return { status: 200, body: p.replacementAssessment(lessonRow, proposed) };
  });

  route('POST', '/schools/:school/lessons/:lesson/replacement', async ({ params, request }) => {
    const { p, actorId } = requireSchoolWriter(request, params.school);
    const lessonRow = lessonOr404(p, params.lesson);
    if (p.lessonSchool(lessonRow) !== params.school) {
      throw notFound('lesson_not_found', '该课次不属于这所学校');
    }
    const proposed = sectionOr404(p, text(request.body?.proposed_section, 'proposed_section'));
    const assessment = p.replacementAssessment(lessonRow, proposed);
    return persisted({ status: 200, body: { ...assessment, assessed_by: actorId } });
  });

  route('POST', '/adoption', async ({ request }) => {
    const body = request.body ?? {};
    const actorId = requireActor(request);
    const p = policyFor();
    const school = text(body.school, 'school');
    if (!p.isSchoolGroup(school)) throw notFound('school_not_found', `学校不存在：${school}`);
    if (!p.canActForSchool(actorId, school)) throw forbidden(`无权替 ${school} 登记采用`);
    const mode = oneOf(body.mode, ADOPTION_MODES, 'mode');
    const term = text(body.term, 'term');
    if (!p.term(term)) throw badRequest('invalid_term', `学期不存在：${term}`);
    const grade = body.grade ?? null;

    // 可以订整份教案（只给 code），也可以只继承其中明确列出的节。
    let sectionItem = null;
    if (body.section !== undefined && body.section !== null) {
      sectionItem = sectionOr404(p, text(body.section, 'section'));
    }
    const code = body.code !== undefined && body.code !== null
      ? text(body.code, 'code')
      : sectionItem?.code ?? null;
    if (!code) throw badRequest('invalid_field', 'section 或 code 至少给一个');
    if (mode === 'local') {
      if (!sectionItem) throw badRequest('invalid_section', 'local 采用必须指明本校签发的节');
      if (sectionItem.school !== school) throw badRequest('invalid_section', 'local 采用必须指向本校签发的节');
    } else if (sectionItem?.school && sectionItem.school !== school) {
      throw badRequest('invalid_section', '不能继承其它学校签发的节');
    }

    let include = null;
    if (body.include !== undefined && body.include !== null) {
      include = stringList(body.include, 'include');
      for (const id of include) {
        const row = p.section(id);
        if (!row) throw notFound('section_not_found', `节不存在：${id}`);
        if (row.code !== code && row.id !== code) {
          throw badRequest('invalid_section', `include 只能列该教案内的节：${id}`);
        }
      }
    }

    if (sectionItem) {
      if (!p.sectionVisible(sectionItem, school)) {
        fail(409, 'not_published', '该节没有发布到这所学校');
      }
      const license = p.sectionAllowed(sectionItem, school);
      if (!license.ok) {
        fail(409, 'license_denied',
          mode === 'local' ? '本校节的引用材料没有合法许可' : '材料许可不允许该校继承该节',
          license);
      }
    } else {
      // 订整份教案时至少要有一节对学校可见且许可成立。
      const available = p.records.sections.filter(row =>
        row.code === code && p.sectionVisible(row, school) && p.sectionAllowed(row, school).ok);
      if (available.length === 0) {
        fail(409, 'license_denied', `教案 ${code} 没有该校可用的节`);
      }
    }

    const duplicate = p.records.adoption.find(row =>
      row.school === school && row.term === term &&
      (row.grade ?? null) === grade &&
      ((sectionItem && row.section === sectionItem.id) ||
        (!sectionItem && row.code === code && row.section === null)));
    if (duplicate) {
      throw conflict('duplicate_adoption', `该校已登记过 ${sectionItem?.id ?? code} 的 ${term} 学期采用`);
    }
    const row = store.insert('adoption', {
      school,
      code,
      section: sectionItem?.id ?? null,
      mode,
      term,
      grade,
      include,
    });
    store.event(actorId, 'adoption.create', row.id, {
      school, code, section: sectionItem?.id ?? null, mode, term, include,
    });
    return persisted({ status: 201, body: row });
  });

  route('GET', '/schools/:school/adoption', async ({ params, request }) => {
    const { p } = requireSchoolReader(request, params.school);
    return {
      status: 200,
      body: p.records.adoption.filter(row => row.school === params.school),
    };
  });

  route('POST', '/lessons', async ({ request }) => {
    const body = request.body ?? {};
    const actorId = requireActor(request);
    const p = policyFor();
    const adoption = p.adoptionRow(text(body.adoption, 'adoption'));
    if (!adoption) throw notFound('adoption_not_found', `采用不存在：${body.adoption}`);
    if (!p.canActForSchool(actorId, adoption.school)) throw forbidden('无权替该校登记课次');
    const assigned = date(body.assigned_lesson, 'assigned_lesson');
    const mode = oneOf(body.mode, MODES, 'mode');
    const copies = integer(body.copies ?? 0, 'copies');
    const grade = body.grade ?? adoption.grade ?? null;
    const duplicate = p.records.lessons.find(row =>
      row.adoption === adoption.id && row.assigned_lesson === assigned);
    if (duplicate) throw conflict('duplicate_lesson', '同一采用已有同日课次');
    const row = store.insert('lessons', {
      adoption: adoption.id,
      assigned_lesson: assigned,
      mode,
      copies,
      distributed: null,
      actual_section: body.actual_section ?? null,
      reported: null,
      grade,
      distributions: [],
      switches: [],
    });
    store.event(actorId, 'lesson.create', row.id, { adoption: adoption.id, assigned });
    return persisted({ status: 201, body: row });
  });

  route('POST', '/lessons/:id/distributions', async ({ params, request }) => {
    const body = request.body ?? {};
    const actorId = requireActor(request);
    const p = policyFor();
    const lessonRow = lessonOr404(p, params.id);
    const school = p.lessonSchool(lessonRow);
    if (!p.canActForSchool(actorId, school)) throw forbidden('无权替该校登记发放');
    const sectionItem = sectionOr404(p, text(body.section, 'section'));
    if (!p.sectionVisible(sectionItem, school)) {
      fail(409, 'not_published', '该节没有发布到这所学校');
    }
    if (sectionItem.code !== p.topicCodeForLesson(lessonRow) &&
        sectionItem.code !== p.adoptionRow(lessonRow.adoption)?.code) {
      fail(409, 'topic_mismatch', '发放的节不属于该课次专题');
    }
    // 历史发放只做追加：换版后补报旧讲义不能覆盖旧课次。
    const used = date(body.date, 'date');
    const current = p.activeDistributions(lessonRow);
    if (current.some(row => row.section === sectionItem.id && row.date === used)) {
      throw conflict('duplicate_distribution', '同一版次同一天已有发放记录');
    }
    const mode = body.mode ? oneOf(body.mode, MODES, 'mode') : lessonRow.mode;
    const copies = integer(body.copies ?? lessonRow.copies, 'copies');
    const purpose = body.purpose ? oneOf(body.purpose, DISTRIBUTION_PURPOSES, 'purpose') : 'classwork';
    const replaceable = mode === 'digital' ? body.replaceable !== false : false;
    const license = p.sectionAllowed(sectionItem, school, { asOf: used });
    // 已被作者收回的材料不能再作为新课次发放；历史补报仍可登记，但不改变“能不能发”。
    if (!license.ok && license.reasons.includes('withdrawn_material') && used >= todayIso(clock)) {
      fail(409, 'withdrawn_material', '该节引用的材料已被收回，不能作为新发放', license);
    }
    const sequence = (lessonRow.distributions?.length ?? 0) + 1;
    const distribution = {
      id: `${lessonRow.id}-D${sequence}`,
      section: sectionItem.id,
      date: used,
      mode,
      copies,
      purpose,
      source: 'reported',
      replaceable,
      replaced_by: null,
      reported: body.reported ?? todayIso(clock),
    };
    lessonRow.distributions.push(distribution);
    // 顶层字段只反映最近一次发放；先换版再补报旧讲义时，actual_section 保持换版结果。
    const latest = [...lessonRow.distributions]
      .sort((a, b) => compareDate(b.date, a.date))
      .at(0);
    lessonRow.actual_section ??= sectionItem.id;
    if (latest && latest.id === distribution.id) {
      lessonRow.mode = mode;
      lessonRow.copies = copies;
      lessonRow.distributed = used;
    }
    lessonRow.reported = body.reported ?? lessonRow.reported ?? todayIso(clock);
    store.event(actorId, 'lesson.distribute', lessonRow.id, {
      distribution: distribution.id,
      section: sectionItem.id,
      date: used,
      mode,
      copies,
    });
    return persisted({
      status: 201,
      body: { lesson: lessonRow.id, distribution, license, students_received: true },
    });
  });

  route('POST', '/lessons/:id/switch', async ({ params, request }) => {
    const body = request.body ?? {};
    const actorId = requireActor(request);
    const p = policyFor();
    const lessonRow = lessonOr404(p, params.id);
    const school = p.lessonSchool(lessonRow);
    if (!p.canActForSchool(actorId, school)) throw forbidden('无权替该校更换课次用节');
    const proposed = sectionOr404(p, text(body.section, 'section'));
    const assessment = p.replacementAssessment(lessonRow, proposed);
    if (!assessment.ok) {
      fail(409, 'replacement_not_allowed', '该课次不能换成这版', assessment);
    }
    if (lessonRow.actual_section === proposed.id) {
      throw conflict('already_current', `该课次已经使用 ${proposed.id}`);
    }
    const effective = body.effective_date ? date(body.effective_date, 'effective_date') : null;
    const record = {
      from: lessonRow.actual_section ?? null,
      to: proposed.id,
      at: new Date(clock()).toISOString(),
      effective_date: effective,
      by: actorId,
      assessment: {
        can_change: assessment.can_change,
        supplement_required: assessment.supplement_required,
        awaiting_confirmation: assessment.awaiting_confirmation,
        action: assessment.action,
      },
    };
    lessonRow.switches.push(record);
    // 换版本身只改变后续使用版本；已发到学生手里的纸本和数字副本不动。
    lessonRow.actual_section = proposed.id;
    let receipt = null;
    const active = p.activeDistributions(lessonRow);
    if (active.length > 0) {
      const handling = active.some(row => row.mode === 'paper')
        ? 'paper_insert'
        : 'replace_proposed';
      const corrections = [...new Set(p.revisionsAffectingSection(proposed).map(rev => rev.id))];
      receipt = store.insert('receipts', {
        lesson: lessonRow.id,
        correction: corrections[0] ?? null,
        corrections,
        handling,
        copies: handling === 'paper_insert'
          ? active.filter(row => row.mode === 'paper').reduce((sum, row) => sum + row.copies, 0)
          : 0,
        proposed_section: proposed.id,
        state: handling === 'paper_insert' ? 'reported' : 'proposed',
        confirmed_date: null,
        reported: body.reported ?? todayIso(clock),
      });
      store.event(actorId, 'receipt.create', receipt.id, { lesson: lessonRow.id, handling });
    }
    store.event(actorId, 'lesson.switch', lessonRow.id, record);
    return persisted({
      status: 200,
      body: { lesson: lessonRow.id, switch: record, receipt, students_received: false },
    });
  });

  route('POST', '/lessons/:id/receipts', async ({ params, request }) => {
    const body = request.body ?? {};
    const actorId = requireActor(request);
    const p = policyFor();
    const lessonRow = lessonOr404(p, params.id);
    const school = p.lessonSchool(lessonRow);
    if (!p.canActForSchool(actorId, school)) throw forbidden('无权替该校报回执');
    const handling = body.handling
      ? oneOf(body.handling, HANDLINGS, 'handling')
      : 'no_action';
    const corrections = body.corrections
      ? stringList(body.corrections, 'corrections')
      : [text(body.correction, 'correction')];
    for (const id of corrections) revisionOr404(p, id);
    const copies = integer(body.copies ?? 0, 'copies');
    const active = p.activeDistributions(lessonRow);
    if (handling === 'no_action' && copies > 0) {
      fail(400, 'invalid_field', 'no_action 不应带补发份数');
    }
    if (handling !== 'replace_proposed' && active.length === 0 &&
        !['not_applicable', 'no_action', 'pending_replace'].includes(handling)) {
      fail(409, 'no_distribution', '该课次还没有实际发放，不能登记补页或替换结果');
    }
    const proposed = body.proposed_section ? sectionOr404(p, body.proposed_section) : null;
    if (handling === 'replace_proposed' && !proposed) {
      fail(400, 'invalid_field', 'replace_proposed 需要 proposed_section');
    }
    const row = store.insert('receipts', {
      lesson: lessonRow.id,
      correction: corrections[0],
      corrections,
      handling,
      copies,
      proposed_section: proposed?.id ?? null,
      state: handling === 'replace_proposed'
        ? 'proposed'
        : ['replaced', 'paper_insert', 'supplementary'].includes(handling)
          ? 'reported'
          : 'open',
      confirmed_date: null,
      reported: body.reported ?? todayIso(clock),
    });
    store.event(actorId, 'receipt.create', row.id, {
      lesson: lessonRow.id,
      handling,
      corrections,
      copies,
    });
    return persisted({ status: 201, body: row });
  });

  route('POST', '/receipts/:id/confirm', async ({ params, request }) => {
    const body = request.body ?? {};
    const actorId = requireActor(request);
    const p = policyFor();
    const receipt = store.find('receipts', params.id);
    if (!receipt) throw notFound('receipt_not_found', `回执不存在：${params.id}`);
    const lessonRow = lessonOr404(p, receipt.lesson);
    const school = p.lessonSchool(lessonRow);
    if (!p.canActForSchool(actorId, school)) throw forbidden('无权确认该回执');
    const active = p.activeDistributions(lessonRow);
    const target = receipt.proposed_section ? p.section(receipt.proposed_section) : null;
    if (!target) throw badRequest('missing_proposal', '回执没有提出替换版本');
    // 确认前重新核对：替代版本必须仍向本校发布且材料许可成立。
    if (!p.sectionVisible(target, school)) {
      fail(409, 'not_published', '替代版本没有发布到这所学校', { section: target.id });
    }
    const targetLicense = p.sectionAllowed(target, school);
    if (!targetLicense.ok) {
      fail(409, 'license_denied', '替代版本的材料许可已不成立，不能确认替换', targetLicense);
    }
    if (!active.some(row => row.mode === 'digital' && row.replaceable !== false)) {
      throw conflict('not_replaceable', '没有可替换的数字副本；纸本只能补发');
    }
    if (body.handling && body.handling !== 'replaced') {
      throw badRequest('invalid_field', '确认替换只能使用 replaced');
    }
    const confirmedDate = date(body.confirmed_date ?? todayIso(clock), 'confirmed_date');
    // 必须改存储里的那几行；active 列表是副本，改了也不会留下替换确认。
    const digital = lessonRow.distributions.filter(row =>
      row.mode === 'digital' && row.replaceable !== false &&
      (row.replaced_by === null || row.replaced_by === undefined));
    if (digital.length === 0) throw conflict('already_replaced', '数字副本已经确认替换过');
    for (const row of digital) {
      row.replaced_by = target.id;
      row.replaced_at = confirmedDate;
      row.replaced_confirmed = true;
    }
    receipt.state = 'confirmed';
    receipt.handling = 'replaced';
    receipt.confirmed_date = confirmedDate;
    receipt.confirmed_by = actorId;
    receipt.copies = digital.reduce((sum, row) => sum + row.copies, 0);
    store.event(actorId, 'receipt.confirm', receipt.id, {
      lesson: lessonRow.id,
      section: target.id,
      confirmed_date: confirmedDate,
    });
    return persisted({
      status: 200,
      body: {
        receipt,
        lesson: lessonRow.id,
        replaced_distributions: digital.map(row => row.id),
        students_received: true,
        copies: receipt.copies,
        confirmed_date: confirmedDate,
      },
    });
  });

  route('POST', '/notices/:school/:revision/ack', async ({ params, request }) => {
    const { p, actorId } = requireSchoolReader(request, params.school);
    const rev = revisionOr404(p, params.revision);
    const notice = p.noticeForRevision(rev, params.school);
    if (!notice) throw notFound('notice_not_found', '该勘误不影响这所学校');
    let stored = store.records.notices.find(row =>
      row.school === params.school && row.revision === rev.id);
    if (!stored) {
      stored = store.insert('notices', {
        school: params.school,
        revision: rev.id,
        acknowledged: false,
      });
    }
    stored.acknowledged = true;
    stored.acknowledged_at = new Date(clock()).toISOString();
    stored.acknowledged_by = actorId;
    store.event(actorId, 'notice.ack', stored.id, { school: params.school, revision: rev.id });
    return persisted({ status: 200, body: notice });
  });

  // ---------- 作者登记 ----------

  route('POST', '/materials/:id/publications', async ({ params, request }) => {
    const body = request.body ?? {};
    const actorId = requireActor(request);
    const p = policyFor();
    const item = materialOr404(p, params.id);
    if (item.owner !== actorId && !p.isEditor(actorId)) throw forbidden('只有材料作者能改发布范围');
    const audiences = stringList(body.audiences, 'audiences');
    for (const id of audiences) {
      if (!p.group(id)) throw badRequest('unknown_group', `组别不存在：${id}`);
    }
    item.allowed = audiences;
    store.event(actorId, 'material.publish', item.id, { audiences });
    return persisted({ status: 200, body: item });
  });

  route('POST', '/sections', async ({ request }) => {
    const body = request.body ?? {};
    const actorId = requireActor(request);
    const p = policyFor();
    const code = text(body.code, 'code');
    const version = integer(body.version ?? 1, 'version', { min: 1 });
    // 校本节可以完全不引用共享材料（整节本校自编）。
    const ref = body.ref === undefined || body.ref === null
      ? []
      : Array.isArray(body.ref) && body.ref.length === 0
        ? []
        : stringList(body.ref, 'ref');
    for (const id of ref) materialOr404(p, id);
    const uses = body.uses ?? {};
    if (uses !== null && typeof uses !== 'object') fail(400, 'invalid_field', 'uses 必须是对象');
    for (const [id, mode] of Object.entries(uses)) {
      if (!ref.includes(id)) fail(400, 'invalid_field', `uses 引用了未列入 ref 的材料：${id}`);
      if (!['original', 'adapt'].includes(mode)) fail(400, 'invalid_field', 'uses 只能是 original 或 adapt');
    }
    const actor = p.author(actorId);
    const school = actor?.group?.startsWith('school-') ? actor.group : body.school ?? null;
    if (school) {
      if (!p.isSchoolGroup(school)) throw badRequest('unknown_school', `学校不存在：${school}`);
      if (actor?.group !== school && !(p.isEditor(actorId) && p.isWithin(school, p.actorGroup(actorId)))) {
        throw forbidden('校本节必须由本校人员签发');
      }
    }
    const active = body.active ?? null;
    if (active !== null && !p.term(active)) throw badRequest('invalid_term', `学期不存在：${active}`);
    const sectionItem = {
      code,
      version,
      active,
      author: actorId,
      ref,
      uses,
      body: body.body ?? null,
      pages: body.pages ?? {},
      grade: body.grade ?? null,
      school,
      signed_by: school ? actorId : null,
    };
    // 作者引用材料时，自己的组别范围内需要实际许可；改编需要 allow_derivative。
    const groupForCheck = school ?? actor?.group;
    if (!groupForCheck) throw badRequest('unknown_group', '无法确定签发组别');
    const license = p.sectionAllowed(sectionItem, groupForCheck);
    if (!license.ok) fail(409, 'license_denied', '引用材料的许可不允许该用法', license);
    const row = store.insert('sections', sectionItem);
    const audiences = body.audiences ? stringList(body.audiences, 'audiences') : null;
    if (audiences) {
      for (const id of audiences) if (!p.group(id)) throw badRequest('unknown_group', `组别不存在：${id}`);
      store.insert('publications', { section: row.id, audiences, by: actorId });
    }
    store.event(actorId, 'section.create', row.id, { code, version, school });
    return persisted({ status: 201, body: p.redactSection(row, actorId) });
  });

  route('POST', '/sections/:id/publications', async ({ params, request }) => {
    const body = request.body ?? {};
    const actorId = requireActor(request);
    const p = policyFor();
    const row = sectionOr404(p, params.id);
    if (row.author !== actorId && !p.canEditSection(actorId, row)) {
      throw forbidden('只有作者或本校教研员能改发布范围');
    }
    const audiences = stringList(body.audiences, 'audiences');
    for (const id of audiences) if (!p.group(id)) throw badRequest('unknown_group', `组别不存在：${id}`);
    const existing = store.records.publications.find(item => item.section === row.id);
    const published = existing
      ? store.update('publications', existing.id, { audiences })
      : store.insert('publications', { section: row.id, audiences, by: actorId });
    store.event(actorId, 'section.publish', row.id, { audiences });
    return persisted({ status: 201, body: published });
  });

  // 教研员登记某版在不同年级的适用学期（含撤回）。
  route('POST', '/sections/:id/applicability', async ({ params, request }) => {
    const body = request.body ?? {};
    const { p, actorId } = requireEditor(request);
    const row = sectionOr404(p, params.id);
    const kind = oneOf(body.kind ?? 'applicable', new Set(['applicable', 'withdrawn']), 'kind');
    const term = body.term ?? null;
    if (term !== null && !p.term(term)) throw badRequest('invalid_term', `学期不存在：${term}`);
    const grade = body.grade ?? null;
    if (!p.canSetApplicability(actorId, row)) throw forbidden('无权登记该节的适用范围');
    const record = store.insert('applicability', { section: row.id, term, grade, kind, by: actorId });
    store.event(actorId, 'applicability.create', record.id, { section: row.id, term, grade, kind });
    return persisted({ status: 201, body: record });
  });

  // ---------- 勘误、评定、回执汇总 ----------

  route('POST', '/revisions', async ({ request }) => {
    const body = request.body ?? {};
    const actorId = requireActor(request);
    const p = policyFor();
    const kind = oneOf(body.kind, REVISION_KINDS, 'kind');
    const scope = stringList(body.scope, 'scope');
    for (const id of scope) {
      const materialRow = p.material(id);
      const sectionRow = p.section(id);
      if (!materialRow && !sectionRow) throw notFound('scope_not_found', `勘误范围不存在：${id}`);
      if (materialRow && materialRow.owner !== actorId && !p.isEditor(actorId)) {
        throw forbidden(`只有材料作者或教研员能登记 ${id} 的勘误`);
      }
      if (sectionRow && sectionRow.author !== actorId && !p.isEditor(actorId)) {
        throw forbidden(`只有节作者或教研员能登记 ${id} 的勘误`);
      }
    }
    const pages = body.pages ?? {};
    if (pages === null || typeof pages !== 'object' || Array.isArray(pages)) {
      fail(400, 'invalid_field', 'pages 必须是对象');
    }
    const targetMaterials = new Set();
    for (const id of scope) {
      if (p.material(id)) targetMaterials.add(id);
      else if (p.section(id)) for (const ref of p.section(id).ref) targetMaterials.add(ref);
    }
    for (const [id, page] of Object.entries(pages)) {
      if (!targetMaterials.has(id)) {
        fail(400, 'invalid_field', `pages 的材料不在勘误范围内：${id}`);
      }
      if (page !== null && page !== undefined &&
          typeof page !== 'string' && typeof page !== 'number') {
        fail(400, 'invalid_field', `页号必须是字符串或数字：${id}`);
      }
    }
    const row = store.insert('revisions', {
      scope,
      kind,
      date: date(body.date ?? todayIso(clock), 'date'),
      pages,
      page: body.page ?? null,
      note: body.note ?? null,
      by: actorId,
    });
    store.event(actorId, 'revision.create', row.id, { kind, scope });
    return persisted({ status: 201, body: row });
  });

  route('POST', '/revisions/:id/assessments', async ({ params, request }) => {
    const body = request.body ?? {};
    const { p, actorId } = requireEditor(request);
    const rev = revisionOr404(p, params.id);
    const sectionItem = sectionOr404(p, text(body.section, 'section'));
    const verdict = oneOf(body.verdict, ASSESSMENT_VERDICTS, 'verdict');
    if (!p.sectionsAffectedBy(rev).some(row => row.id === sectionItem.id)) {
      throw badRequest('not_affected', '该节不受这道勘误影响');
    }
    const row = store.insert('assessments', {
      revision: rev.id,
      section: sectionItem.id,
      verdict,
      note: body.note ?? null,
      by: actorId,
      at: new Date(clock()).toISOString(),
    });
    store.event(actorId, 'revision.assess', row.id, { revision: rev.id, section: sectionItem.id, verdict });
    return persisted({ status: 201, body: row });
  });

  route('GET', '/reviews/:revision', async ({ params, query, request }) => {
    const p = policyFor();
    const actorId = requireActor(request);
    const rev = revisionOr404(p, params.revision);
    const school = query.school ? text(query.school, 'school') : null;
    if (school && !p.canReadSchool(actorId, school)) throw forbidden(`无权查看 ${school} 的回执`);
    const review = p.reviewFor(rev, { school }, actorId);
    if (p.isAllianceActor(actorId) && !school) {
      // 联盟只能读匿名汇总：按节和版本计数，不列学校、采用或课次。
      return {
        status: 200,
        body: {
          revision: review.revision,
          kind: review.kind,
          date: review.date,
          scope: review.scope,
          targets: review.targets,
          pages: review.pages,
          summary: {
            schools: review.schools.length,
            covered_sections: review.covered_sections.length,
            by_code: Object.entries(review.covered_sections.reduce((acc, row) => {
              const key = `${row.code}@v${row.version}`;
              acc[key] = (acc[key] ?? 0) + 1;
              return acc;
            }, {})).map(([edition, count]) => ({ edition, count })),
            receipts: review.receipts.length,
            confirmed: review.confirmed.length,
            pending_confirmation: review.pending_confirmation.length,
          },
          generated_at: review.generated_at,
          note: '联盟视角仅含修订事实与匿名计数。',
        },
      };
    }
    return { status: 200, body: review };
  });

  route('POST', '/reviews/:revision', async ({ params, query, request }) => {
    const p = policyFor();
    const actorId = requireActor(request);
    const rev = revisionOr404(p, params.revision);
    const school = request.body?.school ?? query.school ?? null;
    // 生成回执要逐节列学校与课次，只给教研员；联盟身份读匿名版本。
    if (!p.isEditor(actorId)) throw forbidden('只有教研员能生成 review 回执');
    if (school && !p.canReadSchool(actorId, school)) throw forbidden(`无权查看 ${school} 的回执`);
    const covered = p.coveredSectionsForReview(rev, { school });
    if (covered.length === 0) {
      fail(409, 'nothing_covered', '这道勘误还没有覆盖任何实际采用的节');
    }
    const row = store.insert('reviews', {
      revision: rev.id,
      school,
      covered_sections: covered.map(item => ({
        school: item.school,
        adoption: item.adoption,
        section: item.section,
        code: item.code,
        version: item.version,
        term: item.term,
      })),
      by: actorId,
      at: new Date(clock()).toISOString(),
    });
    store.event(actorId, 'review.create', row.id, { revision: rev.id, school });
    const review = p.reviewFor(rev, { school }, actorId);
    return persisted({
      status: 201,
      body: {
        id: row.id,
        revision: rev.id,
        school,
        schools: review.schools,
        covered_sections: review.covered_sections,
        receipts: review.receipts,
        confirmed: review.confirmed,
        pending_confirmation: review.pending_confirmation,
      },
    });
  });

  route('GET', '/alliance/overview', async ({ query, request }) => {
    const p = policyFor();
    const actorId = requireActor(request);
    if (!p.isAllianceActor(actorId)) throw forbidden('联盟汇总只对联盟身份开放');
    return {
      status: 200,
      body: p.anonymizedLessons({
        from: query.from ? date(query.from, 'from') : null,
        to: query.to ? date(query.to, 'to') : null,
        grade: query.grade ?? null,
        term: query.term ? text(query.term, 'term') : null,
      }),
    };
  });

  route('GET', '/alliance/coverage/:revision', async ({ params, request }) => {
    const p = policyFor();
    const actorId = requireActor(request);
    if (!p.isAllianceActor(actorId)) throw forbidden('联盟汇总只对联盟身份开放');
    const rev = revisionOr404(p, params.revision);
    const covered = p.coveredSectionsForReview(rev);
    return {
      status: 200,
      body: {
        revision: rev.id,
        editions: Object.entries(covered.reduce((acc, row) => {
          const key = `${row.code}@v${row.version}`;
          acc[key] = (acc[key] ?? 0) + 1;
          return acc;
        }, {})).map(([edition, count]) => ({ edition, count })),
        schools: new Set(covered.map(row => row.school)).size,
        sections: covered.length,
      },
    };
  });

  route('POST', '/authors/:id/withdraw', async ({ params, request }) => {
    const actorId = requireActor(request);
    const p = policyFor();
    const author = p.author(params.id);
    if (!author) throw notFound('author_not_found', `作者不存在：${params.id}`);
    if (actorId !== params.id && !p.isEditor(actorId)) throw forbidden('只有本人或教研员能登记退出');
    if (actorId === params.id && request.body?.confirm !== true) {
      throw badRequest('confirmation_required', '退出需要 confirm: true');
    }
    author.active = false;
    store.event(actorId, 'author.withdraw', author.id);
    return persisted({ status: 200, body: { id: author.id, active: false } });
  });

  route('POST', '/groups/:id/withdraw', async ({ params, request }) => {
    const actorId = requireActor(request);
    const p = policyFor();
    const group = p.group(params.id);
    if (!group) throw notFound('group_not_found', `组别不存在：${params.id}`);
    if (!p.isEditor(actorId)) throw forbidden('只有教研员能登记教研组退出');
    group.active = false;
    store.event(actorId, 'group.withdraw', group.id);
    return persisted({ status: 200, body: { id: group.id, active: false } });
  });

  route('GET', '/events', async ({ request }) => {
    requireActor(request);
    return { status: 200, body: store.records.events };
  });

  return {
    policy: policyFor,
    async handle(request) {
      const method = (request.method ?? 'GET').toUpperCase();
      const pathname = request.path ?? '/';
      const found = match(method, pathname);
      if (!found) throw notFound('route_not_found', `没有这个接口：${method} ${pathname}`);
      const result = await found.handler({
        params: found.params,
        query: request.query ?? {},
        headers: request.headers ?? {},
        body: request.body ?? {},
        request,
      });
      return result;
    },
    match(method, pathname) {
      return match(method.toUpperCase(), pathname);
    },
  };
}
