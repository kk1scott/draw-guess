'use strict'

/* =========================================================
 * 你画我猜 · 联机版 前端
 * 通信：GET /events (SSE) 接收状态，POST /api/action 发送操作
 * ========================================================= */

const $ = (sel) => document.querySelector(sel)

const esc = (s) =>
  String(s == null ? '' : s).replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])
  )

const store = {
  get(key, def) {
    try {
      const raw = localStorage.getItem(key)
      return raw == null ? def : JSON.parse(raw)
    } catch (e) {
      return def
    }
  },
  set(key, val) {
    try { localStorage.setItem(key, JSON.stringify(val)) } catch (e) {}
  },
  del(key) {
    try { localStorage.removeItem(key) } catch (e) {}
  }
}

const COLORS = ['#1f2a44', '#ef4444', '#f59e0b', '#22c55e', '#3b82f6', '#a855f7', '#ec4899', '#78350f']
const SIZES = [3, 6, 10, 16, 24]
const DIFF_LABEL = { easy: '简单', normal: '普通', hard: '困难', mixed: '混合' }

let session = store.get('dg_session', null)   // { roomId, playerId }
let state = null
let tick = { phase: null, turnId: null, remainingMs: 0, chooseMs: 0, resumeMs: 0, hint: '' }
let es = null
let info = { ips: [], ipList: [], port: Number(location.port) || 3000, isPublic: false, publicUrl: '' }
let roomList = []
let currentView = 'home'
let currentRoundKey = ''

let selectedColor = COLORS[0]
let selectedSize = 6
let eraserMode = false
let customWordText = ''

let strokes = []
const pointer = { active: false, stroke: null, pending: [] }
let strokeChain = Promise.resolve()

let toastTimer = null
function toast(msg) {
  const el = $('#toast')
  el.textContent = msg
  el.classList.remove('hidden')
  clearTimeout(toastTimer)
  toastTimer = setTimeout(() => el.classList.add('hidden'), 2400)
}

function clamp01(n) {
  return Math.max(0, Math.min(1, n))
}

/* ===================== 网络 ===================== */

async function api(path, body) {
  try {
    const opts = body
      ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }
      : { method: 'GET' }
    const res = await fetch(path, opts)
    return await res.json()
  } catch (e) {
    return { ok: false, error: '网络连接失败，请确认服务仍在运行' }
  }
}

async function act(type, payload) {
  if (!session) return { ok: false, error: '未加入房间' }
  const r = await api('/api/action', Object.assign({ type, roomId: session.roomId, playerId: session.playerId }, payload || {}))
  if (!r.ok && r.error) toast(r.error)
  return r
}

function isChainLike(mode) {
  return mode === 'chain' || mode === 'chain_write'
}

function sendAction(type, payload) {
  if (!session) return
  fetch('/api/action', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(Object.assign({ type, roomId: session.roomId, playerId: session.playerId }, payload || {}))
  }).catch(() => {})
}

// 笔画相关请求必须严格按顺序发出（先 start 再 points 再 end）
function sendStrokeAction(type, payload) {
  if (!session) return
  const body = JSON.stringify(Object.assign({ type, roomId: session.roomId, playerId: session.playerId }, payload || {}))
  strokeChain = strokeChain
    .then(() => fetch('/api/action', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body }))
    .catch(() => {})
}

function closeSSE() {
  if (es) {
    try { es.close() } catch (e) {}
    es = null
  }
}

function connectSSE() {
  closeSSE()
  if (!session) return
  const url = `/events?roomId=${encodeURIComponent(session.roomId)}&playerId=${encodeURIComponent(session.playerId)}`
  es = new EventSource(url)

  es.addEventListener('state', (e) => {
    try {
      state = JSON.parse(e.data)
      onState()
    } catch (err) {
      console.error(err)
    }
  })
  es.addEventListener('tick', (e) => {
    try {
      tick = JSON.parse(e.data)
      applyTick()
    } catch (err) {}
  })
  es.addEventListener('stroke_start', (e) => {
    try { onRemoteStrokeStart(JSON.parse(e.data)) } catch (err) {}
  })
  es.addEventListener('stroke_points', (e) => {
    try { onRemoteStrokePoints(JSON.parse(e.data)) } catch (err) {}
  })
  es.addEventListener('stroke_end', () => {})
  es.addEventListener('canvas_sync', (e) => {
    try { onCanvasSync(JSON.parse(e.data)) } catch (err) {}
  })
  es.addEventListener('rating', (e) => {
    try { onRatingEvent(JSON.parse(e.data)) } catch (err) {}
  })
  es.addEventListener('bad_session', () => {
    clearSessionAndGoHome('房间已失效，请重新加入')
  })
  es.addEventListener('kicked', (e) => {
    let msg = '你已被房主移出房间'
    try { msg = JSON.parse(e.data).reason || msg } catch (err) {}
    clearSessionAndGoHome(msg)
  })
  es.addEventListener('room_closed', (e) => {
    let msg = '房间已关闭'
    try { msg = JSON.parse(e.data).reason || msg } catch (err) {}
    clearSessionAndGoHome(msg)
  })
}

function clearSessionAndGoHome(msg) {
  closeSSE()
  session = null
  store.del('dg_session')
  state = null
  currentRoundKey = ''
  customWordText = ''
  strokes = []
  pointer.active = false
  pointer.stroke = null
  pointer.pending = []
  showView('home')
  if (msg) toast(msg)
  loadRooms()
}

/* ===================== 首页 ===================== */

function getPlayerId() {
  const pid = store.get('dg_playerId', '')
  return pid || undefined
}

function ensurePlayerId(id) {
  if (id) store.set('dg_playerId', id)
}

function getInputName() {
  const v = ($('#name-input').value || '').trim().slice(0, 12)
  store.set('dg_name', v)
  return v
}

async function createRoom() {
  const name = getInputName()
  if (!name) { toast('请先输入昵称'); $('#name-input').focus(); return }
  const r = await api('/api/create', { name, playerId: getPlayerId() })
  if (!r.ok) { toast(r.error || '创建房间失败'); return }
  ensurePlayerId(r.playerId)
  session = { roomId: r.roomId, playerId: r.playerId }
  store.set('dg_session', session)
  connectSSE()
}

async function joinRoomWithCode(code) {
  const name = getInputName()
  if (!name) { toast('请先输入昵称'); $('#name-input').focus(); return }
  if (!code) { toast('请输入房间号'); return }
  const r = await api('/api/join', { roomId: code, name, playerId: getPlayerId() })
  if (!r.ok) { toast(r.error || '加入房间失败'); return }
  ensurePlayerId(r.playerId)
  session = { roomId: r.roomId, playerId: r.playerId }
  store.set('dg_session', session)
  try {
    if (new URLSearchParams(location.search).has('room')) history.replaceState(null, '', location.pathname)
  } catch (e) {}
  connectSSE()
}

async function joinRoom() {
  const code = ($('#code-input').value || '').trim().toUpperCase()
  if (!code) { toast('请输入房间号'); return }
  await joinRoomWithCode(code)
}

async function loadInfo() {
  const r = await api('/api/info')
  if (r && r.ok) {
    info = {
      ips: r.ips || [],
      ipList: r.ipList || [],
      port: r.port || Number(location.port) || 3000,
      isPublic: !!r.isPublic,
      publicUrl: r.publicUrl || ''
    }
    renderLanInfo()
    if (currentView === 'lobby' && state) renderLobby()
  }
}

function publicBaseUrl() {
  const base = String(info.publicUrl || location.origin || '').replace(/\/+$/, '')
  return base ? base + '/' : '/'
}

function baseUrls() {
  if (info.isPublic) return [publicBaseUrl()]
  const port = info.port || Number(location.port) || 3000
  const urls = []
  if (location.hostname && location.hostname !== 'localhost' && location.hostname !== '127.0.0.1') {
    urls.push(location.origin + '/')
  }
  for (const ip of info.ips || []) {
    const p = String(port) === '80' ? '' : ':' + port
    urls.push(`http://${ip}${p}/`)
  }
  if (['localhost', '127.0.0.1'].includes(location.hostname)) {
    urls.push(location.origin + '/')
  }
  return [...new Set(urls)]
}

function roomUrlEntries(code) {
  const q = `?room=${encodeURIComponent(code)}`
  if (info.isPublic) {
    return [{ label: '邀请链接', url: publicBaseUrl() + q }]
  }
  const port = info.port || Number(location.port) || 3000
  const p = String(port) === '80' ? '' : ':' + port
  const entries = []
  const seen = new Set()
  const add = (label, base) => {
    const url = base + q
    if (seen.has(url)) return
    seen.add(url)
    entries.push({ label, url })
  }
  for (const x of info.ipList || []) {
    if (!x || !x.address) continue
    add(x.name || '局域网', `http://${x.address}${p}/`)
  }
  if (location.hostname && location.hostname !== 'localhost' && location.hostname !== '127.0.0.1') {
    add('当前地址', location.origin + '/')
  }
  if (!entries.length) {
    for (const u of baseUrls()) add('局域网', u)
  }
  return entries
}

