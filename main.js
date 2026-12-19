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
// 動きの長さと間はアプリと同じ（GameView.gd の MOVE_ANIM_DURATION・CPU_TURN_DELAY・HINT_*、Node2d.cs の TsumeAnswerStepMs）
const MOVE_MS = 300;
const DEFENDER_DELAY_MS = 120;
const ANSWER_STEP_MS = 700;
const HINT_BEFORE_MS = 800;
const HINT_AFTER_MS = 1400;
const THINKING_NOTICE_MS = 250; // 玉方の読みがこれより長いときだけ「考えています」を出す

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

const worker = new Worker(/\/s\/\d+/.test(location.pathname) ? 'worker.js?set=s' : 'worker.js', { type: 'module' });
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

// 問題番号: /q/12/ の形（ビラの QR）か ?q=12。無ければ 1 問目。/s/3/ は SNS 用の問題で、番号も問題も別
const params = new URLSearchParams(location.search);
const pathMatch = location.pathname.match(/\/([qs])\/(\d+)/);
const sns = pathMatch !== null && pathMatch[1] === 's';
const number = Math.max(1, parseInt(pathMatch ? pathMatch[2] : (params.get('q') || '1'), 10) || 1);
const index = number - 1;
const puzzleId = sns ? `s${number}` : number; // 終えた問題の記録と計測で使う
const puzzleName = sns ? `SNS 第${number}問` : `第${number}問`;
const puzzlePath = sns ? `s/${number}/` : `q/${number}/`;
let total = 0;
let lengths = { q: [], s: [] }; // 問題ごとの手数（q: ビラ、s: SNS。s は SNS のページのときだけ）

// SNS の問題は投稿した日から開ける（番号を変えて先の回を見られないように）。日の数え方は today/index.html と同じ:
// 1 問目は 2026-12-18 20:00（日本時間）、そこから毎日 20:00 に 1 問ずつ。端末の時計で決めるので、止めるのは見た目だけ。
// ?debug&at=2027-01-05T20:00+09:00 で時刻を仮に変えられる
const SNS_START = Date.UTC(2026, 11, 18, 11, 0, 0);
const SNS_DAY = 24 * 60 * 60 * 1000;
const snsOpensAt = SNS_START + (number - 1) * SNS_DAY;
const snsNow = (() => {
  const at = params.has('debug') && params.get('at') ? Date.parse(params.get('at')) : NaN;
  return Number.isNaN(at) ? Date.now() : at;
})();
const snsLocked = sns && snsNow < snsOpensAt;

let state = null;
let selected = null; // { cell: id } または { drop: type }
let hint = null; // ヒントの間だけ { ply, view: 見せる局面 }
let busy = false;
let thinking = false;
let moving = null; // 動いている途中の駒 { from, to, began }
let runId = 0; // 始め直すたびに増やす（前の再生の続きを止めるため）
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
  note('puzzle_solved', {
    seconds: Math.round(record.solvedMs / 1000), hints: record.hints, after_answer: record.answered ? 'yes' : 'no',
  });
}

/** 計測（analytics.js）に問題の番号と手数を付けて送る。読み込めていなくても遊べるようにする。 */
function note(name, values) {
  if (typeof track === 'function') track(name, { puzzle: puzzleId, puzzle_length: state ? state.length : 0, ...values });
}

// ---------------------------------------------------------------- アプリへの案内

// SNS のページ: Web で 1 日に続けて遊べる数。その日のうちにこれだけ終えたら「次の問題へ」の代わりにアプリへの案内を出す。
// 日が変わると（端末の時計で）また遊べる。共有のリンクで開いた問題は、この数を超えていても遊べる（止めるのは「次の問題へ」だけ）
const FREE_PUZZLES = 3;
const TODAY_KEY = 'tsume_today';
const NEXT_MAX_LENGTH = 5; // 「次の問題へ」で出す問題の手数の上限（長い問題には飛ばさない）
const FINISHED_KEY = 'tsume_finished';

// この端末で行けるストアがあるときだけ案内する（無いうちは止めずに次々遊べる）。?debug&app は確認用
// （typeof と下の catch は、更新直後に古い index.html や worker.js が端末に残っていても止まらないように）
const guideToApp = (typeof appStoreUrl === 'function' && appStoreUrl() !== '') || (params.has('debug') && params.has('app'));
if (guideToApp) document.getElementById('app').classList.add('store-small');
let nextPath = ''; // 案内中の「次の問題」（q/番号/ か s/番号/。一度決めたら、このページでは変えない）

