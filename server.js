'use strict'

/**
 * 你画我猜 · 局域网版 服务端
 * 零依赖：只需要 Node.js。HTTP 静态页面 + SSE 实时推送 + POST 操作。
 * 房间上限 12 人，服务端权威：选词、计时、判定对错、计分都在这里。
 */

const http = require('http')
const fs = require('fs')
const path = require('path')
const os = require('os')
const crypto = require('crypto')
const WORDS = require('./words')

const PORT = Number(process.env.PORT) || 3000
const HOST = String(process.env.HOST || '0.0.0.0')
const PUBLIC_DIR = path.join(__dirname, 'public')
const MAX_PLAYERS = 12
const DISCONNECT_GRACE_MS = 90000
const ROOM_IDLE_MS = 10 * 60 * 1000
const MAX_STROKE_POINTS = 60000
const CHAIN_CHOOSE_MS = 15000
const CHAIN_GUESS_MS = 30000
// 逐条揭晓时，每条链最长展示时间（默认 60 秒）
const CHAIN_REVEAL_MS = Number(process.env.CHAIN_REVEAL_MS) > 0 ? Number(process.env.CHAIN_REVEAL_MS) : 60000
// 部署到公网时，可以显式指定对外访问地址（例如 https://draw.example.com）
const PUBLIC_URL = normalizePublicUrl(process.env.PUBLIC_URL)
// 不设置时自动判断：通过公网域名/公网 IP 访问即为公网模式
const PUBLIC_MODE_ENV = String(process.env.PUBLIC_MODE || '').trim().toLowerCase()
const PUBLIC_MODE = PUBLIC_MODE_ENV === '' ? null : !/^(0|false|no|off)$/.test(PUBLIC_MODE_ENV)

const rooms = new Map()          // roomId -> room
const connections = new Map()    // playerId -> { res, roomId, playerId }
const playerRoom = new Map()     // playerId -> roomId
const hostCustomWords = new Map()      // playerId -> 自定义词库（新建房间时沿用）
const recentCustomChoices = new Map()  // playerId -> Set(此前房间给过的候选词)
const lastCustomChoices = new Map()    // playerId -> 上一次房间首轮的候选词

// ===================== 小工具 =====================

function genId(prefix) {
  return `${prefix || 'x'}_${crypto.randomBytes(8).toString('hex')}`
}

function genStrokeId() {
  return `s_${crypto.randomBytes(6).toString('hex')}`
}

function genRoomCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
  for (let attempt = 0; attempt < 1000; attempt++) {
    let id = ''
    for (let i = 0; i < 4; i++) {
      id += chars[crypto.randomInt(0, chars.length)]
    }
    if (!rooms.has(id)) return id
  }
  return 'R' + crypto.randomBytes(2).toString('hex').toUpperCase()
}

function cleanName(name) {
  const s = String(name == null ? '' : name).replace(/\s+/g, ' ').trim()
  return (s || '玩家').slice(0, 12)
}