function roomUrls(code) {
  return roomUrlEntries(code).map((e) => e.url)
}

function renderLanInfo() {
  const el = $('#lan-info')
  const tipEl = $('#lan-tip')
  const port = info.port || Number(location.port) || 3000
  const p = String(port) === '80' ? '' : ':' + port
  let lines = []
  let tip = ''
  if (info.isPublic) {
    lines = [
      `<div class="lan-line"><span class="lan-adapter">公网</span><span class="lan-url">${esc(publicBaseUrl())}</span></div>`
    ]
    tip = '把上面的网址或邀请链接发给好友，任何网络下都能打开；房主保持服务运行即可。'
  } else if (info.ipList && info.ipList.length) {
    lines = info.ipList.map(
      (x) =>
        `<div class="lan-line"><span class="lan-adapter">${esc(x.name)}</span><span class="lan-url">http://${esc(x.address)}${p}/</span></div>`
    )
    tip = '请让其他设备连接与房主相同的 Wi-Fi/热点，然后打开上面 WLAN 那一行对应的地址；不要用 127.0.0.1。房主保持服务运行；使用 Android 房主 App 时锁屏后服务会继续运行。'
  } else if (location.hostname && location.hostname !== 'localhost' && location.hostname !== '127.0.0.1') {
    lines = [
      `<div class="lan-line"><span class="lan-adapter">${esc(location.hostname)}</span><span class="lan-url">${esc(location.origin)}/</span></div>`
    ]
    tip = '把上面的网址发给好友即可加入。'
  } else {
    lines = [
      '<div class="lan-line"><span class="lan-url" style="color:#ef4444">未检测到局域网地址：请确认设备已连接 Wi-Fi/路由器（或已开启热点），不要只用流量</span></div>'
    ]
    tip = '本地运行时需要连接同一 Wi-Fi；部署到公网后请通过公网域名访问本页面。'
  }
  el.innerHTML = lines.join('')
  if (tipEl) tipEl.textContent = tip
}

async function loadRooms() {
  const r = await api('/api/rooms')
  if (r && r.ok) {
    roomList = r.rooms || []
    renderRooms()
  }
}

function renderRooms() {
  const el = $('#room-list')
  if (!roomList || !roomList.length) {
    el.innerHTML = '<div class="muted">暂时没有开放的房间，先创建一个吧</div>'
    return
  }
  el.innerHTML = roomList
    .map(
      (r) => `
      <div class="room-row">
        <div class="rr-main">
          <span class="rr-id">房间 ${esc(r.id)}</span>
          <span class="rr-meta">房主 ${esc(r.hostName)} · ${r.players}/${r.maxPlayers} 人 · ${r.mode === 'chain_write' ? '写词版传话画猜' : r.mode === 'chain' ? '传话画猜' : '经典'} · ${DIFF_LABEL[r.difficulty] || r.difficulty} · ${r.roundTime}秒/轮</span>
        </div>
        <button class="btn btn-small btn-primary" data-room="${esc(r.id)}">加入</button>
      </div>`
    )
    .join('')
}

function showView(name) {
  if (currentView === name) return
  currentView = name
  const views = { home: '#view-home', lobby: '#view-lobby', game: '#view-game' }
  for (const k of Object.keys(views)) {
    $(views[k]).classList.toggle('active', k === name)
  }
  if (name === 'game') {
    requestAnimationFrame(() => {
      resizeCanvas()
      redrawAll()
    })
  }
}

/* ===================== 状态渲染 ===================== */

function onState() {
  if (!state) return
  const view = state.phase === 'lobby' ? 'lobby' : 'game'
  showView(view)

  if (state.phase === 'lobby') {
    const overlay = $('#game-overlay')
    if (overlay) {
      overlay.classList.add('hidden')
      overlay.innerHTML = ''
    }
    renderLobby()
    renderChat()
    return
  }

  if (isChainLike(state.mode)) {
    onChainState()
    return
  }

  const roundKey = state.round ? 'r' + state.round.id : (state.phase === 'ended' ? 'ended' : '')
  if (roundKey !== currentRoundKey) {
    currentRoundKey = roundKey
    strokes = []
    pointer.active = false
    pointer.stroke = null
    pointer.pending = []
    if (state.phase === 'ended') {
      if (view === 'game') requestAnimationFrame(redrawAll)
    }
    if (state.phase === 'choosing' && state.round) {
      tick = {
        phase: 'choosing',
        turnId: state.round.id,
        remainingMs: 0,
        chooseMs: Math.max(0, state.round.chooseEndAt - Date.now()),
        resumeMs: 0,
        hint: ''
      }
    }
  }

  renderGame()
  renderChat()
}

/* ===================== 传话画猜（chain 模式） ===================== */

let revealCanvasList = []

function cloneStrokes(list) {
  return (list || []).map((s) => ({
    id: s.id,
    color: s.color,
    w: s.w,
    eraser: !!s.eraser,
    points: (s.points || []).map((p) => ({ x: p.x, y: p.y }))
  }))
}

function onChainState() {
  const ch = state.chain
  const chatCard = document.querySelector('.chat-card')
  if (chatCard) chatCard.classList.add('hidden')
  const key = ch ? `chain-${ch.round}-${ch.phase}` : 'chain-none'
  if (key !== currentRoundKey) {
    currentRoundKey = key
    pointer.active = false
    pointer.stroke = null
    pointer.pending = []
    if (ch && ch.phase === 'drawing' && ch.me) {
      strokes = cloneStrokes(ch.me.strokes || [])
    } else if (ch && ch.phase === 'guessing' && ch.me) {
      strokes = cloneStrokes(ch.me.drawing || [])
    } else {
      strokes = []
    }
    requestAnimationFrame(() => {
      if (currentView === 'game') {
        resizeCanvas()
        redrawAll()
      }
    })
  }
  renderChain()
}

