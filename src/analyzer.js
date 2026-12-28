// Rule-based request analyzer: classifies what a request is asking for so the
// strategy layer can match it against model capabilities. Deterministic,
// dependency-free and cheap — good enough to rank candidates, and always
// overridable by an operator's own data.

// Literal code: fenced blocks, declarations/statements, file extensions.
const CODE_SYNTAX_RE = /```|function\s|def\s+\w+\s*\(|class\s+\w|import\s+\w|require\(|SELECT\s+.*\s+FROM|<\/?[a-z]+>|npm\s|pip\s|git\s+|interface\s|const\s+\w+\s*=|let\s+\w+\s*=|#include|public\s+(?:static|class|void)|console\.log|printf\(|=>|\b[\w-]+\.(?:py|js|ts|go|java|c|cpp|rs|sh|rb|php)\b|\bDockerfile\b|package\.json/i;
// Task asks without code in them: a build/debug verb followed by a code
// artefact or language, e.g. "write a python quicksort".
const CODE_TASK_RE = /(?:\b(?:write|implement|build|create|generate|refactor|debug|fix|optimi[sz]e|review|convert|port)\b|写|编写|实现|生成|重构|调试|修复|优化)[^.。\n]{0,40}?(?:\b(?:code|function|script|program|algorithm|snippet|class|module|api|endpoint|query|regex|tests?|unit test|bug|stack trace|compiler|parser|cli|app|python|java|javascript|typescript|golang|rust|ruby|php|swift|kotlin|scala|sql|html|css|react|vue|django|flask|pandas|numpy|node\.?js)\b|代码|函数|脚本|程序|算法|单元测试|正则|排序|递归|链表|二叉树|接口)/i;
// Unambiguous CS vocabulary, even when no verb is present.
const CODE_TERM_RE = /quicksort|merge sort|bubble sort|binary search|linked list|hash (?:map|table)|binary tree|fibonacci|时间复杂度|快速排序|归并排序|冒泡排序|二分查找|链表|二叉树/i;
const MATH_RE = /\d+\s*[+\-*/^%]\s*\d|integral|derivative|matrix|eigen|equation|proof|theorem|probability|calculus|linear algebra|微积分|矩阵|方程|证明/i;
const REASONING_RE = /step[- ]by[- ]step|reason about|why\s+does|explain why|analyze|trade[- ]?off|root cause|derive|prove that|逐步|分析|推演|为什么/i;
const VISION_HINT_RE = /image|picture|photo|screenshot|diagram|chart in|图片|截图/i;

function collectText(parsedBody, protocol) {
  const parts = [];
  if (!parsedBody || typeof parsedBody !== 'object') return parts;

  const pushContent = (content) => {
    if (typeof content === 'string') {
      parts.push(content);
    } else if (Array.isArray(content)) {
      for (const block of content) {
        if (block && typeof block === 'object' && typeof block.text === 'string') parts.push(block.text);
      }
    }
  };

  if (protocol === 'anthropic') {
    pushContent(parsedBody.system);
    for (const message of parsedBody.messages || []) pushContent(message?.content);
  } else {
    if (typeof parsedBody.messages === 'string') parts.push(parsedBody.messages);
    for (const message of parsedBody.messages || []) pushContent(message?.content);
  }
  return parts;
}

function hasImageContent(parsedBody, protocol) {
  const messages = parsedBody?.messages;
  if (!Array.isArray(messages)) return false;
  for (const message of messages) {
    if (!Array.isArray(message?.content)) continue;
    for (const block of message.content) {
      if (!block || typeof block !== 'object') continue;
      if (protocol === 'anthropic' && block.type === 'image') return true;
      if (protocol === 'openai' && (block.type === 'image_url' || block.type === 'input_image')) return true;
    }
  }
  return false;
}

const LONGFORM_CHARS = 24_000; // ~6k tokens of context before "long-form" matters
const TOOL_CALLS_HINT = 'tools';

export function analyze(parsedBody, protocol) {
  const text = collectText(parsedBody, protocol).join('\n');
  const signals = [];

  const weights = { code: 0, math: 0, reasoning: 0, longform: 0, chat: 0, vision: 0 };
  let hits = 0;

  if (CODE_SYNTAX_RE.test(text) || CODE_TASK_RE.test(text) || CODE_TERM_RE.test(text)) {
    weights.code = 1;
    signals.push('code');
    hits++;
  }
  if (MATH_RE.test(text)) {
    weights.math = 1;
    signals.push('math');
    hits++;
  }
  if (REASONING_RE.test(text)) {
    weights.reasoning = 1;
    signals.push('reasoning');
    hits++;
  }
  if (text.length >= LONGFORM_CHARS) {
    weights.longform = 1;
    signals.push('longform');
    hits++;
  }
  if (hasImageContent(parsedBody, protocol) || VISION_HINT_RE.test(text)) {
    weights.vision = 1;
    signals.push('vision');
    hits++;
  }
  if (Array.isArray(parsedBody?.tools) && parsedBody.tools.length) {
    signals.push(TOOL_CALLS_HINT);
  }

  // Anything unclassified is ordinary conversation; give it weight so the
  // capability profile never sums to zero (cheap+fast models shine here).
  if (hits === 0) weights.chat = 1;
  else weights.chat = 0.25;

  // Rough token estimate (~4 chars/token). Good enough for cost thresholds;
  // never pretend to be exact.
  const estInputTokens = Math.ceil(text.length / 4);

  // Complexity blends how "hard" the detected capabilities are, how much
  // context there is, and how many signals fired. Plain chat stays near 0 so
  // `economic` keeps picking the cheapest model; code/math/reasoning pushes it
  // up so `economic` requires a stronger candidate.
  const hard = (weights.code + weights.math + weights.reasoning + weights.vision) / 4;
  const lengthScore = Math.min(1, text.length / 8000);
  const signalScore = Math.min(1, hits / 3);
  const complexity = Math.min(1, 0.5 * hard + 0.3 * lengthScore + 0.2 * signalScore);

  // Confidence in the classification. No signal means we cannot say much, so
  // `smart` treats it as low-confidence and falls back to price.
  const confidence =
    hits === 0
      ? 0.3
      : Math.min(1, 0.5 + 0.15 * hits + 0.1 * Math.min(1, text.length / 2000));

  return { weights, signals, textChars: text.length, estInputTokens, complexity, confidence };
}
