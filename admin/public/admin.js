const $ = (id) => document.getElementById(id)

const TOKEN_KEY = 'admin_token'
function getToken() {
  return localStorage.getItem(TOKEN_KEY) || ''
}

async function api(path, opts = {}) {
  const headers = { ...(opts.headers || {}) }
  if (!(opts.body instanceof FormData)) {
    headers['Content-Type'] = headers['Content-Type'] || 'application/json'
  }
  const token = getToken()
  if (token) headers.Authorization = `Bearer ${token}`

  const res = await fetch(path, { ...opts, headers })
  const data = await res.json().catch(() => ({ ok: false, msg: '响应解析失败' }))
  if (res.status === 401) {
    localStorage.removeItem(TOKEN_KEY)
    location.href = '/login.html'
    throw new Error('请重新登录')
  }
  if (!data.ok) throw new Error(data.msg || '请求失败')
  return data
}

function toast(msg, ms = 2500) {
  const el = $('toast')
  el.textContent = msg
  el.classList.remove('hidden')
  setTimeout(() => el.classList.add('hidden'), ms)
}

const state = {
  mode: 'bank',
  subjects: [],
  subject: null,
  type: 'xuanze',
  typeMeta: null,
  paper: null,
  questions: [],
  curIndex: 0,
  dirty: false,
  mockList: [],
  mock: null,
  mockCurIndex: 0,
  examImgBase: '/media/exam/',
  navData: [],
  aiStats: null,
  aiSelectedKmIds: new Set(),
  aiPollTimer: null,
  aiPrevJobStatus: 'idle',
}

async function checkAuth() {
  if (!getToken()) {
    location.href = '/login.html'
    return false
  }
  try {
    const { username } = await api('/api/me')
    $('userLabel').textContent = username
    return true
  } catch {
    location.href = '/login.html'
    return false
  }
}

$('btnRebuild').onclick = async () => {
  const btn = $('btnRebuild')
  if (btn.disabled) return
  btn.disabled = true
  btn.textContent = '生成中...'
  try {
    const data = await api('/api/rebuild', { method: 'POST' })
    toast(data.msg || '已生成 paper-index.json', 4000)
  } catch (err) {
    toast(err.message)
  } finally {
    btn.disabled = false
    btn.textContent = '保存题量索引'
  }
}

$('btnLogout').onclick = async () => {
  try {
    await api('/api/logout', { method: 'POST' })
  } catch (_) {}
  localStorage.removeItem(TOKEN_KEY)
  location.href = '/login.html'
}

document.querySelectorAll('.mode-tab').forEach((btn) => {
  btn.onclick = () => {
    state.mode = btn.dataset.mode
    document.querySelectorAll('.mode-tab').forEach((b) => b.classList.toggle('active', b === btn))
    const fullWidth = state.mode === 'nav' || state.mode === 'ai'
    $('bankSidebar').classList.toggle('hidden', state.mode !== 'bank')
    $('mockSidebar').classList.toggle('hidden', state.mode !== 'mock')
    $('sidebar').classList.toggle('hidden', fullWidth)
    $('layout').classList.toggle('nav-mode', fullWidth)
    hideEditors()
    if (state.mode !== 'ai') stopAiPolling()
    if (state.mode === 'mock') loadMockList()
    if (state.mode === 'nav') loadNavEditor()
    if (state.mode === 'ai') loadAiPanel()
  }
})

function hideEditors() {
  $('emptyTip').classList.remove('hidden')
  $('bankEditor').classList.add('hidden')
  $('mockEditor').classList.add('hidden')
  $('navEditor').classList.add('hidden')
  $('aiEditor').classList.add('hidden')
}

function renderSubjects() {
  const sel = $('subjectSelect')
  sel.innerHTML = state.subjects
    .map((s) => `<option value="${s.km_id}">[${s.grade}] ${s.name}</option>`)
    .join('')
  sel.onchange = () => {
    state.subject = state.subjects.find((s) => String(s.km_id) === sel.value)
    state.type = state.subject.types[0]?.type || 'xuanze'
    resetSelection()
    renderTypes()
    renderPapers()
    if (state.mode === 'mock') loadMockList()
  }
  state.subject = state.subjects[0]
  renderTypes()
  renderPapers()
}

function resetSelection() {
  state.paper = null
  state.questions = []
  state.mock = null
  hideEditors()
}

function renderTypes() {
  const box = $('typeTabs')
  if (!state.subject) return
  box.innerHTML = state.subject.types
    .map((t) => `<button type="button" class="tab ${t.type === state.type ? 'active' : ''}" data-type="${t.type}">${t.label}</button>`)
    .join('')
  box.querySelectorAll('.tab').forEach((btn) => {
    btn.onclick = () => {
      state.type = btn.dataset.type
      state.typeMeta = state.subject.types.find((t) => t.type === state.type)
      resetSelection()
      renderTypes()
      renderPapers()
      if (state.mode === 'mock') loadMockList()
    }
  })
  state.typeMeta = state.subject.types.find((t) => t.type === state.type)
}