function renderChain() {
  const s = state
  const ch = s.chain
  if (!ch) return
  const labels = { writing: '写词', choosing: '选词', drawing: '绘画', guessing: '猜词', reveal: '结果揭晓' }
  $('#game-room-code').textContent = s.roomId
  if (ch.phase === 'writing') {
    $('#game-round').textContent = '写词阶段 · 不限时'
  } else {
    $('#game-round').textContent = `第 ${Math.min(ch.round, ch.totalRounds)}/${ch.totalRounds} 轮 · ${labels[ch.phase] || ''}`
  }
  $('#game-count').textContent = `${s.players.length}/${s.settings.maxPlayers}`

  $('#game-players').innerHTML = s.players
    .map((p) => {
      const tags = []
      if (p.isHost) tags.push('<span class="tag host">房主</span>')
      if (p.isBot) tags.push('<span class="tag bot">电脑</span>')
      if (!p.connected) tags.push('<span class="tag offline">离线</span>')
      if (ch.phase !== 'reveal') {
        tags.push(p.submitted ? '<span class="tag ready">已提交</span>' : '<span class="tag">进行中</span>')
      }
      const isMe = p.id === s.me.id
      return `
        <div class="player-row ${isMe ? 'me' : ''} ${p.connected ? '' : 'offline'}">
          <div class="avatar">${p.isBot ? '🤖' : '🙂'}</div>
          <div class="p-main">
            <div class="p-name">${esc(p.name)} ${tags.join('')}</div>
          </div>
        </div>`
    })
    .join('')

  const me = ch.me || {}
  let wordHtml = ''
  if (ch.phase === 'writing') {
    const oddCount = s.players.length % 2 === 1
    wordHtml = `<div class="word-top"><span class="word-label">写词阶段：写一个词</span><span class="tag">写词</span></div>`
    if (me.submitted) {
      wordHtml += `<div class="waiting-note">你写了「${esc(me.written || '')}」，等待其他玩家写词…</div>`
    } else {
      wordHtml += `<div class="chain-guess-row">
          <input id="chain-write-input" class="input" maxlength="12" placeholder="输入一个词（最多 12 字）…" autocomplete="off">
          <button class="btn btn-primary" data-chain-action="submit_word">提交</button>
        </div>
        <div class="word-meta"><span>写词不限时，所有玩家提交后才开始绘画；${oddCount ? '奇数人数：你只写词，你写的词由下一位玩家来画' : '偶数人数：之后由你画自己写的词'}</span></div>`
    }
  } else if (ch.phase === 'choosing') {
    wordHtml = `<div class="word-top"><span class="word-label">第 1 轮：选择你要画的词</span><span class="tag">每人一份</span></div>`
    if (me.submitted) {
      wordHtml += `<div class="waiting-note">你已选择「${esc(me.selected || '')}」，等待其他玩家选词…</div>`
    } else {
      const choices = me.choices || []
      wordHtml += `
        <div class="word-choices">
          ${choices
            .map(
              (c) =>
                `<button class="word-choice" data-chain-word="${esc(c.word)}">${esc(c.word)}<small>${esc(c.category || '')}${c.hint ? ' · ' + esc(c.hint) : ''}</small></button>`
            )
            .join('')}
        </div>
        <div class="word-meta">
          <span>选好后开始各自绘画</span>
          ${me.rerolled ? '<span>本轮已刷新</span>' : '<button class="btn btn-small btn-ghost" data-chain-action="reroll">🔄 刷新备选词（1 次）</button>'}
        </div>`
    }
  } else if (ch.phase === 'drawing') {
    if (me.submitted) {
      wordHtml = `<div class="word-top"><span class="word-label">第 ${ch.round} 轮 · 绘画</span><span class="tag painter">绘画</span></div>
        <div class="waiting-note">你已提交绘画，等待其他玩家…</div>`
    } else {
      wordHtml = `<div class="word-top"><span class="word-label">第 ${ch.round} 轮 · 你要画</span><span class="tag painter">绘画</span></div>
        <div class="word-text">${esc(me.word || '')}</div>
        <div class="word-meta"><span>画完后点击提交</span><button class="btn btn-small btn-primary" data-chain-action="submit_draw">✅ 提交绘画</button></div>`
    }
  } else if (ch.phase === 'guessing') {
    if (me.submitted) {
      wordHtml = `<div class="word-top"><span class="word-label">第 ${ch.round} 轮 · 猜词</span><span class="tag">猜词</span></div>
        <div class="waiting-note">你已提交「${esc(me.guess || '')}」，等待其他玩家…</div>`
    } else {
      wordHtml = `<div class="word-top"><span class="word-label">第 ${ch.round} 轮 · 猜猜这幅画的是什么</span><span class="tag">猜词</span></div>
        <div class="chain-guess-row">
          <input id="chain-guess-input" class="input" maxlength="50" placeholder="输入你猜的词…" autocomplete="off">
          <button class="btn btn-primary" data-chain-action="submit_guess">提交</button>
        </div>`
    }
  } else if (ch.phase === 'reveal') {
    wordHtml = `<div class="word-label">结果揭晓</div>`
  }
  $('#word-card').innerHTML = wordHtml

  const timerEl = $('#game-timer')
  const revealSeqCurrent = ch.phase === 'reveal' && ch.revealMode === 'sequential' && ch.revealIndex < (ch.reveal ? ch.reveal.chains.length : 0)
  if (ch.phase === 'writing') {
    timerEl.textContent = '不限时'
    timerEl.classList.remove('warn')
  } else if (ch.phase === 'reveal' && !revealSeqCurrent) {
    timerEl.textContent = '--'
    timerEl.classList.remove('warn')
  } else {
    const sec = Math.max(0, Math.ceil((ch.phaseEndAt - Date.now()) / 1000))
    timerEl.textContent = sec + 's'
    timerEl.classList.toggle('warn', sec <= 10)
  }

  const canDrawNow = ch.phase === 'drawing' && me.task === 'draw' && !me.submitted
  $('#board').classList.toggle('drawable', canDrawNow)
  const lock = $('#canvas-lock')
  if (ch.phase === 'writing') {
    lock.textContent = '请先写好你要画的词'
    lock.classList.remove('hidden')
  } else if (ch.phase === 'choosing') {
    lock.textContent = '请先选择你要画的词'
    lock.classList.remove('hidden')
  } else if (ch.phase === 'drawing' && me.submitted) {
    lock.textContent = '已提交，等待其他玩家…'
    lock.classList.remove('hidden')
  } else {
    lock.classList.add('hidden')
  }

  const toolsCard = $('#tools-card')
  if (canDrawNow) {
    toolsCard.classList.remove('hidden')
    toolsCard.innerHTML = renderToolsHtml(true)
  } else {
    toolsCard.classList.add('hidden')
    toolsCard.innerHTML = ''
  }

  const overlay = $('#game-overlay')
  if (ch.phase === 'reveal' && ch.reveal) {
    renderChainRevealHtml(ch.reveal, ch)
    overlay.classList.remove('hidden')
    requestAnimationFrame(renderChainRevealCanvases)
  } else {
    overlay.classList.add('hidden')
    overlay.innerHTML = ''
  }
}

function drawStrokesToCanvas(cv, list) {
  const rect = cv.getBoundingClientRect()
  if (!rect.width || !rect.height) return
  const dpr = window.devicePixelRatio || 1
  cv.width = Math.max(1, Math.round(rect.width * dpr))
  cv.height = Math.max(1, Math.round(rect.height * dpr))
  const c = cv.getContext('2d')
  c.setTransform(dpr, 0, 0, dpr, 0, 0)
  c.fillStyle = '#ffffff'
  c.fillRect(0, 0, rect.width, rect.height)
  for (const s of list || []) {
    const pts = s.points || []
    if (!pts.length) continue
    const lw = Math.max(1, (s.w || 0.01) * rect.width)
    c.lineCap = 'round'
    c.lineJoin = 'round'
    c.strokeStyle = s.eraser ? '#ffffff' : (s.color || '#1f2a44')
    c.fillStyle = c.strokeStyle
    c.lineWidth = lw
    if (pts.length === 1) {
      c.beginPath()
      c.arc(pts[0].x * rect.width, pts[0].y * rect.height, Math.max(0.5, lw / 2), 0, Math.PI * 2)
      c.fill()
      continue
    }
    c.beginPath()
    c.moveTo(pts[0].x * rect.width, pts[0].y * rect.height)
    for (let i = 1; i < pts.length; i++) c.lineTo(pts[i].x * rect.width, pts[i].y * rect.height)
    c.stroke()
  }
}

function renderChainRevealHtml(reveal, ch) {
  revealCanvasList = []
  const chains = reveal.chains || []
  const total = chains.length
  const mode = ch.revealMode === 'sequential' ? 'sequential' : 'all'
  const idx = Math.max(0, Math.min(ch.revealIndex || 0, total))
  const seqCurrent = mode === 'sequential' && idx < total
  const seqSummary = mode === 'sequential' && total > 0 && idx >= total
  const shownChains = seqCurrent ? [chains[idx]] : chains
  const need = ch.revealNeedCount != null ? ch.revealNeedCount : total
  const done = ch.revealDoneCount || 0
  const myDone = !!ch.myRevealDone
  const seqSeconds = seqCurrent ? Math.max(0, Math.ceil((ch.phaseEndAt - Date.now()) / 1000)) : 0

  const cards = shownChains
    .map((chain) => {
      const steps = (chain.history || [])
        .map((step) => {
          if (step.type === 'draw') {
            const canvasIdx = revealCanvasList.length
            revealCanvasList.push(step.strokes || [])
            return `<div class="chain-step">
              <div class="chain-step-head">第 ${step.round} 轮 · 绘画 · ${esc(step.playerName || '')}</div>
              <canvas class="chain-draw" data-drawing-index="${canvasIdx}"></canvas>
              <div class="chain-step-text">要画的词：${esc(step.word || '')}</div>
            </div>`
          }
          return `<div class="chain-step guess">
            <div class="chain-step-head">第 ${step.round} 轮 · 猜词 · ${esc(step.playerName || '')}</div>
            <div class="chain-guess-text">${esc(step.text || '')}</div>
          </div>`
        })
        .join('')
      const rating = chain.ratings || { flower: 0, egg: 0 }
      return `<div class="chain-card" data-chain-card="${esc(chain.id)}">
        <div class="chain-head">
          <div class="chain-title">${esc(chain.originPlayerName)} 的链 · 原词「${esc(chain.originalWord)}」</div>
          <div class="chain-result ${chain.correct ? 'ok' : 'bad'}">${chain.correct ? '✅ 最终猜对' : '❌ 最终猜词：' + esc(chain.finalGuess || '（空）')}</div>
        </div>
        <div class="chain-rate-row" data-rating-panel="chain">
          <span class="chain-rate-label">评价这条链：</span>
          <button class="rating-btn flower" data-action="rate_chain" data-chain-id="${esc(chain.id)}" data-type="flower">🌸 <span data-rating-count="flower">${rating.flower || 0}</span></button>
          <button class="rating-btn egg" data-action="rate_chain" data-chain-id="${esc(chain.id)}" data-type="egg">🥚 <span data-rating-count="egg">${rating.egg || 0}</span></button>
        </div>
        <div class="chain-steps">${steps}</div>
      </div>`
    })
    .join('')

  const modeBar = `<div class="reveal-mode-bar">
    <span class="reveal-mode-label">展示方式：</span>
    ${state.me.isHost
      ? `<button class="btn btn-small ${mode === 'sequential' ? 'btn-primary' : 'btn-ghost'}" data-action="set_chain_reveal_mode" data-mode="sequential" ${mode === 'sequential' && !seqSummary ? 'disabled' : ''}>${seqSummary ? '重新逐条' : '逐条展示'}</button>
         <button class="btn btn-small ${mode === 'all' ? 'btn-primary' : 'btn-ghost'}" data-action="set_chain_reveal_mode" data-mode="all" ${mode === 'all' ? 'disabled' : ''}>全部展示</button>`
      : `<span class="reveal-mode-value">${seqSummary ? '逐条展示（已全部揭晓）' : mode === 'sequential' ? '逐条展示' : '全部展示'}</span>`}
  </div>`

  const subHtml = seqCurrent
    ? `逐条展示 · 第 ${idx + 1} / ${total} 条链`
    : seqSummary
      ? `全部 ${total} 条链已逐条展示完毕，下面是整体总览　（最终猜词与原词一致：${reveal.correctCount || 0} / ${total}）`
      : `最终猜词与原词一致的链条：${reveal.correctCount || 0} / ${total}　（共 ${reveal.totalRounds} 轮）`

  const seqPanel = seqCurrent
    ? `<div class="reveal-progress">
        <div class="reveal-progress-row">
          <span class="reveal-progress-title">第 ${idx + 1} / ${total} 条链</span>
          <span id="chain-reveal-countdown">倒计时 ${seqSeconds} 秒</span>
        </div>
        <div class="reveal-progress-meta">真人玩家已完成评价：${done} / ${need} 人</div>
        <div class="reveal-progress-action">${myDone
          ? '<span class="reveal-done-note">✅ 你已完成评价，等待其他玩家…</span>'
          : '<button class="btn btn-primary btn-small" data-action="chain_reveal_done">✅ 完成评价</button>'}</div>
        <div class="reveal-progress-hint">所有真人玩家都点“完成评价”或倒计时 60 秒结束后，自动进入下一条链</div>
      </div>`
    : ''

  $('#game-overlay').innerHTML = `<div class="overlay-card chain-reveal-card">
    <h2>${seqCurrent ? '🎉 传话画猜 · 逐条揭晓' : '🎉 传话画猜 · 结果揭晓'}</h2>
    ${modeBar}
    <div class="overlay-sub">${subHtml}</div>
    ${seqPanel}
    <div class="chain-reveal-list">${cards}</div>
    <div class="overlay-actions">
      ${state.me.isHost ? '<button class="btn btn-primary" data-action="play_again">再来一局</button>' : '<div class="muted">等待房主开始新的一局…</div>'}
    </div>
  </div>`
}

