/**
 * Offline written-English vocabulary frequency engine, lightweight lemmatizer,
 * and scientific two-stage adaptive vocabulary test (CAT + LexTALE pseudoword calibration + logistic curve fitting).
 */
import { FREQ_WORDS_RAW, PSEUDOWORDS } from "./vocabWords.js";

const FREQ_LIST = FREQ_WORDS_RAW.split(" ");
const FREQ_RANK = new Map();
for (let i = 0; i < FREQ_LIST.length; i++) {
  FREQ_RANK.set(FREQ_LIST[i], i + 1);
}

export const TOTAL_FREQ_WORDS = FREQ_LIST.length;
export const UNKNOWN_WORD_RANK = 22000;

const IRREGULAR_LEMMAS = new Map([
  ["am", "be"], ["is", "be"], ["are", "be"], ["was", "be"], ["were", "be"], ["been", "be"], ["being", "be"],
  ["has", "have"], ["had", "have"], ["does", "do"], ["did", "do"], ["done", "do"],
  ["went", "go"], ["gone", "go"], ["ran", "run"], ["running", "run"],
  ["better", "good"], ["best", "good"], ["worse", "bad"], ["worst", "bad"],
  ["children", "child"], ["men", "man"], ["women", "woman"], ["people", "person"],
  ["feet", "foot"], ["teeth", "tooth"], ["mice", "mouse"], ["geese", "goose"],
  ["lives", "life"], ["knives", "knife"], ["wives", "wife"], ["leaves", "leaf"],
  ["wolves", "wolf"], ["thieves", "thief"], ["halves", "half"], ["selves", "self"],
  ["caught", "catch"], ["taught", "teach"], ["thought", "think"], ["brought", "bring"],
  ["bought", "buy"], ["fought", "fight"], ["sought", "seek"],
  ["wrote", "write"], ["written", "write"], ["spoke", "speak"], ["spoken", "speak"],
  ["took", "take"], ["taken", "take"], ["gave", "give"], ["given", "give"],
  ["drove", "drive"], ["driven", "drive"], ["chose", "choose"], ["chosen", "choose"],
  ["broke", "break"], ["broken", "break"], ["froze", "freeze"], ["frozen", "freeze"],
  ["stole", "steal"], ["stolen", "steal"], ["threw", "throw"], ["thrown", "throw"],
  ["grew", "grow"], ["grown", "grow"], ["knew", "know"], ["known", "know"],
  ["shown", "show"], ["drew", "draw"], ["drawn", "draw"], ["wore", "wear"], ["worn", "wear"],
  ["tore", "tear"], ["torn", "tear"], ["swore", "swear"], ["sworn", "swear"],
  ["began", "begin"], ["begun", "begin"], ["sang", "sing"], ["sung", "sing"],
  ["swam", "swim"], ["swum", "swim"], ["drank", "drink"], ["drunk", "drink"],
  ["shrank", "shrink"], ["shrunk", "shrink"], ["sank", "sink"], ["sunk", "sink"],
  ["slept", "sleep"], ["kept", "keep"], ["felt", "feel"], ["dealt", "deal"],
  ["meant", "mean"], ["built", "build"], ["sent", "send"], ["spent", "spend"],
  ["lent", "lend"], ["bent", "bend"], ["held", "hold"], ["told", "tell"],
  ["sold", "sell"], ["heard", "hear"], ["found", "find"], ["bound", "bind"],
  ["wound", "wind"], ["stood", "stand"], ["understood", "understand"],
  ["paid", "pay"], ["laid", "lay"], ["said", "say"], ["made", "make"],
  ["came", "come"], ["became", "become"], ["saw", "see"], ["seen", "see"],
  ["ate", "eat"], ["eaten", "eat"], ["fell", "fall"], ["fallen", "fall"],
  ["flew", "fly"], ["flown", "fly"], ["forgot", "forget"], ["forgotten", "forget"],
  ["got", "get"], ["gotten", "get"], ["hid", "hide"], ["hidden", "hide"],
  ["rode", "ride"], ["ridden", "ride"], ["rose", "rise"], ["risen", "rise"],
  ["shook", "shake"], ["shaken", "shake"], ["woke", "wake"], ["woken", "wake"],
  ["won", "win"], ["lost", "lose"], ["met", "meet"], ["sat", "sit"], ["set", "set"],
  ["led", "lead"], ["fed", "feed"], ["fled", "flee"], ["bled", "bleed"], ["bred", "breed"]
]);

