import assert from 'node:assert/strict';
import test from 'node:test';
import { createService } from '../service.mjs';
import { createHttpServer } from '../server.mjs';

function actor(id) {
  return { headers: { 'x-actor': id } };
}

async function setup() {
  const service = await createService();
  const { app } = service;
  const get = (path, actorId, query = {}) =>
    app.handle({ method: 'GET', path, query, ...(actorId ? actor(actorId) : {}) });
  const post = (path, body, actorId) =>
    app.handle({ method: 'POST', path, body, ...(actorId ? actor(actorId) : {}) });
  const attempt = async (fn) => {
    try {
      await fn();
      return null;
    } catch (error) {
      return error;
    }
  };
  return { ...service, get, post, attempt };
}

test('作者登记分节、材料引用和发布范围：未给范围时按组别向下发布', async () => {
  const { app, store, get, post, attempt } = await setup();
  const created = await post('/sections', {
    code: 'PLAN-1',
    version: 4,
    active: 'C',
    author_note: '窗外的树',
    ref: ['board-2'],
    body: '本校观察记录',
  }, 'ye');
  assert.equal(created.status, 201);
  const row = store.find('sections', created.body.id);
  assert.equal(row.school, 'school-f');
  assert.equal(row.signed_by, 'ye');

  const published = await app.handle({
    method: 'POST',
    path: `/sections/${row.id}/publications`,
    body: { audiences: ['school-f'] },
    ...actor('ye'),
  });
  assert.equal(published.status, 201);
  assert.deepEqual(published.body.audiences, ['school-f']);

  const visibleToSchool = await get(`/sections/${row.id}`, 'ye');
  assert.equal(visibleToSchool.status, 200);
  const denied = await attempt(() =>
    app.handle({ method: 'GET', path: `/sections/${row.id}`, ...actor('lin') }));
  assert.equal(denied.status, 403);
});

test('教研员登记版本在年级/学期的适用范围，学期内新课不追溯已排课次', async () => {
  const { get, post, attempt } = await setup();
  const term = await post('/sections/S3/applicability', {
    grade: 'G7', term: 'B', kind: 'applicable',
  }, 'weng');
  assert.equal(term.status, 201);
  const nonEditor = await attempt(() =>
    post('/sections/S3/applicability', { grade: 'G7', term: 'B' }, 'ye'));
  assert.equal(nonEditor.status, 403);

  // S5 自 C 学期起生效；B 学期内已安排的课次仍按当时合法版本领取。
  const before = await get('/schools/school-f/plan', 'ye', { term: 'B', grade: 'G9' });
  const codes = before.body.map(row => [row.code, row.section]);
  assert.deepEqual(codes, [['PLAN-1', 'S1'], ['PLAN-2', 'S4']]);
  const inTerm = await get('/schools/school-f/future', 'ye', { from: '2026-11-01', to: '2026-12-31' });
  assert.ok(inTerm.body.every(row => row.term === 'B'));
  // 年级明确时，只登记 G7 的版本不会挡住 G9 的原有课次。
  const g9 = await get('/schools/school-j/plan', 'weng', { term: 'B', grade: 'G9' });
  assert.equal(g9.status, 200);
});

test('同一材料在两个专题的许可不同，按节的实际引用分别核对', async () => {
  const { get, post, attempt } = await setup();
  const s1 = await get('/sections/S1', 'lin');
  assert.equal(s1.body.license.ok, true);
  assert.equal(s1.body.license.checks[0].material, 'board-1');
  assert.equal(s1.body.license.checks[0].allowed_mode, 'adapt');

  // board-1 在 PLAN-2 只允许原件引用；把 S4 改为改编应被拒绝。
  const adapt = await attempt(() => post('/sections', {
    code: 'PLAN-2',
    version: 8,
    active: 'B',
    ref: ['board-1'],
    uses: { 'board-1': 'adapt' },
    body: '改写',
  }, 'ye'));
  assert.equal(adapt.status, 409);
  assert.equal(adapt.code, 'license_denied');

  // 同一节在允许改编的专题下可以登记。
  const allowed = await post('/sections', {
    code: 'PLAN-1',
    version: 8,
    active: 'C',
    ref: ['board-1'],
    uses: { 'board-1': 'adapt' },
    body: '改动',
  }, 'ye');
  assert.equal(allowed.status, 201);
});