function normText(s) {
  return String(s == null ? '' : s)
    .trim()
    .replace(/\s+/g, '')
    .replace(/[，。！？、,.!?;；:："'“”‘’（）()【】\[\]~～]/g, '')
    .toLowerCase()
}

// 把文本中所有属于答案的字逐个替换成 *，避免答题者剧透
function maskAnswerInText(text, word) {
  if (!word) return text
  const chars = new Set([...String(word).toLowerCase()])
  let out = ''
  for (const ch of String(text)) {
    out += chars.has(ch.toLowerCase()) ? '*' : ch
  }
  return out
}

function clamp01(n) {
  if (typeof n !== 'number' || !isFinite(n)) return 0
  return Math.max(0, Math.min(1, n))
}

function clamp(n, min, max) {
  return Math.max(min, Math.min(max, n))
}

function randomPick(arr) {
  return arr[Math.floor(Math.random() * arr.length)]
}

function sample(arr, count) {
  const copy = arr.slice()
  const out = []
  while (copy.length && out.length < count) {
    const idx = Math.floor(Math.random() * copy.length)
    out.push(copy.splice(idx, 1)[0])
  }
  return out
}

function nameOf(room, id) {
  const m = room.members.get(id)
  return m ? m.name : '玩家'
}

function getIpList() {
  const out = []
  const nets = os.networkInterfaces()
  const virtualRe = /(vmware|virtualbox|vbox|hyper-v|vethernet|loopback|bluetooth|蓝牙|虚拟|wsl|docker|tailscale|zerotier)/i
  for (const key of Object.keys(nets)) {
    if (virtualRe.test(key)) continue
    for (const net of nets[key] || []) {
      if (net.family !== 'IPv4' && net.family !== 4) continue
      if (net.internal) continue
      if (String(net.address).startsWith('169.254.')) continue
      out.push({ name: key, address: net.address })
    }
  }
  const wifiRe = /(wlan|wi-?fi|无线)/i
  out.sort((a, b) => (wifiRe.test(b.name) ? 1 : 0) - (wifiRe.test(a.name) ? 1 : 0))
  const seen = new Set()
  return out.filter((x) => {
    if (seen.has(x.address)) return false
    seen.add(x.address)
    return true
  })
}

function getIps() {
  return getIpList().map((x) => x.address)
}

// ===================== 公网 / 反代识别 =====================

function firstHeaderValue(value) {
  return String(value == null ? '' : value).split(',')[0].trim()
}

function normalizePublicUrl(value) {
  const raw = String(value == null ? '' : value).trim()
  if (!raw) return ''
  try {
    const u = new URL(raw)
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return ''
    return u.origin
  } catch (e) {
    return ''
  }
}

function requestHost(req) {
  const candidates = [
    firstHeaderValue(req.headers['x-forwarded-host']),
    firstHeaderValue(req.headers.host)
  ]
  for (const host of candidates) {
    if (host && /^[A-Za-z0-9._\-:\[\]]+$/.test(host)) return host
  }
  return ''
}

function requestOrigin(req) {
  const forwardedProto = firstHeaderValue(req.headers['x-forwarded-proto']).toLowerCase()
  const proto = forwardedProto === 'https' || forwardedProto === 'http'
    ? forwardedProto
    : (req.socket && req.socket.encrypted ? 'https' : 'http')
  const host = requestHost(req) || `localhost:${PORT}`
  return `${proto}://${host}`
}

function hostOnly(hostHeader) {
  let h = firstHeaderValue(hostHeader).toLowerCase()
  if (h.startsWith('[')) {
    const end = h.indexOf(']')
    return end > 0 ? h.slice(1, end) : h
  }
  const colon = h.lastIndexOf(':')
  if (colon > -1 && h.indexOf(':') === colon) h = h.slice(0, colon)
  return h
}

function isLocalOrPrivateHost(hostHeader) {
  const h = hostOnly(hostHeader)
  if (!h) return true
  if (h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '0.0.0.0') return true
  if (h.endsWith('.localhost') || h.endsWith('.local')) return true
  if (/^127\./.test(h) || /^10\./.test(h) || /^192\.168\./.test(h) || /^169\.254\./.test(h)) return true
  const m172 = /^172\.(\d+)\./.exec(h)
  if (m172 && Number(m172[1]) >= 16 && Number(m172[1]) <= 31) return true
  const m100 = /^100\.(\d+)\./.exec(h)
  if (m100 && Number(m100[1]) >= 64 && Number(m100[1]) <= 127) return true
  if (h.startsWith('::ffff:')) return isLocalOrPrivateHost(h.slice(7))
  if (/^f[cd][0-9a-f]{0,2}:/.test(h) || h.startsWith('fe80:')) return true
  return false
}

function isPublicRequest(req) {
  if (PUBLIC_URL) return true
  if (PUBLIC_MODE !== null) return PUBLIC_MODE
  const host = requestHost(req)
  return !isLocalOrPrivateHost(host)
}

function json(res, body, status) {
  const text = JSON.stringify(body)
  res.writeHead(status || 200, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  })
  res.end(text)
}

// ===================== SSE =====================

function writeSSE(conn, event, data) {
  if (!conn || !conn.res || conn.res.writableEnded || conn.res.destroyed) return
  try {
    conn.res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
  } catch (e) {
    // 连接已断，交给 close 事件处理
  }
}

function broadcast(room, event, data, exceptPlayerId) {
  room.lastActivity = Date.now()
  for (const member of room.members.values()) {
    if (member.isBot) continue
    if (exceptPlayerId && member.id === exceptPlayerId) continue
    const conn = connections.get(member.id)
    if (conn && conn.roomId === room.id) writeSSE(conn, event, data)
  }
}

function broadcastState(room) {
  room.lastActivity = Date.now()
  for (const member of room.members.values()) {
    if (member.isBot) continue
    const conn = connections.get(member.id)
    if (conn && conn.roomId === room.id) {
      writeSSE(conn, 'state', playerState(room, member.id))
    }
  }
}

function broadcastTick(room) {
  const data = tickData(room)
  broadcast(room, 'tick', data)
}

// ===================== 游戏逻辑 =====================

function makePlayer(id, name, opts) {
  const o = opts || {}
  return {
    id,
    name: cleanName(name),
    ready: o.ready !== false,
    score: 0,
    isBot: !!o.isBot,
    connected: true,
    joinedAt: Date.now(),
    correctCount: 0,
    paintCount: 0,
    lastGuessAt: 0,
    removeTimer: null
  }
}

function createRoomData(hostId, hostName) {
  const host = makePlayer(hostId, hostName, { ready: true })
  const room = {
    id: genRoomCode(),
    hostId,
    members: new Map([[hostId, host]]),
    settings: {
      roundTime: 60,
      roundsPerPlayer: 1,
      difficulty: 'normal',
      maxPlayers: MAX_PLAYERS,
      mode: 'classic',          // classic 经典 | chain 传话画猜
      chainRounds: 6            // chain 模式总轮数（偶数，4/6/8）
    },
    phase: 'lobby',             // lobby | choosing | drawing | roundEnd | ended | chain
    turn: null,
    chain: null,
    turnIndex: 0,
    totalTurns: 0,
    turnOrder: [],
    turnSeq: 0,
    usedWords: new Set(),
    customWords: [],
    strokes: [],
    pointCount: 0,
    chat: [],
    chatSeq: 0,
    result: null,
    ticker: null,
    lastTickSec: -1,
    createdAt: Date.now(),
    lastActivity: Date.now()
  }
  return room
}

function pushChat(room, msg) {
  const m = Object.assign({ id: ++room.chatSeq, ts: Date.now() }, msg)
  room.chat.push(m)
  if (room.chat.length > 100) room.chat.splice(0, room.chat.length - 100)
}

function remainingRatio(turn, now) {
  const total = turn.endAt - turn.startAt
  return total > 0 ? clamp((turn.endAt - now) / total, 0, 1) : 0
}

// 属性提示只在时间剩一半及以下、或回合结束时给出
function attributeHintFor(room, turn, now) {
  if (!turn || !turn.hint) return ''
  if (room.phase === 'roundEnd') return turn.hint
  if (room.phase !== 'drawing' || !turn.startAt) return ''
  return remainingRatio(turn, now) <= 0.5 ? turn.hint : ''
}

function maskWord(word) {
  // 不揭示任何具体汉字，只用 □ 表示字数
  const chars = [...word]
  return chars.map(() => '□').join(' ')
}

function tickData(room) {
  const now = Date.now()
  const t = room.turn
  if (isChainMode(room) && room.chain) {
    const ch = room.chain
    return {
      mode: 'chain',
      phase: room.phase,
      chainPhase: ch.phase,
      chainRound: ch.round,
      chainTotal: ch.totalRounds,
      remainingMs: Math.max(0, ch.phaseEndAt - now),
      revealMode: ch.revealMode,
      revealIndex: ch.revealIndex,
      revealTotal: ch.chains.length
    }
  }
  return {
    mode: room.settings.mode,
    phase: room.phase,
    turnId: t ? t.id : null,
    remainingMs: room.phase === 'drawing' && t ? Math.max(0, t.endAt - now) : 0,
    chooseMs: room.phase === 'choosing' && t ? Math.max(0, t.chooseEndAt - now) : 0,
    resumeMs: room.phase === 'roundEnd' && t ? Math.max(0, t.resumeAt - now) : 0,
    hint: room.phase === 'drawing' && t && t.word ? maskWord(t.word, t, now) : '',
    attributeHint: attributeHintFor(room, t, now)
  }
}

function playerState(room, viewerId) {
  const me = room.members.get(viewerId)
  const ch = room.chain
  const inChain = isChainMode(room) && room.phase === 'chain' && !!ch
  const players = [...room.members.values()].map((m) => ({
    id: m.id,
    name: m.name,
    score: m.score,
    ready: m.ready,
    isHost: m.id === room.hostId,
    isBot: m.isBot,
    connected: m.connected,
    correctCount: m.correctCount,
    paintCount: m.paintCount,
    submitted: inChain ? !!ch.submissions[m.id] : false
  }))

  let round = null
  const t = room.turn
  if (t) {
    const isPainter = viewerId === t.painterId
    const now = Date.now()
    const wordLen = t.word ? [...t.word].length : 0
    round = {
      id: t.id,
      index: t.index,
      total: room.totalTurns,
      phase: room.phase,
      painterId: t.painterId,
      painterName: nameOf(room, t.painterId),
      wordLength: wordLen,
      category: t.category || '',
      word: isPainter || room.phase === 'roundEnd' ? t.word : '',
      choices: isPainter && room.phase === 'choosing' ? t.choices : null,
      hint: room.phase === 'drawing' && t.word ? maskWord(t.word, t, now) : '',
      attributeHint: attributeHintFor(room, t, now),
      guessed: t.guessed.map((g) => ({ id: g.playerId, name: nameOf(room, g.playerId) })),
      startAt: t.startAt,
      endAt: t.endAt,
      chooseEndAt: t.chooseEndAt,
      resumeAt: t.resumeAt,
      reason: t.reason || '',
      rerolled: !!t.rerolled,
      rating: t.ratings || { flower: 0, egg: 0 }
    }
  }

  let chain = null
  if (inChain) {
    const myChain = ch.chains.find((c) => c.holderId === viewerId) || null
    const chainMe = { task: '', submitted: !!ch.submissions[viewerId] }
    if (ch.phase === 'writing') {
      chainMe.task = 'write'
      chainMe.written = ch.selected[viewerId] ? ch.selected[viewerId].word : ''
    } else if (ch.phase === 'choosing') {
      chainMe.task = 'choose'
      chainMe.choices = (ch.choices[viewerId] || []).map((c) => ({ word: c.word, category: c.category, hint: c.hint }))
      chainMe.rerolled = !!ch.rerolled[viewerId]
      chainMe.selected = ch.selected[viewerId] ? ch.selected[viewerId].word : ''
    } else if (ch.phase === 'drawing') {
      chainMe.task = 'draw'
      const entry = myChain && myChain.history.length ? myChain.history[myChain.history.length - 1] : null
      chainMe.word = entry && entry.round === ch.round && entry.type === 'draw' ? entry.word : (myChain ? myChain.lastText : '')
      chainMe.strokes = entry && entry.round === ch.round && entry.type === 'draw' ? entry.strokes : []
    } else if (ch.phase === 'guessing') {
      chainMe.task = 'guess'
      let lastDraw = null
      if (myChain) {
        for (let i = myChain.history.length - 1; i >= 0; i--) {
          if (myChain.history[i].type === 'draw') { lastDraw = myChain.history[i]; break }
        }
      }
      chainMe.drawing = lastDraw ? lastDraw.strokes : []
      chainMe.guess = ch.guesses[viewerId] || ''
    } else if (ch.phase === 'reveal') {
      chainMe.task = 'reveal'
    }
    const humanIds = [...room.members.values()].filter((m) => !m.isBot).map((m) => m.id)
    const doneSet = ch.revealDone instanceof Set ? ch.revealDone : new Set()
    chain = {
      round: ch.round,
      totalRounds: ch.totalRounds,
      phase: ch.phase,
      phaseEndAt: ch.phaseEndAt,
      revealMode: ch.revealMode === 'sequential' ? 'sequential' : 'all',
      revealIndex: ch.revealIndex || 0,
      revealTotal: ch.chains.length,
      revealNeedCount: humanIds.length,
      revealDoneCount: humanIds.filter((pid) => doneSet.has(pid)).length,
      myRevealDone: doneSet.has(viewerId),
      me: chainMe,
      reveal: ch.phase === 'reveal' ? ch.reveal : null
    }
  }

  return {
    roomId: room.id,
    phase: room.phase,
    mode: room.settings.mode,
    hostId: room.hostId,
    me: { id: viewerId, name: me ? me.name : '', isHost: viewerId === room.hostId },
    settings: room.settings,
    players,
    round,
    chain,
    customWordCount: (room.customWords || []).length,
    result: room.result,
    chat: room.chat.slice(-60)
  }
}

function startTicker(room) {
  stopTicker(room)
  room.lastTickSec = -1
  room.ticker = setInterval(() => {
    if (!rooms.has(room.id)) { stopTicker(room); return }
    const now = Date.now()
    if (isChainMode(room) && room.chain) {
      tickChainRoom(room, now)
      const chain = room.chain
      const showTick = chain && chain.phase !== 'writing' && (chain.phase !== 'reveal' || (chain.revealMode === 'sequential' && chain.revealIndex < chain.chains.length))
      if (room.phase === 'chain' && showTick) {
        const sec = Math.floor(now / 1000)
        if (sec !== room.lastTickSec) {
          room.lastTickSec = sec
          broadcastTick(room)
        }
      }
      return
    }
    const t = room.turn

    if (room.phase === 'choosing' && t && now >= t.chooseEndAt) {
      chooseWord(room, t.painterId, t.choices[0] && t.choices[0].word)
    } else if (room.phase === 'drawing' && t && now >= t.endAt) {
      endRound(room, 'timeout')
    } else if (room.phase === 'roundEnd' && t && now >= t.resumeAt) {
      advanceTurn(room)
    }

    const sec = Math.floor(now / 1000)
    if (sec !== room.lastTickSec) {
      room.lastTickSec = sec
      broadcastTick(room)
    }
  }, 200)
}

function stopTicker(room) {
  if (room.ticker) {
    clearInterval(room.ticker)
    room.ticker = null
  }
}

function clearTurnTimers(turn) {
  if (!turn) return
  for (const id of turn.botTimers || []) {
    clearTimeout(id)
    clearInterval(id)
  }
  turn.botTimers = []
  if (turn.botDrawTimer) {
    clearInterval(turn.botDrawTimer)
    turn.botDrawTimer = null
  }
}

function isChainMode(room) {
  return room.settings.mode === 'chain' || room.settings.mode === 'chain_write'
}

function randomChainWord(room) {
  const pool = buildWordPool(room)
  const picked = sample(pool, 1)[0]
  return picked && picked.w ? picked.w : '西瓜'
}

function writeChainWordChoice(room, playerId, word) {
  const ch = room.chain
  const choice = { word, category: '', hint: '' }
  ch.selected[playerId] = choice
  ch.submissions[playerId] = true
  const chain = ch.chains.find((c) => c.originPlayerId === playerId)
  if (chain) {
    chain.originalWord = word
    chain.originalCategory = ''
    chain.originalHint = ''
  }
}

function chainWriteWord(room, playerId, raw) {
  const ch = room.chain
  if (!ch || ch.phase !== 'writing') return { ok: false, error: '当前不是写词阶段' }
  if (!ch.order.includes(playerId)) return { ok: false, error: '你不在本局中' }
  if (ch.selected[playerId]) return { ok: true }
  const word = String(raw == null ? '' : raw).replace(/\s+/g, ' ').trim()
  if (!word) return { ok: false, error: '请输入你要写的词' }
  if ([...word].length > 12) return { ok: false, error: '词语最多 12 个字符' }
  writeChainWordChoice(room, playerId, word)
  if (ch.order.every((pid) => ch.selected[pid])) {
    startChainAfterWriting(room)
  } else {
    broadcastState(room)
  }
  return { ok: true }
}

function startChainAfterWriting(room) {
  const ch = room.chain
  if (!ch) return
  const n = ch.order.length
  // 奇数人数：每条链的写词者（第 1 人）只写词，不画自己的词；
  // 先把链全部传给下一位，再从绘画开始，画/猜共 n-1 轮，最后一步为猜词。
  if (n % 2 === 1) {
    for (const chain of ch.chains) {
      const idx = ch.order.indexOf(chain.holderId)
      if (idx >= 0) chain.holderId = ch.order[(idx + 1) % n]
    }
  }
  startChainDrawing(room)
}

function clearChainTimers(chain) {
  if (!chain) return
  for (const id of chain.botTimers || []) clearTimeout(id)
  chain.botTimers = []
}

function chainEntryFor(room, playerId) {
  const ch = room.chain
  if (!ch || ch.phase !== 'drawing' || ch.submissions[playerId]) return null
  const chain = ch.chains.find((c) => c.holderId === playerId)
  if (!chain) return null
  const entry = chain.history[chain.history.length - 1]
  if (!entry || entry.round !== ch.round || entry.type !== 'draw') return null
  return { chain, entry }
}

function startChainGame(room) {
  stopTicker(room)
  if (room.chain) clearChainTimers(room.chain)
  room.turn = null
  room.result = null
  room.strokes = []
  room.pointCount = 0
  room.usedWords = new Set()
  const order = [...room.members.keys()]
  const writeMode = room.settings.mode === 'chain_write'
  // 写词版奇数人数时画/猜共 n-1 轮（写词者只写词），偶数人数时 n 轮
  const totalRounds = writeMode && order.length % 2 === 1 ? order.length - 1 : order.length
  const chains = order.map((pid) => ({
    id: genId('chain'),
    originPlayerId: pid,
    originPlayerName: nameOf(room, pid),
    originalWord: '',
    originalCategory: '',
    originalHint: '',
    holderId: pid,
    lastText: '',
    history: [],
    ratings: { flower: 0, egg: 0 }
  }))
  const ch = {
    round: 1,
    totalRounds,
    phase: writeMode ? 'writing' : 'choosing',
    phaseEndAt: writeMode ? 0 : Date.now() + CHAIN_CHOOSE_MS,
    order,
    chains,
    choices: {},
    selected: {},
    rerolled: {},
    submissions: {},
    guesses: {},
    reveal: null,
    revealMode: 'all',           // all 全部展示 | sequential 逐条展示
    revealIndex: 0,              // 逐条展示当前第几条（从 0 开始；等于链数表示展示完后的整体总览）
    revealDone: new Set(),       // 当前逐条链已点“完成评价”的玩家
    botTimers: []
  }
  for (const pid of order) {
    if (!writeMode) ch.choices[pid] = sample(buildWordPool(room), 4).map(toChoice)
    ch.rerolled[pid] = false
    ch.submissions[pid] = false
  }
  room.chain = ch
  room.phase = 'chain'
  for (const m of room.members.values()) {
    m.score = 0
    m.correctCount = 0
    m.paintCount = 0
    m.ready = true
  }
  pushChat(room, {
    type: 'system',
    text: writeMode
      ? '写词版传话画猜开始！第 1 步：所有人先写词，写完后开始画猜传递'
      : `传话画猜开始！共 ${totalRounds} 轮，第 1 轮先选词画画`
  })
  broadcastState(room)
  startTicker(room)

  for (const pid of order) {
    const p = room.members.get(pid)
    if (!p || !p.isBot) continue
    const timer = setTimeout(() => {
      if (!rooms.has(room.id) || room.chain !== ch) return
      if (writeMode) {
        if (ch.phase !== 'writing' || ch.selected[pid]) return
        chainWriteWord(room, pid, randomChainWord(room))
        return
      }
      if (ch.phase !== 'choosing' || ch.selected[pid]) return
      const choices = ch.choices[pid] || []
      if (choices.length) chainChoose(room, pid, choices[0].word)
    }, 600 + Math.floor(Math.random() * 600))
    ch.botTimers.push(timer)
  }
}

function chainChoose(room, playerId, word) {
  const ch = room.chain
  if (!ch || ch.phase !== 'choosing') return false
  if (ch.selected[playerId]) return false
  const choices = ch.choices[playerId] || []
  const choice = choices.find((c) => c.word === word)
  if (!choice) return false
  ch.selected[playerId] = choice
  ch.submissions[playerId] = true
  const chain = ch.chains.find((c) => c.originPlayerId === playerId)
  if (chain) {
    chain.originalWord = choice.word
    chain.originalCategory = choice.category
    chain.originalHint = choice.hint
  }
  room.usedWords.add(choice.word)
  if (ch.order.every((pid) => ch.selected[pid])) {
    startChainDrawing(room)
  } else {
    broadcastState(room)
  }
  return true
}

function chainReroll(room, playerId) {
  const ch = room.chain
  if (!ch || ch.phase !== 'choosing') return { ok: false, error: '当前不是选词阶段' }
  if (ch.selected[playerId]) return { ok: false, error: '你已经选好词了' }
  if (ch.rerolled[playerId]) return { ok: false, error: '本轮只能刷新一次候选词' }
  const current = ch.choices[playerId] || []
  const exclude = new Set(current.map((c) => c.word))
  const pool = buildRerollPool(room, exclude)
  if (pool.length < 4) return { ok: false, error: '词库数量不足，无法刷新' }
  ch.choices[playerId] = sample(pool, 4).map(toChoice)
  ch.rerolled[playerId] = true
  ch.phaseEndAt = Date.now() + CHAIN_CHOOSE_MS
  broadcastState(room)
  return { ok: true }
}

function autoChooseChainWords(room) {
  const ch = room.chain
  if (!ch) return
  for (const pid of ch.order) {
    if (ch.selected[pid]) continue
    const choices = ch.choices[pid] || []
    const c = choices[Math.floor(Math.random() * choices.length)] || { word: '西瓜', category: '', hint: '' }
    ch.selected[pid] = c
    ch.submissions[pid] = true
    const chain = ch.chains.find((x) => x.originPlayerId === pid)
    if (chain) {
      chain.originalWord = c.word
      chain.originalCategory = c.category
      chain.originalHint = c.hint
    }
    room.usedWords.add(c.word)
  }
}

function startChainDrawing(room) {
  const ch = room.chain
  if (!ch) return
  clearChainTimers(ch)
  ch.phase = 'drawing'
  ch.submissions = {}
  ch.guesses = {}
  ch.phaseEndAt = Date.now() + Number(room.settings.roundTime) * 1000
  for (const pid of ch.order) ch.submissions[pid] = false
  for (const chain of ch.chains) {
    const pid = chain.holderId
    let word = ''
    let category = ''
    let hint = ''
    if (ch.round === 1) {
      // 使用链自己的原始词（写词版可能已把链传给别人，持有者不是写词者）
      const origin = chain.originPlayerId
      const sel = ch.selected[origin] || (ch.choices[origin] && ch.choices[origin][0])
      word = chain.originalWord || (sel ? sel.word : '西瓜')
      category = chain.originalCategory || (sel ? sel.category : '')
      hint = chain.originalHint || (sel ? sel.hint : '')
      chain.originalWord = word
      chain.originalCategory = category
      chain.originalHint = hint
    } else {
      word = chain.lastText || '（未猜出）'
    }
    const entry = { round: ch.round, type: 'draw', playerId: pid, playerName: nameOf(room, pid), word, category, strokes: [] }
    chain.history.push(entry)
    chain.lastText = word
  }
  pushChat(room, { type: 'system', text: `第 ${ch.round} 轮：开始画画（${room.settings.roundTime} 秒）` })
  broadcastState(room)

  const roundSnapshot = ch.round
  for (const pid of ch.order) {
    const p = room.members.get(pid)
    if (!p || !p.isBot) continue
    const timer = setTimeout(() => {
      if (!rooms.has(room.id) || room.chain !== ch || ch.phase !== 'drawing' || ch.round !== roundSnapshot || ch.submissions[pid]) return
      const cur = chainEntryFor(room, pid)
      if (cur) {
        const colors = ['#1f2a44', '#ef4444', '#f59e0b', '#22c55e', '#3b82f6']
        for (let k = 0; k < 3; k++) {
          const x0 = 0.2 + Math.random() * 0.6
          const y0 = 0.2 + Math.random() * 0.6
          const pts = [{ x: x0, y: y0 }]
          for (let j = 0; j < 3; j++) {
            pts.push({ x: clamp01(x0 + (Math.random() - 0.5) * 0.3), y: clamp01(y0 + (Math.random() - 0.5) * 0.3) })
          }
          cur.entry.strokes.push({
            id: genStrokeId(),
            color: colors[Math.floor(Math.random() * colors.length)],
            w: 0.012,
            eraser: false,
            points: pts
          })
        }
      }
      chainSubmitDraw(room, pid)
    }, Math.min(2500, Math.max(1000, room.settings.roundTime * 1000 / 5)))
    ch.botTimers.push(timer)
  }
}

function chainSubmitDraw(room, playerId) {
  const ch = room.chain
  if (!ch || ch.phase !== 'drawing') return { ok: false, error: '当前不是绘画阶段' }
  if (!ch.order.includes(playerId)) return { ok: false, error: '你不在本局中' }
  if (ch.submissions[playerId]) return { ok: true }
  ch.submissions[playerId] = true
  if (ch.order.every((pid) => ch.submissions[pid])) {
    advanceChainRound(room)
  } else {
    broadcastState(room)
  }
  return { ok: true }
}

function startChainGuessing(room) {
  const ch = room.chain
  if (!ch) return
  clearChainTimers(ch)
  ch.phase = 'guessing'
  ch.submissions = {}
  ch.guesses = {}
  ch.phaseEndAt = Date.now() + CHAIN_GUESS_MS
  for (const pid of ch.order) ch.submissions[pid] = false
  pushChat(room, { type: 'system', text: `第 ${ch.round} 轮：看画猜词（${Math.round(CHAIN_GUESS_MS / 1000)} 秒）` })
  broadcastState(room)

  const roundSnapshot = ch.round
  for (const pid of ch.order) {
    const p = room.members.get(pid)
    if (!p || !p.isBot) continue
    const timer = setTimeout(() => {
      if (!rooms.has(room.id) || room.chain !== ch || ch.phase !== 'guessing' || ch.round !== roundSnapshot || ch.submissions[pid]) return
      chainSubmitGuess(room, pid, '（电脑没猜出）')
    }, 800 + Math.floor(Math.random() * 800))
    ch.botTimers.push(timer)
  }
}

function chainSubmitGuess(room, playerId, text) {
  const ch = room.chain
  if (!ch || ch.phase !== 'guessing') return { ok: false, error: '当前不是猜词阶段' }
  if (!ch.order.includes(playerId)) return { ok: false, error: '你不在本局中' }
  if (ch.submissions[playerId]) return { ok: true }
  const guess = String(text == null ? '' : text).trim().slice(0, 50)
  if (!guess) return { ok: false, error: '请输入猜测' }
  const chain = ch.chains.find((c) => c.holderId === playerId)
  if (!chain) return { ok: false, error: '没有找到传递给你的画' }
  const entry = { round: ch.round, type: 'guess', playerId, playerName: nameOf(room, playerId), text: guess }
  chain.history.push(entry)
  chain.lastText = guess
  ch.guesses[playerId] = guess
  ch.submissions[playerId] = true
  if (ch.order.every((pid) => ch.submissions[pid])) {
    advanceChainRound(room)
  } else {
    broadcastState(room)
  }
  return { ok: true }
}

function advanceChainRound(room) {
  const ch = room.chain
  if (!ch) return
  clearChainTimers(ch)
  if (ch.round >= ch.totalRounds) {
    finishChainReveal(room)
    return
  }
  ch.round++
  const order = ch.order
  const n = order.length
  for (const chain of ch.chains) {
    const idx = order.indexOf(chain.holderId)
    if (idx >= 0) chain.holderId = order[(idx + 1) % n]
  }
  ch.choices = {}
  ch.selected = {}
  ch.rerolled = {}
  ch.submissions = {}
  ch.guesses = {}
  if (ch.round % 2 === 0) startChainGuessing(room)
  else startChainDrawing(room)
}

function buildChainReveal(room) {
  const ch = room.chain
  const chains = ch.chains.map((chain) => {
    const history = chain.history.map((e) =>
      e.type === 'draw'
        ? { round: e.round, type: 'draw', playerId: e.playerId, playerName: e.playerName, word: e.word, strokes: e.strokes }
        : { round: e.round, type: 'guess', playerId: e.playerId, playerName: e.playerName, text: e.text }
    )
    let finalGuess = ''
    for (let i = chain.history.length - 1; i >= 0; i--) {
      if (chain.history[i].type === 'guess') { finalGuess = chain.history[i].text; break }
    }
    const correct = !!chain.originalWord && normText(finalGuess) === normText(chain.originalWord)
    return {
      id: chain.id,
      originPlayerId: chain.originPlayerId,
      originPlayerName: chain.originPlayerName,
      originalWord: chain.originalWord,
      originalCategory: chain.originalCategory,
      finalGuess,
      correct,
      ratings: { flower: (chain.ratings && chain.ratings.flower) || 0, egg: (chain.ratings && chain.ratings.egg) || 0 },
      history
    }
  })
  return {
    chains,
    correctCount: chains.filter((c) => c.correct).length,
    totalRounds: ch.totalRounds
  }
}

function finishChainReveal(room) {
  const ch = room.chain
  if (!ch) return
  clearChainTimers(ch)
  ch.phase = 'reveal'
  ch.revealIndex = 0
  ch.revealDone = new Set()
  ch.reveal = buildChainReveal(room)
  if (ch.revealMode === 'sequential') {
    ch.phaseEndAt = Date.now() + CHAIN_REVEAL_MS
    startTicker(room)
  } else {
    ch.phaseEndAt = 0
    stopTicker(room)
  }
  pushChat(room, { type: 'system', text: '传话画猜结束，结果揭晓！' })
  broadcastState(room)
}

function advanceChainReveal(room) {
  const ch = room.chain
  if (!ch || ch.phase !== 'reveal') return
  ch.revealIndex++
  ch.revealDone = new Set()
  if (ch.revealIndex >= ch.chains.length) {
    ch.phaseEndAt = 0
    stopTicker(room)
  } else {
    ch.phaseEndAt = Date.now() + CHAIN_REVEAL_MS
  }
  broadcastState(room)
}

function tickChainRoom(room, now) {
  const ch = room.chain
  if (!ch) return
  if (ch.phase === 'choosing' && now >= ch.phaseEndAt) {
    autoChooseChainWords(room)
    startChainDrawing(room)
  } else if (ch.phase === 'drawing' && now >= ch.phaseEndAt) {
    for (const pid of ch.order) if (!ch.submissions[pid]) ch.submissions[pid] = true
    advanceChainRound(room)
  } else if (ch.phase === 'guessing' && now >= ch.phaseEndAt) {
    for (const pid of ch.order) {
      if (ch.submissions[pid]) continue
      const chain = ch.chains.find((c) => c.holderId === pid)
      if (!chain) continue
      const text = '（未猜出）'
      chain.history.push({ round: ch.round, type: 'guess', playerId: pid, playerName: nameOf(room, pid), text })
      chain.lastText = text
      ch.guesses[pid] = text
      ch.submissions[pid] = true
    }
    advanceChainRound(room)
  } else if (ch.phase === 'reveal' && ch.revealMode === 'sequential' && ch.revealIndex < ch.chains.length && now >= ch.phaseEndAt) {
    advanceChainReveal(room)
  }
}

function sendChainCanvasSync(room, playerId, strokes) {
  const conn = connections.get(playerId)
  if (conn && conn.roomId === room.id) writeSSE(conn, 'canvas_sync', { strokes })
}

function handleChainStrokeStart(room, playerId, body) {
  const cur = chainEntryFor(room, playerId)
  if (!cur) return { ok: false, error: '当前不能绘画' }
  const strokeId = String(body.strokeId || genStrokeId())
  if (cur.entry.strokes.some((s) => s.id === strokeId)) return { ok: true }
  const color = /^#[0-9a-fA-F]{3,8}$/.test(String(body.color || '')) ? body.color : '#1f2a44'
  const w = typeof body.w === 'number' && isFinite(body.w) ? clamp(body.w, 0.001, 0.1) : 0.01
  const stroke = { id: strokeId, color, w, eraser: !!body.eraser, points: [] }
  const rawFirst = Array.isArray(body.points) ? body.points.slice(0, 100) : []
  for (const p of rawFirst) {
    if (!p) continue
    stroke.points.push({ x: clamp01(Number(p.x)), y: clamp01(Number(p.y)) })
  }
  cur.entry.strokes.push(stroke)
  return { ok: true }
}

function handleChainStrokePoints(room, playerId, body) {
  const cur = chainEntryFor(room, playerId)
  if (!cur) return { ok: false, error: '当前不能绘画' }
  const stroke = cur.entry.strokes.find((s) => s.id === body.strokeId)
  if (!stroke) return { ok: false, error: '笔画不存在' }
  const raw = Array.isArray(body.points) ? body.points.slice(0, 100) : []
  for (const p of raw) {
    if (!p) continue
    stroke.points.push({ x: clamp01(Number(p.x)), y: clamp01(Number(p.y)) })
  }
  return { ok: true }
}

function handleChainStrokeEnd(room, playerId, body) {
  const cur = chainEntryFor(room, playerId)
  if (!cur) return { ok: false, error: '当前不能绘画' }
  return { ok: true }
}

function handleChainUndo(room, playerId) {
  const cur = chainEntryFor(room, playerId)
  if (!cur) return { ok: false, error: '当前不能绘画' }
  if (cur.entry.strokes.length) cur.entry.strokes.pop()
  sendChainCanvasSync(room, playerId, cur.entry.strokes)
  return { ok: true }
}

function handleChainClear(room, playerId) {
  const cur = chainEntryFor(room, playerId)
  if (!cur) return { ok: false, error: '当前不能绘画' }
  cur.entry.strokes = []
  sendChainCanvasSync(room, playerId, [])
  return { ok: true }
}

function standardWordPool(room) {
  const all = WORDS.filter(
    (x) => room.settings.difficulty === 'mixed' || x.d === room.settings.difficulty
  )
  return all.length ? all : WORDS.slice()
}

function buildWordPool(room) {
  const customAll = Array.isArray(room.customWords) ? room.customWords : []
  if (customAll.length >= 4) {
    let avail = customAll.filter((x) => !room.usedWords.has(x.w))
    if (avail.length < 4) {
      room.usedWords.clear()
      avail = customAll.slice()
    }
    return avail
  }
  const stdAll = standardWordPool(room)
  let customAvail = customAll.filter((x) => !room.usedWords.has(x.w))
  let stdAvail = stdAll.filter((x) => !room.usedWords.has(x.w))
  if (customAvail.length + stdAvail.length < 4) {
    room.usedWords.clear()
    customAvail = customAll.slice()
    stdAvail = stdAll.slice()
  }
  const pool = [...customAvail, ...stdAvail]
  return pool.length >= 4 ? pool : [...customAll, ...stdAll]
}

function toChoice(x) {
  return {
    word: x.w,
    category: x.c || '自定义',
    hint: x.h || x.c || '自定义词语'
  }
}

function buildRerollPool(room, exclude) {
  const customAll = Array.isArray(room.customWords) ? room.customWords : []
  let pool
  if (customAll.length >= 4) {
    // 自定义词库足够大时，刷新也只用自定义词库
    pool = customAll.filter((x) => !exclude.has(x.w) && !room.usedWords.has(x.w))
    if (pool.length < 4) {
      room.usedWords.clear()
      pool = customAll.filter((x) => !exclude.has(x.w))
    }
    if (pool.length < 4) pool = customAll.slice()
  } else {
    pool = buildWordPool(room).filter((x) => !exclude.has(x.w))
    if (pool.length < 4) {
      const extra = standardWordPool(room).filter((x) => !exclude.has(x.w) && !pool.some((y) => y.w === x.w))
      pool = [...pool, ...extra]
    }
    if (pool.length < 4) {
      room.usedWords.clear()
      let p2 = buildWordPool(room).filter((x) => !exclude.has(x.w))
      if (p2.length < 4) {
        const extra2 = standardWordPool(room).filter((x) => !exclude.has(x.w) && !p2.some((y) => y.w === x.w))
        p2 = [...p2, ...extra2]
      }
      pool = p2.length >= 4 ? p2 : buildWordPool(room)
    }
  }
  const seen = new Set()
  const unique = []
  for (const x of pool) {
    if (seen.has(x.w)) continue
    seen.add(x.w)
    unique.push(x)
  }
  return unique
}

function sameCustomSet(choices, prevWords) {
  if (!Array.isArray(choices) || !Array.isArray(prevWords)) return false
  if (choices.length !== prevWords.length || choices.length !== 4) return false
  const set = new Set(choices.map((c) => c.w || c.word))
  return prevWords.every((w) => set.has(w))
}

// 自定义词库随机抽 4 个词；新建房间时尽量避开之前房间给过的词
function pickCustomChoices(room) {
  const bank = Array.isArray(room.customWords) ? room.customWords : []
  if (bank.length < 4) return null
  const hostId = room.hostId
  const recent = recentCustomChoices.get(hostId) || new Set()
  const prev = lastCustomChoices.get(hostId) || []

  let pool = bank.filter((x) => !recent.has(x.w))
  if (pool.length < 4) {
    const prevSet = new Set(prev)
    const fresh = bank.filter((x) => !prevSet.has(x.w))
    if (fresh.length >= 4) pool = fresh
    else pool = bank.slice()
  }
  let choices = sample(pool, 4)

  // 即使随机抽到与上一间房完全相同的一组词，也换掉其中一个（词库 > 4 时）
  if (prev.length === 4 && sameCustomSet(choices, prev) && bank.length > 4) {
    const chosenSet = new Set(choices.map((c) => c.w))
    const outside = bank.filter((x) => !chosenSet.has(x.w) && !prev.includes(x.w))
    const fallback = bank.filter((x) => !chosenSet.has(x.w))
    const candidates = outside.length ? outside : fallback
    if (candidates.length) {
      const swap = candidates[Math.floor(Math.random() * candidates.length)]
      choices = [swap, ...choices.slice(1)]
      for (let i = choices.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1))
        const tmp = choices[i]
        choices[i] = choices[j]
        choices[j] = tmp
      }
    }
  }

  const newRecent = new Set(recent)
  for (const c of choices) newRecent.add(c.w)
  recentCustomChoices.set(hostId, newRecent)
  lastCustomChoices.set(hostId, choices.map((c) => c.w))
  return choices
}