const TRANSPARENT_PREFIXES = [
  "un", "re", "non", "pre", "post", "sub", "over", "under",
  "mis", "dis", "anti", "auto", "multi", "inter", "super", "micro", "mini", "semi"
];

const IRREGULAR_FORMS = new Map();
for (const [form, lemma] of IRREGULAR_LEMMAS) {
  if (!IRREGULAR_FORMS.has(lemma)) IRREGULAR_FORMS.set(lemma, new Set());
  IRREGULAR_FORMS.get(lemma).add(form);
}

function isInflectableWord(value) {
  return /^[a-z]{2,20}$/.test(String(value || ""));
}

// Only inflectional suffixes belong here. Derivational suffixes such as
// -er/-ness/-ment must not turn "follower" into "follow" for highlighting.
function inflectionBases(rawWord) {
  const lower = String(rawWord || "").toLowerCase();
  const bases = [];
  const add = (value) => {
    if (isInflectableWord(value) && value !== lower && !bases.includes(value)) bases.push(value);
  };

  if (IRREGULAR_LEMMAS.has(lower)) add(IRREGULAR_LEMMAS.get(lower));

  if (lower.length > 4 && lower.endsWith("ies")) add(lower.slice(0, -3) + "y");
  if (lower.length > 4 && lower.endsWith("ied")) add(lower.slice(0, -3) + "y");

  if (lower.length > 5 && lower.endsWith("ing")) {
    const stem = lower.slice(0, -3);
    add(stem);
    add(stem + "e");
    if (stem.length >= 3 && stem.at(-1) === stem.at(-2)) add(stem.slice(0, -1));
    if (lower.endsWith("ying")) add(lower.slice(0, -4) + "ie");
  }

  if (lower.length > 4 && lower.endsWith("ed")) {
    const stem = lower.slice(0, -2);
    add(stem);
    add(stem + "e");
    if (stem.length >= 3 && stem.at(-1) === stem.at(-2)) add(stem.slice(0, -1));
  }

  if (lower.length > 4 && lower.endsWith("es")) {
    add(lower.slice(0, -2));
    add(lower.slice(0, -1));
  } else if (lower.length > 3 && lower.endsWith("s") && !lower.endsWith("ss") && !lower.endsWith("us") && !lower.endsWith("is")) {
    add(lower.slice(0, -1));
  }

  return bases;
}

function regularInflections(baseWord) {
  const base = String(baseWord || "");
  if (!isInflectableWord(base)) return [];
  const forms = [base];
  const consonantY = /[^aeiou]y$/.test(base);
  const doubleConsonant = /[^aeiou][aeiou][^aeiouwyx]$/.test(base);

  if (/(?:s|x|z|ch|sh)$/.test(base)) forms.push(base + "es");
  else if (consonantY) forms.push(base.slice(0, -1) + "ies");
  else forms.push(base + "s");

  if (base.endsWith("e")) forms.push(base + "d");
  else if (consonantY) forms.push(base.slice(0, -1) + "ied");
  else forms.push(base + "ed");
  if (doubleConsonant) forms.push(base + base.at(-1) + "ed");

  if (base.endsWith("ie")) forms.push(base.slice(0, -2) + "ying");
  else if (base.endsWith("e") && !base.endsWith("ee")) forms.push(base.slice(0, -1) + "ing");
  else forms.push(base + "ing");
  if (doubleConsonant) forms.push(base + base.at(-1) + "ing");

  return forms;
}

export function getInflectionalLemma(rawWord) {
  const lower = String(rawWord || "").trim().toLowerCase();
  if (!isInflectableWord(lower)) return lower;
  if (IRREGULAR_LEMMAS.has(lower)) return IRREGULAR_LEMMAS.get(lower);

  const candidates = inflectionBases(lower);
  let best = "";
  let bestRank = 0;
  for (const candidate of candidates) {
    const rank = FREQ_RANK.get(candidate) || 0;
    if (rank && (!bestRank || rank < bestRank)) {
      best = candidate;
      bestRank = rank;
    }
  }
  return best || candidates[0] || lower;
}