function renderChainRevealCanvases() {
  document.querySelectorAll('#game-overlay canvas.chain-draw').forEach((cv) => {
    const idx = Number(cv.dataset.drawingIndex)
    drawStrokesToCanvas(cv, revealCanvasList[idx] || [])
  })
}

function submitChainGuess() {
  const input = $('#chain-guess-input')
  const text = input ? input.value.trim() : ''
  if (!text) {
    toast('请输入你猜的词')
    if (input) input.focus()
    return
  }
  act('chain_submit_guess', { text }).then((r) => {
    if (r && r.ok && input) input.value = ''
  })
}

function submitChainWord() {
  const input = $('#chain-write-input')
  const word = input ? input.value.trim() : ''
  if (!word) {
    toast('请输入你要写的词')
    if (input) input.focus()
    return
  }
  act('chain_write_word', { word }).then((r) => {
    if (r && r.ok && input) input.value = ''
  })
}

/* ===================== 鲜花 / 烂鸡蛋评价 ===================== */

function onRatingEvent(d) {
  if (!d || !state) return
  if (d.scope === 'round') {
    if (state.phase !== 'roundEnd' || !state.round || state.round.id !== d.roundId) return
    if (!state.round.rating) state.round.rating = { flower: 0, egg: 0 }
    state.round.rating.flower = d.flower
    state.round.rating.egg = d.egg
    const panel = document.querySelector('#game-overlay [data-rating-panel="round"]')
    updateRatingCounts(panel, d)
    spawnRatingFeedback(d, panel)
    return
  }
  if (d.scope === 'chain') {
    if (!state.chain || state.chain.phase !== 'reveal' || !state.chain.reveal) return
    const chain = (state.chain.reveal.chains || []).find((c) => c.id === d.chainId)
    if (chain) {
      if (!chain.ratings) chain.ratings = { flower: 0, egg: 0 }
      chain.ratings.flower = d.flower
      chain.ratings.egg = d.egg
    }
    let panel = null
    for (const card of document.querySelectorAll('#game-overlay [data-chain-card]')) {
      if (card.dataset.chainCard === d.chainId) {
        panel = card
        break
      }
    }
    updateRatingCounts(panel, d)
    spawnRatingFeedback(d, panel)
  }
}

function updateRatingCounts(panel, d) {
  if (!panel) return
  const f = panel.querySelector('[data-rating-count="flower"]')
  const e = panel.querySelector('[data-rating-count="egg"]')
  if (f) f.textContent = String(d.flower)
  if (e) e.textContent = String(d.egg)
  const btn = panel.querySelector('.rating-btn.' + d.kind)
  if (btn) {
    btn.classList.remove('pulse')
    void btn.offsetWidth
    btn.classList.add('pulse')
    setTimeout(() => btn.classList.remove('pulse'), 400)
  }
}

function spawnRatingFeedback(d, panel) {
  const emoji = d.kind === 'flower' ? '🌸' : '🥚'
  const anchor = panel ? (panel.querySelector('.chain-rate-row') || panel.querySelector('.rating-buttons') || panel) : null
  let rect = anchor ? anchor.getBoundingClientRect() : null
  if (rect && (!rect.width || !rect.height || rect.bottom < 0 || rect.top > window.innerHeight)) rect = null
  const baseX = rect ? rect.left + rect.width / 2 : window.innerWidth / 2
  const baseY = rect ? Math.min(window.innerHeight - 80, Math.max(40, rect.top + rect.height / 2)) : window.innerHeight / 2
  const existing = document.querySelectorAll('.rating-particle').length
  const count = Math.min(d.kind === 'flower' ? 9 : 6, Math.max(0, 60 - existing))
  for (let i = 0; i < count; i++) {
    const el = document.createElement('div')
    el.className = 'rating-particle ' + d.kind
    el.textContent = emoji
    el.style.left = (baseX + (Math.random() - 0.5) * (rect ? Math.min(rect.width, 240) : 90)) + 'px'
    el.style.top = (baseY + (d.kind === 'egg' ? -40 : 0) + (Math.random() - 0.5) * 30) + 'px'
    el.style.setProperty('--dx', (Math.random() - 0.5) * (rect ? 180 : 140) + 'px')
    el.style.setProperty('--rot', (Math.random() - 0.5) * 120 + 'deg')
    el.style.fontSize = (d.kind === 'flower' ? 22 + Math.random() * 14 : 24 + Math.random() * 12) + 'px'
    el.style.animationDelay = i * 28 + 'ms'
    document.body.appendChild(el)
    setTimeout(() => el.remove(), 1600)
  }
  if (count > 0 && d.fromName) {
    const pop = document.createElement('div')
    pop.className = 'rating-pop'
    pop.textContent = `${d.fromName} ${emoji}`
    pop.style.left = baseX + (Math.random() - 0.5) * 80 + 'px'
    pop.style.top = baseY - 26 + 'px'
    document.body.appendChild(pop)
    setTimeout(() => pop.remove(), 1400)
  }
}