test('学校可整套订阅也可只声明继承其中的节，校本节由本校签发', async () => {
  const { get, post, attempt } = await setup();
  const whole = await post('/adoption', {
    school: 'school-j', code: 'PLAN-1', mode: 'follow', term: 'C',
  }, 'weng');
  assert.equal(whole.status, 201);
  assert.equal(whole.body.section, null);

  const partial = await post('/adoption', {
    school: 'school-j', code: 'PLAN-2', mode: 'follow', term: 'C', include: ['S2'],
  }, 'weng');
  assert.equal(partial.status, 201);
  assert.deepEqual(partial.body.include, ['S2']);

  const foreign = await attempt(() => post('/adoption', {
    school: 'school-j', section: 'S4', mode: 'local', term: 'B',
  }, 'weng'));
  assert.equal(foreign.status, 400);
  assert.equal(foreign.code, 'invalid_section');

  const own = await post('/sections', {
    code: 'PLAN-2', version: 7, active: 'B', ref: ['board-2'], body: 'j 校改编',
    school: 'school-j',
  }, 'weng');
  assert.equal(own.status, 201);
  const adopted = await post('/adoption', {
    school: 'school-j', section: own.body.id, mode: 'local', term: 'B',
  }, 'weng');
  assert.equal(adopted.status, 201);
  const plan = await get('/schools/school-j/plan', 'weng', { term: 'B' });
  assert.deepEqual(plan.body.map(row => [row.code, row.section, row.mode]),
    [['PLAN-2', own.body.id, 'local']]);
});

test('校本节引用被纠错的母版材料：影响按材料核对，不只按节标题', async () => {
  const { get, store } = await setup();
  // S4 是 school-f 的校本节，引用 board-1（ERR1 修正）和 note-1。
  const notice = await get('/schools/school-f/notices/ERR1', 'ye');
  assert.equal(notice.status, 200);
  assert.deepEqual(notice.body.affected_sections.sort(), ['S1', 'S4']);
  const local = notice.body.corrected_sections.find(row => row.section === 'S4');
  assert.equal(local.auto_apply, false);
  assert.equal(local.distributed_copies, 34);
  // 引用 note-1 的本校内容不因 ERR1 受影响。
  const target = store.find('sections', 'S4');
  assert.deepEqual(target.ref, ['board-1', 'note-1']);
});

test('作者收回材料后，只影响依赖它的节；本校自编节继续上课', async () => {
  const { get, post } = await setup();
  const own = await post('/sections', {
    code: 'PLAN-1', version: 5, active: 'B', ref: ['board-2'], body: '本校自编',
  }, 'ye');
  await post('/adoption', {
    school: 'school-f', section: own.body.id, mode: 'local', term: 'B',
  }, 'ye');
  await post('/authors/lin/withdraw', { confirm: true }, 'lin');
  const plan = await get('/schools/school-f/plan', 'ye', { term: 'B' });
  const codes = plan.body.map(row => [row.code, row.section]);
  assert.deepEqual(codes, [['PLAN-1', own.body.id], ['PLAN-2', 'S4']]);
  const err3 = await get('/schools/school-f/notices/ERR3', 'ye');
  assert.deepEqual(err3.body.continuing_local_sections, [own.body.id]);
  assert.deepEqual(err3.body.replacement_sections, ['S4']);
  assert.deepEqual(err3.body.pending_sections.map(row => row.section), ['S4']);
});

test('联盟修一道题：已换掉本校题的老师不被要求跟着改，沿用原题的学校知道下节发哪页', async () => {
  const { get, post } = await setup();
  // 联盟给 ERR1 补充页号。
  await post('/revisions', {
    kind: 'correction', scope: ['board-1'], date: '2026-12-02', pages: { 'board-1': 'P.14' },
  }, 'lin');
  const schoolJ = await get('/schools/school-j/future', 'weng', { from: '2026-11-01' });
  const class3 = schoolJ.body.find(row => row.lesson === 'CLASS-3');
  assert.ok(class3);
  // 课在 11-28 已发，12-02 的补充修正只能另补那一页，不能重发整份。
  assert.deepEqual(
    class3.pages_to_supplement.map(row => [row.revision, row.page]),
    [['ERR4', 'P.14']]);
  const later = await get('/schools/school-j/future', 'weng', { from: '2026-12-01' });
  assert.equal(later.body.length, 0);
  const schoolF = await get('/schools/school-f/notices/ERR1', 'ye');
  assert.ok(schoolF.body.actions.some(row => row.section === 'S4'));
  // 本校已换掉的题（S4 的 note-1 部分）不因 ERR1 被点名补页。
  const action = schoolF.body.actions.find(row => row.section === 'S4');
  assert.equal(action.action, 'review_local_adaptation');
});