function startRound(room) {
  // 跳过已经离开房间的画手
  while (room.turnIndex < room.totalTurns) {
    const pid = room.turnOrder[room.turnIndex % room.turnOrder.length]
    if (room.members.has(pid)) break
    room.turnIndex++
  }
  if (room.turnIndex >= room.totalTurns) {
    endGame(room)
    return
  }

  const painterId = room.turnOrder[room.turnIndex % room.turnOrder.length]
  const painter = room.members.get(painterId)

  const firstRound = room.turnSeq === 0
  let choices
  if (firstRound && room.customWords.length >= 4) {
    const customChoices = pickCustomChoices(room)
    choices = customChoices ? customChoices.map(toChoice) : sample(buildWordPool(room), 4).map(toChoice)
  } else {
    const pool = buildWordPool(room)
    choices = sample(pool, 4).map(toChoice)
  }
  const now = Date.now()

  room.turn = {
    id: ++room.turnSeq,
    index: room.turnIndex + 1,
    painterId,
    phase: 'choosing',
    choices,
    word: '',
    category: '',
    hint: '',
    painterPoints: 0,
    canceled: false,
    rerolled: false,
    ratings: { flower: 0, egg: 0 },
    chooseEndAt: now + (painter.isBot ? 1200 : 15000),
    startAt: 0,
    endAt: 0,
    guessed: [],
    botTimers: [],
    botDrawTimer: null,
    resumeAt: 0,
    reason: ''
  }
  room.phase = 'choosing'
  room.strokes = []
  room.pointCount = 0
  pushChat(room, {
    type: 'system',
    text: `第 ${room.turnIndex + 1} / ${room.totalTurns} 轮：轮到 ${painter.name} 画画`
  })

  broadcastState(room)
  broadcast(room, 'canvas_sync', { strokes: [] })

  if (painter.isBot) {
    const turnId = room.turn.id
    const timer = setTimeout(() => {
      if (room.phase === 'choosing' && room.turn && room.turn.id === turnId && room.turn.painterId === painterId) {
        chooseWord(room, painterId, choices[0] && choices[0].word)
      }
    }, 900)
    room.turn.botTimers.push(timer)
  }
}