// ビラのページ（q/番号/）: ビラは 200 種類あり、1 枚で解けるのは読み取った問題だけ。初めて読み取った 1 枚だけ、
// ビラの問題からおまけを BONUS_PUZZLES 問（手数 NEXT_MAX_LENGTH まで）続けて出し、そのあとはアプリへの案内と
// 「他のビラには別の問題があります」で終える。おまけのページは ?bonus=1・2（読み取った問題には数えない）
const BONUS_PUZZLES = 2;
const SCANNED_KEY = 'tsume_scanned';
const flyer = !sns;
const bonusStep = flyer ? Math.max(0, parseInt(params.get('bonus') || '0', 10) || 0) : 0;
/** 読み取った（開いた）ビラの番号。開いた順。この端末のブラウザにだけ残す。 */
const scanned = [];
try {
  for (const n of JSON.parse(localStorage.getItem(SCANNED_KEY) || '[]')) if (Number.isInteger(n)) scanned.push(n);
} catch (e) { /* 保存できない設定のブラウザ: このページの分だけ */ }
if (flyer && bonusStep === 0 && !scanned.includes(number)) {
  scanned.push(number);
  try { localStorage.setItem(SCANNED_KEY, JSON.stringify(scanned)); } catch (e) { /* 同上 */ }
}
/** おまけを続けるページか: 初めて読み取ったビラ（読み取ったのがこの 1 枚だけ）と、おまけの途中 */
const givesBonus = flyer && (bonusStep === 0 ? scanned.length === 1 && scanned[0] === number : bonusStep < BONUS_PUZZLES);

/** 終えた問題の番号（解いた・答えを見た）。この端末のブラウザにだけ残す。 */
const finished = new Set();
/** きょう終えた問題（1 日 3 問を数える）。前の日に終えた問題を解き直しても、きょうの 1 問に数える。 */
const today = (() => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
})();
const finishedToday = new Set();
try {
  for (const n of JSON.parse(localStorage.getItem(FINISHED_KEY) || '[]')) finished.add(n);
  const saved = JSON.parse(localStorage.getItem(TODAY_KEY) || 'null');
  if (saved && saved.day === today) for (const n of saved.ids) finishedToday.add(n);
} catch (e) { /* 保存できない設定のブラウザ: このページの分だけ数える */ }

function noteFinished() {
  const first = !finished.has(puzzleId);
  if (!first && finishedToday.has(puzzleId)) return;
  finished.add(puzzleId);
  finishedToday.add(puzzleId);
  if (first) note('puzzle_finished', { finished_count: finished.size, today_count: finishedToday.size });
  try {
    localStorage.setItem(FINISHED_KEY, JSON.stringify([...finished]));
    localStorage.setItem(TODAY_KEY, JSON.stringify({ day: today, ids: [...finishedToday] }));
  } catch (e) { /* 同上 */ }
}

/** 投稿済みの SNS の問題の数（公開前の番号は選ばない。日の数え方は SNS_START と同じ）。 */
function snsPublished() {
  return snsNow < SNS_START ? 0 : Math.floor((snsNow - SNS_START) / SNS_DAY) + 1;
}

/**
 * 次に出す問題のパス（無ければ ''）。手数が NEXT_MAX_LENGTH までで、まだ終えていない問題からランダムに選ぶ。
 * ビラのページ（q/）はビラの問題から。SNS のページ（s/）は投稿済みの SNS の問題から選び、残っていなければビラの問題から。
 */
function chooseNext() {
  const pick = (set, list, limit) => {
    const open = list.map((length, i) => ({ length, n: i + 1 }))
      .filter((p) => p.n <= limit && p.length <= NEXT_MAX_LENGTH && !(set === (sns ? 's' : 'q') && p.n === number)
        && !finished.has(set === 's' ? `s${p.n}` : p.n));
    return open.length === 0 ? '' : `${set}/${open[Math.floor(Math.random() * open.length)].n}/`;
  };
  return (sns && pick('s', lengths.s, snsPublished())) || pick('q', lengths.q, Infinity);
}