test('校方提出替页：按实际专题核对许可，再区分可换课次与已发须补课次', async () => {
  const { get, post } = await setup();
  // CLASS-2 尚未发放，可换到 S3。
  const before = await get('/schools/school-f/lessons/CLASS-2/replacement', 'ye', { section: 'S3' });
  assert.equal(before.body.ok, true);
  assert.equal(before.body.can_change, true);
  assert.equal(before.body.students_received, false);

  // 专题不同不能替页。
  const mismatch = await get('/schools/school-f/lessons/CLASS-2/replacement', 'ye', { section: 'S1' });
  assert.equal(mismatch.body.ok, false);
  assert.equal(mismatch.body.reason, 'topic_mismatch');

  // CLASS-1 已发纸本：不能撤回，只能补。
  const after = await get('/schools/school-f/lessons/CLASS-1/replacement', 'ye', { section: 'S3' });
  assert.equal(after.body.ok, true);
  assert.equal(after.body.can_change, false);
  assert.equal(after.body.supplement_required, true);
  assert.equal(after.body.action, 'paper_insert');
  assert.equal(after.body.students_received, false);
});

test('数字版收到替换建议不能直接记成学生已拿到，需实际确认', async () => {
  const { get, post, attempt } = await setup();
  const proposed = await post('/lessons/CLASS-2/receipts', {
    correction: 'ERR3', handling: 'replace_proposed', proposed_section: 'S3',
  }, 'ye');
  assert.equal(proposed.status, 201);
  assert.equal(proposed.body.state, 'proposed');
  const lesson = await get('/schools/school-f/lessons/CLASS-2', 'ye');
  assert.equal(lesson.body.receipts.at(-1).state, 'proposed');

  // 未发放的课次不能凭空确认学生已收到。
  const wrong = await attempt(() => post(`/receipts/${proposed.body.id}/confirm`, {}, 'ye'));
  assert.equal(wrong.status, 409);
  assert.equal(wrong.code, 'not_replaceable');
});

test('教务报回班级实际发放标识、日期和纸本/内部文档是否可替换', async () => {
  const { get, post } = await setup();
  const distributed = await post('/lessons/CLASS-2/distributions', {
    section: 'S4', date: '2026-11-27', mode: 'paper', copies: 33, purpose: 'homework',
  }, 'ye');
  assert.equal(distributed.status, 201);
  const lesson = await get('/schools/school-f/lessons/CLASS-2', 'ye');
  assert.equal(lesson.body.distributions.length, 1);
  assert.equal(lesson.body.distributions[0].section, 'S4');
  assert.equal(lesson.body.distributions[0].date, '2026-11-27');
  assert.equal(lesson.body.distributions[0].replaceable, false);
  assert.equal(lesson.body.distributions[0].purpose, 'homework');
});

test('同一校先换版再补报旧讲义：旧课次保留，无关年级不被要求再换', async () => {
  const { get, post, store } = await setup();
  await post('/lessons/CLASS-2/switch', { section: 'S3' }, 'ye');
  const late = await post('/lessons/CLASS-2/distributions', {
    section: 'S4', date: '2026-11-27', mode: 'paper', copies: 33,
  }, 'ye');
  assert.equal(late.status, 201);
  const lesson = store.find('lessons', 'CLASS-2');
  assert.equal(lesson.actual_section, 'S3');
  assert.equal(lesson.distributions.length, 1);
  const review = await get('/reviews/ERR3', 'weng', { school: 'school-f' });
  const sections = review.body.covered_sections.map(row => row.section);
  assert.ok(sections.includes('S4'));
  const covered = review.body.covered_sections.find(row => row.section === 'S4');
  assert.ok(covered.lessons.includes('CLASS-2'));
  assert.ok(covered.distributed.some(row => row.lesson === 'CLASS-2' && row.date === '2026-11-27'));
});

test('联盟 review 按勘误单列实际采用的节，不按节标题猜测', async () => {
  const { get, get: request } = await setup();
  const review = await request('/reviews/ERR1', 'weng', { school: 'school-f' });
  assert.equal(review.status, 200);
  const sections = review.body.covered_sections.map(row => row.section).sort();
  assert.deepEqual(sections, ['S1', 'S4']);
  assert.deepEqual(review.body.targets.materials, ['board-1']);
  // school-j 的 S2 同样引用 board-1，但不在 school-f 的回执里。
  assert.ok(review.body.covered_sections.every(row => row.school === 'school-f'));
  const all = await request('/reviews/ERR1', 'weng');
  assert.ok(all.body.covered_sections.some(row => row.school === 'school-j' && row.section === 'S2'));
});

