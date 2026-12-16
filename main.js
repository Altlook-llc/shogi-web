// 詰将棋のページ。盤と持ち駒を描き、タップを手にして Worker の .NET に渡す。
// 指せる手の判定はすべて .NET 側（アプリと同じルール）。ここは見た目と操作だけ。

const PIECE_FILE = {
  Pawn: 'fuhyo', Lance: 'kyosha', Knight: 'keima', Silver: 'ginsho', Gold: 'kinsho',
  Bishop: 'kakugyo', Rook: 'hisha', King: 'osho',
  PromotedPawn: 'tokin', PromotedLance: 'anzu', PromotedKnight: 'kei', PromotedSilver: 'zen',
  Horse: 'ryuma', Dragon: 'ryuo',
};
const HAND_ORDER = ['Rook', 'Bishop', 'Gold', 'Silver', 'Knight', 'Lance', 'Pawn'];
const PIECE_NAME = {
  Pawn: '歩', Lance: '香車', Knight: '桂馬', Silver: '銀', Gold: '金', Bishop: '角', Rook: '飛車', King: '玉',
  PromotedPawn: 'と金', PromotedLance: '成香', PromotedKnight: '成桂', PromotedSilver: '成銀', Horse: '馬', Dragon: '龍',
};
const DEFENDER_DELAY_MS = 350;
const ANSWER_STEP_MS = 700;

const canvas = document.getElementById('board');
const ctx = canvas.getContext('2d');
const messageEl = document.getElementById('message');
const loadingEl = document.getElementById('loading');
const buttons = {
  undo: document.getElementById('undo'),
  restart: document.getElementById('restart'),
  hint: document.getElementById('hint'),
  answer: document.getElementById('answer'),
};

// ---------------------------------------------------------------- Worker とのやり取り

const worker = new Worker('worker.js', { type: 'module' });
let nextId = 1;
const pending = new Map();
worker.onmessage = (event) => {
  const { id, result, error, ms } = event.data;
  const entry = pending.get(id);
  pending.delete(id);
  if (error) entry.reject(new Error(error));
  else entry.resolve({ result, ms });
};

function call(fn, ...args) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    worker.postMessage({ id, fn, args });
  });
}

async function callState(fn, ...args) {
  const { result, ms } = await call(fn, ...args);
  const data = JSON.parse(result);
  data.callMs = ms;
  return data;
}

// ---------------------------------------------------------------- 駒の画像

const images = new Map();
function pieceImage(type, owner) {
  const name = owner === 'defender'
    ? (type === 'King' ? 'k_CPU_gyokusho' : `k_CPU_${PIECE_FILE[type]}`)
    : `k_${PIECE_FILE[type]}`;
  if (!images.has(name)) {
    const img = new Image();
    img.src = `pieces/${name}.svg`;
    img.onload = () => draw();
    images.set(name, img);
  }
  return images.get(name);
}

// ---------------------------------------------------------------- 状態

// 問題番号: /q/12/ の形（ビラの QR）か ?q=12。無ければ 1 問目
const params = new URLSearchParams(location.search);
const pathMatch = location.pathname.match(/\/q\/(\d+)/);
const number = Math.max(1, parseInt(pathMatch ? pathMatch[1] : (params.get('q') || '1'), 10) || 1);
const index = number - 1;
let total = 0;

let state = null;
let selected = null; // { cell: id } または { drop: type }
let hint = null;
let busy = false;
let answerTimer = 0;
let cellRects = new Map();
let pendingPromotion = null;
let flash = '';

// 共有用の記録: 開いてから詰ませるまでの時間（画面を見ていない間は数えない）、ヒントの回数、答えを見たか
const record = { activeMs: 0, since: 0, hints: 0, answered: false, solvedMs: null, initial: null };

function elapsedMs() {
  return record.activeMs + (record.since ? performance.now() - record.since : 0);
}

function pauseClock() {
  if (record.since) {
    record.activeMs += performance.now() - record.since;
    record.since = 0;
  }
}

function resumeClock() {
  if (!record.since && record.solvedMs === null && record.initial) record.since = performance.now();
}

document.addEventListener('visibilitychange', () => {
  if (document.hidden) pauseClock();
  else resumeClock();
});

/** 解けた瞬間の記録（最初に解いたときだけ）。 */
function noteSolved() {
  if (record.solvedMs !== null || !state || state.status !== 'solved') return;
  pauseClock();
  record.solvedMs = record.activeMs;
}