function renderLobby() {
  const s = state
  $('#lobby-code').textContent = s.roomId
  $('#lobby-count').textContent = `${s.players.length}/${s.settings.maxPlayers}`

  const entries = roomUrlEntries(s.roomId)
  $('#invite-links').innerHTML =
    entries
      .map(
        (e) =>
          `<div class="invite-link" data-copy="${esc(e.url)}"><span>📎</span><span class="invite-label">${esc(e.label)}</span><span class="u">${esc(e.url)}</span></div>`
      )
      .join('') +
    (entries.length > 1
      ? '<div class="invite-tip">房主连接了多个网络时会列出多条地址：请让对方点击与它同一网段的那条（对比 IP 前三段是否一致）。</div>'
      : '')

  const isHost = s.me.isHost
  $('#lobby-players').innerHTML = s.players
    .map((p) => {
      const tags = []
      if (p.isHost) tags.push('<span class="tag host">房主</span>')
      if (p.isBot) tags.push('<span class="tag bot">电脑</span>')
      if (!p.isHost && !p.isBot) {
        tags.push(p.ready ? '<span class="tag ready">已准备</span>' : '<span class="tag">未准备</span>')
      }
      if (!p.connected) tags.push('<span class="tag offline">离线</span>')
      const isMe = p.id === s.me.id
      let action = ''
      if (isHost && !isMe) {
        action = `<button class="btn btn-small btn-danger" data-action="${p.isBot ? 'remove_bot' : 'kick'}" data-target="${esc(p.id)}" data-name="${esc(p.name)}">${p.isBot ? '移除' : '踢出'}</button>`
      }
      return `
        <div class="player-row ${isMe ? 'me' : ''} ${p.connected ? '' : 'offline'}">
          <div class="avatar">${p.isBot ? '🤖' : '🙂'}</div>
          <div class="p-main">
            <div class="p-name">${esc(p.name)} ${tags.join('')}</div>
            <div class="p-sub">得分 ${p.score}${p.isHost ? ' · 房主' : ''}</div>
          </div>
          ${action}
        </div>`
    })
    .join('')

  // 操作区
  const actions = []
  if (isHost) {
    const notReady = s.players.filter((p) => !p.isHost && !p.isBot && !p.ready).length
    const isChain = isChainLike(s.settings.mode)
    const chainLabel = s.settings.mode === 'chain_write' ? '写词版传话画猜' : '传话画猜'
    // 系统词版传话画猜要求偶数；写词版奇偶都支持
    const needsEven = s.settings.mode === 'chain'
    const evenOk = !needsEven || s.players.length % 2 === 0
    const canStart = s.players.length >= 2 && notReady === 0 && evenOk
    let startHint = '所有人已就绪，可以开始了！'
    if (s.players.length < 2) startHint = '至少需要 2 名玩家（可添加电脑玩家）'
    else if (!evenOk) startHint = `${chainLabel}需要偶数名玩家（当前 ${s.players.length} 人），请再邀请或移除 1 名玩家（也可添加 1 名电脑玩家），才能保证最后一步是猜词`
    else if (notReady > 0) startHint = `还有 ${notReady} 名玩家未准备`
    else if (s.settings.mode === 'chain_write') {
      const rounds = s.players.length % 2 === 1 ? s.players.length - 1 : s.players.length
      startHint = `所有人已就绪；写词阶段不限时，${s.players.length % 2 === 1 ? '奇数人数：每条链第 1 人只写词' : '偶数人数：第 1 人写词并绘画'}；画猜共 ${rounds} 轮，最后一轮是猜词`
    } else if (isChain) startHint = `所有人已就绪；共 ${s.players.length} 轮，每个人各画/猜一次，最后一轮是猜词`
    actions.push(`
      <button class="btn btn-primary btn-lg" data-action="start_game" ${canStart ? '' : 'disabled'}>开始游戏</button>
      <div class="ready-hint">${startHint}</div>
    `)
  } else {
    const me = s.players.find((p) => p.id === s.me.id)
    actions.push(`
      <button class="btn ${me && me.ready ? 'btn-ghost' : 'btn-primary'} btn-lg" data-action="toggle_ready">${me && me.ready ? '取消准备' : '准备'}</button>
      <div class="ready-hint">等待房主开始游戏…</div>
    `)
  }
  $('#lobby-actions').innerHTML = actions.join('')

  // 设置
  const st = s.settings
  const timeOptions = [[30, '30 秒'], [60, '60 秒'], [90, '90 秒'], [120, '120 秒'], [180, '180 秒']]
  const roundOptions = [[1, '每人 1 轮'], [2, '每人 2 轮'], [3, '每人 3 轮']]
  const modeOptions = [[ 'classic', '经典你画我猜'], ['chain', '传话画猜（Draw & Guess 链式）'], ['chain_write', '写词版传话画猜（玩家自己写词）']]
  const diffOptions = [[ 'easy', '简单'], ['normal', '普通'], ['hard', '困难'], ['mixed', '混合']]
  const row = (label, key, options) => {
    if (isHost) {
      return `<div class="setting-row"><span class="s-label">${label}</span><select data-setting="${key}">${options
        .map(([v, t]) => `<option value="${v}" ${String(st[key]) === String(v) ? 'selected' : ''}>${t}</option>`)
        .join('')}</select></div>`
    }
    const found = options.find(([v]) => String(v) === String(st[key]))
    return `<div class="setting-row"><span class="s-label">${label}</span><span class="s-value">${found ? found[1] : st[key]}</span></div>`
  }
  let settingsHtml = ''
  settingsHtml += row('游戏模式', 'mode', modeOptions)
  if (isChainLike(st.mode)) {
    settingsHtml += `<div class="setting-row"><span class="s-label">传话轮数</span><span class="s-value">自动 = 参加人数（当前 ${s.players.length} 轮）</span></div>`
    if (st.mode === 'chain_write') {
      settingsHtml += `<div class="setting-row"><span class="s-label">写词阶段</span><span class="s-value">不限时（等待所有人提交）</span></div>`
      settingsHtml += `<div class="setting-row"><span class="s-label">系统词库</span><span class="s-value">仅用于电脑玩家自动写词</span></div>`
    }
    settingsHtml += row('每轮绘画时间', 'roundTime', timeOptions)
  } else {
    settingsHtml += row('每轮时间', 'roundTime', timeOptions)
    settingsHtml += row('游戏轮数', 'roundsPerPlayer', roundOptions)
  }
  settingsHtml += row('词库难度', 'difficulty', diffOptions)
  settingsHtml += `<div class="setting-row"><span class="s-label">最大人数</span><span class="s-value">${st.maxPlayers} 人</span></div>`
  settingsHtml += `<div class="setting-row"><span class="s-label">自定义词库</span><span class="s-value">${s.customWordCount ? `已导入 ${s.customWordCount} 个词` : '未导入'}</span></div>`
  if (isHost) {
    settingsHtml += `<div class="custom-words">
      <div class="cw-help">每行一个词，格式：<code>词语|属性提示</code> 或 <code>词语|属性提示|类别</code><br>例：<code>西瓜|夏天水果</code>　<code>长颈鹿|脖子很长的动物|动物</code><br>导入后优先使用自定义词库（不足 4 个时自动补充系统词库）<br>新建房间会自动沿用上次导入的词库；每局随机抽取候选词，并尽量避开之前房间给过的词</div>
      <textarea id="custom-words-input" class="cw-textarea" rows="5" placeholder="西瓜|夏天水果&#10;长颈鹿|脖子很长的动物|动物">${esc(customWordText)}</textarea>
      <div class="bot-actions">
        <button class="btn btn-small btn-primary" data-action="import_words">导入词库</button>
        <label class="btn btn-small btn-ghost cw-file-btn">从 txt 文件导入<input type="file" id="cw-file" accept=".txt,text/plain" hidden></label>
        <button class="btn btn-small btn-danger" data-action="clear_words" ${s.customWordCount ? '' : 'disabled'}>清空词库</button>
      </div>
    </div>`
    settingsHtml += `<div class="bot-actions">
      <button class="btn btn-small btn-ghost" data-action="add_bot" ${s.players.length >= st.maxPlayers ? 'disabled' : ''}>＋ 添加电脑玩家</button>
      <span class="muted">可用于凑人数或单人测试</span>
    </div>`
  }
  $('#settings-body').innerHTML = settingsHtml
}

function isPainterNow() {
  return !!(state && state.round && state.round.painterId === state.me.id)
}