function renderPapers() {
  const box = $('paperList')
  const papers = state.typeMeta?.papers || []
  $('paperCount').textContent = `(${papers.length} 套)`
  box.innerHTML = papers
    .map(
      (p) =>
        `<div class="paper-item ${state.paper && String(state.paper.st_id) === String(p.st_id) ? 'active' : ''}" data-id="${p.st_id}">${p.year}${p.half}</div>`,
    )
    .join('')
  box.querySelectorAll('.paper-item').forEach((el) => {
    el.onclick = () => loadPaper(el.dataset.id)
  })
}

function openPaperEditor(meta, list) {
  state.paper = meta
  state.questions = (list || []).slice()
  state.curIndex = 0
  state.dirty = false
  renderPapers()
  $('emptyTip').classList.add('hidden')
  $('bankEditor').classList.remove('hidden')
  $('mockEditor').classList.add('hidden')
  $('navEditor').classList.add('hidden')
  $('paperTitle').textContent = `${state.subject.name} · ${meta.year}${meta.half} · ${state.typeMeta.label}`
  renderQuestionNav()
  fillForm()
}

async function loadPaper(stId) {
  const kmId = state.subject.km_id
  const type = state.type
  try {
    const { paper } = await api(`/api/paper/${kmId}/${type}/${stId}`)
    openPaperEditor({ st_id: paper.st_id, year: paper.year, half: paper.half }, paper.list)
  } catch (err) {
    // 题库里还没有这套卷（可能刚在导航里新增）→ 用 nav 信息打开空白编辑器，保存后即落库
    const navPaper = (state.typeMeta?.papers || []).find((p) => String(p.st_id) === String(stId))
    if (navPaper) {
      openPaperEditor({ st_id: navPaper.st_id, year: navPaper.year, half: navPaper.half }, [])
      toast('该试卷暂无题目，请录入后保存')
    } else {
      toast(err.message)
    }
  }
}

/** 重新拉取科目/试卷列表（nav 改动后刷新，不重置当前选择） */
async function reloadSubjects() {
  const { list } = await api('/api/subjects')
  state.subjects = list
  state.subject = list.find((s) => String(s.km_id) === String(state.subject?.km_id)) || list[0]
  state.typeMeta = state.subject.types.find((t) => t.type === state.type) || state.subject.types[0]
  if (state.typeMeta) state.type = state.typeMeta.type
}

$('btnNewPaper').onclick = async () => {
  if (!state.subject) return
  const year = prompt('年份（如 2024）')
  if (year === null) return
  const half = prompt('上/下半年（如 上半年）', '上半年')
  if (half === null) return
  try {
    const { paper } = await api(`/api/paper/${state.subject.km_id}/${state.type}`, {
      method: 'POST',
      body: JSON.stringify({ year: year.trim(), half: half.trim() }),
    })
    await reloadSubjects()
    loadPaper(paper.st_id)
    toast('已新建试卷，请录入题目后保存')
  } catch (err) {
    toast(err.message)
  }
}

function renderQuestionNav() {
  const nav = $('questionNav')
  $('questionCount').textContent = `共 ${state.questions.length} 题`
  nav.innerHTML = state.questions
    .map((q, i) => {
      const preview = (q.q || '').replace(/<[^>]+>/g, '').slice(0, 12)
      return `<li class="${i === state.curIndex ? 'active' : ''}" data-i="${i}">${i + 1}. ${preview || '(空)'}</li>`
    })
    .join('')
  nav.querySelectorAll('li').forEach((li) => {
    li.onclick = () => {
      applyFormToCurrent()
      state.curIndex = Number(li.dataset.i)
      renderQuestionNav()
      fillForm()
    }
  })
}

function isXuanze() {
  return state.type === 'xuanze'
}