function chooseWord(room, playerId, word) {
  const t = room.turn
  if (!t || room.phase !== 'choosing' || t.painterId !== playerId) return false
  const choice = t.choices.find((x) => x.word === word)
  if (!choice) return false

  const now = Date.now()
  t.word = choice.word
  t.category = choice.category || '自定义'
  t.hint = choice.hint || t.category
  t.painterPoints = 0
  t.canceled = false
  room.usedWords.add(choice.word)
  t.startAt = now
  t.endAt = now + room.settings.roundTime * 1000
  t.phase = 'drawing'
  t.guessed = []
  room.phase = 'drawing'
  room.strokes = []
  room.pointCount = 0

  pushChat(room, { type: 'system', text: `${nameOf(room, t.painterId)} 开始画画了！` })
  broadcastState(room)
  broadcast(room, 'canvas_sync', { strokes: [] })

  const duration = room.settings.roundTime * 1000
  for (const m of room.members.values()) {
    if (m.id === t.painterId || !m.isBot) continue
    const delay = Math.round(duration * (0.15 + Math.random() * 0.65))
    const timer = setTimeout(() => {
      if (
        room.phase === 'drawing' &&
        room.turn === t &&
        room.members.has(m.id) &&
        !t.guessed.some((g) => g.playerId === m.id)
      ) {
        recordCorrectGuess(room, m.id)
      }
    }, delay)
    t.botTimers.push(timer)
  }

  const painter = room.members.get(t.painterId)
  if (painter && painter.isBot) startBotDrawing(room, t)
  return true
}