function renderGame() {
  const s = state
  const chatCard = document.querySelector('.chat-card')
  if (chatCard) chatCard.classList.remove('hidden')
  $('#game-room-code').textContent = s.roomId
  $('#game-round').textContent = s.round ? `第 ${s.round.index}/${s.round.total} 轮` : (s.phase === 'ended' ? '已结束' : '')
  $('#game-count').textContent = `${s.players.length}/${s.settings.maxPlayers}`

  // 玩家列表
  $('#game-players').innerHTML = s.players
    .map((p) => {
      const tags = []
      if (p.isHost) tags.push('<span class="tag host">房主</span>')
      if (p.isBot) tags.push('<span class="tag bot">电脑</span>')
      if (s.round && s.round.painterId === p.id) tags.push('<span class="tag painter">画师</span>')
      if (s.round && s.round.guessed && s.round.guessed.some((g) => g.id === p.id)) tags.push('<span class="tag guessed">已猜对</span>')
      if (!p.connected) tags.push('<span class="tag offline">离线</span>')
      const isMe = p.id === s.me.id
      return `
        <div class="player-row ${isMe ? 'me' : ''} ${p.connected ? '' : 'offline'}">
          <div class="avatar">${p.isBot ? '🤖' : '🙂'}</div>
          <div class="p-main">
            <div class="p-name">${esc(p.name)} ${tags.join('')}</div>
          </div>
          <div class="p-score">${p.score}</div>
        </div>`
    })
    .join('')

  const painter = s.round ? s.round.painterId === s.me.id : false
  const round = s.round

  // 词语区
  let wordHtml = ''
  if (s.phase === 'choosing' && round) {
    if (painter && round.choices) {
      wordHtml = `
        <div class="word-label">选择你要画的词</div>
        <div class="word-choices">
          ${round.choices
            .map(
              (c) =>
                `<button class="word-choice" data-word="${esc(c.word)}">${esc(c.word)}<small>${esc(c.category)}${c.hint ? ' · ' + esc(c.hint) : ''}</small></button>`
            )
            .join('')}
        </div>
        <div class="word-meta">
          <span id="choose-count">15 秒内自动选择</span>
          <button class="btn btn-small btn-ghost reroll-btn" data-action="reroll_words" ${round.rerolled ? 'disabled' : ''}>${round.rerolled ? '已刷新' : '🔄 刷新备选词（1 次）'}</button>
        </div>`
    } else {
      wordHtml = `<div class="waiting-note">✏️ ${esc(round.painterName)} 正在选词，请稍候…</div>`
    }
  } else if (s.phase === 'drawing' && round) {
    if (painter) {
      wordHtml = `
        <div class="word-top"><span class="word-label">你要画的词</span><span class="tag painter">你是画师</span></div>
        <div class="word-text">${esc(round.word)}</div>
        <div class="word-meta"><span>类别：${esc(round.category)}</span><span>${round.wordLength} 个字</span>${round.attributeHint ? `<span>💡 提示：${esc(round.attributeHint)}</span>` : ''}</div>`
    } else {
      const guessed = round.guessed ? round.guessed.length : 0
      const guesserCount = s.players.length - 1
      wordHtml = `
        <div class="word-top"><span class="word-label">猜猜画的是什么</span><span class="tag">猜词中</span></div>
        <div class="word-attr-hint ${round.attributeHint ? '' : 'pending'}" id="word-attr-hint">${round.attributeHint ? `💡 提示：${esc(round.attributeHint)}` : '⏳ 时间过半后显示提示'}</div>
        <div class="word-text masked" id="word-hint-text">${esc(round.hint || '□')}</div>
        <div class="word-meta"><span>${round.wordLength} 个字</span><span>类别：${esc(round.category)}</span><span>已猜对 ${guessed}/${guesserCount}</span></div>`
    }
  } else if (s.phase === 'roundEnd' && round) {
    wordHtml = `
      <div class="word-top"><span class="word-label">本轮结束</span></div>
      <div class="word-text">答案是 <span class="word-answer">${esc(round.word)}</span></div>
      <div class="word-meta"><span>${esc(round.category)}</span><span>💡 ${esc(round.attributeHint || '')}</span></div>`
  } else if (s.phase === 'ended') {
    wordHtml = `<div class="word-label">游戏结束</div>`
  }
  $('#word-card').innerHTML = wordHtml

  // 计时器初值
  const timerEl = $('#game-timer')
  if (s.phase === 'drawing' && round) {
    const sec = Math.max(0, Math.ceil((round.endAt - Date.now()) / 1000))
    timerEl.textContent = sec + 's'
    timerEl.classList.toggle('warn', sec <= 10)
  } else if (s.phase === 'choosing' && round) {
    const sec = Math.max(0, Math.ceil((round.chooseEndAt - Date.now()) / 1000))
    timerEl.textContent = sec + 's'
    timerEl.classList.remove('warn')
  } else {
    timerEl.textContent = '--'
    timerEl.classList.remove('warn')
  }

  // 画布锁
  const lock = $('#canvas-lock')
  if (s.phase === 'choosing') {
    lock.textContent = '正在选词…'
    lock.classList.remove('hidden')
  } else {
    lock.classList.add('hidden')
  }

  const drawable = s.phase === 'drawing' && painter
  $('#board').classList.toggle('drawable', drawable)

  // 工具区
  const toolsCard = $('#tools-card')
  if (drawable) {
    toolsCard.classList.remove('hidden')
    toolsCard.innerHTML = renderToolsHtml()
  } else {
    toolsCard.classList.add('hidden')
    toolsCard.innerHTML = ''
  }

  // 聊天输入框提示
  const chatInput = $('#chat-input')
  const meGuessed = !!(round && round.guessed && round.guessed.some((g) => g.id === s.me.id))
  if (s.phase === 'drawing') {
    chatInput.placeholder = painter
      ? '输入提示或聊天（不能说出答案）…'
      : meGuessed
        ? '猜对啦！可以继续聊天（答案会自动隐藏）…'
        : '输入你猜的词…'
  } else {
    chatInput.placeholder = '聊天…'
  }

  // 弹层
  const overlay = $('#game-overlay')
  if (s.phase === 'roundEnd' && round) {
    const sorted = s.players.slice().sort((a, b) => b.score - a.score)
    const isLast = round.index >= round.total
    overlay.innerHTML = `
      <div class="overlay-card">
        <h2>本轮结束</h2>
        <div class="overlay-sub">${round.reason === 'timeout' ? '时间到' : round.reason === 'all' ? '全员猜对' : round.reason === 'painter_left' ? '画师离开了' : round.reason === 'cancelled' ? '画手取消了本轮，本轮画手不得分' : ''}</div>
        <div>答案是</div>
        <div class="overlay-word">${esc(round.word)}</div>
        <div class="rating-box" data-rating-panel="round">
          <div class="ratings-title">给这幅画评价</div>
          <div class="rating-buttons">
            <button class="rating-btn flower" data-action="rate_round" data-type="flower">🌸 <span data-rating-count="flower">${(round.rating && round.rating.flower) || 0}</span></button>
            <button class="rating-btn egg" data-action="rate_round" data-type="egg">🥚 <span data-rating-count="egg">${(round.rating && round.rating.egg) || 0}</span></button>
          </div>
          <div class="ratings-hint">点击可多次送出，所有玩家都能看到</div>
        </div>
        <div class="rank-list">
          ${sorted
            .map(
              (p, i) => `<div class="rank-row ${i === 0 ? 'top1' : ''}"><span class="r-pos">${i + 1}</span><span class="r-name">${esc(p.name)}</span><span class="r-score">${p.score}</span></div>`
            )
            .join('')}
        </div>
        <div class="overlay-countdown" id="overlay-countdown">${isLast ? '正在结算…' : '即将进入下一轮…'}</div>
      </div>`
    overlay.classList.remove('hidden')
  } else if (s.phase === 'ended' && s.result) {
    const ranking = s.result.ranking || []
    const champion = ranking[0]
    const isHost = s.me.isHost
    overlay.innerHTML = `
      <div class="overlay-card">
        <h2>🏆 游戏结束</h2>
        ${champion ? `<div class="overlay-sub">冠军：${esc(champion.name)}（${champion.score} 分）</div>` : ''}
        <div class="rank-list">
          ${ranking
            .map(
              (p, i) => `<div class="rank-row ${i === 0 ? 'top1' : ''}"><span class="r-pos">${i === 0 ? '🥇' : i === 1 ? '🥈' : i === 2 ? '🥉' : i + 1}</span><span class="r-name">${esc(p.name)}</span><span class="r-score">${p.score}</span></div>`
            )
            .join('')}
        </div>
        <div class="overlay-actions">
          ${isHost
            ? '<button class="btn btn-primary" data-action="play_again">再来一局</button>'
            : '<div class="muted">等待房主开始新的一局…</div>'}
        </div>
      </div>`
    overlay.classList.remove('hidden')
  } else {
    overlay.classList.add('hidden')
    overlay.innerHTML = ''
  }
}

function renderToolsHtml(chainMode) {
  return `
    <div class="tool-group">
      <span class="tg-label">颜色</span>
      ${COLORS.map(
        (c) => `<button class="color-btn ${selectedColor === c && !eraserMode ? 'active' : ''}" data-color="${c}" style="background:${c}" aria-label="颜色 ${c}"></button>`
      ).join('')}
    </div>
    <div class="tool-group">
      <span class="tg-label">粗细</span>
      ${SIZES.map((sz) => {
        const px = Math.min(20, Math.max(4, sz))
        return `<button class="size-btn ${selectedSize === sz ? 'active' : ''}" data-size="${sz}"><span class="size-dot" style="width:${px}px;height:${px}px"></span></button>`
      }).join('')}
      <button class="tool-btn ${eraserMode ? 'active' : ''}" data-tool="eraser">🧽 橡皮</button>
    </div>
    <div class="tool-group">
      <span class="tg-label">操作</span>
      <button class="tool-btn" data-action="undo">↩️ 撤销</button>
      <button class="tool-btn" data-action="clear">🗑️ 清空</button>
      ${chainMode ? '' : '<button class="tool-btn cancel-round-btn" data-action="cancel_round">✖️ 取消本轮</button>'}
    </div>`
}

function currentToolsHtml() {
  return renderToolsHtml(!!(state && isChainLike(state.mode)))
}

function applyTick() {
  if (!state) return
  const t = tick
  const timerEl = $('#game-timer')
  if (isChainLike(state.mode)) {
    const ch = state.chain
    const revealSeqCurrent = ch && ch.phase === 'reveal' && ch.revealMode === 'sequential' && ch.revealIndex < (ch.reveal ? ch.reveal.chains.length : 0)
    if (ch && ch.phase === 'writing') {
      timerEl.textContent = '不限时'
      timerEl.classList.remove('warn')
    } else if (ch && (ch.phase !== 'reveal' || revealSeqCurrent)) {
      const sec = Math.max(0, Math.ceil((t.remainingMs || 0) / 1000))
      timerEl.textContent = sec + 's'
      timerEl.classList.toggle('warn', sec <= 10)
      const revCountdown = $('#chain-reveal-countdown')
      if (revCountdown) revCountdown.textContent = `倒计时 ${sec} 秒`
    } else {
      timerEl.textContent = '--'
      timerEl.classList.remove('warn')
    }
    return
  }
  const sameRound = state.round && t.turnId === state.round.id
  if (state.phase === 'drawing' && sameRound) {
    const sec = Math.max(0, Math.ceil(t.remainingMs / 1000))
    timerEl.textContent = sec + 's'
    timerEl.classList.toggle('warn', sec <= 10)
    if (!isPainterNow()) {
      const hintEl = $('#word-hint-text')
      if (hintEl && t.hint) hintEl.textContent = t.hint
      if (t.attributeHint) {
        const attrEl = $('#word-attr-hint')
        if (attrEl) {
          attrEl.textContent = '💡 提示：' + t.attributeHint
          attrEl.classList.remove('pending')
        }
      }
    }
  } else if (state.phase === 'choosing') {
    const sec = Math.max(0, Math.ceil(t.chooseMs / 1000))
    timerEl.textContent = sec + 's'
    timerEl.classList.remove('warn')
    const el = $('#choose-count')
    if (el) el.textContent = `还有 ${sec} 秒`
  } else if (state.phase === 'roundEnd') {
    timerEl.textContent = '--'
    timerEl.classList.remove('warn')
    const el = $('#overlay-countdown')
    if (el) el.textContent = `下一轮将在 ${Math.max(0, Math.ceil(t.resumeMs / 1000))} 秒后开始`
  } else if (state.phase === 'ended') {
    timerEl.textContent = '--'
    timerEl.classList.remove('warn')
  }
}