/** 縦長の盤では「次の問題へ」や案内が画面の下に隠れるので、出たときに 1 回だけ見えるところまで送る。 */
let nextShown = false;
function revealNext() {
  const el = ['promo', 'next'].map((id) => document.getElementById(id)).find((e) => e && !e.hidden);
  if (el && !nextShown && el.getBoundingClientRect().bottom > window.innerHeight) {
    el.scrollIntoView({ block: 'end', behavior: 'smooth' });
  }
  nextShown = !!el;
}

/** ビラのおまけに出す問題のパス（無ければ ''）。手数 NEXT_MAX_LENGTH まで、終えた問題・読み取った問題・この問題は出さない。 */
function chooseBonus() {
  const open = lengths.q.map((length, i) => ({ length, n: i + 1 }))
    .filter((p) => p.length <= NEXT_MAX_LENGTH && p.n !== number && !finished.has(p.n) && !scanned.includes(p.n));
  return open.length === 0 ? '' : `q/${open[Math.floor(Math.random() * open.length)].n}/?bonus=${bonusStep + 1}`;
}

/** ビラのページの、解けた（答えを見た）あと: おまけの「次の問題へ」か、アプリへの案内と読み取った問題の一覧。 */
function renderFlyerNext(done) {
  const next = document.getElementById('next');
  const promo = document.getElementById('promo');
  const more = document.getElementById('flyer-more');
  if (done && givesBonus && !nextPath) nextPath = chooseBonus();
  const ended = done && !nextPath;
  next.hidden = !(done && nextPath);
  next.href = nextPath;
  if (ended && promo.hidden) note('app_promo_shown');
  promo.hidden = !ended;
  if (more) {
    if (ended && more.hidden) {
      const list = document.getElementById('scanned');
      const others = scanned.filter((n) => n !== number);
      list.replaceChildren(...others.map((n) => {
        const a = document.createElement('a');
        a.href = `q/${n}/`;
        a.textContent = `No.${n}`;
        return a;
      }));
      document.getElementById('scanned-row').hidden = others.length === 0;
    }
    more.hidden = !ended;
  }
  const app = document.getElementById('app');
  app.classList.toggle('store-small', guideToApp && !done);
  app.classList.toggle('promo-shown', ended);
}

/** 解けた（答えを見た）あとの「次の問題へ」と、アプリへの案内を出し分ける。 */
function renderNext(done) {
  if (done) noteFinished();
  if (flyer) {
    renderFlyerNext(done);
    return;
  }
  const next = document.getElementById('next');
  const promo = document.getElementById('promo');
  if (!guideToApp) {
    // ストアに行けない端末: 1 日の数で止めずに次々遊べる
    if (done && !nextPath) nextPath = chooseNext();
    next.hidden = !(done && nextPath);
    next.href = nextPath;
    return;
  }

  if (done && !nextPath && finishedToday.size < FREE_PUZZLES) nextPath = chooseNext();
  const ended = done && !nextPath;
  next.hidden = !(done && nextPath);
  next.href = nextPath;
  if (ended && promo.hidden) note('app_promo_shown');
  promo.hidden = !ended;
  // 解いている間は下のボタンを小さく、解けたら大きく。案内を出したら重なるので隠す
  const app = document.getElementById('app');
  app.classList.toggle('store-small', !done);
  app.classList.toggle('promo-shown', ended);
}

function ofSelected(actions) {
  if (!state || !selected) return [];
  return actions.filter((a) => selected.drop
    ? a.drop === selected.drop
    : a.drop === '' && a.from === selected.cell);
}

/** 選んだ駒の、王手になる手（指せる手）。 */
function targets() {
  return ofSelected(state ? state.checks : []);
}

/** 選んだ駒の、動けるが王手にならない手（指せない）。盤の駒なら灰色で見せる。 */
function quietTargets() {
  return ofSelected((state && state.quiet) || []);
}

// ---------------------------------------------------------------- 描画

const COLOR_NAMES = ['--board', '--board-line', '--selected', '--legal', '--legal-fill', '--capture', '--last', '--check', '--check-line', '--reach', '--blocked', '--quiet', '--accent', '--bg', '--ink', '--muted'];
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

