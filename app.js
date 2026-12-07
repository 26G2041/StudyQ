import { auth, db } from "./firebase.js";
import {
  createUserWithEmailAndPassword,
  signInWithEmailAndPassword,
  onAuthStateChanged,
  signOut
} from "https://www.gstatic.com/firebasejs/11.0.2/firebase-auth.js";
import {
  ref,
  get,
  set,
  push,
  update,
  remove,
  onValue,
  serverTimestamp
} from "https://www.gstatic.com/firebasejs/11.0.2/firebase-database.js";

const $ = (id) => document.getElementById(id);
const GEMINI_KEY_STORAGE = "studyq_gemini_api_key";
const GEMINI_MODEL_STORAGE = "studyq_gemini_model";
const DEFAULT_GEMINI_MODEL = "gemini-3.8-flash";
const MAX_PDF_BYTES = 18 * 1024 * 1024; // 18MB (Gemini inlineData 20MB制限に余裕を持たせる)

let currentUser = null;
let isAdmin = false;
let questions = {};
let profile = {};
let currentSet = [];
let currentIndex = 0;
let answered = false;
let activeMode = "quiz";
let questionsListenerStarted = false;
let profileListenerStarted = false;

const categoryStates = {
  add: {
    mode: "existing",
    touched: false,
    pending: null,
    selectId: "existingCategorySelect",
    inputId: "newCategory",
    existingPanelId: "existingCategoryPanel",
    newPanelId: "newCategoryPanel",
    labelId: "categoryFieldLabel",
    hintId: "categoryDuplicateHint"
  },
  pdf: {
    mode: "existing",
    touched: false,
    pending: null,
    selectId: "pdfExistingCategorySelect",
    inputId: "pdfNewCategory",
    existingPanelId: "pdfExistingCategoryPanel",
    newPanelId: "pdfNewCategoryPanel",
    labelId: "pdfCategoryFieldLabel",
    hintId: "pdfCategoryDuplicateHint"
  }
};

let aiGenerating = false;
let aiUndoSnapshot = null;

let selectedPdfFile = null;
let pdfGenerating = false;
let pdfGeneratedDrafts = [];

const msg = (id, text) => {
  const el = $(id);
  if (el) el.textContent = text;
};
const normalize = (value) =>
  String(value ?? "").trim().toLocaleLowerCase().replace(/\s+/g, " ");
const values = (object) =>
  Object.entries(object || {}).map(([id, value]) => ({ id, ...value }));
const attempts = () =>
  values(profile.attempts || {}).sort((a, b) => (b.at || 0) - (a.at || 0));
const stats = () => {
  const records = attempts();
  const correct = records.filter((record) => record.correct).length;
  return {
    total: records.length,
    correct,
    rate: records.length ? Math.round(correct / records.length * 100) : 0
  };
};

function formatBytes(bytes) {
  if (!bytes) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function friendly(error) {
  const messages = {
    "auth/weak-password": "パスワードは6文字以上にしてください。",
    "auth/email-already-in-use": "このメールアドレスは登録済みです。",
    "auth/invalid-email": "メールアドレスの形式を確認してください。",
    "auth/invalid-credential": "メールアドレスまたはパスワードを確認してください。",
    "auth/network-request-failed": "ネットワーク接続を確認してください。"
  };
  return messages[error.code] || "処理できませんでした。入力内容とFirebase設定を確認してください。";
}

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (character) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;"
  })[character]);
}

function showTab(tab) {
  if (tab.startsWith("admin") && !isAdmin) return;
  document.querySelectorAll(".tab").forEach((section) => section.classList.add("hidden"));
  $(tab).classList.remove("hidden");
  document.querySelectorAll("[data-tab]").forEach((button) => {
    const isAdminTab = tab === "adminAdd" || tab === "adminPdf" || tab === "adminManage";
    button.classList.toggle("active", button.dataset.tab === tab || (isAdminTab && button.dataset.tab === "adminManage"));
  });
}

document.querySelectorAll("[data-tab]").forEach((button) => {
  button.addEventListener("click", () => showTab(button.dataset.tab));
});
document.querySelectorAll("[data-go]").forEach((button) => {
  button.addEventListener("click", () => showTab(button.dataset.go));
});
document.querySelectorAll("[data-start-mode]").forEach((button) => {
  button.addEventListener("click", () => start(button.dataset.startMode));
});
document.querySelectorAll("[data-admin-tab]").forEach((button) => {
  button.addEventListener("click", () => {
    if (!isAdmin) return;
    showTab(button.dataset.adminTab);
  });
});

$("loginBtn").addEventListener("click", async () => {
  try {
    await signInWithEmailAndPassword(auth, $("email").value.trim(), $("password").value);
    msg("authMessage", "ログインしました。");
  } catch (error) {
    msg("authMessage", friendly(error));
  }
});

$("signupBtn").addEventListener("click", async () => {
  try {
    await createUserWithEmailAndPassword(auth, $("email").value.trim(), $("password").value);
    msg("authMessage", "登録しました。");
  } catch (error) {
    msg("authMessage", friendly(error));
  }
});

$("logoutBtn").addEventListener("click", async () => {
  try {
    await signOut(auth);
  } catch {
    msg("globalMessage", "ログアウトできませんでした。通信状態を確認してください。");
  }
});