function updatePreview() {
  const html = $('fQ').value
  $('qPreview').innerHTML = html.replace(/src="exam\/images\//g, `src="${state.examImgBase}`)
}

function fillForm() {
  const q = state.questions[state.curIndex] || {}
  $('fQ').value = q.q || ''
  $('fA1').value = q.a1 || ''
  $('fA2').value = q.a2 || ''
  $('fA3').value = q.a3 || ''
  $('fA4').value = q.a4 || ''
  $('fSl').value = q.sl || 'A'
  $('fJx').value = q.jx || ''
  $('optionFields').classList.toggle('hidden', !isXuanze())
  updatePreview()
}

function readForm() {
  const q = { q: $('fQ').value, jx: $('fJx').value }
  if (isXuanze()) {
    q.a1 = $('fA1').value
    q.a2 = $('fA2').value
    q.a3 = $('fA3').value
    q.a4 = $('fA4').value
    q.sl = $('fSl').value
  } else {
    q.a1 = q.a2 = q.a3 = q.a4 = q.sl = ''
  }
  return q
}

function applyFormToCurrent() {
  if (!state.questions.length) return
  state.questions[state.curIndex] = readForm()
  state.dirty = true
}

$('fQ').addEventListener('input', updatePreview)

$('btnUploadImg').onclick = () => $('imgFile').click()

$('imgFile').onchange = async (e) => {
  const file = e.target.files?.[0]
  if (!file) return
  $('uploadStatus').textContent = '上传中...'
  const fd = new FormData()
  fd.append('file', file)
  try {
    const data = await api('/api/upload-image', { method: 'POST', body: fd })
    const ta = $('fQ')
    const insert = data.html || `<img class="fImg" src="${data.path}" alt="" />`
    ta.value = ta.value + insert
    updatePreview()
    $('uploadStatus').textContent = '已插入'
    toast('图片已上传并插入题干')
  } catch (err) {
    $('uploadStatus').textContent = ''
    toast(err.message)
  }
  e.target.value = ''
}

$('btnApply').onclick = () => {
  applyFormToCurrent()
  renderQuestionNav()
  toast('已应用到当前题（记得保存全部）')
}

$('btnGenOneJx').onclick = async () => {
  const btn = $('btnGenOneJx')
  if (btn.disabled) return
  const q = readForm()
  if (!String(q.q || '').trim()) {
    toast('请先填写题干')
    return
  }
  btn.disabled = true
  btn.textContent = '生成中...'
  try {
    const data = await api('/api/ai/explain-one', {
      method: 'POST',
      body: JSON.stringify({
        subjectName: state.subject?.name || '',
        year: state.paper?.year || '',
        half: state.paper?.half || '',
        type: state.type,
        question: q,
        vision: 'auto',
      }),
    })
    $('fJx').value = data.jx || ''
    applyFormToCurrent()
    const totalTok = (data.promptTokens || 0) + (data.completionTokens || 0)
    toast(`已生成解析（消耗 ${totalTok} tokens），记得保存全部`, 3500)
  } catch (err) {
    toast(err.message, 4000)
  } finally {
    btn.disabled = false
    btn.textContent = '✨ AI 生成本题解析'
  }
}

$('btnAddQuestion').onclick = () => {
  const blank = isXuanze()
    ? { q: '', a1: '', a2: '', a3: '', a4: '', sl: 'A', jx: '' }
    : { q: '', a1: '', a2: '', a3: '', a4: '', sl: '', jx: '' }
  state.questions.push(blank)
  state.curIndex = state.questions.length - 1
  state.dirty = true
  renderQuestionNav()
  fillForm()
}

$('btnDelete').onclick = () => {
  if (!confirm(`确定删除第 ${state.curIndex + 1} 题？`)) return
  state.questions.splice(state.curIndex, 1)
  state.curIndex = Math.max(0, state.curIndex - 1)
  state.dirty = true
  renderQuestionNav()
  fillForm()
  toast('已从列表移除，记得保存')
}

$('btnSaveAll').onclick = async () => {
  applyFormToCurrent()
  if (!state.paper) return
  try {
    await api(`/api/paper/${state.subject.km_id}/${state.type}/${state.paper.st_id}`, {
      method: 'PUT',
      body: JSON.stringify({
        year: state.paper.year,
        half: state.paper.half,
        list: state.questions,
      }),
    })
    state.dirty = false
    toast('保存成功')
  } catch (err) {
    toast(err.message)
  }
}

/** ---------- 模拟试卷 ---------- */

async function loadMockList() {
  if (!state.subject) return
  try {
    const { list } = await api(`/api/mock/${state.subject.km_id}/${state.type}`)
    state.mockList = list
    renderMockList()
  } catch (err) {
    toast(err.message)
  }
}

function renderMockList() {
  const box = $('mockList')
  $('mockCount').textContent = `(${state.mockList.length})`
  if (!state.mockList.length) {
    box.innerHTML = '<div class="muted" style="padding:8px">暂无模拟卷，点「+ 新建」</div>'
    return
  }
  box.innerHTML = state.mockList
    .map(
      (m) =>
        `<div class="paper-item ${state.mock && state.mock.id === m.id ? 'active' : ''}" data-id="${m.id}">${m.title} (${m.questionCount}题)</div>`,
    )
    .join('')
  box.querySelectorAll('.paper-item').forEach((el) => {
    el.onclick = () => loadMock(el.dataset.id)
  })
}

async function loadMock(mockId) {
  try {
    const { paper } = await api(`/api/mock/${state.subject.km_id}/${mockId}/detail`)
    state.mock = paper
    state.mockCurIndex = 0
    renderMockList()
    $('emptyTip').classList.add('hidden')
    $('mockEditor').classList.remove('hidden')
    $('bankEditor').classList.add('hidden')
    $('mockTitle').textContent = `${state.subject.name} · 模拟卷`
    fillMockMeta()
    renderMockQuestionNav()
  } catch (err) {
    toast(err.message)
  }
}

function fillMockMeta() {
  const m = state.mock
  $('mockName').value = m.title || ''
  $('mockDuration').value = m.duration || 150
  $('mockPass').value = m.passScore || 45
  $('mockEnabled').checked = m.enabled !== false
}

function readMockMeta() {
  state.mock.title = $('mockName').value
  state.mock.duration = Number($('mockDuration').value) || 150
  state.mock.passScore = Number($('mockPass').value) || 45
  state.mock.enabled = $('mockEnabled').checked
}

function renderMockQuestionNav() {
  const qs = state.mock.questions || []
  $('mockQuestionCount').textContent = `共 ${qs.length} 题`
  $('mockQuestionNav').innerHTML = qs
    .map((ref, i) => {
      const label = ref.inline
        ? `(自定义) ${(ref.inline.q || '').replace(/<[^>]+>/g, '').slice(0, 8)}`
        : `引用 ${ref.st_id} #${ref.index + 1}`
      return `<li class="${i === state.mockCurIndex ? 'active' : ''}" data-i="${i}">${i + 1}. ${label}</li>`
    })
    .join('')
  $('mockQuestionNav').querySelectorAll('li').forEach((li) => {
    li.onclick = () => {
      state.mockCurIndex = Number(li.dataset.i)
      renderMockQuestionNav()
      fillMockRefForm()
    }
  })
  fillMockRefForm()
}