test('学校查未来课次可提供的版次、课堂份数和必须另补的页', async () => {
  const { get } = await setup();
  const future = await get('/schools/school-f/future', 'ye', { from: '2026-11-29' });
  const class2 = future.body.find(row => row.lesson === 'CLASS-2');
  assert.equal(class2.classroom_copies, 33);
  assert.ok(class2.editions.some(row => row.section === 'S3'));
  assert.ok(class2.editions.some(row => row.section === 'S4'));
  assert.ok(Array.isArray(class2.pages_to_supplement));
  assert.equal(class2.planned_section.section, 'S4');
});

test('联盟只能读授权范围内的修订事实和匿名课次汇总', async () => {
  const { get, post, attempt } = await setup();
  const overview = await get('/alliance/overview', 'lin');
  assert.equal(overview.status, 200);
  assert.ok(overview.body.length > 0);
  for (const row of overview.body) {
    assert.match(row.school, /^school-\d+$/);
    assert.equal(row.lesson, undefined);
    assert.equal(row.lesson_id, undefined);
  }
  const schoolJ = await attempt(() => get('/schools/school-f/future', 'lin'));
  assert.equal(schoolJ.status, 403);
  // 联盟读不到本校未授权正文。
  const s4 = await attempt(() => get('/sections/S4', 'lin'));
  assert.equal(s4.status, 403);
  const ownSection = await get('/sections/S4', 'ye');
  assert.equal(ownSection.status, 200);
});

test('联盟 review 不泄露本校未授权正文', async () => {
  const { get } = await setup();
  const review = await get('/reviews/ERR1', 'lin');
  assert.equal(review.status, 200);
  assert.equal(review.body.body, undefined);
  const raw = JSON.stringify(review.body);
  assert.ok(!raw.includes('校内讲义草稿'));
  assert.ok(!raw.includes('让学生先用纸条解释比较依据'));
});

test('教研员评定收回材料的可用性，区分安全可转用与仍待评定', async () => {
  const { get, post } = await setup();
  const before = await get('/schools/school-f/notices/ERR3', 'ye');
  // S1 沿用母版 board-1、S4 是引用了 board-1 的校本节，两者都要等评定。
  assert.deepEqual(before.body.pending_sections.map(row => row.section).sort(), ['S1', 'S4']);
  assert.equal(before.body.safe_versions.length, 0);

  // 11-30 的 ERR2 收回 audio-1 已由作者登记；教研员先评定 S2 为 safe。
  await post('/revisions/ERR2/assessments', {
    section: 'S2', verdict: 'safe',
  }, 'weng');
  const beforeAssess = await get('/schools/school-j/notices/ERR2', 'weng');
  // S2 已评定为 safe；S3 同样引用 audio-1 但还没评定，必须继续等。
  assert.deepEqual(beforeAssess.body.safe_versions.map(row => row.section), ['S2']);
  const states = Object.fromEntries(beforeAssess.body.editions.map(row => [row.section, row.state]));
  assert.equal(states.S2, 'safe');
  assert.equal(states.S3, 'pending');
  // S3 未评定时退回已被评定为 safe 的 S2，而不是发一版未经评定的材料。
  // 收回自 11-30 生效，查询也按该日核对。
  const planBefore = await get('/schools/school-j/plan', 'weng', { term: 'B', asOf: '2026-11-30' });
  assert.deepEqual(planBefore.body.map(row => [row.section, row.version]), [['S2', 1]]);
  assert.equal(planBefore.body[0].available, true);

  await post('/revisions/ERR2/assessments', { section: 'S3', verdict: 'safe' }, 'weng');
  // 该校登记的是“只继承 S2”，评定后仍领 S2，不擅自跳到同教案其它版本；
  // 若要改领最新版，应另登记整份订阅。
  const afterAssess = await get('/schools/school-j/plan', 'weng', { term: 'B', asOf: '2026-11-30' });
  assert.deepEqual(afterAssess.body.map(row => [row.section, row.version]), [['S2', 1]]);
  assert.equal(afterAssess.body[0].available, true);
  await post('/adoption', {
    school: 'school-j', code: 'PLAN-2', mode: 'follow', term: 'C',
  }, 'weng');
  const safeFuture = await get('/schools/school-j/plan', 'weng', { term: 'C', asOf: '2026-11-30' });
  assert.deepEqual(safeFuture.body.map(row => [row.section, row.version]), [['S3', 2]]);
  assert.equal(safeFuture.body[0].available, true);
  const err2 = await get('/schools/school-j/notices/ERR2', 'weng');
  assert.deepEqual(err2.body.pending_sections, []);
  // 未评定的其它勘误仍列为待确认，不能当作安全可转用。
  const err3 = await get('/schools/school-j/notices/ERR3', 'weng');
  assert.ok(err3.body.pending_sections.some(row => row.section === 'S2'));
});