const BOT_COLORS = ['#1f2a44', '#ef4444', '#f59e0b', '#22c55e', '#3b82f6', '#a855f7', '#ec4899']

function broadcastStrokeStart(room, stroke) {
  broadcast(room, 'stroke_start', {
    strokeId: stroke.id,
    color: stroke.color,
    w: stroke.w,
    eraser: stroke.eraser
  })
}

function broadcastStrokePoints(room, strokeId, points) {
  broadcast(room, 'stroke_points', { strokeId, points })
}

function broadcastStrokeEnd(room, strokeId) {
  broadcast(room, 'stroke_end', { strokeId })
}

function startBotDrawing(room, turn) {
  if (turn.botDrawTimer) clearInterval(turn.botDrawTimer)
  turn.botDrawTimer = setInterval(() => {
    if (room.phase !== 'drawing' || room.turn !== turn) {
      clearInterval(turn.botDrawTimer)
      turn.botDrawTimer = null
      return
    }
    if (Date.now() > turn.endAt - 800) {
      clearInterval(turn.botDrawTimer)
      turn.botDrawTimer = null
      return
    }
    if (room.pointCount > MAX_STROKE_POINTS) return

    const stroke = {
      id: genStrokeId(),
      color: randomPick(BOT_COLORS),
      w: (4 + Math.random() * 8) / 600,
      eraser: false,
      points: []
    }
    const sx = 0.15 + Math.random() * 0.7
    const sy = 0.15 + Math.random() * 0.7
    stroke.points.push({ x: sx, y: sy })
    const segs = 2 + Math.floor(Math.random() * 3)
    for (let i = 0; i < segs; i++) {
      stroke.points.push({
        x: clamp01(sx + (Math.random() - 0.5) * 0.3),
        y: clamp01(sy + (Math.random() - 0.5) * 0.3)
      })
    }
    room.strokes.push(stroke)
    room.pointCount += stroke.points.length

    broadcastStrokeStart(room, stroke)
    broadcastStrokePoints(room, stroke.id, stroke.points)
    broadcastStrokeEnd(room, stroke.id)
  }, 700)
  turn.botTimers.push(turn.botDrawTimer)
}

function recordCorrectGuess(room, playerId) {
  const t = room.turn
  if (!t || room.phase !== 'drawing') return
  if (t.guessed.some((g) => g.playerId === playerId)) return
  const player = room.members.get(playerId)
  const painter = room.members.get(t.painterId)
  if (!player || playerId === t.painterId) return

  const now = Date.now()
  const total = t.endAt - t.startAt
  const ratio = total > 0 ? clamp((t.endAt - now) / total, 0, 1) : 0
  const order = t.guessed.length
  const pts = Math.max(20, Math.round(60 + 40 * ratio - 8 * order))

  player.score += pts
  player.correctCount += 1
  // 画手得分先记在本轮上，回合正常结束时才结算；取消本轮则不得分
  t.painterPoints = (t.painterPoints || 0) + 10
  t.guessed.push({ playerId, order, at: now, pts })

  pushChat(room, { type: 'correct', text: `🎉 ${player.name} 猜对了！ +${pts} 分` })
  broadcastState(room)

  const guessers = [...room.members.values()].filter((m) => m.id !== t.painterId)
  if (guessers.length > 0 && guessers.every((g) => t.guessed.some((x) => x.playerId === g.id))) {
    const timer = setTimeout(() => {
      if (room.phase === 'drawing' && room.turn === t) endRound(room, 'all')
    }, 600)
    t.botTimers.push(timer)
  }
}

function endRound(room, reason) {
  if (room.phase !== 'drawing') return
  const t = room.turn
  if (!t) return
  clearTurnTimers(t)

  const painter = room.members.get(t.painterId)
  const guessers = [...room.members.values()].filter((m) => m.id !== t.painterId)
  const allGuessed = guessers.length > 0 && guessers.every((g) => t.guessed.some((x) => x.playerId === g.id))

  if (painter) {
    painter.paintCount += 1
    if (!t.canceled) {
      painter.score += t.painterPoints || 0
      if (allGuessed) painter.score += 20
    }
  }

  room.phase = 'roundEnd'
  t.phase = 'roundEnd'
  t.reason = reason
  t.resumeAt = Date.now() + 6000

  pushChat(room, {
    type: 'system',
    text: t.canceled
      ? `画手取消了本轮绘画，本轮画手不得分，答案是「${t.word}」`
      : `本轮结束，答案是「${t.word}」${allGuessed ? '，全员猜对！' : ''}`
  })
  broadcastState(room)
}

function advanceTurn(room) {
  if (room.phase !== 'roundEnd' && room.phase !== 'choosing') return
  if (room.turn) clearTurnTimers(room.turn)
  room.turnIndex++
  if (room.turnIndex >= room.totalTurns) {
    endGame(room)
  } else {
    startRound(room)
  }
}

function endGame(room) {
  if (room.turn) clearTurnTimers(room.turn)
  stopTicker(room)
  room.phase = 'ended'
  room.turn = null
  const ranking = [...room.members.values()]
    .map((m) => ({
      id: m.id,
      name: m.name,
      score: m.score,
      isBot: m.isBot,
      correctCount: m.correctCount,
      paintCount: m.paintCount
    }))
    .sort((a, b) => b.score - a.score || b.correctCount - a.correctCount)

  room.result = {
    ranking,
    totalTurns: room.totalTurns,
    endedAt: Date.now()
  }
  if (ranking.length) {
    pushChat(room, { type: 'system', text: `游戏结束！冠军：${ranking[0].name}（${ranking[0].score} 分）` })
  }
  broadcastState(room)
}

// ===================== 房间成员管理 =====================

function pickNewHost(room, excludeId) {
  const humans = [...room.members.values()].filter((m) => !m.isBot && m.id !== excludeId)
  if (!humans.length) return null
  return humans.find((m) => m.connected) || humans[0]
}

function transferHost(room, excludeId) {
  if (room.hostId && room.members.has(room.hostId) && room.hostId !== excludeId) return
  const next = pickNewHost(room, excludeId)
  if (next) {
    room.hostId = next.id
    next.ready = true
    pushChat(room, { type: 'system', text: `${next.name} 成为新房主` })
  }
}

function hasHuman(room) {
  for (const m of room.members.values()) if (!m.isBot) return true
  return false
}

function deleteRoom(room, reason) {
  stopTicker(room)
  if (room.turn) clearTurnTimers(room.turn)
  if (room.chain) clearChainTimers(room.chain)
  for (const m of room.members.values()) {
    if (m.removeTimer) clearTimeout(m.removeTimer)
    playerRoom.delete(m.id)
    if (m.isBot) continue
    const conn = connections.get(m.id)
    if (conn && conn.roomId === room.id) {
      writeSSE(conn, 'room_closed', { reason: reason || '房间已关闭' })
      connections.delete(m.id)
      try { conn.res.end() } catch (e) {}
    }
  }
  rooms.delete(room.id)
}