/** 角丸の四角の道筋（古い Safari には roundRect が無いので自前で作る）。 */
function roundPath(g2, x, y, w, h, r) {
  g2.beginPath();
  g2.moveTo(x + r, y);
  g2.arcTo(x + w, y, x + w, y + h, r);
  g2.arcTo(x + w, y + h, x, y + h, r);
  g2.arcTo(x, y + h, x, y, r);
  g2.arcTo(x, y, x + w, y, r);
  g2.closePath();
}

/** マスの内側に沿った角丸の枠（取れる駒・王手）。 */
function roundFrame(g2, r, color, width, inset, corner) {
  const d = inset + width / 2;
  g2.strokeStyle = color;
  g2.lineWidth = width;
  roundPath(g2, r.x + d, r.y + d, r.w - d * 2, r.h - d * 2, corner);
  g2.stroke();
}

function drawPiece(g2, type, owner, cx, cy, height) {
  const img = pieceImage(type, owner);
  if (!img.complete || img.naturalWidth === 0) return;
  const pw = height * (img.naturalWidth / img.naturalHeight);
  g2.save();
  g2.translate(cx, cy);
  if (owner === 'defender') g2.rotate(Math.PI); // 玉方の駒は相手側から見た向き（逆さ）
  g2.drawImage(img, -pw / 2, -height / 2, pw, height);
  g2.restore();
}

/**
 * 盤を (ox, oy) から幅 width で描く。色・線の太さ・印の形・駒の大きさはアプリの盤（GameView.gd / UiTheme.gd）と同じ比率。
 * marks は印（行き先・利き・選択・直前の手・王手）と、動いている途中の駒 moving { from, to, progress }。
 * 画面の盤と共有用の画像の両方で使う。マスの画面上の四角を返す（タップの判定用）。
 */
function paintBoard(g2, st, ox, oy, width, marks) {
  const G = boardGrid(st);
  const unitW = width / G.cols;
  const unitH = unitW * CELL_ASPECT;
  const height = unitH * G.rows;
  const unit = Math.min(unitW, unitH);
  const C = colors();
  const line = Math.min(Math.max(unit * 0.055, 2), 8 * Math.max(1, width / 480));
  const radius = unit * 0.2;
  const none = new Set();
  const targetIds = marks.targetIds || none;
  const quietIds = marks.quietIds || none;
  const reachIds = marks.reachIds || none;
  const blockedIds = marks.blockedIds || none;
  const moving = marks.moving;
  const rects = new Map();
  for (const c of st.cells) {
    rects.set(c.id, {
      x: ox + (c.x0 - G.minX) * unitW,
      y: oy + (c.y0 - G.minY) * unitH,
      w: (c.x1 - c.x0 + 1) * unitW,
      h: (c.y1 - c.y0 + 1) * unitH,
    });
  }

  // 地の色・マスの色・区切り線は、盤の角丸の内側だけに描く
  g2.save();
  roundPath(g2, ox, oy, width, height, radius);
  g2.clip();
  g2.fillStyle = C['--board'];
  g2.fillRect(ox, oy, width, height);
  for (const c of st.cells) {
    const r = rects.get(c.id);
    let fill = '';
    if (marks.selectedCell === c.id) fill = C['--selected'];
    else if (marks.check && c.inCheck) fill = C['--check'];
    else if (targetIds.has(c.id)) fill = C['--legal-fill'];
    else if (reachIds.has(c.id)) fill = C['--reach'];
    else if (blockedIds.has(c.id)) fill = C['--blocked'];
    else if (marks.lastMove && (c.id === st.lastTo || c.id === st.lastFrom)) fill = C['--last'];
    if (!fill) continue;
    g2.fillStyle = fill;
    g2.fillRect(r.x, r.y, r.w, r.h);
  }
  g2.fillStyle = C['--board-line'];
  for (const r of rects.values()) {
    // 右と下の辺だけ引けば、となりのマスとの境目がすべてそろう（外周は下の枠で描く）
    if (r.x + r.w < ox + width - 1) g2.fillRect(r.x + r.w - line / 2, r.y, line, r.h);
    if (r.y + r.h < oy + height - 1) g2.fillRect(r.x, r.y + r.h - line / 2, r.w, line);
  }
  g2.restore();
  g2.strokeStyle = C['--board-line'];
  g2.lineWidth = line;
  roundPath(g2, ox + line / 2, oy + line / 2, width - line, height - line, Math.max(0, radius - line / 2));
  g2.stroke();

  // 行き先の点・取れる駒の枠・王手の枠（駒の下に描く）
  const inset = line * 0.5 + 1;
  const corner = Math.min(unit * 0.18, 10 * Math.max(1, width / 480));
  for (const c of st.cells) {
    if (marks.selectedCell === c.id) continue;
    const r = rects.get(c.id);
    if (marks.check && c.inCheck) roundFrame(g2, r, C['--check-line'], Math.max(2, unit * 0.07), inset, corner);
    const legal = targetIds.has(c.id);
    if (!legal && !quietIds.has(c.id)) continue;
    if (c.piece) {
      roundFrame(g2, r, C[legal ? '--capture' : '--quiet'], Math.max(2, unit * 0.06), inset, corner);
    } else {
      g2.fillStyle = C[legal ? '--legal' : '--quiet'];
      g2.beginPath();
      g2.arc(r.x + r.w / 2, r.y + r.h / 2, legal ? Math.max(4, unit * 0.13) : Math.max(3, unit * 0.09), 0, Math.PI * 2);
      g2.fill();
    }
  }

  const pieceHeight = unit * 0.8;
  const center = (id) => {
    const r = rects.get(id);
    return r && { x: r.x + r.w / 2, y: r.y + r.h / 2 };
  };
  for (const c of st.cells) {
    if (!c.piece || (moving && c.id === moving.to)) continue;
    const p = center(c.id);
    drawPiece(g2, c.piece, c.owner, p.x, p.y, pieceHeight);
  }
  const moved = moving && st.cells.find((c) => c.id === moving.to);
  if (moved && moved.piece) {
    // 動いている駒はいちばん上に。打つ駒は、マスの少し上から下りてくる
    const to = center(moving.to);
    const from = center(moving.from) || { x: to.x, y: to.y - unit * 0.58 };
    const t = 1 - (1 - moving.progress) ** 3;
    drawPiece(g2, moved.piece, moved.owner, from.x + (to.x - from.x) * t, from.y + (to.y - from.y) * t, pieceHeight);
  }
  return rects;
}