export function getWordForms(rawWord) {
  const lower = String(rawWord || "").trim().toLowerCase();
  if (!isInflectableWord(lower)) return lower ? [lower] : [];

  const candidateBases = inflectionBases(lower);
  const bases = candidateBases.length ? candidateBases : [lower];
  const forms = new Set([lower]);
  for (const base of bases) {
    for (const form of regularInflections(base)) forms.add(form);
    for (const form of IRREGULAR_FORMS.get(base) || []) forms.add(form);
    const irregularLemma = IRREGULAR_LEMMAS.get(base);
    if (irregularLemma) {
      forms.add(irregularLemma);
      for (const form of IRREGULAR_FORMS.get(irregularLemma) || []) forms.add(form);
    }
  }
  return [...forms];
}

function candidateLemmas(lower) {
  const cands = [];
  if (IRREGULAR_LEMMAS.has(lower)) cands.push(IRREGULAR_LEMMAS.get(lower));

  // Inflectional suffixes
  if (lower.length > 4 && lower.endsWith("ies")) cands.push(lower.slice(0, -3) + "y");
  if (lower.length > 4 && lower.endsWith("ied")) cands.push(lower.slice(0, -3) + "y");
  if (lower.length > 4 && lower.endsWith("es")) {
    cands.push(lower.slice(0, -2));
    cands.push(lower.slice(0, -1));
  }
  if (lower.length > 3 && lower.endsWith("s") && !lower.endsWith("ss") && !lower.endsWith("us") && !lower.endsWith("is")) {
    cands.push(lower.slice(0, -1));
  }
  if (lower.length > 4 && lower.endsWith("ed")) {
    const stem = lower.slice(0, -2);
    cands.push(stem);
    cands.push(lower.slice(0, -1));
    if (stem.length >= 3 && stem[stem.length - 1] === stem[stem.length - 2]) {
      cands.push(stem.slice(0, -1));
    }
  }
  if (lower.length > 5 && lower.endsWith("ing")) {
    const stem = lower.slice(0, -3);
    cands.push(stem);
    cands.push(stem + "e");
    if (stem.length >= 3 && stem[stem.length - 1] === stem[stem.length - 2]) {
      cands.push(stem.slice(0, -1));
    }
  }
  if (lower.length > 5 && lower.endsWith("ly")) {
    const stem = lower.slice(0, -2);
    cands.push(stem);
    if (stem.endsWith("i")) cands.push(stem.slice(0, -1) + "y");
    if (lower.endsWith("ably") || lower.endsWith("ibly")) cands.push(lower.slice(0, -1) + "e");
  }
  if (lower.length > 5 && lower.endsWith("er")) {
    const stem = lower.slice(0, -2);
    cands.push(stem);
    cands.push(lower.slice(0, -1));
    if (stem.endsWith("i")) cands.push(stem.slice(0, -1) + "y");
    if (stem.length >= 3 && stem[stem.length - 1] === stem[stem.length - 2]) {
      cands.push(stem.slice(0, -1));
    }
  }
  if (lower.length > 5 && lower.endsWith("or")) {
    const stem = lower.slice(0, -2);
    cands.push(stem);
    cands.push(stem + "e");
  }
  if (lower.length > 6 && lower.endsWith("est")) {
    const stem = lower.slice(0, -3);
    cands.push(stem);
    cands.push(lower.slice(0, -2));
    if (stem.endsWith("i")) cands.push(stem.slice(0, -1) + "y");
    if (stem.length >= 3 && stem[stem.length - 1] === stem[stem.length - 2]) {
      cands.push(stem.slice(0, -1));
    }
  }

  // Transparent derivational suffixes (reduces familiar derivatives like reusable, helpful, darkness, deployment, notification)
  if (lower.length > 6 && lower.endsWith("ness")) {
    const stem = lower.slice(0, -4);
    cands.push(stem);
    if (stem.endsWith("i")) cands.push(stem.slice(0, -1) + "y");
  }
  if (lower.length > 6 && lower.endsWith("ment")) {
    const stem = lower.slice(0, -4);
    cands.push(stem);
    cands.push(stem + "e");
  }
  if (lower.length > 5 && lower.endsWith("ful")) {
    const stem = lower.slice(0, -3);
    cands.push(stem);
    if (stem.endsWith("i")) cands.push(stem.slice(0, -1) + "y");
  }
  if (lower.length > 6 && lower.endsWith("less")) {
    const stem = lower.slice(0, -4);
    cands.push(stem);
    if (stem.endsWith("i")) cands.push(stem.slice(0, -1) + "y");
  }
  if (lower.length >= 6 && (lower.endsWith("able") || lower.endsWith("ible"))) {
    const stem = lower.slice(0, -4);
    if (stem.length >= 3) cands.push(stem);
    cands.push(stem + "e");
    if (stem.endsWith("i") && stem.length >= 3) cands.push(stem.slice(0, -1) + "y");
    if (stem.length >= 3 && stem[stem.length - 1] === stem[stem.length - 2]) {
      cands.push(stem.slice(0, -1));
    }
  }
  if (lower.length > 8 && (lower.endsWith("ability") || lower.endsWith("ibility"))) {
    cands.push(lower.slice(0, -5) + "le");
  }
  if (lower.length > 8 && lower.endsWith("ication")) {
    cands.push(lower.slice(0, -7) + "y");
  }
  if (lower.length > 7 && lower.endsWith("ation")) {
    const stem = lower.slice(0, -5);
    cands.push(stem);
    cands.push(stem + "e");
  }
  if (lower.length > 6 && (lower.endsWith("ize") || lower.endsWith("ise"))) {
    const stem = lower.slice(0, -3);
    cands.push(stem);
    cands.push(stem + "e");
  }

  return cands;
}