function leaveRoom(room, playerId, opts) {
  const member = room.members.get(playerId)
  if (!member) return
  const o = opts || {}
  if (member.removeTimer) {
    clearTimeout(member.removeTimer)
    member.removeTimer = null
  }
  if (playerId === room.hostId) transferHost(room, playerId)

  const currentConn = connections.get(playerId)
  room.members.delete(playerId)
  playerRoom.delete(playerId)
  if (currentConn && currentConn.roomId === room.id) {
    connections.delete(playerId)
    try { currentConn.res.end() } catch (e) {}
  }

  if (!hasHuman(room)) {
    deleteRoom(room, o.reason || '房间已关闭')
    return
  }

  pushChat(room, { type: 'system', text: `${member.name} 离开了房间` })

  if (isChainMode(room) && room.phase === 'chain' && room.chain && room.chain.phase !== 'reveal') {
    finishChainReveal(room)
    return
  }

  const t = room.turn
  if (t && t.painterId === playerId) {
    if (room.phase === 'drawing') {
      endRound(room, 'painter_left')
    } else if (room.phase === 'choosing') {
      advanceTurn(room)
      return
    }
  }
  broadcastState(room)
}

function schedulePainterDisconnect(room, playerId) {
  const t = room.turn
  if (!t || t.painterId !== playerId) return
  if (room.phase !== 'drawing' && room.phase !== 'choosing') return
  const timer = setTimeout(() => {
    if (!rooms.has(room.id)) return
    const member = room.members.get(playerId)
    if (member && member.connected) return
    if (!room.turn || room.turn.painterId !== playerId) return
    if (room.phase === 'drawing') endRound(room, 'painter_left')
    else if (room.phase === 'choosing') advanceTurn(room)
  }, 8000)
  if (t.botTimers) t.botTimers.push(timer)
}

function parseCustomWords(text) {
  const lines = String(text == null ? '' : text).replace(/\r/g, '').split('\n')
  const words = []
  const errors = []
  const seen = new Set()
  for (let i = 0; i < lines.length; i++) {
    let line = lines[i].trim()
    if (!line || line.startsWith('#')) continue
    line = line.replace(/｜/g, '|')
    const parts = line.split('|').map((s) => s.trim())
    if (parts.length < 2 || !parts[0] || !parts[1]) {
      errors.push(`第 ${i + 1} 行格式不对，应为：词语|提示 或 词语|提示|类别`)
      continue
    }
    const w = parts[0]
    const h = parts[1]
    const c = parts[2] || '自定义'
    if ([...w].length > 12) { errors.push(`第 ${i + 1} 行词语太长（最多 12 字）`); continue }
    if ([...h].length > 40) { errors.push(`第 ${i + 1} 行提示太长（最多 40 字）`); continue }
    if ([...c].length > 10) { errors.push(`第 ${i + 1} 行类别太长（最多 10 字）`); continue }
    if (seen.has(w)) continue
    seen.add(w)
    words.push({ w, c, h, d: 'custom' })
  }
  return { words, errors }
}

// ===================== 操作处理 =====================