function targets() {
  if (!state || !selected) return [];
  return state.checks.filter((a) => selected.drop
    ? a.drop === selected.drop
    : a.drop === '' && a.from === selected.cell);
}

// ---------------------------------------------------------------- 描画

const COLOR_NAMES = ['--board', '--board-line', '--legal', '--last', '--selected', '--check', '--accent', '--bg', '--ink', '--muted'];
function colors() {
  const css = getComputedStyle(document.documentElement);
  return Object.fromEntries(COLOR_NAMES.map((n) => [n, css.getPropertyValue(n).trim()]));
}

/** 盤の大きさ（マス目の数）。マスの位置と大きさは描画用の情報で、指し手の判定には使わない。 */
function boardGrid(st) {
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (const c of st.cells) {
    minX = Math.min(minX, c.x0); maxX = Math.max(maxX, c.x1);
    minY = Math.min(minY, c.y0); maxY = Math.max(maxY, c.y1);
  }
  return { minX, minY, cols: maxX - minX + 1, rows: maxY - minY + 1 };
}

const CELL_ASPECT = 1.1; // マスの縦 / 横

/** 盤の高さ（幅 width で描くとき）。 */
function boardHeight(st, width) {
  const g = boardGrid(st);
  return (width / g.cols) * CELL_ASPECT * g.rows;
}

/**
 * 盤を (ox, oy) から幅 width で描く。marks は印（行き先・ヒント・選択・直前の手）。
 * 画面の盤と共有用の画像の両方で使う。マスの画面上の四角を返す（タップの判定用）。
 */
function paintBoard(g2, st, ox, oy, width, marks) {
  const G = boardGrid(st);
  const unitW = width / G.cols;
  const unitH = unitW * CELL_ASPECT;
  const height = unitH * G.rows;
  const C = colors();
  const lineScale = Math.max(1, width / 360);
  g2.fillStyle = C['--board'];
  g2.fillRect(ox, oy, width, height);

  const targetIds = marks.targetIds || new Set();
  const hintIds = marks.hintIds || new Set();
  const rects = new Map();
  const pieceSize = Math.min(unitW, unitH) * 0.92;

  for (const c of st.cells) {
    const x = ox + (c.x0 - G.minX) * unitW;
    const y = oy + (c.y0 - G.minY) * unitH;
    const w = (c.x1 - c.x0 + 1) * unitW;
    const h = (c.y1 - c.y0 + 1) * unitH;
    rects.set(c.id, { x, y, w, h });

    let fill = '';
    if (marks.lastMove && (c.id === st.lastTo || c.id === st.lastFrom)) fill = C['--last'];
    if (hintIds.has(c.id)) fill = C['--selected'];
    if (marks.selectedCell === c.id) fill = C['--selected'];
    if (marks.check && c.inCheck) fill = C['--check'];
    if (fill) {
      g2.fillStyle = fill;
      g2.fillRect(x, y, w, h);
    }

    g2.strokeStyle = C['--board-line'];
    g2.lineWidth = lineScale;
    g2.strokeRect(x + lineScale / 2, y + lineScale / 2, w - lineScale, h - lineScale);

    if (targetIds.has(c.id)) {
      g2.fillStyle = C['--legal'];
      g2.beginPath();
      g2.arc(x + w / 2, y + h / 2, Math.min(w, h) * 0.18, 0, Math.PI * 2);
      g2.fill();
    }

    if (c.piece) {
      const img = pieceImage(c.piece, c.owner);
      if (img.complete && img.naturalWidth > 0) {
        const ph = pieceSize;
        const pw = ph * (img.naturalWidth / img.naturalHeight);
        // 玉方の駒は相手側から見た向き（逆さ）にする
        g2.save();
        g2.translate(x + w / 2, y + h / 2);
        if (c.owner === 'defender') g2.rotate(Math.PI);
        g2.drawImage(img, -pw / 2, -ph / 2, pw, ph);
        g2.restore();
      }
      if (targetIds.has(c.id)) {
        g2.strokeStyle = C['--accent'];
        g2.lineWidth = 3 * lineScale;
        g2.strokeRect(x + 2, y + 2, w - 4, h - 4);
      }
    }
  }

  g2.strokeStyle = C['--board-line'];
  g2.lineWidth = 2 * lineScale;
  g2.strokeRect(ox + lineScale, oy + lineScale, width - 2 * lineScale, height - 2 * lineScale);
  return rects;
}