function prefixCandidates(lower) {
  const cands = [];
  for (const pre of TRANSPARENT_PREFIXES) {
    if (lower.length >= pre.length + 3 && lower.startsWith(pre)) {
      cands.push(lower.slice(pre.length));
    }
  }
  return cands;
}

export function analyzeEnglishWord(rawWord) {
  const lower = String(rawWord || "").trim().toLowerCase();
  if (!/^[a-z]{3,20}$/.test(lower)) {
    return { lemma: lower, rank: 0, inDict: false };
  }

  // Iterative BFS reduction over strictly shorter stems -> guaranteed idempotent (f(f(x)) === f(x))
  const visited = new Set([lower]);
  const queue = [lower];
  let bestLemma = lower;
  let bestRank = FREQ_RANK.get(lower) || 0;

  while (queue.length > 0 && visited.size < 48) {
    const cur = queue.shift();
    for (const cand of candidateLemmas(cur)) {
      if (!cand || cand.length < 2 || visited.has(cand)) continue;
      visited.add(cand);
      const r = FREQ_RANK.get(cand);
      if (r && (!bestRank || r < bestRank)) {
        bestRank = r;
        bestLemma = cand;
      }
      if (cand.length >= 3) queue.push(cand);
    }
    for (const base of prefixCandidates(cur)) {
      if (!base || base.length < 3 || visited.has(base)) continue;
      visited.add(base);
      const r = FREQ_RANK.get(base);
      // Only collapse transparent prefix words when the base is a common everyday word (rank <= 3500)
      if (r && r <= 3500 && (!bestRank || r < bestRank)) {
        bestRank = r;
        bestLemma = base;
      }
      if (base.length >= 3) queue.push(base);
    }
  }

  if (bestRank > 0) {
    return { lemma: bestLemma, rank: bestRank, inDict: true };
  }

  // The frequency list is finite. A plausible English word outside it is rarer
  // than the last listed word, not rank 0 (which means "not a word").
  if (lower.length >= 4 && /[aeiouy]/.test(lower) && !/(.)\1\1/.test(lower)) {
    return { lemma: lower, rank: UNKNOWN_WORD_RANK, inDict: false };
  }

  return { lemma: lower, rank: 0, inDict: false };
}