/** 今見せている局面（ヒントの間は、ヒントの手を見せるための局面）。 */
function shown() {
  return hint ? hint.view : state;
}

const appEl = document.getElementById('app');
const SIDE_SPACE = 480; // 横に並べるときの、盤の右側の操作と余白の幅（style.css の .play と合わせる）
const RANKS = ['一', '二', '三', '四', '五', '六', '七', '八', '九', '十', '十一', '十二', '十三'];

/**
 * 盤を canvas のどこに、どの幅で描くか。横に広い画面（style.css が .play を grid にしているとき）は、
 * 盤全体が画面の高さに収まる大きさにして、まわりに筋と段の数字を置く場所を取る。それ以外は幅いっぱい。
 */
function boardLayout(view) {
  if (getComputedStyle(appEl).display !== 'grid') {
    const width = canvas.clientWidth;
    return { x: 0, y: 0, width, canvasW: width, canvasH: boardHeight(view, width), unit: 0 };
  }
  const G = boardGrid(view);
  const page = document.documentElement;
  const unit = Math.max(32, Math.min((page.clientWidth - SIDE_SPACE) / (G.cols + 0.6), (page.clientHeight - 40) / (G.rows * CELL_ASPECT + 0.5)));
  const width = unit * G.cols;
  const canvasW = width + unit * 0.6;
  appEl.style.setProperty('--board-width', `${canvasW}px`); // 左の列の幅（canvas は列の幅いっぱい）
  return { x: 0, y: unit * 0.5, width, canvasW, canvasH: boardHeight(view, width) + unit * 0.5, unit };
}