onAuthStateChanged(auth, async (user) => {
  currentUser = user;
  $("authView").classList.toggle("hidden", Boolean(user));
  $("appView").classList.toggle("hidden", !user);

  if (!user) {
    $("userLabel").textContent = "ログインしていません";
    isAdmin = false;
    $("adminManageNav").classList.add("hidden");
    $("logoutBtn").classList.add("hidden");
    questions = {};
    profile = {};
    questionsListenerStarted = false;
    profileListenerStarted = false;
    return;
  }

  $("userLabel").textContent = user.email || "ログイン中";
  $("logoutBtn").classList.remove("hidden");

  try {
    const adminSnapshot = await get(ref(db, `admins/${user.uid}`));
    if (currentUser?.uid !== user.uid) return;
    isAdmin = adminSnapshot.val() === true;
    $("adminManageNav").classList.toggle("hidden", !isAdmin);

    if (!questionsListenerStarted) {
      questionsListenerStarted = true;
      onValue(ref(db, "questions"), (snapshot) => {
        questions = snapshot.val() || {};
        renderAdminList();
        renderAdminCategoryOptions();
        renderAllCategorySelectors();
        renderCategoryOptions();
        renderLearningLibrary();
        renderReviewCount();
      }, () => {
        msg("globalMessage", "問題を読み込めませんでした。データベースの読み取りルールを確認してください。");
      });
    }

    if (!profileListenerStarted) {
      profileListenerStarted = true;
      onValue(ref(db, `users/${user.uid}`), (snapshot) => {
        profile = snapshot.val() || {};
        renderStats();
        renderReviewCount();
        renderHistory();
      }, () => {
        msg("globalMessage", "学習記録を読み込めませんでした。データベースルールを確認してください。");
      });
    }
  } catch {
    msg("globalMessage", "アカウント情報を確認できませんでした。Firebaseの接続とルールを確認してください。");
  }
});

function renderStats() {
  const result = stats();
  ["homeAttempts", "histAttempts"].forEach((id) => { $(id).textContent = result.total; });
  ["homeCorrect", "histCorrect"].forEach((id) => { $(id).textContent = result.correct; });
  ["homeRate", "histRate"].forEach((id) => { $(id).textContent = `${result.rate}%`; });
}

function renderReviewCount() {
  const mistakeIds = Object.keys(profile.mistakes || {}).filter((id) => questions[id]);
  msg("reviewCount", `${mistakeIds.length}問が復習対象です。`);
}

function renderHistory() {
  const records = attempts().slice(0, 30);
  $("historyList").innerHTML = records.length
    ? records.map((record) => `
      <div class="item">
        <b>${escapeHtml(record.questionText || "問題")}</b>
        <div class="muted">${record.correct ? "正解" : "不正解"} ・ ${new Date(record.at || Date.now()).toLocaleString("ja-JP")}</div>
      </div>
    `).join("")
    : "まだ学習記録はありません。";
}

function renderCategoryOptions() {
  const select = $("quizCategorySelect");
  const selected = select.value;
  const categories = [...new Set(
    values(questions)
      .map((question) => String(question.category || "").trim())
      .filter(Boolean)
  )].sort((a, b) => a.localeCompare(b, "ja"));

  select.replaceChildren();
  const allOption = document.createElement("option");
  allOption.value = "all";
  allOption.textContent = "すべてのカテゴリ";
  select.appendChild(allOption);

  categories.forEach((category) => {
    const option = document.createElement("option");
    option.value = category;
    option.textContent = category;
    select.appendChild(option);
  });

  if ([...select.options].some((option) => option.value === selected)) {
    select.value = selected;
  }
}

function renderLearningLibrary() {
  const select = $("libraryCategorySelect");
  if (!select) return;

  const selected = select.value;
  const categories = [...new Set(
    values(questions)
      .map((question) => String(question.category || "").trim())
      .filter(Boolean)
  )].sort((a, b) => a.localeCompare(b, "ja"));

  select.replaceChildren();
  const placeholder = document.createElement("option");
  placeholder.value = "";
  placeholder.textContent = "カテゴリを選択してください";
  select.appendChild(placeholder);

  categories.forEach((category) => {
    const option = document.createElement("option");
    option.value = category;
    option.textContent = category;
    select.appendChild(option);
  });

  if (categories.includes(selected)) select.value = selected;
  renderLearningLibraryList();
}

function renderLearningLibraryList() {
  const category = $("libraryCategorySelect").value;
  const list = $("learningLibraryList");

  if (!category) {
    msg("libraryCount", questions && Object.keys(questions).length
      ? "カテゴリを選択してください。"
      : "まだ問題が登録されていません。");
    list.replaceChildren();
    return;
  }

  const matched = values(questions).filter((question) =>
    String(question.category || "").trim() === category
  );

  msg("libraryCount", `${category}：${matched.length}問`);

  if (!matched.length) {
    list.textContent = "このカテゴリには問題が登録されていません。";
    return;
  }

  list.innerHTML = matched.map((question, index) => `
    <details class="learning-card">
      <summary>
        <span class="card-number">${String(index + 1).padStart(2, "0")}</span>
        <span class="learning-question">${escapeHtml(question.question || "（問題文なし）")}</span>
        <span class="card-chevron" aria-hidden="true">⌄</span>
      </summary>
      <div class="learning-card-body">
        <div class="learning-detail"><h4>正解</h4><p class="answer-text">${escapeHtml(question.answer || "解答は登録されていません。")}</p></div>
        <div class="learning-detail"><h4>解説</h4><p>${escapeHtml(question.explanation || "解説は登録されていません。")}</p></div>
      </div>
    </details>
  `).join("");
}

$("libraryCategorySelect").addEventListener("change", renderLearningLibraryList);

function start(mode) {
  const allQuestions = values(questions);
  let filtered = allQuestions;

  // カテゴリ選択は通常の問題演習にだけ適用。復習は全カテゴリから抽出する。
  if (mode === "quiz") {
    const selectedCategory = $("quizCategorySelect").value;
    if (selectedCategory !== "all") {
      filtered = filtered.filter((question) =>
        String(question.category || "").trim() === selectedCategory
      );
    }
  } else if (mode === "review") {
    filtered = filtered.filter((question) => Boolean(profile.mistakes?.[question.id]));
  }

  currentSet = filtered.sort(() => Math.random() - 0.5);
  currentIndex = 0;
  activeMode = mode;

  if (!currentSet.length) {
    msg("qText", mode === "review"
      ? "復習する問題はありません。"
      : "このカテゴリにはまだ問題が登録されていません。");
    $("qCategory").textContent = "";
    $("qCounter").textContent = "";
    $("answerInput").value = "";
    $("answerInput").disabled = true;
    $("checkBtn").disabled = true;
    $("nextBtn").disabled = true;
    $("feedback").classList.add("hidden");
    showTab("quiz");
    return;
  }

  showTab("quiz");
  showQuestion();
}