function fillMockRefForm() {
  const ref = state.mock.questions[state.mockCurIndex]
  if (!ref || ref.inline) {
    $('refStId').value = ''
    $('refIndex').value = 0
    return
  }
  $('refStId').value = ref.st_id || ''
  $('refIndex').value = ref.index ?? 0
}

$('btnNewMock').onclick = async () => {
  const title = prompt('模拟卷名称', `${state.subject.name}模拟卷`)
  if (!title) return
  try {
    const { paper } = await api(`/api/mock/${state.subject.km_id}/${state.type}`, {
      method: 'POST',
      body: JSON.stringify({ title }),
    })
    await loadMockList()
    loadMock(paper.id)
    toast('已创建模拟卷')
  } catch (err) {
    toast(err.message)
  }
}

$('btnConfirmRef').onclick = () => {
  if (!state.mock) return
  const st_id = $('refStId').value.trim()
  const index = Number($('refIndex').value) || 0
  if (!st_id) {
    toast('请填写来源试卷 st_id')
    return
  }
  if (!state.mock.questions) state.mock.questions = []
  state.mock.questions.push({ st_id, index })
  state.mockCurIndex = state.mock.questions.length - 1
  renderMockQuestionNav()
  toast('已添加引用，记得保存模拟卷')
}

$('btnAddMockRef').onclick = () => {
  if (!state.mock) return
  if (!state.mock.questions) state.mock.questions = []
  state.mock.questions.push({ st_id: '', index: 0 })
  state.mockCurIndex = state.mock.questions.length - 1
  renderMockQuestionNav()
}

$('btnRemoveMockQ').onclick = () => {
  if (!state.mock?.questions?.length) return
  state.mock.questions.splice(state.mockCurIndex, 1)
  state.mockCurIndex = Math.max(0, state.mockCurIndex - 1)
  renderMockQuestionNav()
  toast('已移除，记得保存')
}

$('btnSaveMock').onclick = async () => {
  if (!state.mock) return
  readMockMeta()
  try {
    await api(`/api/mock/${state.subject.km_id}/${state.mock.id}`, {
      method: 'PUT',
      body: JSON.stringify(state.mock),
    })
    toast('模拟卷已保存')
    loadMockList()
  } catch (err) {
    toast(err.message)
  }
}

$('btnDeleteMock').onclick = async () => {
  if (!state.mock || !confirm(`确定删除模拟卷「${state.mock.title}」？`)) return
  try {
    await api(`/api/mock/${state.subject.km_id}/${state.mock.id}`, { method: 'DELETE' })
    state.mock = null
    hideEditors()
    loadMockList()
    toast('已删除')
  } catch (err) {
    toast(err.message)
  }
}

/** ---------- 导航 nav.json ---------- */

const NAV_TYPE_LABELS = ['综合知识', '案例', '论文']