function renderChat() {
  const el = $('#chat-list')
  if (!state) { el.innerHTML = ''; return }
  const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 60
  el.innerHTML = (state.chat || [])
    .map((m) => {
      if (m.type === 'system') return `<div class="chat-item system">${esc(m.text)}</div>`
      if (m.type === 'correct') return `<div class="chat-item correct">${esc(m.text)}</div>`
      if (m.type === 'guess') return `<div class="chat-item guess"><span class="c-name">${esc(m.name)}</span>猜：${esc(m.text)}</div>`
      return `<div class="chat-item chat"><span class="c-name">${esc(m.name)}</span>${esc(m.text)}</div>`
    })
    .join('')
  if (nearBottom) el.scrollTop = el.scrollHeight
}

/* ===================== 画布 ===================== */

const canvas = $('#board')
const ctx = canvas.getContext('2d')
let canvasW = 0
let canvasH = 0

function resizeCanvas() {
  const rect = canvas.getBoundingClientRect()
  if (rect.width < 10 || rect.height < 10) return
  const dpr = window.devicePixelRatio || 1
  canvas.width = Math.max(1, Math.round(rect.width * dpr))
  canvas.height = Math.max(1, Math.round(rect.height * dpr))
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  canvasW = rect.width
  canvasH = rect.height
  redrawAll()
}

function applyStrokeStyle(s) {
  ctx.lineCap = 'round'
  ctx.lineJoin = 'round'
  ctx.strokeStyle = s.eraser ? '#ffffff' : (s.color || '#1f2a44')
  ctx.fillStyle = ctx.strokeStyle
  ctx.lineWidth = Math.max(1, (s.w || 0.01) * canvasW)
}

function redrawAll() {
  if (!canvasW) return
  ctx.save()
  ctx.fillStyle = '#ffffff'
  ctx.fillRect(0, 0, canvasW, canvasH)
  for (const s of strokes) drawFullStroke(s)
  ctx.restore()
}

function drawFullStroke(s) {
  const pts = s.points || []
  if (!pts.length) return
  applyStrokeStyle(s)
  if (pts.length === 1) {
    ctx.beginPath()
    ctx.arc(pts[0].x * canvasW, pts[0].y * canvasH, Math.max(0.6, ctx.lineWidth / 2), 0, Math.PI * 2)
    ctx.fill()
    return
  }
  ctx.beginPath()
  ctx.moveTo(pts[0].x * canvasW, pts[0].y * canvasH)
  for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i].x * canvasW, pts[i].y * canvasH)
  ctx.stroke()
}

function drawSegment(s, p0, p1) {
  applyStrokeStyle(s)
  ctx.beginPath()
  if (!p0 || (p0.x === p1.x && p0.y === p1.y)) {
    ctx.arc(p1.x * canvasW, p1.y * canvasH, Math.max(0.6, ctx.lineWidth / 2), 0, Math.PI * 2)
    ctx.fill()
  } else {
    ctx.moveTo(p0.x * canvasW, p0.y * canvasH)
    ctx.lineTo(p1.x * canvasW, p1.y * canvasH)
    ctx.stroke()
  }
}

function getPoint(e) {
  const rect = canvas.getBoundingClientRect()
  return {
    x: clamp01((e.clientX - rect.left) / rect.width),
    y: clamp01((e.clientY - rect.top) / rect.height)
  }
}

function canDraw() {
  if (!state) return false
  if (isChainLike(state.mode)) {
    return !!(state.chain && state.chain.phase === 'drawing' && state.chain.me && state.chain.me.task === 'draw' && !state.chain.me.submitted)
  }
  return !!(state.phase === 'drawing' && isPainterNow())
}

function onPointerDown(e) {
  if (!canDraw()) return
  if (e.button != null && e.button > 0) return
  e.preventDefault()
  if (pointer.active) return
  const p = getPoint(e)
  const stroke = {
    id: `s_${session.playerId}_${Date.now()}_${Math.floor(Math.random() * 1e6)}`,
    color: eraserMode ? '#ffffff' : selectedColor,
    w: selectedSize / 600,
    eraser: eraserMode,
    points: [p]
  }
  strokes.push(stroke)
  pointer.active = true
  pointer.stroke = stroke
  pointer.pending = []
  try { canvas.setPointerCapture(e.pointerId) } catch (err) {}
  drawFullStroke(stroke)
  sendStrokeAction('stroke_start', {
    strokeId: stroke.id,
    color: stroke.color,
    w: stroke.w,
    eraser: stroke.eraser,
    points: [p]
  })
}

function onPointerMove(e) {
  if (!pointer.active || !pointer.stroke) return
  e.preventDefault()
  const p = getPoint(e)
  const s = pointer.stroke
  const last = s.points[s.points.length - 1]
  if (last && Math.abs(last.x - p.x) < 0.001 && Math.abs(last.y - p.y) < 0.001) return
  s.points.push(p)
  pointer.pending.push(p)
  drawSegment(s, last, p)
  if (pointer.pending.length >= 16) flushPending()
}

function flushPending() {
  if (!pointer.active || !pointer.stroke || !pointer.pending.length) return
  const pts = pointer.pending
  pointer.pending = []
  sendStrokeAction('stroke_points', { strokeId: pointer.stroke.id, points: pts })
}

function onPointerUp() {
  if (!pointer.active) return
  flushPending()
  const s = pointer.stroke
  if (s) sendStrokeAction('stroke_end', { strokeId: s.id })
  pointer.active = false
  pointer.stroke = null
  pointer.pending = []
}

function onRemoteStrokeStart(d) {
  if (!state || state.phase !== 'drawing') return
  if (strokes.some((s) => s.id === d.strokeId)) return
  strokes.push({
    id: d.strokeId,
    color: d.color,
    w: d.w,
    eraser: !!d.eraser,
    points: []
  })
}

function onRemoteStrokePoints(d) {
  const s = strokes.find((x) => x.id === d.strokeId)
  if (!s) return
  const pts = d.points || []
  if (!canvasW) {
    s.points.push(...pts)
    return
  }
  for (const p of pts) {
    const prev = s.points.length ? s.points[s.points.length - 1] : null
    s.points.push(p)
    drawSegment(s, prev, p)
  }
}

function onCanvasSync(d) {
  pointer.active = false
  pointer.stroke = null
  pointer.pending = []
  strokes = (d.strokes || []).map((s) => ({
    id: s.id,
    color: s.color,
    w: s.w,
    eraser: !!s.eraser,
    points: (s.points || []).slice()
  }))
  redrawAll()
}

/* ===================== 交互绑定 ===================== */

async function leaveRoom() {
  if (!session) { clearSessionAndGoHome(); return }
  await act('leave_room')
  clearSessionAndGoHome('已离开房间')
}

function sendChat() {
  const input = $('#chat-input')
  const text = (input.value || '').trim()
  if (!text) return
  input.value = ''
  const meGuessed = !!(state && state.round && state.round.guessed && state.round.guessed.some((g) => g.id === state.me.id))
  const guessing = state && state.phase === 'drawing' && !isPainterNow() && !meGuessed
  const p = guessing ? act('guess', { text }) : act('chat', { text })
  p.then((r) => {
    if (r && !r.ok) input.value = text
  })
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text)
  } catch (e) {
    const ta = document.createElement('textarea')
    ta.value = text
    ta.style.position = 'fixed'
    ta.style.opacity = '0'
    document.body.appendChild(ta)
    ta.select()
    try { document.execCommand('copy') } catch (err) {}
    ta.remove()
  }
  toast('已复制')
}