function showQuestion() {
  const question = currentSet[currentIndex];
  answered = false;
  $("qCategory").textContent = question.category || "未分類";
  $("qCounter").textContent = `${currentIndex + 1} / ${currentSet.length}`;
  $("quizProgress").style.width = `${Math.round((currentIndex / currentSet.length) * 100)}%`;
  $("qText").textContent = question.question || "";
  $("answerInput").value = "";
  $("answerInput").disabled = false;
  $("checkBtn").disabled = false;
  $("nextBtn").disabled = true;
  $("feedback").classList.add("hidden");
  $("quizStage").classList.add("is-active");
}

$("startQuizBtn").addEventListener("click", () => start("quiz"));
$("startReviewBtn").addEventListener("click", () => start("review"));
$("startReviewBtnLegacy")?.addEventListener("click", () => start("review"));

$("answerInput").addEventListener("keydown", (event) => {
  if (event.key === "Enter" && !$("checkBtn").disabled) $("checkBtn").click();
});

$("checkBtn").addEventListener("click", async () => {
  if (answered || !currentUser) return;
  const question = currentSet[currentIndex];
  const userAnswer = $("answerInput").value;
  if (!userAnswer.trim()) {
    msg("globalMessage", "解答を入力してください。");
    return;
  }

  const correct = normalize(userAnswer) === normalize(question.answer);
  answered = true;
  $("answerInput").disabled = true;
  $("checkBtn").disabled = true;
  $("nextBtn").disabled = false;

  const feedback = $("feedback");
  feedback.classList.remove("hidden", "good", "bad");
  feedback.classList.add(correct ? "good" : "bad");
  feedback.innerHTML = `
    <b>${correct ? "正解！" : "不正解"}</b><br>
    正解：${escapeHtml(question.answer)}
    ${question.explanation ? `<br>解説：${escapeHtml(question.explanation)}` : ""}
  `;

  const attemptId = push(ref(db, `users/${currentUser.uid}/attempts`)).key;
  const updates = {};
  updates[`users/${currentUser.uid}/attempts/${attemptId}`] = {
    questionId: question.id,
    questionText: question.question,
    userAnswer,
    correct,
    at: Date.now()
  };
  updates[`users/${currentUser.uid}/mistakes/${question.id}`] = correct ? null : true;

  try {
    await update(ref(db), updates);
    msg("globalMessage", "");
  } catch {
    msg("globalMessage", "学習記録を保存できませんでした。データベースルールを確認してください。");
  }
});

$("nextBtn").addEventListener("click", () => {
  currentIndex += 1;
  if (currentIndex >= currentSet.length) {
    msg("qText", "このセットは終了です！");
    $("qCounter").textContent = "完了";
    $("quizProgress").style.width = "100%";
    $("qCategory").textContent = "";
    $("answerInput").value = "";
    $("answerInput").disabled = true;
    $("checkBtn").disabled = true;
    $("nextBtn").disabled = true;
    return;
  }
  showQuestion();
});

// --- Gemini API Configuration (A案: localStorage管理) ---
function getStoredGeminiKey() {
  try {
    return localStorage.getItem(GEMINI_KEY_STORAGE) || "";
  } catch {
    return "";
  }
}

function getStoredGeminiModel() {
  try {
    return localStorage.getItem(GEMINI_MODEL_STORAGE) || DEFAULT_GEMINI_MODEL;
  } catch {
    return DEFAULT_GEMINI_MODEL;
  }
}

function initGeminiConfigUI() {
  const keyInput = $("geminiApiKeyInput");
  const modelSelect = $("geminiModelSelect");
  const statusBadge = $("aiConfigStatus");
  const box = $("aiConfigBox");
  const pdfNotice = $("pdfApiKeyNotice");
  if (!keyInput || !modelSelect || !statusBadge || !box) return;

  const savedKey = getStoredGeminiKey();
  const savedModel = getStoredGeminiModel();

  keyInput.value = savedKey;
  if ([...modelSelect.options].some((opt) => opt.value === savedModel)) {
    modelSelect.value = savedModel;
  }

  if (savedKey) {
    statusBadge.textContent = `設定済み（${modelSelect.value}）`;
    statusBadge.classList.remove("is-unset");
    statusBadge.classList.add("is-ready");
    box.open = false;
    pdfNotice?.classList.add("hidden");
  } else {
    statusBadge.textContent = "未設定";
    statusBadge.classList.remove("is-ready");
    statusBadge.classList.add("is-unset");
    box.open = true;
    pdfNotice?.classList.remove("hidden");
  }
  updatePdfGenerateButtonState();
}

$("saveGeminiKeyBtn")?.addEventListener("click", () => {
  const key = $("geminiApiKeyInput").value.trim();
  const model = $("geminiModelSelect").value;
  if (!key) {
    msg("aiConfigMessage", "APIキーを入力してください。");
    $("geminiApiKeyInput").focus();
    return;
  }
  try {
    localStorage.setItem(GEMINI_KEY_STORAGE, key);
    localStorage.setItem(GEMINI_MODEL_STORAGE, model);
    initGeminiConfigUI();
    msg("aiConfigMessage", "ブラウザに保存しました。");
    setTimeout(() => msg("aiConfigMessage", ""), 3000);
  } catch {
    msg("aiConfigMessage", "localStorageに保存できませんでした。ブラウザの設定を確認してください。");
  }
});

$("geminiModelSelect")?.addEventListener("change", () => {
  const savedKey = getStoredGeminiKey();
  if (!savedKey) return;
  try {
    localStorage.setItem(GEMINI_MODEL_STORAGE, $("geminiModelSelect").value);
    initGeminiConfigUI();
  } catch {
    // ignore storage errors
  }
});

$("clearGeminiKeyBtn")?.addEventListener("click", () => {
  try {
    localStorage.removeItem(GEMINI_KEY_STORAGE);
  } catch {
    // ignore
  }
  $("geminiApiKeyInput").value = "";
  initGeminiConfigUI();
  msg("aiConfigMessage", "APIキーを削除しました。");
});

initGeminiConfigUI();

// --- Shared Category Mode Switcher ("add" and "pdf") ---
function getSortedCategories() {
  return [...new Set(
    values(questions)
      .map((question) => String(question.category || "").trim())
      .filter(Boolean)
  )].sort((a, b) => a.localeCompare(b, "ja"));
}