function draw() {
  if (!state || !state.cells) return;
  const width = canvas.clientWidth;
  const height = boardHeight(state, width);
  const dpr = window.devicePixelRatio || 1;
  canvas.style.height = `${height}px`;
  canvas.width = Math.round(width * dpr);
  canvas.height = Math.round(height * dpr);
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  cellRects = paintBoard(ctx, state, 0, 0, width, {
    targetIds: new Set(targets().map((a) => a.to)),
    hintIds: hint ? new Set([hint.from, hint.to].filter(Boolean)) : new Set(),
    selectedCell: selected && selected.cell,
    lastMove: true,
    check: true,
  });
}

function renderHand(el, side) {
  // 見出しの行と駒の行に分け、駒の数が変わっても高さが変わらない（盤が上下にずれない）ようにする
  el.textContent = '';
  const label = document.createElement('div');
  label.className = 'label';
  label.textContent = side === 'attacker' ? 'あなたの持ち駒' : '玉方の持ち駒（盤と攻め方にない駒は全部）';
  el.appendChild(label);
  const row = document.createElement('div');
  row.className = 'hand-pieces';
  el.appendChild(row);
  const hand = state.hands[side] || {};
  const types = HAND_ORDER.filter((t) => hand[t] > 0);
  if (types.length === 0) {
    const none = document.createElement('span');
    none.className = 'label';
    none.textContent = 'なし';
    row.appendChild(none);
  }
  for (const type of types) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'hand-piece';
    if (side === 'attacker' && selected && selected.drop === type) button.classList.add('selected');
    if (side === 'attacker' && hint && hint.drop === type) button.classList.add('hint');
    const img = document.createElement('img');
    img.alt = type;
    img.src = pieceImage(type, side).src;
    button.appendChild(img);
    if (hand[type] > 1) {
      const count = document.createElement('span');
      count.className = 'count';
      count.textContent = hand[type];
      button.appendChild(count);
    }
    if (side === 'attacker') button.addEventListener('click', () => onHandTap(type));
    else button.disabled = true;
    row.appendChild(button);
  }
}

function statusMessage() {
  if (flash) return flash;
  switch (state.status) {
    case 'solved':
      return record.solvedMs !== null && !record.answered
        ? `正解！ 詰みました（${formatTime(record.solvedMs)}・${hintLabel()}）`
        : '正解！ 詰みました';
    case 'wrong': return '詰みませんでした。\n「一手戻る」か「最初から」でもう一度';
    case 'answer': return '答えを再生しています';
    case 'answer_done': return 'これが答えの手順です';
    default:
      if (busy) return '玉方が考えています…';
      if (hint) return hintText();
      if (state.turn === 'defender') return '';
      return selected ? '王手になる先を選んでください' : '王手をかける駒を選んでください';
  }
}

function hintText() {
  const n = hint.ply;
  if (hint.drop) return `ヒント（${n}手目）: 持ち駒の${PIECE_NAME[hint.drop]}を、光っているマスに打ちます`;
  const cell = state.cells.find((c) => c.id === hint.from);
  const name = cell && cell.piece ? PIECE_NAME[cell.piece] : '駒';
  return `ヒント（${n}手目）: 光っている${name}を、光っているマスへ${hint.promote ? '動かして成ります' : '動かします'}`;
}

function render() {
  if (!state || !state.cells) return;
  document.getElementById('number').textContent = `第 ${number} 問`;
  document.title = `第${number}問 ${state.length}手詰め | ぐちゃぐちゃ将棋`;
  document.getElementById('length').textContent = `${state.length}手詰め`;
  document.getElementById('remaining').textContent = state.status === 'playing' ? `残り ${state.remaining} 手` : '';
  renderHand(document.getElementById('defender-hand'), 'defender');
  renderHand(document.getElementById('attacker-hand'), 'attacker');
  messageEl.textContent = statusMessage();
  messageEl.classList.toggle('solved', state.status === 'solved');
  const answering = state.status === 'answer' || state.status === 'answer_done';
  buttons.undo.disabled = busy || answering || !state.canUndo;
  buttons.restart.disabled = busy;
  buttons.hint.disabled = busy || state.status !== 'playing' || state.turn !== 'attacker';
  buttons.answer.disabled = busy || answering;
  // 解けた（答えを見た）ら次の問題へ
  const next = document.getElementById('next');
  const done = state.status === 'solved' || state.status === 'answer_done';
  next.hidden = !(done && number < total);
  next.href = `q/${number + 1}/`;
  // 自分で解けたら（答えを見ていなければ）結果を共有できる
  document.getElementById('share').hidden = !(state.status === 'solved' && record.solvedMs !== null && !record.answered);
  document.getElementById('share-native').hidden = !navigator.share;
  draw();
}