/** 筋（上に右から 1〜）と段（右に上から 一〜）。大きいマスは 2 つの筋・段にまたがる。十一からは縦に積む。 */
function paintCoords(g2, view, at) {
  const G = boardGrid(view);
  const size = Math.min(22, at.unit * 0.34);
  g2.fillStyle = colors()['--ink'];
  g2.font = `700 ${size}px "Hiragino Sans", "Noto Sans JP", "Yu Gothic", sans-serif`;
  g2.textAlign = 'center';
  g2.textBaseline = 'middle';
  for (let i = 0; i < G.cols; i++) g2.fillText(String(G.cols - i), at.x + (i + 0.5) * at.unit, at.y - at.unit * 0.23);
  for (let i = 0; i < G.rows; i++) {
    const text = RANKS[i] || '';
    const y = at.y + (i + 0.5) * at.unit * CELL_ASPECT;
    [...text].forEach((ch, k) => g2.fillText(ch, at.x + at.width + at.unit * 0.32, y + (k - (text.length - 1) / 2) * size));
  }
}

function draw() {
  const view = shown();
  if (!view || !view.cells) return;
  const at = boardLayout(view);
  const width = at.canvasW;
  const height = at.canvasH;
  const dpr = window.devicePixelRatio || 1;
  canvas.style.height = `${height}px`;
  canvas.width = Math.round(width * dpr);
  canvas.height = Math.round(height * dpr);
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  const reach = (selected && selected.reach) || { reach: [], blocked: [] };
  if (at.unit > 0) paintCoords(ctx, view, at);
  cellRects = paintBoard(ctx, view, at.x, at.y, at.width, {
    targetIds: new Set(targets().map((a) => a.to)),
    // 持ち駒は空きマスのほとんどに打てて灰色だらけになるので、盤の駒だけ見せる
    quietIds: new Set(selected && selected.cell ? quietTargets().map((a) => a.to) : []),
    reachIds: new Set(selected && selected.inspect ? reach.reach : []),
    blockedIds: new Set(reach.blocked),
    selectedCell: selected && selected.cell,
    moving: moving && { ...moving, progress: Math.min(1, (performance.now() - moving.began) / MOVE_MS) },
    lastMove: true,
    check: true,
  });
}

// ---------------------------------------------------------------- 駒の動き

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 見せている局面の from → to の駒を、MOVE_MS かけて動かして見せる（from が空なら打つ動き）。 */
async function animateMove(from, to) {
  const mine = { from, to, began: performance.now() };
  moving = mine;
  const frame = () => {
    if (moving !== mine) return;
    draw();
    requestAnimationFrame(frame);
  };
  frame();
  await sleep(MOVE_MS); // 裏に回ったタブでは requestAnimationFrame が止まるので、終わりは時間で決める
  if (moving === mine) {
    moving = null;
    draw();
  }
}

/** 指したあとの局面を受け取り、動きを見せてから画面を更新する。途中で始め直されたら false。 */
async function showMove(next, run) {
  state = next;
  noteSolved();
  renderHand(document.getElementById('defender-hand'), 'defender');
  renderHand(document.getElementById('attacker-hand'), 'attacker');
  await animateMove(next.lastFrom, next.lastTo);
  return run === runId;
}

// ---------------------------------------------------------------- ヒント（アプリと同じく、正解の手を動かして見せる）

const PROMOTED = {
  Pawn: 'PromotedPawn', Lance: 'PromotedLance', Knight: 'PromotedKnight', Silver: 'PromotedSilver', Bishop: 'Horse', Rook: 'Dragon',
};
const UNPROMOTED = Object.fromEntries(Object.entries(PROMOTED).map(([base, promoted]) => [promoted, base]));

/** 局面 st で手 a を指したあとの見た目だけを作る（ヒント用。正しい手と分かっているので判定はしない）。 */
function previewAfter(st, a) {
  const from = st.cells.find((c) => c.id === a.from);
  const to = st.cells.find((c) => c.id === a.to);
  const piece = a.drop || (a.promote ? PROMOTED[from.piece] : from.piece);
  const hand = { ...st.hands.attacker };
  if (a.drop) hand[a.drop] -= 1;
  if (to.piece) {
    const taken = UNPROMOTED[to.piece] || to.piece;
    hand[taken] = (hand[taken] || 0) + 1;
  }
  return {
    ...st,
    lastFrom: a.from,
    lastTo: a.to,
    hands: { ...st.hands, attacker: hand },
    cells: st.cells.map((c) => {
      if (c.id === a.to) return { ...c, piece, owner: 'attacker' };
      if (c.id === a.from) return { ...c, piece: undefined, owner: undefined };
      // 詰将棋の攻め方の手は必ず王手
      return c.piece === 'King' && c.owner === 'defender' ? { ...c, inCheck: true } : c;
    }),
  };
}