export function getLevelLabel(vocabSize) {
  const n = Number(vocabSize) || 0;
  if (n < 2000) return "A1–A2 · 基础起步";
  if (n < 4000) return "B1 · 高中 / 日常阅读";
  if (n < 6000) return "B2 · 大学四级 / 进阶阅读";
  if (n < 8500) return "B2+ · 大学六级 / 雅思 6.5";
  if (n < 11500) return "C1 · 托福 / 雅思 7.5";
  if (n < 15000) return "C1+ · 专业英文阅读";
  return "C2 · GRE / 母语级阅读";
}

function bandLabelForRank(rank) {
  if (rank <= 1500) return "高频基础";
  if (rank <= 3500) return "常用阅读";
  if (rank <= 6000) return "四六级区间";
  if (rank <= 9500) return "雅思托福区间";
  if (rank <= 14000) return "深度阅读区间";
  return "高阶 / GRE 区间";
}

function isGoodTestWord(word) {
  if (!word || word.length < 4 || word.length > 14) return false;
  if (
    word.endsWith("ing") ||
    word.endsWith("ed") ||
    (word.endsWith("s") && !word.endsWith("ss") && !word.endsWith("us") && !word.endsWith("is"))
  ) {
    return false;
  }
  return true;
}

function pickWordNearRank(targetRank, usedSet, radius = 320) {
  const center = Math.max(200, Math.min(FREQ_LIST.length - 1, Math.round(targetRank)));
  for (let r = radius; r <= 3000; r *= 2) {
    const start = Math.max(150, center - r);
    const end = Math.min(FREQ_LIST.length - 1, center + r);
    const pool = [];
    for (let i = start; i <= end; i++) {
      const w = FREQ_LIST[i];
      if (!usedSet.has(w) && isGoodTestWord(w)) {
        pool.push({ word: w, rank: i + 1 });
      }
    }
    if (pool.length) {
      return pool[Math.floor(Math.random() * pool.length)];
    }
  }
  return { word: FREQ_LIST[center], rank: center + 1 };
}

function pickPseudoword(usedSet) {
  const pool = PSEUDOWORDS.filter((w) => !usedSet.has(w));
  if (!pool.length) return PSEUDOWORDS[0];
  return pool[Math.floor(Math.random() * pool.length)];
}

// ---- Scientific Two-Stage Adaptive Test (36 items: 30 real + 6 pseudowords) ----

export const ADAPTIVE_TOTAL_ITEMS = 36;
const STAGE1_LENGTH = 14; // 12 real + 2 pseudowords
const STAGE1_STEPS = [2600, 2200, 1800, 1500, 1200, 1000, 850, 750, 650, 600, 550, 500];
const PSEUDO_SLOTS = new Set([5, 11, 17, 22, 28, 33]); // 0-indexed slots (6 hidden pseudowords)
const STAGE2_OFFSETS = [
  -3200, -2400, -1800, -1400, -1000, -700, -400, -200, 0,
  200, 400, 700, 1000, 1400, 1800, 2400, 3200, 4200
];

function choiceToWeight(choice) {
  if (choice === "known" || choice === true) return 1.0;
  if (choice === "vague") return 0.35;
  return 0.0;
}

/**
 * Stateless adaptive item selector: given the history of answered items,
 * returns the next item (or `{ done: true }` when 36 items are completed).
 */