function showFlash(text) {
  flash = text;
  render();
  setTimeout(() => { if (flash === text) { flash = ''; render(); } }, 2500);
}

// ---------------------------------------------------------------- 操作

function canPlay() {
  return state && !busy && state.status === 'playing' && state.turn === 'attacker';
}

function onHandTap(type) {
  if (!canPlay()) return;
  hint = null;
  selected = selected && selected.drop === type ? null : { drop: type };
  if (selected && targets().length === 0) {
    selected = null;
    showFlash('その駒を打っても王手になりません');
    return;
  }
  render();
}

function cellAt(px, py) {
  for (const [id, r] of cellRects) {
    if (px >= r.x && px < r.x + r.w && py >= r.y && py < r.y + r.h) return id;
  }
  return null;
}

canvas.addEventListener('click', (event) => {
  if (!canPlay()) return;
  const rect = canvas.getBoundingClientRect();
  const id = cellAt(event.clientX - rect.left, event.clientY - rect.top);
  if (!id) return;
  hint = null;
  const moves = targets().filter((a) => a.to === id);
  if (moves.length > 0) {
    if (moves.length === 1) {
      playAction(moves[0]);
    } else {
      // 成っても成らなくても王手になる: 選んでもらう
      pendingPromotion = moves;
      document.getElementById('promote').hidden = false;
    }
    return;
  }

  const cell = state.cells.find((c) => c.id === id);
  if (cell && cell.piece && cell.owner === 'attacker') {
    if (selected && selected.cell === id) {
      selected = null;
    } else {
      selected = { cell: id };
      if (targets().length === 0) {
        selected = null;
        showFlash('その駒では王手をかけられません');
        return;
      }
    }
  } else {
    selected = null;
  }
  render();
});

function resolvePromotion(promote) {
  document.getElementById('promote').hidden = true;
  const moves = pendingPromotion || [];
  pendingPromotion = null;
  const move = moves.find((a) => a.promote === promote);
  if (move) playAction(move);
}
document.getElementById('promote-yes').addEventListener('click', () => resolvePromotion(true));
document.getElementById('promote-no').addEventListener('click', () => resolvePromotion(false));

async function playAction(action) {
  selected = null;
  const next = await callState('Play', action.from, action.to, action.promote, action.drop);
  if (next.error) {
    showFlash(next.error);
    return;
  }
  state = next;
  noteSolved();
  render();
  await defenderTurn();
}

async function defenderTurn() {
  if (state.status !== 'playing' || state.turn !== 'defender') return;
  busy = true;
  render();
  await new Promise((r) => setTimeout(r, DEFENDER_DELAY_MS));
  const next = await callState('DefenderMove');
  busy = false;
  state = next;
  if (next.thinkMs > 0) console.log(`玉方の読み: ${next.thinkMs} ms`);
  render();
}

buttons.undo.addEventListener('click', async () => {
  if (busy) return;
  selected = null; hint = null;
  state = await callState('Undo');
  render();
});

buttons.restart.addEventListener('click', () => start(false));

buttons.hint.addEventListener('click', async () => {
  if (!canPlay()) return;
  const { result } = await call('Hint');
  const data = JSON.parse(result);
  if (data.offLine) {
    showFlash('答えの手順から外れています。\n「一手戻る」でやり直してみよう');
    return;
  }
  if (!data.hint) return;
  selected = null;
  hint = { ...data.hint, ply: data.ply };
  record.hints++;
  render();
});

buttons.answer.addEventListener('click', () => {
  if (record.solvedMs === null) record.answered = true;
  start(true);
});