/** 手の前の局面 →（間）→ 手を指す動き →（間）→ 前の局面、を閉じるまで繰り返す。 */
async function runHint(action, ply) {
  const before = { ...state, lastFrom: '', lastTo: '' };
  const mine = { ply, view: before };
  hint = mine;
  flash = '';
  render();
  while (hint === mine) {
    await sleep(HINT_BEFORE_MS);
    if (hint !== mine) return;
    mine.view = previewAfter(before, action);
    render();
    await animateMove(action.from, action.to);
    if (hint !== mine) return;
    await sleep(HINT_AFTER_MS);
    if (hint !== mine) return;
    mine.view = before;
    render();
  }
}

function endHint() {
  hint = null;
  moving = null;
  render();
}

// ヒントの間は、画面のどこを押しても閉じる（ほかのボタンは閉じたうえでそのまま効く）
document.addEventListener('click', (event) => {
  if (!hint) return;
  const other = event.target.closest('button, a');
  endHint();
  if (!other || other === buttons.hint || other.classList.contains('hand-piece')) {
    event.preventDefault();
    event.stopPropagation();
  }
}, true);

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
  const hand = shown().hands[side] || {};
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
      if (hint) return `次の手（${hint.ply}手目）はこうです\n画面をタップすると閉じます`;
      if (thinking) return '玉方が考えています…';
      if (state.turn === 'defender') return '';
      if (selected && selected.inspect) return '赤いマスは、相手の駒が動ける先です\n（青はふさがれて行けない先）';
      if (!selected) return '王手をかける駒を選んでください';
      if (targets().length === 0) {
        return 'その駒では王手をかけられません\n（灰色は行けるだけのマス）';
      }
      return selected.cell && quietTargets().length > 0
        ? '王手になる先（オレンジ）を選んでください\n（灰色は王手にならないマス）'
        : '王手になる先を選んでください';
  }
}

function render() {
  if (!state || !state.cells) return;
  document.getElementById('number').textContent = sns ? `SNS 第 ${number} 問` : `第 ${number} 問`;
  document.title = `${puzzleName} ${state.length}手詰め | ぐちゃぐちゃ将棋`;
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
  buttons.hint.textContent = hint ? '閉じる' : 'ヒント';
  buttons.answer.disabled = busy || answering;
  // 解けた（答えを見た）ら次の問題へ
  renderNext(state.status === 'solved' || state.status === 'answer_done');
  // 自分で解けたら（答えを見ていなければ）結果を共有できる
  document.getElementById('share').hidden = !(state.status === 'solved' && record.solvedMs !== null && !record.answered);
  document.getElementById('share-native').hidden = !navigator.share;
  draw();
  revealNext();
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
  flash = '';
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
  flash = '';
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

  if (quietTargets().some((a) => a.to === id)) {
    // 行けるが王手にならないマス: 選んだ駒はそのままにして、指せない理由を知らせる
    showFlash('そこは王手になりません。\n詰将棋では王手をかける手しか指せません');
    return;
  }

  const cell = state.cells.find((c) => c.id === id);
  if (selected && selected.cell === id) {
    selected = null;
  } else if (cell && cell.piece && cell.owner === 'defender') {
    // 相手の駒: どこへ動けるかを見せるだけ
    selected = { cell: id, inspect: true };
    loadReach(selected);
  } else if (cell && cell.piece) {
    selected = { cell: id };
    loadReach(selected);
    if (targets().length === 0 && quietTargets().length === 0) {
      showFlash('その駒は動けません');
      return;
    }
  } else {
    selected = null;
  }
  render();
});

/** 選んだ駒の利き（ふさがれて行けない先も）を取り寄せて、届いたら描き足す。 */
async function loadReach(target) {
  const { result } = await call('Reach', target.cell);
  target.reach = JSON.parse(result);
  if (selected === target) draw();
}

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
  const run = runId;
  selected = null;
  busy = true;
  const next = await callState('Play', action.from, action.to, action.promote, action.drop);
  if (run !== runId) return;
  if (next.error) {
    busy = false;
    showFlash(next.error);
    return;
  }
  if (!await showMove(next, run)) return;
  busy = false;
  render();
  await defenderTurn(run);
}