function getCategoryDraft(targetKey) {
  const state = categoryStates[targetKey];
  const raw = state.mode === "existing"
    ? $(state.selectId).value.trim()
    : $(state.inputId).value.trim();
  const matched = getSortedCategories().find((cat) => normalize(cat) === normalize(raw));
  return matched || raw;
}

function setCategoryInputMode(targetKey, mode, { focus = false } = {}) {
  const state = categoryStates[targetKey];
  if (!state) return;
  state.mode = mode;

  document.querySelectorAll(`[data-category-target="${targetKey}"][data-category-mode]`).forEach((button) => {
    const isActive = button.dataset.categoryMode === mode;
    button.classList.toggle("active", isActive);
    button.setAttribute("aria-selected", String(isActive));
  });

  const isExisting = mode === "existing";
  $(state.existingPanelId).classList.toggle("hidden", !isExisting);
  $(state.newPanelId).classList.toggle("hidden", isExisting);
  $(state.labelId).htmlFor = isExisting ? state.selectId : state.inputId;

  if (!isExisting && focus) {
    $(state.inputId).focus();
  }
}

function updateCategoryDuplicateHint(targetKey) {
  const state = categoryStates[targetKey];
  if (!state) return;
  const hint = $(state.hintId);
  const input = $(state.inputId);
  if (!hint || !input) return;

  const value = input.value.trim();
  if (!value) {
    hint.classList.add("hidden");
    hint.textContent = "";
    return;
  }

  const matched = getSortedCategories().find((cat) => normalize(cat) === normalize(value));
  if (matched) {
    hint.textContent = `※ 既存のカテゴリ「${matched}」と同名のため、このカテゴリに追加されます。`;
    hint.classList.remove("hidden");
  } else {
    hint.classList.add("hidden");
    hint.textContent = "";
  }
}

function renderCategorySelectorForTarget(targetKey, counts, categories) {
  const state = categoryStates[targetKey];
  const select = $(state.selectId);
  if (!select) return;

  const previousValue = select.value;
  select.replaceChildren();

  const uncategorizedOption = document.createElement("option");
  uncategorizedOption.value = "";
  uncategorizedOption.textContent = "未分類（カテゴリなし）";
  select.appendChild(uncategorizedOption);

  categories.forEach((category) => {
    const option = document.createElement("option");
    option.value = category;
    option.textContent = `${category}（${counts[category]}問）`;
    select.appendChild(option);
  });

  if (state.pending !== null) {
    select.value = categories.includes(state.pending) ? state.pending : "";
    state.pending = null;
  } else if (categories.includes(previousValue)) {
    select.value = previousValue;
  }

  if (!state.touched) {
    setCategoryInputMode(targetKey, categories.length ? "existing" : "new");
  }
  updateCategoryDuplicateHint(targetKey);
}

function renderAllCategorySelectors() {
  const counts = {};
  values(questions).forEach((question) => {
    const cat = String(question.category || "").trim();
    if (cat) counts[cat] = (counts[cat] || 0) + 1;
  });
  const categories = Object.keys(counts).sort((a, b) => a.localeCompare(b, "ja"));

  Object.keys(categoryStates).forEach((targetKey) => {
    renderCategorySelectorForTarget(targetKey, counts, categories);
  });
}

document.querySelectorAll("[data-category-mode]").forEach((button) => {
  button.addEventListener("click", () => {
    const targetKey = button.dataset.categoryTarget || "add";
    const state = categoryStates[targetKey];
    if (!state) return;
    state.touched = true;
    setCategoryInputMode(targetKey, button.dataset.categoryMode, { focus: true });
  });
});

$("newCategory")?.addEventListener("input", () => updateCategoryDuplicateHint("add"));
$("pdfNewCategory")?.addEventListener("input", () => updateCategoryDuplicateHint("pdf"));

// --- AI Completion for Single Question Add ---
function clearAiFieldHighlights() {
  ["newQuestion", "newAnswer", "newExplanation"].forEach((id) => {
    $(id)?.classList.remove("ai-filled");
  });
}

function updateAiAssistState() {
  const btn = $("aiCompleteBtn");
  const hint = $("aiAssistHint");
  const undoBtn = $("aiUndoBtn");
  if (!btn || !hint) return;

  const q = $("newQuestion").value.trim();
  const a = $("newAnswer").value.trim();
  const e = $("newExplanation").value.trim();

  if (undoBtn) {
    undoBtn.classList.toggle("hidden", !aiUndoSnapshot || aiGenerating);
    undoBtn.disabled = aiGenerating;
  }

  if (aiGenerating) {
    btn.disabled = true;
    btn.classList.add("is-loading");
    $("aiCompleteBtnLabel").textContent = "生成中...";
    return;
  }

  btn.classList.remove("is-loading");
  $("aiCompleteBtnLabel").textContent = "AIで補完";

  if (!q && !a) {
    btn.disabled = true;
    hint.textContent = "問題または解答を入力すると、残りをAIで補完できます。";
    return;
  }

  const missing = [];
  if (!q) missing.push("問題");
  if (!a) missing.push("解答");
  if (!e) missing.push("解説");

  if (!missing.length) {
    btn.disabled = true;
    hint.textContent = "問題・解答・解説がすべて入力済みです（再生成したい項目は空欄にしてください）。";
    return;
  }

  btn.disabled = false;
  const sourceLabel = q && a ? "「問題・解答」" : q ? "「問題」" : "「解答」";
  hint.innerHTML = `${sourceLabel}をもとに <b>${escapeHtml(missing.join("・"))}</b> を補完します。`;
}

["newQuestion", "newAnswer", "newExplanation"].forEach((id) => {
  $(id)?.addEventListener("input", () => {
    $(id).classList.remove("ai-filled");
    aiUndoSnapshot = null;
    updateAiAssistState();
  });
});

$("aiUndoBtn")?.addEventListener("click", () => {
  if (!aiUndoSnapshot || aiGenerating) return;
  $("newQuestion").value = aiUndoSnapshot.question;
  $("newAnswer").value = aiUndoSnapshot.answer;
  $("newExplanation").value = aiUndoSnapshot.explanation;
  aiUndoSnapshot = null;
  clearAiFieldHighlights();
  updateAiAssistState();
  msg("adminMessage", "AI補完前の状態に戻しました。");
});