async function start(answer) {
  clearTimeout(answerTimer);
  selected = null; hint = null; flash = '';
  busy = false;
  const next = await callState('Start', index, answer);
  if (next.error) {
    loadingEl.textContent = next.error;
    loadingEl.hidden = false;
    return;
  }
  state = next;
  if (!answer && !record.initial) {
    // 最初の局面（共有画像に使う。詰んだ盤は答えが分かってしまうので使わない）
    record.initial = next;
    resumeClock();
  }
  loadingEl.hidden = true;
  loadingEl.style.display = 'none';
  render();
  if (answer) stepAnswer();
}

function stepAnswer() {
  answerTimer = setTimeout(async () => {
    state = await callState('AnswerStep');
    render();
    if (state.status === 'answer') stepAnswer();
  }, ANSWER_STEP_MS);
}

window.addEventListener('resize', draw);

// 確認用（?debug のときだけ）: 局面とマスの画面上の位置を見られるようにする
if (params.has('debug')) {
  window.__tsume = { state: () => state, cellRects: () => cellRects, record, card: () => shareCard().toDataURL('image/png'), text: () => shareText() };
}

// ---------------------------------------------------------------- 結果の共有

const SITE_NAME = 'ぐちゃぐちゃ将棋';

function formatTime(ms) {
  const sec = Math.max(1, Math.round(ms / 1000));
  const m = Math.floor(sec / 60);
  return m > 0 ? `${m}分${sec % 60}秒` : `${sec}秒`;
}

function hintLabel() {
  return record.hints > 0 ? `ヒント${record.hints}回` : 'ヒントなし';
}

function shareUrl() {
  return `${location.origin}/q/${number}/?from=share`;
}

function shareText() {
  return `${SITE_NAME}の詰将棋 第${number}問（${state.length}手詰め）を${formatTime(record.solvedMs)}で解いた！ ${hintLabel()}\n#${SITE_NAME} #詰将棋`;
}

/** 共有用の画像（4:5 の縦長）。問題の最初の局面に、番号・手数・解いた時間を重ねる。 */
function shareCard() {
  const W = 1080, H = 1350;
  const card = document.createElement('canvas');
  card.width = W;
  card.height = H;
  const g = card.getContext('2d');
  const C = colors();
  const font = (weight, size) => `${weight} ${size}px "Hiragino Sans", "Noto Sans JP", "Yu Gothic", sans-serif`;
  g.fillStyle = C['--bg'];
  g.fillRect(0, 0, W, H);
  g.textAlign = 'center';
  g.textBaseline = 'alphabetic';

  g.fillStyle = C['--muted'];
  g.font = font(700, 40);
  g.fillText(`${SITE_NAME} 詰将棋`, W / 2, 90);
  g.fillStyle = C['--ink'];
  g.font = font(800, 76);
  g.fillText(`第${number}問・${state.length}手詰め`, W / 2, 190);
  g.fillStyle = C['--accent'];
  g.font = font(800, 60);
  g.fillText(`${formatTime(record.solvedMs)}で解いた！`, W / 2, 280);
  g.fillStyle = C['--muted'];
  g.font = font(500, 36);
  g.fillText(hintLabel(), W / 2, 335);

  // 盤（最初の局面）。盤全体だと駒が小さくなるので、駒のまわり（2 マス分の余白つき）を切り出して大きく描く
  const st = record.initial;
  const top = 380, bottom = H - 230, maxW = W - 120;
  const G = boardGrid(st);
  let cx0 = Infinity, cx1 = -Infinity, cy0 = Infinity, cy1 = -Infinity;
  for (const c of st.cells) {
    if (!c.piece) continue;
    cx0 = Math.min(cx0, c.x0); cx1 = Math.max(cx1, c.x1);
    cy0 = Math.min(cy0, c.y0); cy1 = Math.max(cy1, c.y1);
  }
  const MARGIN = 2, MIN_SPAN = 7;
  const span = (lo, hi, min, max) => {
    lo = Math.max(min, lo - MARGIN); hi = Math.min(max, hi + MARGIN);
    while (hi - lo + 1 < MIN_SPAN && (lo > min || hi < max)) {
      if (lo > min) lo--;
      if (hi - lo + 1 < MIN_SPAN && hi < max) hi++;
    }
    return [lo, hi];
  };
  const [x0, x1] = span(cx0, cx1, G.minX, G.minX + G.cols - 1);
  const [y0, y1] = span(cy0, cy1, G.minY, G.minY + G.rows - 1);
  const cols = x1 - x0 + 1, rows = y1 - y0 + 1;
  const unit = Math.min(maxW / cols, (bottom - top) / (rows * CELL_ASPECT));
  const cropW = unit * cols, cropH = unit * CELL_ASPECT * rows;
  const cropX = (W - cropW) / 2, cropY = top + (bottom - top - cropH) / 2;
  g.save();
  g.beginPath();
  g.rect(cropX, cropY, cropW, cropH);
  g.clip();
  paintBoard(g, st, cropX - (x0 - G.minX) * unit, cropY - (y0 - G.minY) * unit * CELL_ASPECT, unit * G.cols, {});
  g.restore();
  // 盤の続きがある辺は点線、盤の端は実線
  const edges = [
    [cropX, cropY, cropX + cropW, cropY, y0 > G.minY],
    [cropX, cropY + cropH, cropX + cropW, cropY + cropH, y1 < G.minY + G.rows - 1],
    [cropX, cropY, cropX, cropY + cropH, x0 > G.minX],
    [cropX + cropW, cropY, cropX + cropW, cropY + cropH, x1 < G.minX + G.cols - 1],
  ];
  g.strokeStyle = C['--board-line'];
  g.lineWidth = 6;
  for (const [ax, ay, bx, by, open] of edges) {
    g.setLineDash(open ? [14, 10] : []);
    g.beginPath();
    g.moveTo(ax, ay);
    g.lineTo(bx, by);
    g.stroke();
  }
  g.setLineDash([]);

  const hand = st.hands.attacker || {};
  const handText = HAND_ORDER.filter((t) => hand[t] > 0).map((t) => PIECE_NAME[t] + (hand[t] > 1 ? `×${hand[t]}` : '')).join('・') || 'なし';
  g.fillStyle = C['--ink'];
  g.font = font(500, 36);
  g.fillText(`持ち駒: ${handText}`, W / 2, H - 165);
  g.font = font(800, 48);
  g.fillText('この問題、解ける？', W / 2, H - 95);
  g.fillStyle = C['--muted'];
  g.font = font(500, 32);
  g.fillText(`${location.host}/q/${number}/`, W / 2, H - 45);
  return card;
}