export function getNextAdaptiveItem(history = [], stage2Plan = null) {
  const index = history.length;
  if (index >= ADAPTIVE_TOTAL_ITEMS) {
    return { done: true };
  }

  const used = new Set(history.map((h) => String(h.word || "").toLowerCase()));
  const stage = index < STAGE1_LENGTH ? 1 : 2;

  if (PSEUDO_SLOTS.has(index)) {
    const word = pickPseudoword(used);
    return {
      done: false,
      index,
      total: ADAPTIVE_TOTAL_ITEMS,
      stage,
      stageLabel: stage === 1 ? "阶段 1/2 · 正在定位你的词汇边界" : "阶段 2/2 · 边界精准校准",
      word,
      rank: 0,
      isPseudo: true,
      bandLabel: stage === 1 ? "自适应探测" : "边界校准",
      stage2Plan
    };
  }

  if (stage === 1) {
    // Reconstruct staircase cursor from Stage 1 real answers
    let cursor = 4500;
    let realIdx = 0;
    for (const h of history) {
      if (h.isPseudo) continue;
      const step = STAGE1_STEPS[Math.min(realIdx, STAGE1_STEPS.length - 1)];
      const w = choiceToWeight(h.choice);
      if (w >= 0.9) cursor = Math.min(19200, cursor + step);
      else if (w > 0) cursor = Math.max(400, cursor - Math.round(step * 0.35));
      else cursor = Math.max(400, cursor - step);
      realIdx++;
    }
    const picked = pickWordNearRank(cursor, used, 280);
    return {
      done: false,
      index,
      total: ADAPTIVE_TOTAL_ITEMS,
      stage: 1,
      stageLabel: "阶段 1/2 · 正在定位你的词汇边界",
      word: picked.word,
      rank: picked.rank,
      isPseudo: false,
      bandLabel: bandLabelForRank(picked.rank),
      stage2Plan: null
    };
  }

  // Stage 2: build a shuffled rank plan centered around Stage 1 boundary once
  let plan = Array.isArray(stage2Plan) && stage2Plan.length ? stage2Plan : null;
  if (!plan) {
    const s1Reals = history.filter((h) => !h.isPseudo);
    const tail = s1Reals.slice(-6);
    const boundary = tail.length
      ? tail.reduce((acc, h) => acc + Number(h.rank || 4500), 0) / tail.length
      : 4500;
    plan = STAGE2_OFFSETS.map((off) => Math.max(300, Math.min(19800, Math.round(boundary + off))));
    // Deterministic-free shuffle so user doesn't feel predictable easy->hard pattern
    for (let i = plan.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [plan[i], plan[j]] = [plan[j], plan[i]];
    }
  }

  const s2RealDone = history.slice(STAGE1_LENGTH).filter((h) => !h.isPseudo).length;
  const targetRank = plan[Math.min(s2RealDone, plan.length - 1)] || 5000;
  const picked = pickWordNearRank(targetRank, used, 220);

  return {
    done: false,
    index,
    total: ADAPTIVE_TOTAL_ITEMS,
    stage: 2,
    stageLabel: "阶段 2/2 · 边界精准校准",
    word: picked.word,
    rank: picked.rank,
    isPseudo: false,
    bandLabel: bandLabelForRank(picked.rank),
    stage2Plan: plan
  };
}

/**
 * Psychometric scoring with LexTALE/Huibregtse false-alarm correction + logistic curve fitting.
 * answers: Array<{ word, rank, isPseudo, choice: "known" | "vague" | "unknown" }>
 */