function esc(v) {
  return String(v ?? '').replace(/"/g, '&quot;')
}

function navPapers(s, ti) {
  return Array.isArray(s.list) && Array.isArray(s.list[ti]) ? s.list[ti] : []
}

/** 新科目 km_id = 现有最大值 + 1（本地自增，不再依赖外部来源） */
function nextKmId() {
  const ids = state.navData.map((s) => Number(s.km_id)).filter((n) => Number.isFinite(n))
  return ids.length ? Math.max(...ids) + 1 : 1
}

/** 新试卷 st_id = 全局最大值 + 1（跨所有科目/题型，保证唯一） */
function nextStId() {
  let max = 0
  for (const s of state.navData) {
    for (const arr of s.list || []) {
      for (const p of arr || []) {
        const n = Number(p.st_id)
        if (Number.isFinite(n) && n > max) max = n
      }
    }
  }
  return max + 1
}

function normalizeNavSubject(s) {
  if (!Array.isArray(s.list)) s.list = []
  for (let i = 0; i < s.list.length; i += 1) {
    if (!Array.isArray(s.list[i])) s.list[i] = []
  }
  return s
}

async function loadNavEditor() {
  $('emptyTip').classList.add('hidden')
  $('navEditor').classList.remove('hidden')
  $('navList').innerHTML = '<div class="muted" style="padding:16px">加载中...</div>'
  try {
    const { nav } = await api('/api/nav')
    state.navData = (Array.isArray(nav) ? nav : []).map(normalizeNavSubject)
    renderNavEditor()
  } catch (err) {
    $('navList').innerHTML = ''
    toast(err.message)
  }
}

function renderNavEditor() {
  $('navList').innerHTML = state.navData
    .map((s, si) => {
      const types = NAV_TYPE_LABELS.map((label, ti) => {
        const papers = navPapers(s, ti)
        const rows = papers
          .map(
            (p, pi) => `
            <div class="nav-paper" data-pi="${pi}">
              <input class="st" type="text" data-pf="st_id" placeholder="st_id" value="${esc(p.st_id)}" />
              <input type="text" data-pf="year" placeholder="年份" value="${esc(p.year)}" />
              <input type="text" data-pf="half" placeholder="上/下半年" value="${esc(p.half)}" />
              <button type="button" class="btn sm danger" data-act="delPaper">✕</button>
            </div>`,
          )
          .join('')
        return `
          <div class="nav-type" data-ti="${ti}">
            <div class="nav-type-head">
              <span>${label}（${papers.length}）</span>
              <button type="button" class="btn sm" data-act="addPaper">+ 加试卷</button>
            </div>
            <div class="nav-papers">${rows}</div>
          </div>`
      }).join('')
      return `
        <div class="nav-subject" data-si="${si}">
          <div class="nav-subject-head">
            <strong>[${esc(s.grade)}] ${esc(s.name) || '未命名科目'}</strong>
            <button type="button" class="btn sm danger" data-act="delSubject">删除科目</button>
          </div>
          <div class="nav-fields">
            <div class="field inline"><label>km_id</label><input type="text" data-sf="km_id" value="${esc(s.km_id)}" /></div>
            <div class="field inline"><label>名称</label><input type="text" data-sf="name" value="${esc(s.name)}" /></div>
            <div class="field inline"><label>级别</label><input type="text" data-sf="grade" value="${esc(s.grade)}" /></div>
            <div class="field inline"><label>简称</label><input type="text" data-sf="simple" value="${esc(s.simple)}" /></div>
          </div>
          ${types}
        </div>`
    })
    .join('')
}

$('navList').addEventListener('input', (e) => {
  const t = e.target
  const subjEl = t.closest('.nav-subject')
  if (!subjEl) return
  const s = state.navData[Number(subjEl.dataset.si)]
  if (!s) return
  if (t.dataset.sf) {
    s[t.dataset.sf] = t.value
    if (t.dataset.sf === 'name' || t.dataset.sf === 'grade') {
      subjEl.querySelector('.nav-subject-head strong').textContent =
        `[${s.grade || ''}] ${s.name || '未命名科目'}`
    }
  } else if (t.dataset.pf) {
    const ti = Number(t.closest('.nav-type').dataset.ti)
    const pi = Number(t.closest('.nav-paper').dataset.pi)
    if (s.list[ti] && s.list[ti][pi]) s.list[ti][pi][t.dataset.pf] = t.value
  }
})

$('navList').addEventListener('click', (e) => {
  const btn = e.target.closest('[data-act]')
  if (!btn) return
  const subjEl = btn.closest('.nav-subject')
  const si = Number(subjEl.dataset.si)
  const s = state.navData[si]
  const act = btn.dataset.act
  if (act === 'delSubject') {
    if (!confirm(`确定删除科目「${s.name || s.km_id || ''}」？`)) return
    state.navData.splice(si, 1)
    renderNavEditor()
  } else if (act === 'addPaper') {
    const ti = Number(btn.closest('.nav-type').dataset.ti)
    while (s.list.length <= ti) s.list.push([])
    s.list[ti].push({ st_id: nextStId(), year: '', half: '' })
    renderNavEditor()
  } else if (act === 'delPaper') {
    const ti = Number(btn.closest('.nav-type').dataset.ti)
    const pi = Number(btn.closest('.nav-paper').dataset.pi)
    s.list[ti].splice(pi, 1)
    renderNavEditor()
  }
})

function numOrStr(v) {
  const t = String(v ?? '').trim()
  return t !== '' && /^\d+$/.test(t) ? Number(t) : t
}

function buildNavSubjectForSave(s) {
  // 三个题型槽位，去掉空 st_id 行；尾部空数组裁掉以保留“中级两项/高级三项”的约定
  const list = [0, 1, 2].map((ti) =>
    navPapers(s, ti)
      .map((p) => ({ st_id: numOrStr(p.st_id), year: String(p.year ?? ''), half: String(p.half ?? '') }))
      .filter((p) => p.st_id !== ''),
  )
  while (list.length && list[list.length - 1].length === 0) list.pop()
  return { ...s, km_id: numOrStr(s.km_id), name: String(s.name ?? ''), grade: String(s.grade ?? ''), simple: String(s.simple ?? ''), list }
}

$('btnAddSubject').onclick = () => {
  state.navData.push({ km_id: nextKmId(), name: '', grade: '中级', simple: '', list: [[], [], []] })
  renderNavEditor()
  $('navList').scrollTop = $('navList').scrollHeight
}

$('btnSaveNav').onclick = async () => {
  const btn = $('btnSaveNav')
  if (btn.disabled) return
  const payload = state.navData.map(buildNavSubjectForSave)
  if (payload.some((s) => s.km_id === '' || s.km_id == null)) {
    toast('有科目缺少 km_id，请填写后再保存')
    return
  }
  btn.disabled = true
  btn.textContent = '保存中...'
  try {
    const data = await api('/api/nav', { method: 'PUT', body: JSON.stringify(payload) })
    toast(data.msg || '已保存 nav.json', 4000)
  } catch (err) {
    toast(err.message)
  } finally {
    btn.disabled = false
    btn.textContent = '保存 nav.json'
  }
}

/** ---------- AI 批量解析 ---------- */

const AI_PRESETS = {
  gemini: { baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', model: 'gemini-2.5-flash', vision: true },
  geminiLite: { baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', model: 'gemini-2.5-flash-lite', vision: true },
  deepseek: { baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat', vision: false },
  qwen: { baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', model: 'qwen-plus', vision: false },
  doubao: { baseUrl: 'https://ark.cn-beijing.volces.com/api/v3', model: 'doubao-1-5-pro-32k-250115', vision: false },
  ollama: { baseUrl: 'http://127.0.0.1:11434/v1', model: 'qwen2.5:14b', vision: false },
}

const AI_TYPE_NAMES = {
  xuanze: '综合知识',
  anli: '案例',
  lunwen: '论文',
}

const JOB_STATUS_META = {
  idle: { label: '空闲', cls: 'idle' },
  running: { label: '运行中', cls: 'running' },
  stopping: { label: '停止中...', cls: 'running' },
  done: { label: '已完成', cls: 'done' },
  stopped: { label: '已停止', cls: 'idle' },
  error: { label: '异常中止', cls: 'error' },
}

function escapeHtml(v) {
  return String(v ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function readAiCfgForm() {
  return {
    baseUrl: $('aiBaseUrl').value.trim(),
    model: $('aiModel').value.trim(),
    apiKey: $('aiApiKey').value.trim(),
    concurrency: Number($('aiConcurrency').value) || 5,
    batchSize: Number($('aiBatchSize').value) || 5,
  }
}

function renderAiConfig(cfg) {
  $('aiBaseUrl').value = cfg.baseUrl || ''
  $('aiModel').value = cfg.model || ''
  $('aiApiKey').value = ''
  $('aiApiKey').placeholder = cfg.hasApiKey
    ? `已配置 (${cfg.apiKeyMasked || '本地免密'})，留空沿用原密钥`
    : '请输入 sk-... 密钥'
  $('aiConcurrency').value = cfg.concurrency || 5
  $('aiBatchSize').value = cfg.batchSize || 5
  $('aiCfgStatus').textContent = cfg.hasApiKey
    ? `当前状态：已配置密钥 (${cfg.apiKeyMasked || '本地'})`
    : '当前状态：尚未配置 API Key'
}

function renderAiStats(stats) {
  state.aiStats = stats
  const rows = stats?.rows || []
  const totals = stats?.totals || { total: 0, filled: 0, pending: 0, withImg: 0, syncedBanks: 0, totalBanks: 0 }
  const pct = totals.total > 0 ? Math.round((totals.filled / totals.total) * 1000) / 10 : 0
  $('aiStatsSummary').textContent =
    `已同步 ${totals.syncedBanks}/${totals.totalBanks} 个题库 | 总题数 ${totals.total} | 已解析 ${totals.filled} (${pct}%) | 待生成 ${totals.pending} | 含图题 ${totals.withImg}`

  $('aiStatsTable').innerHTML = rows
    .map((r) => {
      const checked = state.aiSelectedKmIds.has(String(r.km_id)) ? 'checked' : ''
      const rowPct = r.total > 0 ? Math.round((r.filled / r.total) * 100) : 0
      const syncBadge = r.synced
        ? '<span class="badge synced">已同步</span>'
        : '<span class="badge unsynced">仅远程</span>'
      return `
        <tr>
          <td><input type="checkbox" class="ai-row-cb" data-km="${escapeHtml(r.km_id)}" ${checked} /></td>
          <td>[${escapeHtml(r.grade)}] ${escapeHtml(r.subject)}</td>
          <td>${AI_TYPE_NAMES[r.type] || escapeHtml(r.type)}</td>
          <td>${syncBadge}</td>
          <td>${r.total}</td>
          <td>${r.filled}</td>
          <td>${r.pending}</td>
          <td>${r.withImg === null ? '-' : r.withImg}</td>
          <td>
            <div class="ai-bar">
              <div class="ai-bar-track"><div class="ai-bar-fill" style="width:${rowPct}%"></div></div>
              <span>${rowPct}%</span>
            </div>
          </td>
        </tr>`
    })
    .join('')

  const allKms = [...new Set(rows.map((r) => String(r.km_id)))]
  $('aiCheckAllRows').checked = allKms.length > 0 && allKms.every((id) => state.aiSelectedKmIds.has(id))
}

function formatEta(sec) {
  if (!sec || sec <= 0) return '-'
  if (sec < 60) return `${sec} 秒`
  const m = Math.floor(sec / 60)
  const s = sec % 60
  return `${m} 分 ${s} 秒`
}

function renderAiJob(job) {
  const meta = JOB_STATUS_META[job.status] || JOB_STATUS_META.idle
  const badge = $('aiJobBadge')
  badge.textContent = job.error && job.status === 'error' ? `${meta.label}: ${job.error}` : meta.label
  badge.className = `badge ${meta.cls}`

  const total = job.total || 0
  const done = job.done || 0
  const pct = total > 0 ? Math.min(100, Math.round((done / total) * 1000) / 10) : 0
  $('aiProgressBar').style.width = `${pct}%`
  $('aiProgressText').textContent = `${done} / ${total} (${pct}%)`
  $('aiStatOk').textContent = String(job.ok || 0)
  $('aiStatFail').textContent = String(job.fail || 0)
  $('aiStatTokens').textContent = ((job.promptTokens || 0) + (job.completionTokens || 0)).toLocaleString()
  $('aiStatEta').textContent = job.status === 'running' ? formatEta(job.etaSec) : '-'

  const logBox = $('aiLogBox')
  const logs = job.logs || []
  logBox.textContent = logs.length ? logs.join('\n') : '等待启动任务...'
  logBox.scrollTop = logBox.scrollHeight

  const isBusy = job.status === 'running' || job.status === 'stopping'
  $('btnAiStart').disabled = isBusy
  $('btnAiStop').disabled = !isBusy || job.status === 'stopping'

  const wasBusy = state.aiPrevJobStatus === 'running' || state.aiPrevJobStatus === 'stopping'
  state.aiPrevJobStatus = job.status
  if (wasBusy && !isBusy) {
    stopAiPolling()
    loadAiStats()
  } else if (isBusy && !state.aiPollTimer && state.mode === 'ai') {
    startAiPolling()
  }
}

function startAiPolling() {
  if (state.aiPollTimer) return
  state.aiPollTimer = setInterval(() => {
    api('/api/ai/job')
      .then(({ job }) => renderAiJob(job))
      .catch(() => {})
  }, 1500)
}

function stopAiPolling() {
  if (!state.aiPollTimer) return
  clearInterval(state.aiPollTimer)
  state.aiPollTimer = null
}

async function loadAiStats() {
  try {
    const stats = await api('/api/ai/stats')
    renderAiStats(stats)
  } catch (err) {
    toast(err.message)
  }
}

async function loadAiPanel() {
  $('emptyTip').classList.add('hidden')
  $('aiEditor').classList.remove('hidden')
  try {
    const [cfgRes, statsRes, jobRes] = await Promise.all([
      api('/api/ai/config'),
      api('/api/ai/stats'),
      api('/api/ai/job'),
    ])
    renderAiConfig(cfgRes.config)
    renderAiStats(statsRes)
    renderAiJob(jobRes.job)
  } catch (err) {
    toast(err.message)
  }
}

document.querySelectorAll('.ai-preset-btn').forEach((btn) => {
  btn.onclick = () => {
    const p = AI_PRESETS[btn.dataset.preset]
    if (!p) return
    $('aiBaseUrl').value = p.baseUrl
    $('aiModel').value = p.model
    if (p.vision) $('aiVision').checked = true
    toast(`已填入 ${btn.textContent} 默认接口，请填写对应 API Key 后保存`)
  }
})

$('btnAiSaveCfg').onclick = async () => {
  const btn = $('btnAiSaveCfg')
  btn.disabled = true
  try {
    const { config, msg } = await api('/api/ai/config', {
      method: 'PUT',
      body: JSON.stringify(readAiCfgForm()),
    })
    renderAiConfig(config)
    toast(msg || '已保存')
  } catch (err) {
    toast(err.message)
  } finally {
    btn.disabled = false
  }
}

$('btnAiTestCfg').onclick = async () => {
  const btn = $('btnAiTestCfg')
  btn.disabled = true
  btn.textContent = '测试中...'
  try {
    const res = await api('/api/ai/test', {
      method: 'POST',
      body: JSON.stringify(readAiCfgForm()),
    })
    toast(`连通成功！模型=${res.model}，耗时 ${res.latencyMs}ms，回复=${res.reply}`, 4000)
  } catch (err) {
    toast(`连通失败：${err.message}`, 4500)
  } finally {
    btn.disabled = false
    btn.textContent = '测试连通'
  }
}

$('btnAiSync').onclick = async () => {
  const btn = $('btnAiSync')
  if (btn.disabled) return
  btn.disabled = true
  btn.textContent = '同步中...'
  try {
    const res = await api('/api/ai/sync', { method: 'POST' })
    toast(res.msg || '同步完成', 4000)
    await loadAiStats()
  } catch (err) {
    toast(err.message)
  } finally {
    btn.disabled = false
    btn.textContent = '同步全部题库到本地'
  }
}

$('btnAiRefreshStats').onclick = () => loadAiStats()

$('aiStatsTable').addEventListener('change', (e) => {
  const cb = e.target.closest('.ai-row-cb')
  if (!cb) return
  const kmId = cb.dataset.km
  if (cb.checked) state.aiSelectedKmIds.add(kmId)
  else state.aiSelectedKmIds.delete(kmId)
  if (state.aiStats) renderAiStats(state.aiStats)
})

function toggleAllAiSubjects(checked) {
  state.aiSelectedKmIds.clear()
  if (checked && state.aiStats?.rows) {
    state.aiStats.rows.forEach((r) => state.aiSelectedKmIds.add(String(r.km_id)))
  }
  if (state.aiStats) renderAiStats(state.aiStats)
}

$('aiCheckAllRows').onchange = (e) => toggleAllAiSubjects(e.target.checked)
$('btnAiSelectAll').onclick = () => toggleAllAiSubjects(true)
$('btnAiClearSel').onclick = () => toggleAllAiSubjects(false)

$('btnAiStart').onclick = async () => {
  const types = [...document.querySelectorAll('.ai-type-cb:checked')].map((el) => el.value)
  if (!types.length) {
    toast('请至少勾选一种题型')
    return
  }
  const kmIds = [...state.aiSelectedKmIds]
  const limit = Math.max(0, Number($('aiLimit').value) || 0)
  if (!kmIds.length && !limit && !confirm('未勾选科目且不限条数，将对全部 19 个科目执行批量生成，确认继续？')) {
    return
  }
  const btn = $('btnAiStart')
  btn.disabled = true
  try {
    const { job } = await api('/api/ai/job/start', {
      method: 'POST',
      body: JSON.stringify({
        kmIds,
        types,
        imageMode: $('aiImageMode').value,
        vision: $('aiVision').checked,
        force: $('aiForce').checked,
        limit,
        concurrency: Number($('aiConcurrency').value) || 5,
        batchSize: Number($('aiBatchSize').value) || 5,
        overrides: readAiCfgForm(),
      }),
    })
    renderAiJob(job)
    startAiPolling()
    toast('批量生成任务已启动')
  } catch (err) {
    btn.disabled = false
    toast(err.message, 4000)
  }
}

$('btnAiStop').onclick = async () => {
  const btn = $('btnAiStop')
  btn.disabled = true
  try {
    const res = await api('/api/ai/job/stop', { method: 'POST' })
    toast(res.msg || '已发送停止指令')
  } catch (err) {
    toast(err.message)
  }
}

async function init() {
  if (!(await checkAuth())) return
  try {
    const settings = await api('/api/settings')
    if (settings.examImgBase) state.examImgBase = settings.examImgBase
    const { list } = await api('/api/subjects')
    state.subjects = list
    renderSubjects()
  } catch (err) {
    toast('加载失败: ' + err.message)
  }
}

init()