test('HTTP 服务把授权、校验与持久化结果交付给调用方', async () => {
  const service = await createService();
  const server = createHttpServer({ service });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  try {
    const health = await fetch(`${origin}/health`);
    assert.equal(health.status, 200);
    const denied = await fetch(`${origin}/sections/S1`);
    assert.equal(denied.status, 401);
    const ok = await fetch(`${origin}/sections/S1`, { headers: { 'x-actor': 'lin' } });
    assert.equal(ok.status, 200);
    assert.equal((await ok.json()).id, 'S1');
    const created = await fetch(`${origin}/adoption`, {
      method: 'POST',
      headers: { 'x-actor': 'weng', 'content-type': 'application/json' },
      body: JSON.stringify({ school: 'school-j', code: 'PLAN-1', mode: 'follow', term: 'C' }),
    });
    assert.equal(created.status, 201);
    const bad = await fetch(`${origin}/adoption`, {
      method: 'POST',
      headers: { 'x-actor': 'weng', 'content-type': 'application/json' },
      body: '{',
    });
    assert.equal(bad.status, 400);
    assert.equal((await bad.json()).error, 'invalid_json');
  } finally {
    server.close();
    server.closeAllConnections();
  }
});

test('同一教案连续三版：按学期和年级领当前合法版，历史课次仍保留原版', async () => {
  const { get, post, store } = await setup();
  // PLAN-2 现有 v1(S2)、v2(S3)，v3 是 school-f 的校本节。
  const planB = await get('/schools/school-j/plan', 'weng', { term: 'B' });
  assert.deepEqual(planB.body.map(row => [row.section, row.version]), [['S2', 1]]);
  // 改成整套订阅后，领该教案当前最新共享版 v2，不会把 school-f 的校本节当共享版。
  const whole = await post('/adoption', {
    school: 'school-j', code: 'PLAN-2', mode: 'follow', term: 'B', grade: 'G9',
  }, 'weng');
  assert.equal(whole.status, 201);
  const planWhole = await get('/schools/school-j/plan', 'weng', { term: 'B', grade: 'G9' });
  assert.deepEqual(planWhole.body.map(row => [row.section, row.version, row.grade]),
    [['S3', 2, 'G9']]);
  // 旧课次 CLASS-3 的实际发放仍指向 S2，不被新订阅改写。
  assert.equal(store.find('lessons', 'CLASS-3').actual_section, 'S2');
  const lesson = await get('/schools/school-j/lessons/CLASS-3', 'weng');
  assert.equal(lesson.body.distributions[0].section, 'S2');
});

test('校本节不向其它学校发布，也不被其它学校当作共享版领取', async () => {
  const { get, post, attempt } = await setup();
  // 片区教研员可以看辖区校本节。
  const s4 = await get('/sections/S4', 'weng');
  assert.equal(s4.status, 200);
  assert.deepEqual(s4.body.ref, ['board-1', 'note-1']);
  // note-1 只授权给 school-f；片区教研员看不到这行本校正文。
  assert.equal(s4.body.materials.find(item => item.id === 'note-1').body_redacted, true);
  // 本校教师能看到自己登记的本校材料正文。
  const own = await get('/sections/S4', 'ye');
  assert.equal(own.body.materials.find(item => item.id === 'note-1').body_redacted, undefined);
  // 联盟作者看不到该校未授权正文。
  const lin = await attempt(() => get('/sections/S4', 'lin'));
  assert.equal(lin.status, 403);
  const adopt = await attempt(() => post('/adoption', {
    school: 'school-j', section: 'S4', mode: 'follow', term: 'B',
  }, 'weng'));
  // 继承另一学校签发的校本节被直接拒绝，既不能 follow 也不该悄悄跳过。
  assert.equal(adopt.status, 400);
  assert.equal(adopt.code, 'invalid_section');
});

test('整节本校自编、不引用共享材料的节也能登记并采用', async () => {
  const { post, get } = await setup();
  const own = await post('/sections', {
    code: 'PLAN-1', version: 6, active: 'B', ref: [], body: '全部本校自编',
  }, 'ye');
  assert.equal(own.status, 201);
  assert.deepEqual(own.body.ref, []);
  await post('/adoption', {
    school: 'school-f', section: own.body.id, mode: 'local', term: 'B',
  }, 'ye');
  const plan = await get('/schools/school-f/plan', 'ye', { term: 'B' });
  const row = plan.body.find(item => item.section === own.body.id);
  assert.equal(row.available, true);
  assert.deepEqual(row.license.checks, []);
});