function handleGeminiHttpError(response, data) {
  const apiMsg = data?.error?.message || `HTTP ${response.status}`;
  if (response.status === 400 || response.status === 403) {
    return new Error(`APIキーまたはモデル設定を確認してください（${apiMsg}）`);
  }
  if (response.status === 429) {
    return new Error("APIの利用上限（レート制限）に達しました。少し待ってから再試行してください。");
  }
  return new Error(`AI処理に失敗しました（${apiMsg}）`);
}

async function requestGeminiCompletion({ apiKey, model, category, question, answer, explanation }) {
  const missingFields = [];
  if (!question) missingFields.push("question（問題文）");
  if (!answer) missingFields.push("answer（簡潔な正解）");
  if (!explanation) missingFields.push("explanation（わかりやすい解説）");

  const prompt = [
    "あなたは一問一答学習アプリ「StudyQ」の問題作成アシスタントです。",
    "与えられた入力内容をもとに、空欄になっている項目（問題文・正解・解説）を自然な日本語で補完してください。",
    "",
    "【厳守ルール】",
    "- すでに入力済みの項目は意味や表現を変えず、そのまま尊重すること。",
    "- answer（正解）は一問一答で入力回答しやすい簡潔な語句・短文にすること。",
    "- explanation（解説）は学習者が理解を深められるよう、2〜4文程度で簡潔かつ丁寧にまとめること。",
    "- カテゴリ名そのものを出力に含める必要はありません。",
    "",
    `【カテゴリ】${category || "指定なし"}`,
    `【現在の問題文】${question || "（未入力：作成してください）"}`,
    `【現在の正解】${answer || "（未入力：作成してください）"}`,
    `【現在の解説】${explanation || "（未入力：作成してください）"}`,
    `【補完対象】${missingFields.join("、")}`
  ].join("\n");

  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  const response = await fetch(endpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-goog-api-key": apiKey
    },
    body: JSON.stringify({
      contents: [{ parts: [{ text: prompt }] }],
      generationConfig: {
        responseMimeType: "application/json",
        responseSchema: {
          type: "OBJECT",
          properties: {
            question: { type: "STRING", description: "一問一答の問題文" },
            answer: { type: "STRING", description: "簡潔な正解" },
            explanation: { type: "STRING", description: "学習者向けのわかりやすい解説" }
          },
          required: ["question", "answer", "explanation"]
        }
      }
    })
  });

  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw handleGeminiHttpError(response, data);
  }

  const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text;
  if (!rawText) {
    throw new Error("AIから有効な応答を取得できませんでした。");
  }

  return JSON.parse(rawText);
}

$("aiCompleteBtn")?.addEventListener("click", async () => {
  if (!isAdmin || aiGenerating) return;

  const apiKey = getStoredGeminiKey();
  if (!apiKey) {
    $("aiConfigBox").open = true;
    $("geminiApiKeyInput").focus();
    msg("adminMessage", "先に「Gemini API設定」でAPIキーを保存してください。");
    return;
  }

  const currentQ = $("newQuestion").value.trim();
  const currentA = $("newAnswer").value.trim();
  const currentE = $("newExplanation").value.trim();
  if (!currentQ && !currentA) return;

  const model = getStoredGeminiModel();
  const category = getCategoryDraft("add");
  const snapshotBefore = {
    question: $("newQuestion").value,
    answer: $("newAnswer").value,
    explanation: $("newExplanation").value
  };

  aiGenerating = true;
  msg("adminMessage", "");
  updateAiAssistState();

  try {
    const generated = await requestGeminiCompletion({
      apiKey,
      model,
      category,
      question: currentQ,
      answer: currentA,
      explanation: currentE
    });

    clearAiFieldHighlights();
    const filledNames = [];

    if (!currentQ && generated.question) {
      $("newQuestion").value = String(generated.question).trim();
      $("newQuestion").classList.add("ai-filled");
      filledNames.push("問題");
    }
    if (!currentA && generated.answer) {
      $("newAnswer").value = String(generated.answer).trim();
      $("newAnswer").classList.add("ai-filled");
      filledNames.push("正解");
    }
    if (!currentE && generated.explanation) {
      $("newExplanation").value = String(generated.explanation).trim();
      $("newExplanation").classList.add("ai-filled");
      filledNames.push("解説");
    }

    if (filledNames.length) {
      aiUndoSnapshot = snapshotBefore;
      msg("adminMessage", `AIで「${filledNames.join("・")}」を補完しました。内容を確認して登録してください。`);
    } else {
      msg("adminMessage", "補完できる新しい内容がありませんでした。");
    }
  } catch (error) {
    msg("adminMessage", error.message || "AI補完中にエラーが発生しました。");
  } finally {
    aiGenerating = false;
    updateAiAssistState();
  }
});

$("addQuestionBtn").addEventListener("click", async () => {
  if (!isAdmin) return;
  const category = getCategoryDraft("add");

  const question = $("newQuestion").value.trim();
  const answer = $("newAnswer").value.trim();
  const explanation = $("newExplanation").value.trim();

  if (!question || !answer) {
    msg("adminMessage", "問題文と正解を入力してください。");
    return;
  }

  try {
    await set(push(ref(db, "questions")), {
      category,
      question,
      answer,
      explanation,
      createdAt: serverTimestamp()
    });
    ["newCategory", "newQuestion", "newAnswer", "newExplanation"].forEach((id) => {
      $(id).value = "";
    });
    aiUndoSnapshot = null;
    clearAiFieldHighlights();
    updateAiAssistState();
    updateCategoryDuplicateHint("add");

    categoryStates.add.touched = true;
    categoryStates.add.pending = category;
    setCategoryInputMode("add", "existing");
    if ([...$("existingCategorySelect").options].some((opt) => opt.value === category)) {
      $("existingCategorySelect").value = category;
    }

    msg("adminMessage", category ? `「${category}」に問題を登録しました。` : "問題を登録しました。");
  } catch {
    msg("adminMessage", "登録できませんでした。管理者設定とデータベースルールを確認してください。");
  }
});

updateAiAssistState();