async function defenderTurn(run) {
  if (state.status !== 'playing' || state.turn !== 'defender') return;
  busy = true;
  render();
  await sleep(DEFENDER_DELAY_MS);
  const notice = setTimeout(() => { thinking = true; render(); }, THINKING_NOTICE_MS);
  const next = await callState('DefenderMove');
  clearTimeout(notice);
  thinking = false;
  if (run !== runId) return;
  if (next.thinkMs > 0) console.log(`玉方の読み: ${next.thinkMs} ms`);
  if (!await showMove(next, run)) return;
  busy = false;
  render();
}

buttons.undo.addEventListener('click', async () => {
  if (busy) return;
  selected = null;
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
  record.hints++;
  note('hint_shown', { ply: data.ply });
  runHint(data.hint, data.ply);
});

buttons.answer.addEventListener('click', () => {
  if (record.solvedMs === null) record.answered = true;
  note('answer_shown');
  start(true);
});

async function start(answer) {
  clearTimeout(answerTimer);
  const run = ++runId;
  selected = null; hint = null; moving = null; flash = '';
  busy = false;
  const next = await callState('Start', index, answer);
  if (run !== runId) return;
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
  if (answer) stepAnswer(run, ANSWER_STEP_MS);
}

function stepAnswer(run, wait) {
  answerTimer = setTimeout(async () => {
    const next = await callState('AnswerStep');
    if (run !== runId || !await showMove(next, run)) return;
    render();
    if (state.status === 'answer') stepAnswer(run, ANSWER_STEP_MS - MOVE_MS);
  }, wait);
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
  return `${location.origin}/${puzzlePath}?from=share`;
}

function shareText() {
  return `${SITE_NAME}の詰将棋 ${puzzleName}（${state.length}手詰め）を${formatTime(record.solvedMs)}で解いた！ ${hintLabel()}\n#${SITE_NAME} #詰将棋`;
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
  g.fillText(`${puzzleName}・${state.length}手詰め`, W / 2, 190);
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
  g.fillText(`${location.host}/${puzzlePath}`, W / 2, H - 45);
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
  const file = blob ? new File([blob], `gucha-tsume-${puzzleId}.png`, { type: 'image/png' }) : null;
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

// 計測: 共有とアプリへのボタン
for (const [id, method] of [['share-native', 'native'], ['share-x', 'x'], ['share-line', 'line'], ['share-copy', 'copy'], ['share-image', 'image']]) {
  document.getElementById(id).addEventListener('click', () => note('share', { method }));
}
for (const id of ['store', 'promo']) {
  const link = document.getElementById(id);
  if (link) link.addEventListener('click', () => note('app_click', { place: id, solved: record.solvedMs !== null ? 'yes' : 'no' }));
}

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
  a.download = `gucha-tsume-${puzzleId}.png`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
});

/** 公開前の SNS の問題: 盤は出さず、公開の日時と今日の問題へのリンクを出す。 */
function showLocked() {
  const jst = new Date(snsOpensAt + 9 * 60 * 60 * 1000);
  document.getElementById('number').textContent = `SNS 第 ${number} 問`;
  document.getElementById('length').hidden = true;
  loadingEl.classList.add('locked');
  loadingEl.textContent = '';
  const text = document.createElement('p');
  text.textContent = `この問題は ${jst.getUTCMonth() + 1}月${jst.getUTCDate()}日 20:00 に公開します`;
  const link = document.createElement('a');
  link.href = '/today/';
  link.textContent = '今日の問題へ';
  loadingEl.append(text, link);
  for (const button of Object.values(buttons)) button.disabled = true;
}

(async () => {
  if (snsLocked) {
    showLocked();
    return;
  }
  const began = performance.now();
  const { result: count } = await call('Count');
  total = count;
  try { lengths.q = (await call('Lengths')).result; } catch (e) { lengths.q = []; }
  // 前の版の worker.js が残っていると SnsLengths が無いので、そのときは SNS からは選ばない（ビラから選ぶ）
  if (sns) try { lengths.s = (await call('SnsLengths')).result || []; } catch (e) { lengths.s = []; }
  console.log(`読み込み: ${Math.round(performance.now() - began)} ms / 問題数 ${count}`);
  if (index >= count) {
    loadingEl.textContent = 'この番号の問題はありません';
    return;
  }
  await start(false);
})();