function handleAction(body) {
  const roomId = String(body.roomId || '').toUpperCase()
  const playerId = String(body.playerId || '')
  const type = String(body.type || '')
  const room = rooms.get(roomId)
  if (!room) return { ok: false, error: '房间不存在或已关闭' }
  const player = room.members.get(playerId)
  if (!player) return { ok: false, error: '你已不在这个房间中' }

  switch (type) {
    case 'leave_room':
      leaveRoom(room, playerId, { explicit: true })
      return { ok: true }

    case 'set_ready': {
      if (room.phase !== 'lobby') return { ok: false, error: '游戏已开始' }
      if (playerId === room.hostId) return { ok: false, error: '房主无需准备' }
      player.ready = !!body.ready
      broadcastState(room)
      return { ok: true }
    }

    case 'set_settings': {
      if (room.phase !== 'lobby') return { ok: false, error: '游戏已开始，无法修改设置' }
      if (playerId !== room.hostId) return { ok: false, error: '只有房主可以修改设置' }
      const s = body.settings || {}
      if ([30, 60, 90, 120, 180].includes(Number(s.roundTime))) room.settings.roundTime = Number(s.roundTime)
      if ([1, 2, 3].includes(Number(s.roundsPerPlayer))) room.settings.roundsPerPlayer = Number(s.roundsPerPlayer)
      if (['easy', 'normal', 'hard', 'mixed'].includes(s.difficulty)) room.settings.difficulty = s.difficulty
      if (['classic', 'chain', 'chain_write'].includes(s.mode)) room.settings.mode = s.mode
      if ([4, 6, 8].includes(Number(s.chainRounds))) room.settings.chainRounds = Number(s.chainRounds)
      broadcastState(room)
      return { ok: true }
    }

    case 'import_words': {
      if (room.phase !== 'lobby') return { ok: false, error: '只能在游戏开始前导入词库' }
      if (playerId !== room.hostId) return { ok: false, error: '只有房主可以导入词库' }
      const parsed = parseCustomWords(body.text)
      if (parsed.errors.length) return { ok: false, error: parsed.errors[0] }
      if (!parsed.words.length) return { ok: false, error: '没有解析到有效词语，格式：每行 词语|提示 或 词语|提示|类别' }
      if (parsed.words.length > 500) return { ok: false, error: '一次最多导入 500 个词' }
      room.customWords = parsed.words
      hostCustomWords.set(playerId, parsed.words.map((x) => ({ ...x })))
      recentCustomChoices.set(playerId, new Set())
      lastCustomChoices.set(playerId, [])
      pushChat(room, { type: 'system', text: `房主导入了自定义词库，共 ${parsed.words.length} 个词` })
      broadcastState(room)
      return { ok: true, count: parsed.words.length }
    }

    case 'clear_words': {
      if (room.phase !== 'lobby') return { ok: false, error: '只能在游戏开始前修改词库' }
      if (playerId !== room.hostId) return { ok: false, error: '只有房主可以修改词库' }
      room.customWords = []
      hostCustomWords.delete(playerId)
      recentCustomChoices.delete(playerId)
      lastCustomChoices.delete(playerId)
      pushChat(room, { type: 'system', text: '房主清空了自定义词库' })
      broadcastState(room)
      return { ok: true }
    }

    case 'add_bot': {
      if (room.phase !== 'lobby') return { ok: false, error: '游戏已开始' }
      if (playerId !== room.hostId) return { ok: false, error: '只有房主可以添加电脑玩家' }
      if (room.members.size >= room.settings.maxPlayers) return { ok: false, error: '房间已满（最多 12 人）' }
      let n = 1
      while ([...room.members.values()].some((m) => m.isBot && m.name === `电脑${n}`)) n++
      const botId = genId('bot')
      room.members.set(botId, makePlayer(botId, `电脑${n}`, { isBot: true, ready: true }))
      pushChat(room, { type: 'system', text: `电脑${n} 加入了房间` })
      broadcastState(room)
      return { ok: true }
    }

    case 'remove_bot': {
      if (room.phase !== 'lobby') return { ok: false, error: '游戏已开始' }
      if (playerId !== room.hostId) return { ok: false, error: '无权限' }
      const target = room.members.get(body.targetId)
      if (!target || !target.isBot) return { ok: false, error: '只能移除电脑玩家' }
      room.members.delete(body.targetId)
      broadcastState(room)
      return { ok: true }
    }

    case 'kick': {
      if (playerId !== room.hostId) return { ok: false, error: '只有房主可以踢人' }
      const target = room.members.get(body.targetId)
      if (!target) return { ok: false, error: '玩家不存在' }
      if (target.id === playerId) return { ok: false, error: '不能踢出自己' }
      if (target.isBot) {
        room.members.delete(target.id)
        broadcastState(room)
        return { ok: true }
      }
      const conn = connections.get(target.id)
      room.members.delete(target.id)
      playerRoom.delete(target.id)
      if (conn) {
        connections.delete(target.id)
        writeSSE(conn, 'kicked', { reason: '你已被房主移出房间' })
        try { conn.res.end() } catch (e) {}
      }
      pushChat(room, { type: 'system', text: `${target.name} 被移出了房间` })
      if (!hasHuman(room)) { deleteRoom(room, '房间已关闭'); return { ok: true } }
      broadcastState(room)
      return { ok: true }
    }

    case 'start_game': {
      if (room.phase !== 'lobby') return { ok: false, error: '游戏已经开始' }
      if (playerId !== room.hostId) return { ok: false, error: '只有房主可以开始游戏' }
      if (room.members.size < 2) return { ok: false, error: '至少需要 2 名玩家' }
      const notReady = [...room.members.values()].filter(
        (m) => m.id !== room.hostId && !m.isBot && !m.ready
      )
      if (notReady.length) return { ok: false, error: `还有 ${notReady.length} 名玩家未准备` }
      if (room.settings.mode === 'chain' && room.members.size % 2 !== 0) {
        return { ok: false, error: `传话画猜需要偶数名玩家（当前 ${room.members.size} 人），请再邀请或移除 1 名玩家（也可添加 1 名电脑玩家）后再开始` }
      }

      room.turnOrder = [...room.members.keys()]
      room.totalTurns = room.turnOrder.length * room.settings.roundsPerPlayer
      room.turnIndex = 0
      room.turnSeq = 0
      room.usedWords = new Set()
      room.result = null
      for (const m of room.members.values()) {
        m.score = 0
        m.correctCount = 0
        m.paintCount = 0
        m.ready = true
      }
      if (isChainMode(room)) {
        startChainGame(room)
        return { ok: true }
      }
      pushChat(room, { type: 'system', text: `游戏开始！共 ${room.totalTurns} 轮` })
      startTicker(room)
      startRound(room)
      return { ok: true }
    }

    case 'reroll_words': {
      if (room.phase !== 'choosing' || !room.turn) return { ok: false, error: '当前不是选词阶段' }
      if (room.turn.painterId !== playerId) return { ok: false, error: '只有画手可以刷新候选词' }
      if (room.turn.rerolled) return { ok: false, error: '本轮只能刷新一次候选词' }
      const exclude = new Set(room.turn.choices.map((c) => c.word))
      const pool = buildRerollPool(room, exclude)
      if (pool.length < 4) return { ok: false, error: '词库数量不足，无法刷新' }
      room.turn.choices = sample(pool, 4).map(toChoice)
      room.turn.rerolled = true
      room.turn.chooseEndAt = Date.now() + 15000
      broadcastState(room)
      return { ok: true }
    }

    case 'choose_word': {
      if (room.phase !== 'choosing') return { ok: false, error: '当前不是选词阶段' }
      const ok = chooseWord(room, playerId, String(body.word || ''))
      if (!ok) return { ok: false, error: '不能选择这个词' }
      return { ok: true }
    }

    case 'cancel_round': {
      if (room.phase !== 'drawing' || !room.turn) return { ok: false, error: '当前不在画画阶段' }
      if (room.turn.painterId !== playerId) return { ok: false, error: '只有画手可以取消本轮' }
      room.turn.canceled = true
      endRound(room, 'cancelled')
      return { ok: true }
    }

    case 'guess': {
      if (room.phase !== 'drawing') return { ok: false, error: '当前不在猜词阶段' }
      const t = room.turn
      if (!t) return { ok: false, error: '当前没有进行中的回合' }
      if (playerId === t.painterId) return { ok: false, error: '画手不能猜词' }
      if (t.guessed.some((g) => g.playerId === playerId)) {
        // 已猜对的玩家输入框自动变成聊天；如果又输入答案，用 ** 隐藏
        const msg = String(body.text == null ? '' : body.text).trim().slice(0, 50)
        if (!msg) return { ok: false, error: '内容不能为空' }
        pushChat(room, { type: 'chat', name: player.name, text: maskAnswerInText(msg, t.word) })
        broadcastState(room)
        return { ok: true }
      }
      const text = cleanName(body.text).slice(0, 20)
      if (!text) return { ok: false, error: '请输入猜测' }
      const now = Date.now()
      if (now - player.lastGuessAt < 250) return { ok: false, error: '不要太快哦' }
      player.lastGuessAt = now

      if (normText(text) === normText(t.word)) {
        recordCorrectGuess(room, playerId)
      } else {
        pushChat(room, { type: 'guess', name: player.name, text: maskAnswerInText(text, t.word) })
        broadcastState(room)
      }
      return { ok: true }
    }

    case 'chat': {
      const text = String(body.text == null ? '' : body.text).trim().slice(0, 50)
      if (!text) return { ok: false, error: '内容不能为空' }
      let outText = text
      if (room.phase === 'drawing' && room.turn) {
        if (playerId === room.turn.painterId) {
          const w = normText(room.turn.word)
          if (w && normText(text).includes(w)) {
            return { ok: false, error: '画手不能直接说出答案哦' }
          }
        } else {
          // 答题者在画画阶段的聊天：只要含答案里的字，就逐个用 * 隐藏
          outText = maskAnswerInText(text, room.turn.word)
        }
      }
      pushChat(room, { type: 'chat', name: player.name, text: outText })
      broadcastState(room)
      return { ok: true }
    }

    case 'stroke_start': {
      if (room.phase === 'chain') return handleChainStrokeStart(room, playerId, body)
      if (room.phase !== 'drawing' || !room.turn) return { ok: false, error: '当前不在画画阶段' }
      if (room.turn.painterId !== playerId) return { ok: false, error: '只有画手可以画' }
      if (room.pointCount > MAX_STROKE_POINTS) return { ok: false, error: '画布内容太多了，请清空或开始下一轮' }
      const strokeId = String(body.strokeId || genStrokeId())
      const color = /^#[0-9a-fA-F]{3,8}$/.test(String(body.color || '')) ? body.color : '#1f2a44'
      const w = typeof body.w === 'number' && isFinite(body.w) ? clamp(body.w, 0.001, 0.1) : 0.01
      if (room.strokes.some((s) => s.id === strokeId)) return { ok: true }
      const stroke = { id: strokeId, color, w, eraser: !!body.eraser, points: [] }
      // 起笔时可以直接带上第一个点，减少一次请求
      const rawFirst = Array.isArray(body.points) ? body.points.slice(0, 100) : []
      const firstPoints = []
      for (const p of rawFirst) {
        if (!p) continue
        firstPoints.push({ x: clamp01(Number(p.x)), y: clamp01(Number(p.y)) })
      }
      if (room.pointCount + firstPoints.length <= MAX_STROKE_POINTS) {
        stroke.points = firstPoints
        room.pointCount += firstPoints.length
      }
      room.strokes.push(stroke)
      broadcastStrokeStart(room, stroke)
      if (stroke.points.length) broadcastStrokePoints(room, stroke.id, stroke.points)
      return { ok: true }
    }

    case 'stroke_points': {
      if (room.phase === 'chain') return handleChainStrokePoints(room, playerId, body)
      if (room.phase !== 'drawing' || !room.turn) return { ok: false, error: '当前不在画画阶段' }
      if (room.turn.painterId !== playerId) return { ok: false, error: '只有画手可以画' }
      const stroke = room.strokes.find((s) => s.id === body.strokeId)
      if (!stroke) return { ok: false, error: '笔画不存在' }
      const raw = Array.isArray(body.points) ? body.points.slice(0, 100) : []
      if (!raw.length) return { ok: true }
      if (room.pointCount + raw.length > MAX_STROKE_POINTS) return { ok: false, error: '画布内容太多了，请清空或开始下一轮' }
      const points = []
      for (const p of raw) {
        if (!p) continue
        points.push({ x: clamp01(Number(p.x)), y: clamp01(Number(p.y)) })
      }
      if (!points.length) return { ok: true }
      stroke.points.push(...points)
      room.pointCount += points.length
      broadcastStrokePoints(room, stroke.id, points)
      return { ok: true }
    }

    case 'stroke_end': {
      if (room.phase === 'chain') return handleChainStrokeEnd(room, playerId, body)
      if (room.phase !== 'drawing' || !room.turn) return { ok: false, error: '当前不在画画阶段' }
      if (room.turn.painterId !== playerId) return { ok: false, error: '只有画手可以画' }
      broadcastStrokeEnd(room, String(body.strokeId || ''))
      return { ok: true }
    }

    case 'undo': {
      if (room.phase === 'chain') return handleChainUndo(room, playerId)
      if (room.phase !== 'drawing' || !room.turn) return { ok: false, error: '当前不在画画阶段' }
      if (room.turn.painterId !== playerId) return { ok: false, error: '只有画手可以撤销' }
      if (!room.strokes.length) return { ok: true }
      const removed = room.strokes.pop()
      room.pointCount = Math.max(0, room.pointCount - removed.points.length)
      broadcast(room, 'canvas_sync', { strokes: room.strokes })
      return { ok: true }
    }

    case 'clear_canvas': {
      if (room.phase === 'chain') return handleChainClear(room, playerId)
      if (room.phase !== 'drawing' || !room.turn) return { ok: false, error: '当前不在画画阶段' }
      if (room.turn.painterId !== playerId) return { ok: false, error: '只有画手可以清空' }
      room.strokes = []
      room.pointCount = 0
      broadcast(room, 'canvas_sync', { strokes: [] })
      return { ok: true }
    }

    case 'play_again': {
      const chainReveal = isChainMode(room) && room.phase === 'chain' && room.chain && room.chain.phase === 'reveal'
      if (room.phase !== 'ended' && !chainReveal) return { ok: false, error: '游戏尚未结束' }
      if (playerId !== room.hostId) return { ok: false, error: '只有房主可以开始新的一局' }
      stopTicker(room)
      for (const m of room.members.values()) {
        m.score = 0
        m.correctCount = 0
        m.paintCount = 0
        m.ready = m.isBot || m.id === room.hostId
      }
      if (room.chain) clearChainTimers(room.chain)
      room.chain = null
      room.phase = 'lobby'
      room.turn = null
      room.result = null
      room.turnOrder = []
      room.totalTurns = 0
      room.turnIndex = 0
      room.strokes = []
      room.pointCount = 0
      room.usedWords = new Set()
      pushChat(room, { type: 'system', text: '房主开始了新的一局，请准备' })
      broadcastState(room)
      return { ok: true }
    }

    case 'chain_reroll':
      return chainReroll(room, playerId)

    case 'chain_write_word':
      return chainWriteWord(room, playerId, body.word)

    case 'chain_choose_word': {
      if (!room.chain || room.chain.phase !== 'choosing') return { ok: false, error: '当前不是选词阶段' }
      const ok = chainChoose(room, playerId, String(body.word || ''))
      return ok ? { ok: true } : { ok: false, error: '不能选择这个词' }
    }

    case 'chain_submit_draw':
      return chainSubmitDraw(room, playerId)

    case 'chain_submit_guess':
      return chainSubmitGuess(room, playerId, body.text)

    case 'set_chain_reveal_mode': {
      const ch = room.chain
      if (!ch || ch.phase !== 'reveal') return { ok: false, error: '当前不是展示阶段' }
      if (playerId !== room.hostId) return { ok: false, error: '只有房主可以切换展示方式' }
      const mode = body.mode === 'sequential' ? 'sequential' : body.mode === 'all' ? 'all' : ''
      if (!mode) return { ok: false, error: '无效的展示方式' }
      const atSequentialSummary = ch.revealMode === 'sequential' && ch.revealIndex >= ch.chains.length
      if (mode === ch.revealMode && !(mode === 'sequential' && atSequentialSummary)) {
        if (mode === 'sequential' && ch.revealIndex < ch.chains.length) startTicker(room)
        return { ok: true }
      }
      ch.revealMode = mode
      ch.revealIndex = 0
      ch.revealDone = new Set()
      if (mode === 'sequential') {
        ch.phaseEndAt = Date.now() + CHAIN_REVEAL_MS
        startTicker(room)
      } else {
        ch.phaseEndAt = 0
        stopTicker(room)
      }
      broadcastState(room)
      return { ok: true }
    }

    case 'chain_reveal_done': {
      const ch = room.chain
      if (!ch || ch.phase !== 'reveal' || ch.revealMode !== 'sequential' || ch.revealIndex >= ch.chains.length) {
        return { ok: false, error: '当前不在逐条展示阶段' }
      }
      const humanIds = [...room.members.values()].filter((m) => !m.isBot).map((m) => m.id)
      if (!humanIds.includes(playerId)) return { ok: false, error: '电脑玩家无需评价' }
      if (ch.revealDone instanceof Set && ch.revealDone.has(playerId)) return { ok: true }
      if (!(ch.revealDone instanceof Set)) ch.revealDone = new Set()
      ch.revealDone.add(playerId)
      if (humanIds.every((id) => ch.revealDone.has(id))) {
        advanceChainReveal(room)
      } else {
        broadcastState(room)
      }
      return { ok: true }
    }

    case 'rate_round': {
      if (room.phase !== 'roundEnd' || !room.turn) return { ok: false, error: '当前不是展示阶段' }
      const kind = body.kind === 'flower' ? 'flower' : body.kind === 'egg' ? 'egg' : ''
      if (!kind) return { ok: false, error: '无效的评价类型' }
      if (!room.turn.ratings) room.turn.ratings = { flower: 0, egg: 0 }
      room.turn.ratings[kind]++
      const rating = room.turn.ratings
      broadcast(room, 'rating', {
        scope: 'round',
        roundId: room.turn.id,
        kind,
        flower: rating.flower,
        egg: rating.egg,
        fromName: nameOf(room, playerId)
      })
      return { ok: true, flower: rating.flower, egg: rating.egg }
    }

    case 'rate_chain': {
      const ch = room.chain
      if (!ch || ch.phase !== 'reveal') return { ok: false, error: '当前不是展示阶段' }
      const chain = ch.chains.find((c) => c.id === String(body.chainId || ''))
      if (!chain) return { ok: false, error: '没有找到这条链' }
      const kind = body.kind === 'flower' ? 'flower' : body.kind === 'egg' ? 'egg' : ''
      if (!kind) return { ok: false, error: '无效的评价类型' }
      if (!chain.ratings) chain.ratings = { flower: 0, egg: 0 }
      chain.ratings[kind]++
      const rev = ch.reveal && Array.isArray(ch.reveal.chains) ? ch.reveal.chains.find((c) => c.id === chain.id) : null
      if (rev) rev.ratings = { flower: chain.ratings.flower, egg: chain.ratings.egg }
      broadcast(room, 'rating', {
        scope: 'chain',
        chainId: chain.id,
        kind,
        flower: chain.ratings.flower,
        egg: chain.ratings.egg,
        fromName: nameOf(room, playerId)
      })
      return { ok: true, flower: chain.ratings.flower, egg: chain.ratings.egg }
    }

    default:
      return { ok: false, error: '未知操作' }
  }
}