// --- PDF Question Generator ---
function updatePdfGenerateButtonState() {
  const btn = $("generateFromPdfBtn");
  const label = $("generateFromPdfBtnLabel");
  if (!btn || !label) return;

  if (pdfGenerating) {
    btn.disabled = true;
    btn.classList.add("is-loading");
    label.textContent = "PDFを解析して問題を生成中...";
    return;
  }

  btn.classList.remove("is-loading");
  label.textContent = "PDFから問題を生成する";
  btn.disabled = !selectedPdfFile;
}

function setSelectedPdfFile(file) {
  if (!file) {
    selectedPdfFile = null;
    $("pdfFileInput").value = "";
    $("pdfDropZone")?.classList.remove("hidden");
    $("pdfFileInfo")?.classList.add("hidden");
    updatePdfGenerateButtonState();
    return;
  }

  const isPdf = file.type === "application/pdf" || file.name.toLowerCase().endsWith(".pdf");
  if (!isPdf) {
    msg("pdfGenerateStatus", "PDFファイル（.pdf）を選択してください。");
    return;
  }
  if (file.size > MAX_PDF_BYTES) {
    msg("pdfGenerateStatus", `ファイルサイズが大きすぎます（${formatBytes(file.size)}）。18MB以下のPDFを選択してください。`);
    return;
  }

  selectedPdfFile = file;
  msg("pdfFileName", file.name);
  msg("pdfFileSize", formatBytes(file.size));
  $("pdfDropZone")?.classList.add("hidden");
  $("pdfFileInfo")?.classList.remove("hidden");
  msg("pdfGenerateStatus", "");
  updatePdfGenerateButtonState();
}

const pdfDropZone = $("pdfDropZone");
const pdfFileInput = $("pdfFileInput");

pdfDropZone?.addEventListener("click", () => pdfFileInput?.click());
pdfDropZone?.addEventListener("keydown", (event) => {
  if (event.key === "Enter" || event.key === " ") {
    event.preventDefault();
    pdfFileInput?.click();
  }
});

pdfDropZone?.addEventListener("dragover", (event) => {
  event.preventDefault();
  pdfDropZone.classList.add("is-dragover");
});

pdfDropZone?.addEventListener("dragleave", () => {
  pdfDropZone.classList.remove("is-dragover");
});

pdfDropZone?.addEventListener("drop", (event) => {
  event.preventDefault();
  pdfDropZone.classList.remove("is-dragover");
  const file = event.dataTransfer?.files?.[0];
  if (file) setSelectedPdfFile(file);
});

pdfFileInput?.addEventListener("change", () => {
  const file = pdfFileInput.files?.[0];
  if (file) setSelectedPdfFile(file);
});

$("clearPdfFileBtn")?.addEventListener("click", () => {
  setSelectedPdfFile(null);
  msg("pdfGenerateStatus", "");
});

document.querySelectorAll("[data-prompt-preset]").forEach((button) => {
  button.addEventListener("click", () => {
    const textarea = $("pdfPromptInput");
    if (!textarea) return;
    textarea.value = button.dataset.promptPreset || "";
    textarea.focus();
  });
});

function readFileAsBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result || "");
      const commaIndex = result.indexOf(",");
      if (commaIndex === -1) {
        reject(new Error("PDFファイルの読み込みに失敗しました。"));
        return;
      }
      resolve(result.slice(commaIndex + 1));
    };
    reader.onerror = () => reject(new Error("PDFファイルの読み取り中にエラーが発生しました。"));
    reader.readAsDataURL(file);
  });
}

async function requestGeminiPdfQuestions({ apiKey, model, base64Pdf, category, count, difficulty, userPrompt }) {
  const difficultyGuide = {
    basic: "基礎レベル：重要な基本用語・定義・基本概念を確実に定着させる素直な問題",
    standard: "標準レベル：重要語句の定義と仕組みの理解をバランスよく問う問題",
    advanced: "応用・試験対策レベル：単なる丸暗記ではなく理解や比較・条件を問う実践的な問題"
  }[difficulty] || "標準レベル";

  const instruction = [
    "あなたは一問一答学習アプリ「StudyQ」の問題作成エキスパートです。",
    "添付されたPDF資料の内容を正確に読み取り、以下の条件とユーザーのプロンプトに従って高品質な一問一答問題を作成してください。",
    "",
    "【作成条件】",
    `- 生成問題数：${count}問`,
    `- 対象カテゴリ名（参考）：${category || "指定なし"}`,
    `- 難易度・出題方針：${difficultyGuide}`,
    `- ユーザーからの指定プロンプト：${userPrompt || "資料の重要なポイントから一問一答を作成してください。"}`,
    "",
    "【厳守ルール】",
    "- 必ず添付されたPDF資料の内容に基づいて作成し、資料に書かれていない事実を捏造しないこと。",
    "- question（問題文）は1つの明確な答えに定まるよう具体的に記述すること（「〜とは何か？」「〜を何と呼ぶか？」など）。",
    "- answer（正解）は一問一答でキーボード入力して正誤判定しやすい簡潔な語句・短文にすること（余計な句点や長文説明は入れない）。",
    "- explanation（解説）はPDFの内容を踏まえて、なぜその答えになるのか・補足知識を2〜3文でわかりやすくまとめること。",
    "- 同じ内容の重複問題は避け、資料の重要箇所からバランスよく出題すること。"
  ].join("\n");

  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  const response = await fetch(endpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-goog-api-key": apiKey
    },
    body: JSON.stringify({
      contents: [
        {
          parts: [
            {
              inlineData: {
                mimeType: "application/pdf",
                data: base64Pdf
              }
            },
            { text: instruction }
          ]
        }
      ],
      generationConfig: {
        maxOutputTokens: 8192,
        responseMimeType: "application/json",
        responseSchema: {
          type: "ARRAY",
          description: "PDF資料から生成された一問一答問題のリスト",
          items: {
            type: "OBJECT",
            properties: {
              question: { type: "STRING", description: "一問一答の問題文" },
              answer: { type: "STRING", description: "簡潔な正解" },
              explanation: { type: "STRING", description: "学習者向けのわかりやすい解説" }
            },
            required: ["question", "answer", "explanation"]
          }
        }
      }
    })
  });

  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw handleGeminiHttpError(response, data);
  }

  const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text;
  if (!rawText) {
    throw new Error("PDFから問題文を生成できませんでした。資料の内容やプロンプトを見直して再試行してください。");
  }

  const parsed = JSON.parse(rawText);
  if (!Array.isArray(parsed) || !parsed.length) {
    throw new Error("有効な問題リストが生成されませんでした。");
  }

  return parsed.map((item) => ({
    checked: true,
    question: String(item.question || "").trim(),
    answer: String(item.answer || "").trim(),
    explanation: String(item.explanation || "").trim()
  })).filter((item) => item.question && item.answer);
}