export function scoreAdaptiveTest(answers = []) {
  const realAnswers = [];
  const pseudoAnswers = [];

  for (const a of answers) {
    if (a?.isPseudo) pseudoAnswers.push(a);
    else if (a?.word) realAnswers.push(a);
  }

  // 1. Pseudoword false-alarm rate (FAR)
  let pseudoFalseWeight = 0;
  let pseudoCorrect = 0;
  const pseudoMissedWords = [];
  for (const p of pseudoAnswers) {
    const w = choiceToWeight(p.choice);
    pseudoFalseWeight += w;
    if (w === 0) pseudoCorrect++;
    else pseudoMissedWords.push(p.word);
  }
  const pseudoTotal = pseudoAnswers.length;
  const falseAlarmRate = pseudoTotal > 0 ? pseudoFalseWeight / pseudoTotal : 0;

  let confidence = "高";
  let confidenceNote = `拟词校验 ${pseudoCorrect}/${pseudoTotal} 全部识破，自评非常扎实，估算误差小。`;
  if (!realAnswers.length || pseudoTotal === 0) {
    confidence = "偏低";
    confidenceNote = "本次作答不完整或没有拟词校验，词汇量结果只能作为粗略参考。";
  } else if (falseAlarmRate > 0.3) {
    confidence = "偏低";
    confidenceNote = `有 ${pseudoMissedWords.length} 个不存在的拟词（${pseudoMissedWords.slice(0, 3).join("、")}）被选为认识/模糊，系统已自动下调虚高偏差。`;
  } else if (falseAlarmRate > 0.1) {
    confidence = "中";
    confidenceNote = `拟词校验 ${pseudoCorrect}/${pseudoTotal}，存在轻度眼熟误判，已通过校准公式自动修正。`;
  }

  // 2. Logistic psychometric curve fit over real answers
  // P(know | rank, theta) = 1 / (1 + exp((rank - theta) / sigma))
  const sigma = 1800;
  const adjustedPoints = realAnswers.map((a) => {
    const raw = choiceToWeight(a.choice);
    const corrected = Math.max(0, (raw - falseAlarmRate) / Math.max(0.25, 1 - falseAlarmRate));
    return { rank: Number(a.rank || 5000), score: corrected, raw, word: a.word, choice: a.choice };
  });

  let bestTheta = 3000;
  let bestLoss = Infinity;
  for (let theta = 500; theta <= 20000; theta += 100) {
    let loss = 0;
    for (const pt of adjustedPoints) {
      const pred = 1 / (1 + Math.exp((pt.rank - theta) / sigma));
      const diff = pt.score - pred;
      loss += diff * diff;
    }
    if (loss < bestLoss) {
      bestLoss = loss;
      bestTheta = theta;
    }
  }

  // Edge clamping when all known or all unknown
  const avgCorrected = adjustedPoints.length
    ? adjustedPoints.reduce((s, p) => s + p.score, 0) / adjustedPoints.length
    : 0;
  if (avgCorrected <= 0.05) bestTheta = 800;
  if (avgCorrected >= 0.96 && falseAlarmRate === 0) bestTheta = Math.max(bestTheta, 18000);

  const rmse = adjustedPoints.length ? Math.sqrt(bestLoss / adjustedPoints.length) : 0.3;
  const margin = Math.max(300, Math.min(1800, Math.round((350 + rmse * 1100 + falseAlarmRate * 1200) / 100) * 100));

  // Recommend highlighting slightly below 50% boundary so "vague/familiar" words get gentle hints
  const recommendThreshold = Math.max(500, Math.min(18000, Math.round((bestTheta * 0.88) / 100) * 100));

  // 3. Mastery breakdown across 5 readable reading tiers
  const tiers = [
    { label: "基础 0–3k", min: 1, max: 3000 },
    { label: "四级 3–6k", min: 3001, max: 6000 },
    { label: "六级/雅思 6–10k", min: 6001, max: 10000 },
    { label: "托福/深度 10–14k", min: 10001, max: 14000 },
    { label: "GRE/高阶 14–20k", min: 14001, max: 20500 }
  ];
  const breakdown = tiers.map((t) => {
    const items = adjustedPoints.filter((p) => p.rank >= t.min && p.rank <= t.max);
    if (!items.length) {
      // Estimate from fitted logistic curve when adaptive test skipped far-away tiers
      const mid = (t.min + t.max) / 2;
      const estPct = Math.round((1 / (1 + Math.exp((mid - bestTheta) / sigma))) * 100);
      return { label: t.label, tested: 0, ratio: estPct, estimated: true };
    }
    const avg = items.reduce((s, p) => s + p.score, 0) / items.length;
    return { label: t.label, tested: items.length, ratio: Math.round(avg * 100), estimated: false };
  });

  // Collect words the user didn't know or was vague about (within reasonable learning range)
  const unknownWords = realAnswers
    .filter((a) => a.choice === "unknown" || a.choice === "vague")
    .sort((a, b) => Number(a.rank || 0) - Number(b.rank || 0))
    .slice(0, 12)
    .map((a) => ({ word: a.word, rank: a.rank, choice: a.choice }));

  return {
    estimatedVocab: bestTheta,
    margin,
    recommendThreshold,
    levelLabel: getLevelLabel(bestTheta),
    confidence,
    confidenceNote,
    falseAlarmRate: Math.round(falseAlarmRate * 100),
    pseudoTotal,
    pseudoCorrect,
    pseudoMissedWords,
    breakdown,
    unknownWords
  };
}