function cardBlob() {
  return new Promise((resolve) => {
    try {
      shareCard().toBlob((blob) => resolve(blob), 'image/png');
    } catch (e) {
      resolve(null);
    }
  });
}

async function shareNative() {
  const text = shareText();
  const url = shareUrl();
  const blob = await cardBlob();
  const file = blob ? new File([blob], `gucha-tsume-${number}.png`, { type: 'image/png' }) : null;
  try {
    if (file && navigator.canShare && navigator.canShare({ files: [file] })) {
      // 画像付きだと URL の欄を捨てるアプリがあるので、文の中にも URL を入れる
      await navigator.share({ text: `${text}\n${url}`, files: [file] });
    } else {
      await navigator.share({ text, url });
    }
  } catch (error) {
    if (error && error.name === 'AbortError') return;
    showFlash('共有できませんでした。下のボタンを使ってください');
  }
}

document.getElementById('share-native').addEventListener('click', shareNative);

document.getElementById('share-x').addEventListener('click', (event) => {
  event.currentTarget.href = `https://twitter.com/intent/tweet?text=${encodeURIComponent(shareText())}&url=${encodeURIComponent(shareUrl())}`;
});

document.getElementById('share-line').addEventListener('click', (event) => {
  event.currentTarget.href = `https://social-plugins.line.me/lineit/share?url=${encodeURIComponent(shareUrl())}&text=${encodeURIComponent(shareText())}`;
});

document.getElementById('share-copy').addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(`${shareText()}\n${shareUrl()}`);
    showFlash('結果の文をコピーしました');
  } catch (e) {
    showFlash('コピーできませんでした');
  }
});

document.getElementById('share-image').addEventListener('click', async () => {
  const blob = await cardBlob();
  if (!blob) return;
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `gucha-tsume-${number}.png`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
});

(async () => {
  const began = performance.now();
  const { result: count } = await call('Count');
  total = count;
  console.log(`読み込み: ${Math.round(performance.now() - began)} ms / 問題数 ${count}`);
  if (index >= count) {
    loadingEl.textContent = 'この番号の問題はありません';
    return;
  }
  await start(false);
})();