function updatePdfSelectedSummary() {
  const selectedCount = pdfGeneratedDrafts.filter((item) => item.checked && item.question.trim() && item.answer.trim()).length;
  const totalCount = pdfGeneratedDrafts.length;
  msg("pdfSelectedSummary", `${totalCount}問中 ${selectedCount}問を選択中`);

  const registerBtn = $("registerPdfQuestionsBtn");
  if (registerBtn) {
    registerBtn.disabled = selectedCount === 0;
    registerBtn.textContent = `選択した問題をまとめて登録（${selectedCount}問）`;
  }
}

function renderPdfGeneratedList() {
  const section = $("pdfPreviewSection");
  const container = $("pdfGeneratedList");
  if (!section || !container) return;

  if (!pdfGeneratedDrafts.length) {
    section.classList.add("hidden");
    container.replaceChildren();
    updatePdfSelectedSummary();
    return;
  }

  section.classList.remove("hidden");
  container.innerHTML = pdfGeneratedDrafts.map((item, index) => `
    <div class="pdf-gen-card ${item.checked ? "" : "is-unchecked"}" data-draft-index="${index}">
      <div class="pdf-gen-card-top">
        <label class="pdf-check-label">
          <input type="checkbox" data-draft-check="${index}" ${item.checked ? "checked" : ""}>
          <span>問題 ${String(index + 1).padStart(2, "0")} を登録対象に含める</span>
        </label>
        <button type="button" class="danger pdf-remove-draft" data-draft-remove="${index}">除外</button>
      </div>
      <div class="pdf-gen-fields">
        <label>問題文</label>
        <textarea data-draft-field="question" data-draft-idx="${index}">${escapeHtml(item.question)}</textarea>
        <label>正解</label>
        <input type="text" data-draft-field="answer" data-draft-idx="${index}" value="${escapeHtml(item.answer)}">
        <label>解説</label>
        <textarea data-draft-field="explanation" data-draft-idx="${index}">${escapeHtml(item.explanation)}</textarea>
      </div>
    </div>
  `).join("");

  container.querySelectorAll("[data-draft-check]").forEach((checkbox) => {
    checkbox.addEventListener("change", () => {
      const idx = Number(checkbox.dataset.draftCheck);
      if (!pdfGeneratedDrafts[idx]) return;
      pdfGeneratedDrafts[idx].checked = checkbox.checked;
      const card = container.querySelector(`[data-draft-index="${idx}"]`);
      card?.classList.toggle("is-unchecked", !checkbox.checked);
      updatePdfSelectedSummary();
    });
  });

  container.querySelectorAll("[data-draft-field]").forEach((input) => {
    input.addEventListener("input", () => {
      const idx = Number(input.dataset.draftIdx);
      const field = input.dataset.draftField;
      if (!pdfGeneratedDrafts[idx] || !field) return;
      pdfGeneratedDrafts[idx][field] = input.value;
      updatePdfSelectedSummary();
    });
  });

  container.querySelectorAll("[data-draft-remove]").forEach((button) => {
    button.addEventListener("click", () => {
      const idx = Number(button.dataset.draftRemove);
      pdfGeneratedDrafts.splice(idx, 1);
      renderPdfGeneratedList();
    });
  });

  updatePdfSelectedSummary();
}

$("pdfSelectAllBtn")?.addEventListener("click", () => {
  pdfGeneratedDrafts.forEach((item) => { item.checked = true; });
  renderPdfGeneratedList();
});

$("pdfDeselectAllBtn")?.addEventListener("click", () => {
  pdfGeneratedDrafts.forEach((item) => { item.checked = false; });
  renderPdfGeneratedList();
});

$("generateFromPdfBtn")?.addEventListener("click", async () => {
  if (!isAdmin || pdfGenerating) return;

  const apiKey = getStoredGeminiKey();
  if (!apiKey) {
    showTab("adminAdd");
    $("aiConfigBox").open = true;
    $("geminiApiKeyInput").focus();
    msg("adminMessage", "先に「Gemini API設定」でAPIキーを保存してください。");
    return;
  }

  if (!selectedPdfFile) {
    msg("pdfGenerateStatus", "先にPDF資料を選択してください。");
    return;
  }

  const model = getStoredGeminiModel();
  const category = getCategoryDraft("pdf");
  const count = Number($("pdfQuestionCount").value) || 8;
  const difficulty = $("pdfDifficultySelect").value || "standard";
  const userPrompt = $("pdfPromptInput").value.trim();

  pdfGenerating = true;
  msg("pdfGenerateStatus", "PDFを読み込み、AIで問題を作成しています（数秒〜十数秒かかります）...");
  updatePdfGenerateButtonState();

  try {
    const base64Pdf = await readFileAsBase64(selectedPdfFile);
    const drafts = await requestGeminiPdfQuestions({
      apiKey,
      model,
      base64Pdf,
      category,
      count,
      difficulty,
      userPrompt
    });

    pdfGeneratedDrafts = drafts;
    renderPdfGeneratedList();
    msg("pdfGenerateStatus", `${drafts.length}問の問題案を生成しました！下のプレビューで内容を確認・編集してください。`);
    $("pdfPreviewSection")?.scrollIntoView({ behavior: "smooth", block: "start" });
  } catch (error) {
    msg("pdfGenerateStatus", error.message || "PDFからの問題生成中にエラーが発生しました。");
  } finally {
    pdfGenerating = false;
    updatePdfGenerateButtonState();
  }
});