function bindEvents() {
  const nameInput = $('#name-input')
  nameInput.value = store.get('dg_name', '')
  const params = new URLSearchParams(location.search)
  const urlRoom = params.get('room')
  if (urlRoom) $('#code-input').value = urlRoom.toUpperCase()

  nameInput.addEventListener('input', () => store.set('dg_name', nameInput.value.trim().slice(0, 12)))

  $('#btn-create').addEventListener('click', createRoom)
  $('#btn-join').addEventListener('click', joinRoom)
  $('#code-input').addEventListener('keydown', (e) => { if (e.key === 'Enter') joinRoom() })
  nameInput.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return
    const code = ($('#code-input').value || '').trim()
    if (code) joinRoom()
    else createRoom()
  })
  $('#btn-refresh-rooms').addEventListener('click', loadRooms)

  $('#room-list').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-room]')
    if (btn) joinRoomWithCode(btn.dataset.room)
  })

  $('#btn-leave-lobby').addEventListener('click', leaveRoom)
  $('#btn-leave-game').addEventListener('click', leaveRoom)
  $('#btn-copy-code').addEventListener('click', () => copyText(state ? state.roomId : ''))
  $('#btn-copy-link').addEventListener('click', () => {
    if (!state) return
    const urls = roomUrls(state.roomId)
    copyText(urls[0] || '')
  })
  $('#invite-links').addEventListener('click', (e) => {
    const el = e.target.closest('[data-copy]')
    if (el) copyText(el.dataset.copy)
  })
  $('#lan-info').addEventListener('click', (e) => {
    const el = e.target.closest('.lan-line')
    if (!el) return
    const urlEl = el.querySelector('.lan-url')
    copyText((urlEl || el).textContent.trim())
  })

  $('#lobby-actions').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-action]')
    if (!btn) return
    const a = btn.dataset.action
    if (a === 'start_game') act('start_game')
    else if (a === 'toggle_ready') {
      const me = state && state.players.find((p) => p.id === state.me.id)
      act('set_ready', { ready: !(me && me.ready) })
    }
  })

  $('#lobby-players').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-action]')
    if (!btn) return
    const a = btn.dataset.action
    const target = btn.dataset.target
    if (a === 'remove_bot') act('remove_bot', { targetId: target })
    else if (a === 'kick') {
      if (confirm(`确定把 ${btn.dataset.name || '该玩家'} 踢出房间吗？`)) act('kick', { targetId: target })
    }
  })

  $('#settings-body').addEventListener('change', (e) => {
    if (e.target && e.target.id === 'cw-file') {
      const file = e.target.files && e.target.files[0]
      if (!file) return
      if (file.size > 200 * 1024) {
        toast('文件太大（最多 200KB）')
        return
      }
      const reader = new FileReader()
      reader.onload = () => {
        customWordText = String(reader.result || '')
        const ta = $('#custom-words-input')
        if (ta) ta.value = customWordText
        act('import_words', { text: customWordText }).then((r) => {
          if (r && r.ok) {
            customWordText = ''
            toast(`已导入 ${r.count} 个词`)
          }
        })
      }
      reader.readAsText(file, 'utf-8')
      return
    }
    const sel = e.target.closest('[data-setting]')
    if (!sel) return
    const key = sel.dataset.setting
    let value = sel.value
    if (key === 'roundTime' || key === 'roundsPerPlayer') value = Number(value)
    act('set_settings', { settings: { [key]: value } })
  })

  $('#settings-body').addEventListener('input', (e) => {
    if (e.target && e.target.id === 'custom-words-input') {
      customWordText = e.target.value
    }
  })

  $('#settings-body').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-action]')
    if (!btn) return
    const a = btn.dataset.action
    if (a === 'add_bot') {
      act('add_bot')
    } else if (a === 'import_words') {
      const ta = $('#custom-words-input')
      const text = ta ? ta.value : customWordText
      act('import_words', { text }).then((r) => {
        if (r && r.ok) {
          customWordText = ''
          if (ta) ta.value = ''
          toast(`已导入 ${r.count} 个词`)
        }
      })
    } else if (a === 'clear_words') {
      if (confirm('确定清空自定义词库吗？')) {
        act('clear_words').then((r) => {
          if (r && r.ok) {
            customWordText = ''
            const ta = $('#custom-words-input')
            if (ta) ta.value = ''
          }
        })
      }
    }
  })

  $('#word-card').addEventListener('click', (e) => {
    const rerollBtn = e.target.closest('[data-action="reroll_words"]')
    if (rerollBtn) {
      act('reroll_words')
      return
    }
    const chainReroll = e.target.closest('[data-chain-action="reroll"]')
    if (chainReroll) {
      act('chain_reroll')
      return
    }
    const chainChoose = e.target.closest('[data-chain-word]')
    if (chainChoose) {
      act('chain_choose_word', { word: chainChoose.dataset.chainWord })
      return
    }
    const chainAction = e.target.closest('[data-chain-action]')
    if (chainAction) {
      const a = chainAction.dataset.chainAction
      if (a === 'submit_draw') act('chain_submit_draw')
      else if (a === 'submit_guess') submitChainGuess()
      else if (a === 'submit_word') submitChainWord()
      return
    }
    const btn = e.target.closest('[data-word]')
    if (btn) act('choose_word', { word: btn.dataset.word })
  })

  $('#word-card').addEventListener('keydown', (e) => {
    if (e.target && e.target.id === 'chain-guess-input' && e.key === 'Enter') {
      e.preventDefault()
      submitChainGuess()
    } else if (e.target && e.target.id === 'chain-write-input' && e.key === 'Enter') {
      e.preventDefault()
      submitChainWord()
    }
  })

  $('#tools-card').addEventListener('click', (e) => {
    const colorBtn = e.target.closest('[data-color]')
    if (colorBtn) {
      selectedColor = colorBtn.dataset.color
      eraserMode = false
      $('#tools-card').innerHTML = currentToolsHtml()
      return
    }
    const sizeBtn = e.target.closest('[data-size]')
    if (sizeBtn) {
      selectedSize = Number(sizeBtn.dataset.size)
      $('#tools-card').innerHTML = currentToolsHtml()
      return
    }
    const toolBtn = e.target.closest('[data-tool="eraser"]')
    if (toolBtn) {
      eraserMode = !eraserMode
      $('#tools-card').innerHTML = currentToolsHtml()
      return
    }
    const actionBtn = e.target.closest('[data-action]')
    if (actionBtn) {
      const a = actionBtn.dataset.action
      if (a === 'undo') act('undo')
      else if (a === 'clear') {
        if (confirm('确定清空画布吗？')) act('clear_canvas')
      } else if (a === 'cancel_round') {
        if (confirm('确定取消本轮的绘画吗？\n取消后本轮立即结束，画手不得分（猜词者已获分数保留）。')) {
          act('cancel_round')
        }
      }
    }
  })

  $('#game-overlay').addEventListener('click', (e) => {
    const modeBtn = e.target.closest('[data-action="set_chain_reveal_mode"]')
    if (modeBtn) {
      act('set_chain_reveal_mode', { mode: modeBtn.dataset.mode })
      return
    }
    const doneBtn = e.target.closest('[data-action="chain_reveal_done"]')
    if (doneBtn) {
      act('chain_reveal_done')
      return
    }
    const rateBtn = e.target.closest('[data-action="rate_round"], [data-action="rate_chain"]')
    if (rateBtn) {
      const type = rateBtn.dataset.type
      if (rateBtn.dataset.action === 'rate_round') act('rate_round', { kind: type })
      else act('rate_chain', { chainId: rateBtn.dataset.chainId, kind: type })
      return
    }
    const btn = e.target.closest('[data-action="play_again"]')
    if (btn) act('play_again')
  })

  $('#btn-send').addEventListener('click', sendChat)
  $('#chat-input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') sendChat()
  })

  canvas.addEventListener('pointerdown', onPointerDown)
  canvas.addEventListener('pointermove', onPointerMove)
  canvas.addEventListener('pointerup', onPointerUp)
  canvas.addEventListener('pointercancel', onPointerUp)
  window.addEventListener('resize', () => {
    if (currentView === 'game') {
      resizeCanvas()
      if (state && isChainLike(state.mode) && state.chain && state.chain.phase === 'reveal') {
        renderChainRevealCanvases()
      }
    }
  })
}

/* ===================== 启动 ===================== */

function init() {
  bindEvents()
  loadInfo()
  loadRooms()
  setInterval(flushPending, 45)
  setInterval(() => {
    if (currentView === 'home') loadRooms()
  }, 3000)

  const params = new URLSearchParams(location.search)
  const urlRoom = (params.get('room') || '').trim().toUpperCase()
  if (urlRoom) {
    // 邀请链接优先：忽略旧房间会话；有昵称则直接加入，没昵称则提示输入昵称
    showView('home')
    const savedName = store.get('dg_name', '')
    if (savedName) {
      joinRoomWithCode(urlRoom)
    } else {
      toast('请输入昵称后点击「加入」进入房间 ' + urlRoom)
      setTimeout(() => {
        const el = $('#name-input')
        if (el) el.focus()
      }, 300)
    }
    return
  }

  if (session && session.roomId && session.playerId) {
    // 刷新页面或重新打开：尝试恢复上次的房间
    showView('lobby')
    connectSSE()
  } else {
    showView('home')
  }
}

init()