// ===================== HTTP =====================

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', (c) => {
      size += c.length
      if (size > 1024 * 1024) {
        reject(new Error('请求过大'))
        req.destroy()
        return
      }
      chunks.push(c)
    })
    req.on('end', () => {
      if (!chunks.length) return resolve({})
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')))
      } catch (e) {
        reject(new Error('JSON 格式错误'))
      }
    })
    req.on('error', reject)
  })
}

function handleEvents(req, res, url) {
  const roomId = String(url.searchParams.get('roomId') || '').toUpperCase()
  const playerId = String(url.searchParams.get('playerId') || '')
  const room = rooms.get(roomId)
  const member = room && room.members.get(playerId)

  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    'Connection': 'keep-alive',
    'X-Accel-Buffering': 'no'
  })
  res.write('retry: 1500\n\n')

  if (!room || !member) {
    res.write(`event: bad_session\ndata: ${JSON.stringify({ error: '房间不存在或你已不在房间中' })}\n\n`)
    res.end()
    return
  }

  const old = connections.get(playerId)
  if (old && old.res !== res) {
    try { old.res.end() } catch (e) {}
  }

  const conn = { res, roomId: room.id, playerId }
  connections.set(playerId, conn)
  member.connected = true
  if (member.removeTimer) {
    clearTimeout(member.removeTimer)
    member.removeTimer = null
  }

  writeSSE(conn, 'state', playerState(room, playerId))
  if (room.turn && (room.phase === 'drawing' || room.phase === 'roundEnd')) {
    writeSSE(conn, 'canvas_sync', { strokes: room.strokes })
  }
  broadcastState(room)

  req.on('close', () => {
    if (connections.get(playerId) !== conn) return
    connections.delete(playerId)
    const r = rooms.get(roomId)
    const m = r && r.members.get(playerId)
    if (!r || !m) return
    m.connected = false
    if (r.hostId === playerId) transferHost(r, playerId)
    if (r.turn && r.turn.painterId === playerId) schedulePainterDisconnect(r, playerId)
    broadcastState(r)
    if (m.removeTimer) clearTimeout(m.removeTimer)
    m.removeTimer = setTimeout(() => {
      const r2 = rooms.get(roomId)
      if (!r2) return
      const m2 = r2.members.get(playerId)
      if (m2 && !m2.connected) leaveRoom(r2, playerId, { explicit: false })
    }, DISCONNECT_GRACE_MS)
  })
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2'
}

function serveStatic(res, pathname) {
  let rel = pathname === '/' ? '/index.html' : pathname
  try { rel = decodeURIComponent(rel) } catch (e) {}
  const filePath = path.resolve(PUBLIC_DIR, '.' + rel)
  const root = path.resolve(PUBLIC_DIR) + path.sep
  if (!filePath.startsWith(root) && filePath !== path.resolve(PUBLIC_DIR, 'index.html')) {
    res.writeHead(403)
    res.end('Forbidden')
    return
  }
  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
      res.end('404 Not Found')
      return
    }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream',
      'Cache-Control': 'no-cache'
    })
    res.end(data)
  })
}

function roomList() {
  return [...rooms.values()]
    .filter((r) => r.phase === 'lobby')
    .map((r) => ({
      id: r.id,
      hostName: nameOf(r, r.hostId),
      players: r.members.size,
      maxPlayers: r.settings.maxPlayers,
      roundTime: r.settings.roundTime,
      roundsPerPlayer: r.settings.roundsPerPlayer,
      difficulty: r.settings.difficulty,
      mode: r.settings.mode,
      chainRounds: r.settings.chainRounds
    }))
    .filter((r) => r.players > 0)
}

const server = http.createServer(async (req, res) => {
  try {
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('Referrer-Policy', 'same-origin')
    res.setHeader('X-Frame-Options', 'SAMEORIGIN')

    const url = new URL(req.url || '/', 'http://localhost')
    const pathname = url.pathname

    if (pathname === '/healthz' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' })
      res.end('ok')
      return
    }

    if (pathname === '/events' && req.method === 'GET') {
      handleEvents(req, res, url)
      return
    }

    if (pathname === '/api/info' && req.method === 'GET') {
      const publicRequest = isPublicRequest(req)
      const origin = requestOrigin(req)
      const publicUrl = PUBLIC_URL || (publicRequest ? origin : '')
      json(res, {
        ok: true,
        port: PORT,
        ips: publicRequest ? [] : getIps(),
        ipList: publicRequest ? [] : getIpList(),
        hostname: publicRequest ? '' : os.hostname(),
        isPublic: publicRequest,
        publicUrl
      })
      return
    }

    if (pathname === '/api/rooms' && req.method === 'GET') {
      json(res, { ok: true, rooms: roomList() })
      return
    }

    if (pathname === '/api/create' && req.method === 'POST') {
      const body = await readBody(req)
      const pid = String(body.playerId || '') || genId('p')
      const oldRoomId = playerRoom.get(pid)
      if (oldRoomId && rooms.has(oldRoomId)) leaveRoom(rooms.get(oldRoomId), pid, { explicit: true })
      const name = cleanName(body.name)
      const room = createRoomData(pid, name)
      const saved = hostCustomWords.get(pid)
      if (saved && saved.length) room.customWords = saved.map((x) => ({ ...x }))
      rooms.set(room.id, room)
      playerRoom.set(pid, room.id)
      json(res, { ok: true, roomId: room.id, playerId: pid, name })
      return
    }

    if (pathname === '/api/join' && req.method === 'POST') {
      const body = await readBody(req)
      const roomId = String(body.roomId || '').trim().toUpperCase()
      const room = rooms.get(roomId)
      if (!room) { json(res, { ok: false, error: '房间不存在' }); return }
      let pid = String(body.playerId || '') || genId('p')
      const existing = room.members.get(pid)
      if (existing) {
        // 断线重连 / 刷新页面，直接恢复
        json(res, { ok: true, roomId: room.id, playerId: pid, name: existing.name })
        return
      }
      if (room.phase !== 'lobby') {
        json(res, { ok: false, error: '游戏已开始，无法加入' })
        return
      }
      if (room.members.size >= room.settings.maxPlayers) {
        json(res, { ok: false, error: '房间已满（最多 12 人）' })
        return
      }
      const oldRoomId = playerRoom.get(pid)
      if (oldRoomId && oldRoomId !== room.id && rooms.has(oldRoomId)) {
        leaveRoom(rooms.get(oldRoomId), pid, { explicit: true })
      }
      const name = cleanName(body.name)
      room.members.set(pid, makePlayer(pid, name, { ready: false }))
      playerRoom.set(pid, room.id)
      pushChat(room, { type: 'system', text: `${name} 加入了房间` })
      broadcastState(room)
      json(res, { ok: true, roomId: room.id, playerId: pid, name })
      return
    }

    if (pathname === '/api/action' && req.method === 'POST') {
      const body = await readBody(req)
      const result = handleAction(body)
      json(res, result)
      return
    }

    if (req.method === 'GET') {
      serveStatic(res, pathname)
      return
    }

    res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' })
    res.end('Method Not Allowed')
  } catch (e) {
    console.error('[server error]', e)
    if (!res.headersSent) json(res, { ok: false, error: '服务器内部错误' }, 500)
    else { try { res.end() } catch (err) {} }
  }
})

// SSE 心跳 + 房间清理
setInterval(() => {
  for (const conn of connections.values()) {
    if (conn.res && !conn.res.writableEnded) {
      try { conn.res.write(': ping\n\n') } catch (e) {}
    }
  }
}, 15000)

setInterval(() => {
  const now = Date.now()
  for (const room of [...rooms.values()]) {
    if (room.members.size === 0) {
      deleteRoom(room, '房间已关闭')
      continue
    }
    if (now - room.lastActivity > ROOM_IDLE_MS) {
      let anyConnected = false
      for (const m of room.members.values()) {
        if (!m.isBot && m.connected) { anyConnected = true; break }
      }
      if (!anyConnected) deleteRoom(room, '房间长时间无人，已关闭')
    }
  }
}, 60000)

server.listen(PORT, HOST, () => {
  const ipList = getIpList()
  console.log('')
  console.log('  🎨 你画我猜 · 联机版 已启动')
  console.log('  ------------------------------------------')
  console.log(`  监听地址：   ${HOST}:${PORT}`)
  console.log(`  本机访问：   http://localhost:${PORT}`)
  for (const ip of ipList) console.log(`  局域网访问： http://${ip.address}:${PORT}  (${ip.name})`)
  if (PUBLIC_URL) console.log(`  公网地址：   ${PUBLIC_URL}`)
  console.log('  ------------------------------------------')
  console.log(`  房间上限：${MAX_PLAYERS} 人 · 按 Ctrl+C 停止`)
  console.log('')

  if (process.platform === 'win32' && process.env.NO_OPEN !== '1' && !PUBLIC_URL) {
    try {
      require('child_process').exec(`start "" "http://localhost:${PORT}"`)
    } catch (e) {}
  }
})

function shutdown(signal) {
  console.log(`\n收到 ${signal}，正在关闭服务...`)
  for (const conn of connections.values()) {
    try { conn.res.end() } catch (e) {}
  }
  connections.clear()
  server.close(() => process.exit(0))
  setTimeout(() => process.exit(0), 5000).unref()
}

process.on('SIGTERM', () => shutdown('SIGTERM'))
process.on('SIGINT', () => shutdown('SIGINT'))