$("registerPdfQuestionsBtn")?.addEventListener("click", async () => {
  if (!isAdmin) return;
  const toRegister = pdfGeneratedDrafts
    .filter((item) => item.checked)
    .map((item) => ({
      question: item.question.trim(),
      answer: item.answer.trim(),
      explanation: item.explanation.trim()
    }))
    .filter((item) => item.question && item.answer);

  if (!toRegister.length) {
    msg("pdfGenerateStatus", "登録対象の問題が選択されていません。");
    return;
  }

  const category = getCategoryDraft("pdf");
  const updates = {};
  toRegister.forEach((item) => {
    const newKey = push(ref(db, "questions")).key;
    updates[`questions/${newKey}`] = {
      category,
      question: item.question,
      answer: item.answer,
      explanation: item.explanation,
      createdAt: serverTimestamp()
    };
  });

  const btn = $("registerPdfQuestionsBtn");
  btn.disabled = true;
  btn.textContent = "登録中...";

  try {
    await update(ref(db), updates);
    pdfGeneratedDrafts = [];
    renderPdfGeneratedList();

    categoryStates.pdf.touched = true;
    categoryStates.pdf.pending = category;
    setCategoryInputMode("pdf", "existing");
    if ([...$("pdfExistingCategorySelect").options].some((opt) => opt.value === category)) {
      $("pdfExistingCategorySelect").value = category;
    }

    const label = category ? `カテゴリ「${category}」に` : "未分類として";
    msg("pdfGenerateStatus", `${label} ${toRegister.length}問を一括登録しました！`);
  } catch {
    msg("pdfGenerateStatus", "一括登録できませんでした。管理者設定とデータベースルールを確認してください。");
    updatePdfSelectedSummary();
  }
});

// --- Admin Question List & Bulk Delete ---
function renderAdminCategoryOptions() {
  const select = $("adminCategorySelect");
  if (!select) return;
  const selected = select.value || "all";
  const categories = [...new Set(
    values(questions)
      .map((question) => String(question.category || "").trim())
      .filter(Boolean)
  )].sort((a, b) => a.localeCompare(b, "ja"));

  select.replaceChildren();
  const allOption = document.createElement("option");
  allOption.value = "all";
  allOption.textContent = "すべてのカテゴリ";
  select.appendChild(allOption);

  categories.forEach((category) => {
    const option = document.createElement("option");
    option.value = category;
    option.textContent = category;
    select.appendChild(option);
  });

  if ([...select.options].some((option) => option.value === selected)) {
    select.value = selected;
  }
  renderAdminList();
}

function renderAdminList() {
  if (!isAdmin) return;
  const selectedCategory = $("adminCategorySelect")?.value || "all";
  const allQuestions = values(questions).sort((a, b) =>
    String(a.category || "").localeCompare(String(b.category || ""), "ja")
  );
  const list = selectedCategory === "all"
    ? allQuestions
    : allQuestions.filter((question) => String(question.category || "").trim() === selectedCategory);

  msg("adminQuestionCount", `${list.length}問を表示中${selectedCategory === "all" ? "（全カテゴリ）" : `（${selectedCategory}）`}`);
  const bulkDeleteButton = $("deleteCategoryBtn");
  bulkDeleteButton.disabled = selectedCategory === "all" || list.length === 0;
  bulkDeleteButton.textContent = selectedCategory === "all"
    ? "カテゴリを選択すると一括削除できます"
    : `「${selectedCategory}」の問題をすべて削除（${list.length}問）`;

  const container = $("questionList");
  if (!list.length) {
    container.textContent = selectedCategory === "all"
      ? "登録済み問題はありません。"
      : "このカテゴリには問題が登録されていません。";
    return;
  }

  container.innerHTML = list.map((question, index) => `
    <details class="admin-question-card">
      <summary><span class="card-number">${String(index + 1).padStart(2, "0")}</span><span class="admin-summary-text"><span class="pill">${escapeHtml(question.category || "未分類")}</span><b>${escapeHtml(question.question || "（問題文なし）")}</b></span><span class="card-chevron" aria-hidden="true">⌄</span></summary>
      <div class="admin-question-body">
        <div class="admin-question-detail"><b>正解</b><p>${escapeHtml(question.answer || "解答は登録されていません。")}</p></div>
        <div class="admin-question-detail"><b>解説</b><p>${escapeHtml(question.explanation || "解説は登録されていません。")}</p></div>
        <div class="admin-question-actions"><button class="danger" data-delete="${escapeHtml(question.id)}" type="button">この問題を削除</button></div>
      </div>
    </details>
  `).join("");

  container.querySelectorAll("[data-delete]").forEach((button) => {
    button.addEventListener("click", async () => {
      if (!isAdmin) return;
      const question = questions[button.dataset.delete];
      if (!question) return;
      const title = String(question.question || "この問題").slice(0, 60);
      if (!confirm(`次の問題を削除しますか？\n\n${title}\n\nこの操作は取り消せません。`)) return;
      button.disabled = true;
      try {
        await remove(ref(db, `questions/${button.dataset.delete}`));
        msg("adminManageMessage", "問題を削除しました。");
      } catch {
        button.disabled = false;
        msg("adminManageMessage", "削除できませんでした。管理者設定とデータベースルールを確認してください。");
      }
    });
  });
}

$("adminCategorySelect").addEventListener("change", () => {
  msg("adminManageMessage", "");
  renderAdminList();
});

$("deleteCategoryBtn").addEventListener("click", async () => {
  if (!isAdmin) return;
  const category = $("adminCategorySelect").value;
  if (category === "all") return;
  const matched = values(questions).filter((question) =>
    String(question.category || "").trim() === category
  );
  if (!matched.length) return;

  const confirmed = confirm(
    `カテゴリ「${category}」に登録されている${matched.length}問をすべて削除しますか？\n\nこの操作は取り消せません。`
  );
  if (!confirmed) return;

  const updates = {};
  matched.forEach((question) => {
    updates[`questions/${question.id}`] = null;
  });
  const button = $("deleteCategoryBtn");
  button.disabled = true;
  try {
    await update(ref(db), updates);
    msg("adminManageMessage", `カテゴリ「${category}」の${matched.length}問を削除しました。`);
  } catch {
    msg("adminManageMessage", "一括削除できませんでした。管理者設定とデータベースルールを確認してください。");
    renderAdminList();
  }
});
