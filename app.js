import { auth, db } from "./firebase.js";
import {
  createUserWithEmailAndPassword,
  signInWithEmailAndPassword,
  onAuthStateChanged,
  signOut,
  sendPasswordResetEmail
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
const DEFAULT_GEMINI_MODEL = "gemini-3.5-flash-lite";
const MAX_PDF_BYTES = 25 * 1024 * 1024;
const MAX_EXTRACTED_CHARS = 36000;
const PDFJS_CDN_URL = "https://cdn.jsdelivr.net/npm/pdfjs-dist@4.10.38/build/pdf.min.mjs";
const PDFJS_WORKER_URL = "https://cdn.jsdelivr.net/npm/pdfjs-dist@4.10.38/build/pdf.worker.min.mjs";

let currentUser = null;
let isAdmin = false;
let questions = {};
let profile = {};
let currentSet = [];
let currentIndex = 0;
let answered = false;
let wordOrderState = null;
let activeMode = "quiz";
let sessionBaseCount = 0;
let seenBaseQuestionIds = new Set();
let immediateRetryIds = new Set();
let questionsListenerStarted = false;
let profileListenerStarted = false;
let editingQuestionId = null;
let bulkEditOpen = false;
let bulkSmartSuggestion = null;
let showHiddenInLibrary = false;

function encodeCategoryKey(categoryName) {
  const bytes = new TextEncoder().encode(String(categoryName || "").trim());
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function getHiddenCategorySet() {
  const raw = profile?.hiddenCategories;
  const hiddenSet = new Set();
  if (!raw || typeof raw !== "object") return hiddenSet;
  Object.values(raw).forEach((entry) => {
    if (entry && typeof entry === "object" && entry.name) {
      hiddenSet.add(String(entry.name).trim());
    } else if (typeof entry === "string" && entry.trim()) {
      hiddenSet.add(entry.trim());
    }
  });
  return hiddenSet;
}

function isCategoryHidden(categoryName) {
  const clean = String(categoryName || "").trim();
  if (!clean) return false;
  return getHiddenCategorySet().has(clean);
}

async function setCategoryHidden(categoryName, hidden) {
  const clean = String(categoryName || "").trim();
  if (!clean || !currentUser) return;
  const key = encodeCategoryKey(clean);
  const targetRef = ref(db, `users/${currentUser.uid}/hiddenCategories/${key}`);
  try {
    if (hidden) {
      await set(targetRef, { name: clean, hiddenAt: Date.now() });
      msg("globalMessage", `「${clean}」を学習完了として非表示にしました。`);
    } else {
      await remove(targetRef);
      msg("globalMessage", `「${clean}」を再表示しました。`);
    }
  } catch {
    msg("globalMessage", "カテゴリーの表示設定を保存できませんでした。通信状態を確認してください。");
  }
}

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

const numberStates = {
  add: {
    mode: "numbered",
    panelId: "addNumberPanel",
    inputId: "addNumberInput",
    nextBtnId: "addSetNextNumberBtn",
    existingSelectId: "addExistingNumberSelect",
    statusPillId: "addNumberStatusPill",
    autoCheckId: "addAutoIncrementCheck",
    autoLabelId: "addAutoIncrementLabel",
    autoLabelPrefix: "登録後、自動で次のナンバー"
  },
  pdf: {
    mode: "numbered",
    panelId: "pdfNumberPanel",
    inputId: "pdfNumberInput",
    nextBtnId: "pdfSetNextNumberBtn",
    existingSelectId: "pdfExistingNumberSelect",
    statusPillId: "pdfNumberStatusPill",
    autoCheckId: "pdfAutoIncrementCheck",
    autoLabelId: "pdfAutoIncrementLabel",
    autoLabelPrefix: "一括登録後、自動で次のナンバー"
  }
};

let aiGenerating = false;
let aiUndoSnapshot = null;

let selectedPdfFile = null;
let pdfGenerating = false;
let pdfGeneratedDrafts = [];
let pdfjsLibPromise = null;
let pdfAbortController = null;

let bulkImportOpen = false;
let parsedImportItems = [];
let importParseErrors = [];
let selectedImportFileName = "";

const msg = (id, text) => {
  const el = $(id);
  if (el) el.textContent = text;
};
let sessionResults = [];
let lastQuizOptions = { mode: "quiz", category: "all", number: "all" };

const normalize = (value) =>
  String(value ?? "").normalize("NFKC").trim().toLocaleLowerCase().replace(/\s+/g, " ");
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

// --- Creator & Permission Helpers ---
function isMyQuestion(question) {
  return Boolean(currentUser?.uid) && Boolean(question?.createdBy) && question.createdBy === currentUser.uid;
}

function canManageQuestion(question) {
  if (!currentUser || !question) return false;
  if (isAdmin) return true;
  return isMyQuestion(question);
}

function formatCreatorLabel(question) {
  if (!question?.createdBy) return "管理者登録（旧データ）";
  if (isMyQuestion(question)) return "あなた";
  if (question.createdByEmail) {
    const namePart = String(question.createdByEmail).split("@")[0];
    return namePart || question.createdByEmail;
  }
  return "他の作成者";
}

function updateRoleUI() {
  const navBtn = $("adminManageNav");
  if (navBtn) {
    navBtn.innerHTML = isAdmin
      ? `<span>🗝</span>問題管理`
      : `<span>✍</span>問題作成・管理`;
  }

  ["studioTitleAdd", "studioTitlePdf", "studioTitleManage"].forEach((id) => {
    msg(id, isAdmin ? "問題管理（管理者）" : "問題作成・管理");
  });

  document.querySelectorAll('[data-admin-tab="adminManage"]').forEach((btn) => {
    btn.textContent = isAdmin ? "📚 問題一覧（全件）" : "📚 自分の問題一覧";
  });

  document.querySelectorAll("[data-role-banner]").forEach((banner) => {
    banner.classList.toggle("is-admin", isAdmin);
  });
  document.querySelectorAll("[data-role-badge]").forEach((badge) => {
    badge.textContent = isAdmin ? "🗝 管理者モード" : "✍ 作成者モード";
  });
  document.querySelectorAll("[data-role-desc]").forEach((desc) => {
    desc.textContent = isAdmin
      ? "管理者権限により、すべてのユーザーが作成した問題を編集・削除できます。"
      : "あなたが作成した問題をいつでも編集・削除できます（他の人の問題も学習できます）。";
  });

  msg("manageListHeading", isAdmin ? "登録済みの問題一覧（全件管理）" : "あなたが作成した問題一覧");
  msg(
    "manageListSubtext",
    isAdmin
      ? "すべての問題の作成者確認・個別編集・カテゴリ単位の一括変更や削除ができます。"
      : "あなたが作成した問題をカテゴリとナンバー（#1, #2...）で絞り込み、個別編集やカテゴリ単位の一括変更・削除ができます。"
  );

  const ownerFilterWrap = $("adminOwnerFilterWrap");
  const filterGrid = $("adminFilterGrid");
  if (ownerFilterWrap && filterGrid) {
    ownerFilterWrap.classList.toggle("hidden", !isAdmin);
    filterGrid.classList.toggle("filter-grid-3", isAdmin);
    filterGrid.classList.toggle("filter-grid-2", !isAdmin);
  }
}

// --- Category & Numbering (#1, #2...) Helpers ---
function parseQuestionMeta(question) {
  const rawCat = String(question?.category || "").trim();
  const rawNum = question?.number;

  if (rawNum !== undefined && rawNum !== null && rawNum !== "") {
    const parsedNum = Number(rawNum);
    if (Number.isInteger(parsedNum) && parsedNum > 0) {
      const cleanCat = rawCat.replace(/\s*#\d+$/, "").trim();
      return {
        category: cleanCat,
        number: parsedNum,
        numberLabel: `#${parsedNum}`,
        displayCategory: cleanCat ? `${cleanCat} #${parsedNum}` : `#${parsedNum}`
      };
    }
  }

  // Backward compatibility: parse trailing "#N" if manually entered in category previously
  const legacyMatch = rawCat.match(/^(.*?)\s*#(\d+)$/);
  if (legacyMatch) {
    const cleanCat = legacyMatch[1].trim();
    const parsedNum = Number(legacyMatch[2]);
    if (Number.isInteger(parsedNum) && parsedNum > 0) {
      return {
        category: cleanCat,
        number: parsedNum,
        numberLabel: `#${parsedNum}`,
        displayCategory: cleanCat ? `${cleanCat} #${parsedNum}` : `#${parsedNum}`
      };
    }
  }

  return {
    category: rawCat,
    number: null,
    numberLabel: "",
    displayCategory: rawCat || "未分類"
  };
}

function getAllEnrichedQuestions(sourceList = null) {
  const base = sourceList || values(questions);
  return base.map((q) => ({
    ...q,
    _meta: q._meta || parseQuestionMeta(q)
  }));
}

function getCategoryStatsMap(sourceList = null) {
  const map = {};
  getAllEnrichedQuestions(sourceList).forEach((item) => {
    const cat = item._meta.category;
    if (!cat) return;
    if (!map[cat]) {
      map[cat] = {
        total: 0,
        numberCounts: {},
        unnumberedCount: 0,
        maxNumber: 0
      };
    }
    map[cat].total += 1;
    const num = item._meta.number;
    if (num !== null) {
      map[cat].numberCounts[num] = (map[cat].numberCounts[num] || 0) + 1;
      if (num > map[cat].maxNumber) map[cat].maxNumber = num;
    } else {
      map[cat].unnumberedCount += 1;
    }
  });
  return map;
}

function getSortedBaseCategories(sourceList = null) {
  const statsMap = getCategoryStatsMap(sourceList);
  return Object.keys(statsMap).sort((a, b) => a.localeCompare(b, "ja"));
}

function getCategoryNumberInfo(categoryName, sourceList = null) {
  const cleanCat = String(categoryName || "").trim();
  const statsMap = getCategoryStatsMap(sourceList);
  const info = statsMap[cleanCat];
  if (!info) {
    return {
      total: 0,
      numbers: [],
      numberCounts: {},
      unnumberedCount: 0,
      maxNumber: 0,
      nextNumber: 1
    };
  }
  const numbers = Object.keys(info.numberCounts)
    .map(Number)
    .sort((a, b) => a - b);
  return {
    total: info.total,
    numbers,
    numberCounts: info.numberCounts,
    unnumberedCount: info.unnumberedCount,
    maxNumber: info.maxNumber,
    nextNumber: info.maxNumber + 1
  };
}

function matchesCategoryAndNumber(item, selectedCategory, selectedNumber) {
  const meta = item._meta || parseQuestionMeta(item);
  if (selectedCategory !== "all" && meta.category !== selectedCategory) {
    return false;
  }
  if (!selectedNumber || selectedNumber === "all") {
    return true;
  }
  if (selectedNumber === "none") {
    return meta.number === null;
  }
  return meta.number === Number(selectedNumber);
}

function populateNumberFilterSelect(selectEl, categoryName, { includeWhenAll = false, sourceList = null } = {}) {
  if (!selectEl) return;
  const previousValue = selectEl.value || "all";
  selectEl.replaceChildren();

  const allOpt = document.createElement("option");
  allOpt.value = "all";
  allOpt.textContent = "すべてのナンバー";
  selectEl.appendChild(allOpt);

  if (!categoryName || categoryName === "all") {
    if (!includeWhenAll) {
      selectEl.value = "all";
      selectEl.disabled = true;
      return;
    }
    const globalCounts = {};
    let globalUnnumbered = 0;
    getAllEnrichedQuestions(sourceList).forEach((item) => {
      if (item._meta.number !== null) {
        globalCounts[item._meta.number] = (globalCounts[item._meta.number] || 0) + 1;
      } else {
        globalUnnumbered += 1;
      }
    });
    const nums = Object.keys(globalCounts).map(Number).sort((a, b) => a - b);
    nums.forEach((n) => {
      const opt = document.createElement("option");
      opt.value = String(n);
      opt.textContent = `#${n}（${globalCounts[n]}問）`;
      selectEl.appendChild(opt);
    });
    if (globalUnnumbered > 0 && nums.length > 0) {
      const noneOpt = document.createElement("option");
      noneOpt.value = "none";
      noneOpt.textContent = `ナンバーなし（${globalUnnumbered}問）`;
      selectEl.appendChild(noneOpt);
    }
    selectEl.disabled = nums.length === 0;
    if ([...selectEl.options].some((o) => o.value === previousValue)) {
      selectEl.value = previousValue;
    }
    return;
  }

  const info = getCategoryNumberInfo(categoryName, sourceList);
  allOpt.textContent = `すべてのナンバー（全${info.total}問）`;

  info.numbers.forEach((n) => {
    const opt = document.createElement("option");
    opt.value = String(n);
    opt.textContent = `#${n}（${info.numberCounts[n]}問）`;
    selectEl.appendChild(opt);
  });

  if (info.unnumberedCount > 0 && info.numbers.length > 0) {
    const noneOpt = document.createElement("option");
    noneOpt.value = "none";
    noneOpt.textContent = `ナンバーなし（${info.unnumberedCount}問）`;
    selectEl.appendChild(noneOpt);
  }

  selectEl.disabled = info.numbers.length === 0;
  if ([...selectEl.options].some((o) => o.value === previousValue)) {
    selectEl.value = previousValue;
  } else {
    selectEl.value = "all";
  }
}

function getBookSpineTone(seedText, index = 0) {
  let hash = index * 17;
  const str = String(seedText || "");
  for (let i = 0; i < str.length; i += 1) {
    hash = (hash * 31 + str.charCodeAt(i)) >>> 0;
  }
  return `spine-tone-${hash % 6}`;
}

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
    "auth/user-not-found": "このメールアドレスは登録されていません。",
    "auth/too-many-requests": "試行回数が多すぎます。しばらく時間をおいて再度お試しください。",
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
  if (tab.startsWith("admin") && !currentUser) return;
  document.querySelectorAll(".tab").forEach((section) => section.classList.add("hidden"));
  $(tab).classList.remove("hidden");
  document.querySelectorAll("[data-tab]").forEach((button) => {
    const isAdminTab =
      tab === "adminAdd" ||
      tab === "adminPdf" ||
      tab === "adminManage" ||
      tab === "adminCheatSheet";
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
    if (!currentUser) return;
    showTab(button.dataset.adminTab);
  });
});

$("authForm").addEventListener("submit", async (event) => {
  event.preventDefault();
  try {
    await signInWithEmailAndPassword(auth, $("email").value.trim(), $("password").value);
    msg("authMessage", "ログインしました。");
  } catch (error) {
    msg("authMessage", friendly(error));
  }
});

$("resetPasswordBtn").addEventListener("click", async () => {
  const email = $("email").value.trim();
  if (!email) {
    msg("authMessage", "パスワードを再設定するメールアドレスを上の欄に入力してください。");
    $("email").focus();
    return;
  }
  try {
    msg("authMessage", "再設定メールを送信しています...");
    await sendPasswordResetEmail(auth, email);
    msg("authMessage", `${email} 宛にパスワード再設定メールを送信しました。受信トレイをご確認ください。`);
  } catch (error) {
    msg("authMessage", friendly(error));
  }
});

$("signupBtn").addEventListener("click", async () => {
  try {
    await createUserWithEmailAndPassword(auth, $("email").value.trim(), $("password").value);
    msg("authMessage", "新規登録が完了しました。");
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
    editingQuestionId = null;
    bulkEditOpen = false;
    showHiddenInLibrary = false;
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
    $("adminManageNav").classList.remove("hidden");
    updateRoleUI();

    if (!questionsListenerStarted) {
      questionsListenerStarted = true;
      onValue(ref(db, "questions"), (snapshot) => {
        questions = snapshot.val() || {};
        if (editingQuestionId && !canManageQuestion(questions[editingQuestionId])) {
          editingQuestionId = null;
        }
        renderAdminCategoryOptions();
        renderAllCategorySelectors();
        renderCategoryOptions();
        renderLearningLibrary();
        renderReviewCount();
      }, () => {
        msg("globalMessage", "問題データを読み込めませんでした。データベースの読み取りルールを確認してください。");
      });
    }

    if (!profileListenerStarted) {
      profileListenerStarted = true;
      onValue(ref(db, `users/${user.uid}`), (snapshot) => {
        profile = snapshot.val() || {};
        renderStats();
        renderReviewCount();
        renderCategoryOptions();
        renderLearningLibrary();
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
  msg("reviewCount", `復習対象の問題が ${mistakeIds.length}問あります。`);
}

function renderHistory() {
  const records = attempts().slice(0, 30);
  $("historyList").innerHTML = records.length
    ? records.map((record) => {
      const liveQ = questions[record.questionId];
      const catBadge = record.categoryDisplay || (liveQ ? parseQuestionMeta(liveQ).displayCategory : "");
      return `
        <div class="item">
          ${catBadge ? `<span class="pill-subtle" style="margin-bottom:5px;">📖 ${escapeHtml(catBadge)}</span> ` : ""}
          <b>${escapeHtml(record.questionText || "問題")}</b>
          <div class="muted">${record.correct ? "✓ 正解" : "✕ 不正解"} ・ ${new Date(record.at || Date.now()).toLocaleString("ja-JP")}</div>
        </div>
      `;
    }).join("")
    : "まだ学習記録はありません。";
}

// --- Quiz Setup & Category + Numbering Filter + Spine Bar ---
function renderQuizSpineBar() {
  const bar = $("quizSpineBar");
  const catSelect = $("quizCategorySelect");
  const numSelect = $("quizNumberSelect");
  if (!bar || !catSelect || !numSelect) return;

  const selectedCat = catSelect.value || "all";
  const selectedNum = numSelect.value || "all";

  if (selectedCat === "all") {
    bar.classList.add("hidden");
    bar.replaceChildren();
    return;
  }

  const info = getCategoryNumberInfo(selectedCat);
  if (info.numbers.length === 0) {
    bar.classList.add("hidden");
    bar.replaceChildren();
    return;
  }

  bar.classList.remove("hidden");
  const chips = [
    `<span class="quiz-spine-label">📚 ナンバーを選ぶ：</span>`,
    `<button type="button" class="spine-chip ${selectedNum === "all" ? "active" : ""}" data-quiz-num="all">すべて（${info.total}問）</button>`,
    ...info.numbers.map((n) => `
      <button type="button" class="spine-chip ${selectedNum === String(n) ? "active" : ""}" data-quiz-num="${n}">#${n}（${info.numberCounts[n]}問）</button>
    `)
  ];
  if (info.unnumberedCount > 0) {
    chips.push(
      `<button type="button" class="spine-chip ${selectedNum === "none" ? "active" : ""}" data-quiz-num="none">無印（${info.unnumberedCount}問）</button>`
    );
  }

  bar.innerHTML = chips.join("");
  bar.querySelectorAll("[data-quiz-num]").forEach((btn) => {
    btn.addEventListener("click", () => {
      numSelect.value = btn.dataset.quizNum;
      updateQuizFilterSummary();
    });
  });
}

function updateQuizFilterSummary() {
  const catSelect = $("quizCategorySelect");
  const numSelect = $("quizNumberSelect");
  if (!catSelect || !numSelect) return;

  const selectedCat = catSelect.value || "all";
  const selectedNum = numSelect.value || "all";
  const includeHidden = Boolean($("quizIncludeHiddenCheck")?.checked);
  const hiddenSet = getHiddenCategorySet();

  const matched = getAllEnrichedQuestions().filter((item) => {
    if (selectedCat === "all" && !includeHidden && hiddenSet.has(item._meta.category)) {
      return false;
    }
    return matchesCategoryAndNumber(item, selectedCat, selectedNum);
  });
  const hasEnglishQuestions = selectedCat !== "all" && getAllEnrichedQuestions()
    .some((item) => item._meta.category === selectedCat && isWordOrderEligible(item.answer));
  $("quizAnswerModeWrap")?.classList.toggle("hidden", !hasEnglishQuestions);
  if (!hasEnglishQuestions && $("quizAnswerModeSelect")) {
    $("quizAnswerModeSelect").value = "writing";
  }
  const reviewMatched = matched.filter((item) => Boolean(profile.mistakes?.[item.id]));

  const scopeLabel = selectedCat === "all"
    ? (includeHidden || hiddenSet.size === 0 ? "すべての問題" : "未完了カテゴリーすべて")
    : selectedNum === "all"
      ? `${selectedCat}（すべて）`
      : selectedNum === "none"
        ? `${selectedCat}（ナンバーなし）`
        : `${selectedCat} #${selectedNum}`;

  msg("quizFilterSummary", `選択中「${scopeLabel}」：対象 ${matched.length}問（うち復習対象 ${reviewMatched.length}問）`);
  renderQuizSpineBar();
}

function renderCategoryOptions() {
  const select = $("quizCategorySelect");
  if (!select) return;
  const selected = select.value;
  const statsMap = getCategoryStatsMap();
  const hiddenSet = getHiddenCategorySet();
  const includeHidden = Boolean($("quizIncludeHiddenCheck")?.checked);

  const allCategories = Object.keys(statsMap).sort((a, b) => a.localeCompare(b, "ja"));
  const hiddenExistingCount = allCategories.filter((cat) => hiddenSet.has(cat)).length;

  const wrap = $("quizIncludeHiddenWrap");
  if (wrap) {
    wrap.classList.toggle("hidden", hiddenExistingCount === 0);
    if (hiddenExistingCount === 0 && $("quizIncludeHiddenCheck")) {
      $("quizIncludeHiddenCheck").checked = false;
    }
    msg("quizIncludeHiddenLabel", `🙈 学習完了（${hiddenExistingCount}カテゴリー）も出題に含める`);
  }

  const visibleCategories = includeHidden
    ? allCategories
    : allCategories.filter((cat) => !hiddenSet.has(cat));

  const visibleTotalCount = getAllEnrichedQuestions().filter(
    (item) => includeHidden || !hiddenSet.has(item._meta.category)
  ).length;

  select.replaceChildren();
  const allOption = document.createElement("option");
  allOption.value = "all";
  allOption.textContent = hiddenExistingCount > 0 && !includeHidden
    ? `未完了のカテゴリすべて（全${visibleTotalCount}問）`
    : `すべてのカテゴリ（全${visibleTotalCount}問）`;
  select.appendChild(allOption);

  visibleCategories.forEach((category) => {
    const info = statsMap[category];
    const numKeys = Object.keys(info.numberCounts).map(Number).sort((a, b) => a - b);
    const rangeTag = numKeys.length
      ? `・#${numKeys[0]}${numKeys.length > 1 ? `〜#${numKeys[numKeys.length - 1]}` : ""}`
      : "";
    const hiddenSuffix = hiddenSet.has(category) ? " [学習完了]" : "";
    const option = document.createElement("option");
    option.value = category;
    option.textContent = `${category}（${info.total}問${rangeTag}）${hiddenSuffix}`;
    select.appendChild(option);
  });

  if ([...select.options].some((option) => option.value === selected)) {
    select.value = selected;
  } else {
    select.value = "all";
  }

  populateNumberFilterSelect($("quizNumberSelect"), select.value);
  updateQuizFilterSummary();
}

$("quizIncludeHiddenCheck")?.addEventListener("change", () => {
  renderCategoryOptions();
});

$("quizCategorySelect")?.addEventListener("change", () => {
  populateNumberFilterSelect($("quizNumberSelect"), $("quizCategorySelect").value);
  updateQuizFilterSummary();
});

$("quizNumberSelect")?.addEventListener("change", () => {
  updateQuizFilterSummary();
});

// --- Bookshelf & Category + Numbering Filter ---
function renderLibraryBookshelf() {
  const container = $("libraryBookshelf");
  if (!container) return;

  const statsMap = getCategoryStatsMap();
  const hiddenSet = getHiddenCategorySet();
  const allCategories = Object.keys(statsMap).sort((a, b) => a.localeCompare(b, "ja"));
  const hiddenCount = allCategories.filter((cat) => hiddenSet.has(cat)).length;

  if (hiddenCount === 0) {
    showHiddenInLibrary = false;
  }

  const categories = showHiddenInLibrary
    ? allCategories
    : allCategories.filter((cat) => !hiddenSet.has(cat));

  const activeCat = $("libraryCategorySelect")?.value || "";
  const activeNum = $("libraryNumberSelect")?.value || "all";

  if (!allCategories.length) {
    container.innerHTML = `
      <div class="bookshelf-cabinet-header">
        <span class="bookshelf-cabinet-title">📚 問題集一覧</span>
        <span class="bookshelf-cabinet-hint">「問題作成・管理」から問題を追加すると、ここに並びます</span>
      </div>
      <div class="bookshelf-empty">まだ登録されている問題がありません。</div>
      <div class="bookshelf-plank"></div>
    `;
    return;
  }

  const hiddenToggleHtml = hiddenCount > 0
    ? `
      <label class="bookshelf-hidden-toggle">
        <input id="libraryShowHiddenCheck" type="checkbox" ${showHiddenInLibrary ? "checked" : ""}>
        <span>🙈 非表示中（${hiddenCount}件）も表示</span>
      </label>
    `
    : `<span class="bookshelf-cabinet-hint">タイトルで全件表示・右端ボタンで学習完了（非表示）</span>`;

  if (!categories.length) {
    container.innerHTML = `
      <div class="bookshelf-cabinet-header">
        <span class="bookshelf-cabinet-title">📚 問題集一覧</span>
        ${hiddenToggleHtml}
      </div>
      <div class="bookshelf-empty">すべてのカテゴリーが「学習完了（非表示）」になっています。上のチェックを入れると再表示できます。</div>
      <div class="bookshelf-plank"></div>
    `;
    $("libraryShowHiddenCheck")?.addEventListener("change", (e) => {
      showHiddenInLibrary = Boolean(e.target.checked);
      renderLearningLibrary();
    });
    return;
  }

  const shelvesHtml = categories.map((cat) => {
    const info = statsMap[cat];
    const isHiddenCat = hiddenSet.has(cat);
    const numKeys = Object.keys(info.numberCounts).map(Number).sort((a, b) => a - b);
    const isCatSelected = activeCat === cat;

    const spines = [];
    numKeys.forEach((num) => {
      const count = info.numberCounts[num];
      const isPulled = isCatSelected && activeNum === String(num);
      const toneClass = getBookSpineTone(cat, num);
      spines.push(`
        <button
          type="button"
          class="book-spine ${toneClass} ${isPulled ? "is-pulled" : ""}"
          data-shelf-cat="${escapeHtml(cat)}"
          data-shelf-num="${num}"
          title="${escapeHtml(cat)} #${num}（${count}問）を開く"
        >
          <span class="spine-vol">#${num}</span>
          <span class="spine-title">${escapeHtml(cat)}</span>
          <span class="spine-count">${count}問</span>
        </button>
      `);
    });

    if (info.unnumberedCount > 0) {
      const isPulled = isCatSelected && activeNum === "none";
      const toneClass = getBookSpineTone(cat, 99);
      spines.push(`
        <button
          type="button"
          class="book-spine ${toneClass} ${isPulled ? "is-pulled" : ""}"
          data-shelf-cat="${escapeHtml(cat)}"
          data-shelf-num="none"
          title="${escapeHtml(cat)}（ナンバーなし・${info.unnumberedCount}問）を開く"
        >
          <span class="spine-vol">無印</span>
          <span class="spine-title">${escapeHtml(cat)}</span>
          <span class="spine-count">${info.unnumberedCount}問</span>
        </button>
      `);
    }

    return `
      <div class="shelf-tier ${isHiddenCat ? "is-hidden-tier" : ""}">
        <div class="shelf-header-row">
          <div class="shelf-title-group">
            <button
              type="button"
              class="shelf-series-btn ${isCatSelected && activeNum === "all" ? "is-active-series" : ""}"
              data-shelf-cat="${escapeHtml(cat)}"
              data-shelf-num="all"
              title="「${escapeHtml(cat)}」のすべてを表示"
            >
              <span>📖 ${escapeHtml(cat)}</span>
              <span class="small">（全${info.total}問）</span>
            </button>
            ${isHiddenCat ? `<span class="shelf-hidden-badge">学習完了・非表示中</span>` : ""}
          </div>
          <button
            type="button"
            class="shelf-hide-btn ${isHiddenCat ? "is-restore" : ""}"
            data-toggle-hide-cat="${escapeHtml(cat)}"
            data-next-hidden="${isHiddenCat ? "0" : "1"}"
          >
            ${isHiddenCat ? "👁 再表示する" : "✓ 学習完了（非表示）"}
          </button>
        </div>
        <div class="shelf-books-row">
          ${spines.join("")}
        </div>
        <div class="bookshelf-plank"></div>
      </div>
    `;
  }).join("");

  container.innerHTML = `
    <div class="bookshelf-cabinet-header">
      <span class="bookshelf-cabinet-title">📚 問題集一覧（背表紙をクリックして表示）</span>
      ${hiddenToggleHtml}
    </div>
    ${shelvesHtml}
  `;

  $("libraryShowHiddenCheck")?.addEventListener("change", (e) => {
    showHiddenInLibrary = Boolean(e.target.checked);
    renderLearningLibrary();
  });

  container.querySelectorAll("[data-toggle-hide-cat]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const targetCat = btn.dataset.toggleHideCat || "";
      const nextHidden = btn.dataset.nextHidden === "1";
      await setCategoryHidden(targetCat, nextHidden);
    });
  });

  container.querySelectorAll("[data-shelf-cat]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const targetCat = btn.dataset.shelfCat || "";
      const targetNum = btn.dataset.shelfNum || "all";
      const catSel = $("libraryCategorySelect");
      const numSel = $("libraryNumberSelect");
      if (!catSel || !numSel) return;

      catSel.value = targetCat;
      populateNumberFilterSelect(numSel, targetCat);
      if ([...numSel.options].some((o) => o.value === targetNum)) {
        numSel.value = targetNum;
      }
      renderLibraryBookshelf();
      renderLearningLibraryList();
    });
  });
}

function renderLearningLibrary() {
  const select = $("libraryCategorySelect");
  if (!select) return;

  const selected = select.value;
  const statsMap = getCategoryStatsMap();
  const hiddenSet = getHiddenCategorySet();
  const allCategories = Object.keys(statsMap).sort((a, b) => a.localeCompare(b, "ja"));
  const categories = showHiddenInLibrary
    ? allCategories
    : allCategories.filter((cat) => !hiddenSet.has(cat));

  select.replaceChildren();
  const placeholder = document.createElement("option");
  placeholder.value = "";
  placeholder.textContent = "カテゴリを選択してください";
  select.appendChild(placeholder);

  categories.forEach((category) => {
    const info = statsMap[category];
    const numKeys = Object.keys(info.numberCounts).map(Number).sort((a, b) => a - b);
    const rangeTag = numKeys.length
      ? `・#${numKeys[0]}${numKeys.length > 1 ? `〜#${numKeys[numKeys.length - 1]}` : ""}`
      : "";
    const hiddenSuffix = hiddenSet.has(category) ? " [非表示中]" : "";
    const option = document.createElement("option");
    option.value = category;
    option.textContent = `${category}（${info.total}問${rangeTag}）${hiddenSuffix}`;
    select.appendChild(option);
  });

  if (categories.includes(selected)) {
    select.value = selected;
  } else {
    select.value = "";
  }

  populateNumberFilterSelect($("libraryNumberSelect"), select.value);
  renderLibraryBookshelf();
  renderLearningLibraryList();
}

function openQuestionInEditor(questionId) {
  const target = questions[questionId];
  if (!canManageQuestion(target)) return;
  const meta = parseQuestionMeta(target);
  editingQuestionId = questionId;
  bulkEditOpen = false;
  showTab("adminManage");
  if ($("adminOwnerFilter")) {
    $("adminOwnerFilter").value = "all";
  }
  renderAdminCategoryOptions();
  if (meta.category && [...$("adminCategorySelect").options].some((o) => o.value === meta.category)) {
    $("adminCategorySelect").value = meta.category;
    populateNumberFilterSelect($("adminNumberSelect"), meta.category, {
      includeWhenAll: true,
      sourceList: getManageableBaseQuestions()
    });
  } else {
    $("adminCategorySelect").value = "all";
    populateNumberFilterSelect($("adminNumberSelect"), "all", {
      includeWhenAll: true,
      sourceList: getManageableBaseQuestions()
    });
  }
  $("adminNumberSelect").value = "all";
  renderAdminList();
  $("editQuestionInput")?.focus();
}

// --- CSV / JSON Export & Import Helpers ---
function escapeCsvCell(value) {
  const str = String(value ?? "");
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

function buildQuestionsCsv(questionList) {
  const header = ["category", "number", "question", "answer", "explanation"];
  const rows = [header.join(",")];
  questionList.forEach((item) => {
    const meta = item._meta || parseQuestionMeta(item);
    rows.push([
      escapeCsvCell(meta.category || ""),
      escapeCsvCell(meta.number !== null && meta.number !== undefined ? meta.number : ""),
      escapeCsvCell(item.question || ""),
      escapeCsvCell(item.answer || ""),
      escapeCsvCell(item.explanation || "")
    ].join(","));
  });
  return "\uFEFF" + rows.join("\r\n");
}

function buildQuestionsJson(questionList) {
  const exported = questionList.map((item) => {
    const meta = item._meta || parseQuestionMeta(item);
    return {
      category: meta.category || "",
      number: meta.number !== null && meta.number !== undefined ? meta.number : null,
      question: item.question || "",
      answer: item.answer || "",
      explanation: item.explanation || ""
    };
  });
  return JSON.stringify(exported, null, 2);
}

function triggerFileDownload(filename, content, mimeType) {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function sanitizeFilenamePart(str) {
  return String(str || "all")
    .trim()
    .replace(/[\\/:*?"<>|\s]+/g, "_")
    .replace(/^_+|_+$/g, "") || "studyq";
}

function exportQuestionList(questionList, baseLabel, format) {
  if (!questionList.length) return;
  const dateStamp = new Date().toISOString().slice(0, 10);
  const safeLabel = sanitizeFilenamePart(baseLabel);
  if (format === "csv") {
    triggerFileDownload(
      `StudyQ_${safeLabel}_${dateStamp}.csv`,
      buildQuestionsCsv(questionList),
      "text/csv;charset=utf-8;"
    );
  } else {
    triggerFileDownload(
      `StudyQ_${safeLabel}_${dateStamp}.json`,
      buildQuestionsJson(questionList),
      "application/json;charset=utf-8;"
    );
  }
}

function parseCsvRows(text) {
  const cleanText = String(text || "").replace(/^\uFEFF/, "");
  const rows = [];
  let row = [];
  let cell = "";
  let inQuotes = false;

  for (let i = 0; i < cleanText.length; i += 1) {
    const ch = cleanText[i];
    const next = cleanText[i + 1];

    if (inQuotes) {
      if (ch === '"' && next === '"') {
        cell += '"';
        i += 1;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        cell += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      row.push(cell);
      cell = "";
    } else if (ch === "\r" && next === "\n") {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
      i += 1;
    } else if (ch === "\n" || ch === "\r") {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
    } else {
      cell += ch;
    }
  }

  if (cell.length > 0 || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }

  return rows.filter((r) => r.some((c) => String(c || "").trim() !== ""));
}

function getLibraryExportTarget() {
  const category = $("libraryCategorySelect")?.value || "";
  const numberFilter = $("libraryNumberSelect")?.value || "all";
  const all = getAllEnrichedQuestions();

  if (!category) {
    return {
      list: all.sort((a, b) => {
        const catCmp = a._meta.category.localeCompare(b._meta.category, "ja");
        if (catCmp !== 0) return catCmp;
        return (a._meta.number ?? Number.MAX_SAFE_INTEGER) - (b._meta.number ?? Number.MAX_SAFE_INTEGER);
      }),
      label: "全問題集"
    };
  }

  const matched = all
    .filter((item) => matchesCategoryAndNumber(item, category, numberFilter))
    .sort((a, b) => (a._meta.number ?? Number.MAX_SAFE_INTEGER) - (b._meta.number ?? Number.MAX_SAFE_INTEGER));

  const label = numberFilter === "all"
    ? category
    : numberFilter === "none"
      ? `${category}_ナンバーなし`
      : `${category}_#${numberFilter}`;

  return { list: matched, label };
}

function renderLearningLibraryList() {
  const category = $("libraryCategorySelect").value;
  const numberFilter = $("libraryNumberSelect").value || "all";
  const list = $("learningLibraryList");

  const allCount = questions ? Object.keys(questions).length : 0;
  if ($("libraryExportCsvBtn")) $("libraryExportCsvBtn").disabled = allCount === 0;
  if ($("libraryExportJsonBtn")) $("libraryExportJsonBtn").disabled = allCount === 0;

  const hideBtn = $("libraryHideCategoryBtn");
  if (!category) {
    hideBtn?.classList.add("hidden");
    msg("libraryCount", allCount
      ? "上の背表紙をクリックするか、カテゴリを選択してください（未選択時は全問を出力できます）。"
      : "まだ問題が登録されていません。");
    list.replaceChildren();
    return;
  }

  if (hideBtn) {
    const hiddenNow = isCategoryHidden(category);
    hideBtn.classList.remove("hidden");
    hideBtn.textContent = hiddenNow ? "👁 このカテゴリを再表示" : "✓ 学習完了（非表示）";
    hideBtn.dataset.targetCategory = category;
    hideBtn.dataset.nextHidden = hiddenNow ? "0" : "1";
  }

  const matched = getAllEnrichedQuestions()
    .filter((item) => matchesCategoryAndNumber(item, category, numberFilter))
    .sort((a, b) => {
      const na = a._meta.number ?? Number.MAX_SAFE_INTEGER;
      const nb = b._meta.number ?? Number.MAX_SAFE_INTEGER;
      return na - nb;
    });

  const filterTitle = numberFilter === "all"
    ? `📖 ${category}（すべて）`
    : numberFilter === "none"
      ? `📖 ${category}（ナンバーなし）`
      : `📖 ${category} #${numberFilter}`;

  msg("libraryCount", `${filterTitle}：収録 ${matched.length}問`);
  if ($("libraryExportCsvBtn")) $("libraryExportCsvBtn").disabled = matched.length === 0;
  if ($("libraryExportJsonBtn")) $("libraryExportJsonBtn").disabled = matched.length === 0;

  if (!matched.length) {
    list.textContent = "このナンバーに一致する問題はありません。";
    return;
  }

  list.innerHTML = matched.map((item, index) => {
    const mine = isMyQuestion(item);
    const editable = canManageQuestion(item);
    return `
      <details class="learning-card">
        <summary>
          <span class="card-number">${String(index + 1).padStart(2, "0")}</span>
          <div class="learning-question-wrap">
            ${item._meta.numberLabel ? `<span class="pill-subtle">${escapeHtml(item._meta.numberLabel)}</span>` : ""}
            <span class="learning-question">${escapeHtml(item.question || "（問題文なし）")}</span>
            <div class="learning-meta-row">
              <span class="creator-badge ${mine ? "is-mine" : ""}">👤 作成者: ${escapeHtml(formatCreatorLabel(item))}</span>
            </div>
          </div>
          <span class="card-chevron" aria-hidden="true">⌄</span>
        </summary>
        <div class="learning-card-body">
          <div class="learning-detail"><h4>正解</h4><p class="answer-text">${escapeHtml(item.answer || "解答は登録されていません。")}</p></div>
          <div class="learning-detail"><h4>解説</h4><p>${escapeHtml(item.explanation || "解説は登録されていません。")}</p></div>
          ${editable ? `<div class="learning-card-actions"><button type="button" class="secondary small-btn" data-jump-edit="${escapeHtml(item.id)}">✏ この問題を編集</button></div>` : ""}
        </div>
      </details>
    `;
  }).join("");

  list.querySelectorAll("[data-jump-edit]").forEach((btn) => {
    btn.addEventListener("click", () => {
      openQuestionInEditor(btn.dataset.jumpEdit);
    });
  });
}

$("libraryCategorySelect").addEventListener("change", () => {
  populateNumberFilterSelect($("libraryNumberSelect"), $("libraryCategorySelect").value);
  renderLibraryBookshelf();
  renderLearningLibraryList();
});

$("libraryNumberSelect").addEventListener("change", () => {
  renderLibraryBookshelf();
  renderLearningLibraryList();
});

$("libraryExportCsvBtn")?.addEventListener("click", () => {
  const { list, label } = getLibraryExportTarget();
  exportQuestionList(list, label, "csv");
});

$("libraryExportJsonBtn")?.addEventListener("click", () => {
  const { list, label } = getLibraryExportTarget();
  exportQuestionList(list, label, "json");
});

$("libraryHideCategoryBtn")?.addEventListener("click", async () => {
  const btn = $("libraryHideCategoryBtn");
  const cat = btn?.dataset.targetCategory || "";
  if (!cat) return;
  await setCategoryHidden(cat, btn.dataset.nextHidden === "1");
});

// --- Quiz Execution ---
function start(mode, customQuestions = null) {
  const allQuestions = getAllEnrichedQuestions();
  const selectedCategory = $("quizCategorySelect").value;
  const selectedNumber = $("quizNumberSelect").value || "all";
  const orderMode = $("quizOrderSelect")?.value || "random";
  const limitValue = $("quizLimitSelect")?.value || "all";

  lastQuizOptions = { mode, category: selectedCategory, number: selectedNumber };
  sessionResults = [];
  sessionBaseCount = 0;
  seenBaseQuestionIds = new Set();
  immediateRetryIds = new Set();
  $("quizResultCard")?.classList.add("hidden");

  let filtered;
  if (Array.isArray(customQuestions)) {
    filtered = [...customQuestions];
  } else {
    const includeHidden = Boolean($("quizIncludeHiddenCheck")?.checked);
    const hiddenSet = getHiddenCategorySet();
    filtered = allQuestions.filter((item) => {
      if (selectedCategory === "all" && !includeHidden && hiddenSet.has(item._meta.category)) {
        return false;
      }
      return matchesCategoryAndNumber(item, selectedCategory, selectedNumber);
    });
    if (mode === "review") {
      filtered = filtered.filter((item) => Boolean(profile.mistakes?.[item.id]));
    }
  }

  if (orderMode === "random") {
    for (let i = filtered.length - 1; i > 0; i -= 1) {
      const j = Math.floor(Math.random() * (i + 1));
      [filtered[i], filtered[j]] = [filtered[j], filtered[i]];
    }
  } else {
    filtered.sort((a, b) => {
      const metaA = a._meta || parseQuestionMeta(a);
      const metaB = b._meta || parseQuestionMeta(b);
      const numA = metaA.number ?? Number.MAX_SAFE_INTEGER;
      const numB = metaB.number ?? Number.MAX_SAFE_INTEGER;
      if (numA !== numB) return numA - numB;
      return (a.createdAt || 0) - (b.createdAt || 0);
    });
  }

  if (!Array.isArray(customQuestions) && limitValue !== "all") {
    const limit = Number.parseInt(limitValue, 10);
    if (Number.isInteger(limit) && limit > 0) {
      filtered = filtered.slice(0, limit);
    }
  }

  currentSet = filtered;
  sessionBaseCount = filtered.length;
  currentIndex = 0;
  activeMode = mode;

  if (!currentSet.length) {
    msg("qText", mode === "review"
      ? "選択した範囲に復習対象の問題はありません。"
      : "この範囲にはまだ問題が登録されていません。");
    $("qCategory").textContent = "";
    $("qCounter").textContent = "";
    $("answerInput").value = "";
    $("answerInput").disabled = true;
    $("answerInputLabel").classList.remove("hidden");
    $("wordOrderExercise").classList.add("hidden");
    wordOrderState = null;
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
  const meta = question._meta || parseQuestionMeta(question);
  answered = false;
  if (!question._immediateRetry) {
    seenBaseQuestionIds.add(question.id);
  }
  const baseProgress = sessionBaseCount
    ? Math.min(seenBaseQuestionIds.size, sessionBaseCount)
    : 0;
  $("qCategory").textContent = `📖 ${meta.displayCategory}`;
  $("qCounter").textContent = question._immediateRetry
    ? `すぐ復習中（進行 ${baseProgress} / ${sessionBaseCount} 問）`
    : `${baseProgress} / ${sessionBaseCount} 問`;
  $("quizProgress").style.width = `${sessionBaseCount ? Math.round((baseProgress / sessionBaseCount) * 100) : 0}%`;
  $("qText").textContent = question.question || "";
  wordOrderState = $("quizAnswerModeSelect")?.value === "word-order"
    ? createWordOrderState(question.answer)
    : null;
  $("answerInput").value = "";
  $("answerInput").disabled = Boolean(wordOrderState);
  $("answerInputLabel").classList.toggle("hidden", Boolean(wordOrderState));
  $("wordOrderExercise").classList.toggle("hidden", !wordOrderState);
  if (wordOrderState) {
    renderWordOrderExercise();
  }
  $("checkBtn").disabled = Boolean(wordOrderState);
  $("nextBtn").disabled = true;
  $("feedback").classList.add("hidden");
  $("quizStage").classList.add("is-active");
  if (!wordOrderState) $("answerInput").focus();
}

function isWordOrderEligible(answer) {
  const cleanAnswer = String(answer || "").trim();
  if (!cleanAnswer || /[^\x20-\x7E\u2013\u2014\u2018\u2019\u201C\u201D]/.test(cleanAnswer)) return false;

  const tokens = cleanAnswer.split(/\s+/);
  const wordCount = (cleanAnswer.match(/[A-Za-z]+(?:['’][A-Za-z]+)*/g) || []).length;
  return tokens.length >= 3 && wordCount >= 3;
}

function createWordOrderState(answer) {
  if (!isWordOrderEligible(answer)) return null;
  const cleanAnswer = String(answer || "").trim();
  const tokens = cleanAnswer.split(/\s+/);

  const shuffledTokens = tokens.map((text, id) => ({ id, text }));
  for (let i = shuffledTokens.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [shuffledTokens[i], shuffledTokens[j]] = [shuffledTokens[j], shuffledTokens[i]];
  }
  if (shuffledTokens.every((token, index) => token.id === index)) {
    shuffledTokens.reverse();
  }

  return {
    tokens: shuffledTokens,
    selectedIds: []
  };
}

function renderWordOrderExercise() {
  const selected = $("wordOrderAnswer");
  const pool = $("wordOrderPool");
  const selectedIds = new Set(wordOrderState.selectedIds);
  const selectedTokens = wordOrderState.selectedIds.map((id) =>
    wordOrderState.tokens.find((token) => token.id === id)
  );
  const availableTokens = wordOrderState.tokens.filter((token) => !selectedIds.has(token.id));

  selected.replaceChildren();
  pool.replaceChildren();
  selectedTokens.forEach((token) => {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "word-order-chip is-selected";
    button.dataset.wordToken = String(token.id);
    button.dataset.wordLocation = "answer";
    button.textContent = token.text;
    button.setAttribute("aria-label", `${token.text}を選択肢に戻す`);
    selected.append(button);
  });
  availableTokens.forEach((token) => {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "word-order-chip";
    button.dataset.wordToken = String(token.id);
    button.dataset.wordLocation = "pool";
    button.textContent = token.text;
    button.setAttribute("aria-label", `${token.text}を解答に追加`);
    pool.append(button);
  });

  const complete = selectedIds.size === wordOrderState.tokens.length;
  $("wordOrderStatus").textContent = complete
    ? "すべての単語を並べました。答え合わせに進めます。"
    : `${selectedIds.size} / ${wordOrderState.tokens.length} 語を選択`;
  $("checkBtn").disabled = !complete;
}

$("wordOrderExercise").addEventListener("click", (event) => {
  const button = event.target.closest("[data-word-token]");
  if (!button || answered || !wordOrderState) return;

  const tokenId = Number(button.dataset.wordToken);
  const wasInPool = button.dataset.wordLocation === "pool";
  if (wasInPool) {
    wordOrderState.selectedIds.push(tokenId);
  } else {
    wordOrderState.selectedIds = wordOrderState.selectedIds.filter((id) => id !== tokenId);
  }
  renderWordOrderExercise();
  const focusTarget = wasInPool
    ? $("wordOrderPool").querySelector("[data-word-token]") || $("wordOrderAnswer").querySelector(`[data-word-token="${tokenId}"]`)
    : $("wordOrderPool").querySelector(`[data-word-token="${tokenId}"]`);
  focusTarget?.focus();
});

$("wordOrderResetBtn").addEventListener("click", () => {
  if (answered || !wordOrderState) return;
  wordOrderState.selectedIds = [];
  renderWordOrderExercise();
  $("wordOrderPool").querySelector("[data-word-token]")?.focus();
});

function renderQuizFeedback(record) {
  const { question, userAnswer, correct } = record;
  const feedback = $("feedback");
  feedback.classList.remove("hidden", "good", "bad");
  feedback.classList.add(correct ? "good" : "bad");

  const explanationHtml = question.explanation
    ? `<br>解説：${escapeHtml(question.explanation)}`
    : "";

  if (correct) {
    const label = record.selfCorrected ? "✓ 正解！（自己採点で正解に変更）" : "✓ 正解！";
    feedback.innerHTML = `
      <div class="feedback-header">
        <b>${label}</b>
      </div>
      正解：${escapeHtml(question.answer)}${explanationHtml}
    `;
  } else {
    feedback.innerHTML = `
      <div class="feedback-header">
        <b>🔖 不正解（復習リストに追加しました）</b>
        <div class="feedback-actions">
          <button id="immediateRetryBtn" type="button" class="primary-action small-btn">↩️ 今すぐ復習する</button>
          <button id="overrideCorrectBtn" type="button" class="secondary small-btn">自分の回答を正解にする</button>
        </div>
      </div>
      あなたの解答：${escapeHtml(userAnswer)}<br>
      正解：${escapeHtml(question.answer)}${explanationHtml}
    `;

    const immediateRetryBtn = $("immediateRetryBtn");
    if (immediateRetryBtn) {
      immediateRetryBtn.disabled = immediateRetryIds.has(question.id);
      if (immediateRetryIds.has(question.id)) {
        immediateRetryBtn.textContent = "↩️ 復習を予約済み";
      }
    }

    immediateRetryBtn?.addEventListener("click", () => {
      if (immediateRetryIds.has(question.id)) return;
      immediateRetryIds.add(question.id);
      const retryQuestion = { ...question, _immediateRetry: true };
      currentSet.splice(currentIndex + 1, 0, retryQuestion);
      currentIndex += 1;
      showQuestion();
      msg("globalMessage", "この問題をすぐ復習します。元の問題の進行は続きます。");
    });

    $("overrideCorrectBtn")?.addEventListener("click", async () => {
      if (!currentUser || record.correct) return;
      record.correct = true;
      record.selfCorrected = true;
      renderQuizFeedback(record);

      const updates = {};
      if (record.attemptId) {
        updates[`users/${currentUser.uid}/attempts/${record.attemptId}/correct`] = true;
        updates[`users/${currentUser.uid}/attempts/${record.attemptId}/selfCorrected`] = true;
      }
      updates[`users/${currentUser.uid}/mistakes/${question.id}`] = null;

      try {
        await update(ref(db), updates);
        msg("globalMessage", "自分の回答を正解として記録しました。");
      } catch {
        msg("globalMessage", "学習記録を更新できませんでした。通信状態を確認してください。");
      }
    });
  }
}

function showQuizResult() {
  const resultCard = $("quizResultCard");
  if (!resultCard) return;

  const total = sessionResults.length;
  const correctCount = sessionResults.filter((item) => item.correct).length;
  const rate = total ? Math.round((correctCount / total) * 100) : 0;
  const wrongItems = sessionResults.filter((item) => !item.correct);

  $("resultTotal").textContent = `${total}問`;
  $("resultCorrect").textContent = `${correctCount}問`;
  $("resultRate").textContent = `${rate}%`;

  const retryWrongBtn = $("retryWrongBtn");
  const wrongSection = $("resultWrongSection");
  const wrongList = $("resultWrongList");

  if (wrongItems.length > 0) {
    retryWrongBtn.disabled = false;
    retryWrongBtn.textContent = `🔖 今回間違えた問題だけを解き直す（${wrongItems.length}問）`;
    wrongSection.classList.remove("hidden");
    wrongList.innerHTML = wrongItems
      .map(
        (item) => `
          <div class="result-wrong-item">
            <div class="result-wrong-q">${escapeHtml(item.question.question)}</div>
            <div class="result-wrong-meta">
              <span>あなたの解答：<strong>${escapeHtml(item.userAnswer || "（未入力）")}</strong></span>
              <span>正解：<strong>${escapeHtml(item.question.answer)}</strong></span>
            </div>
          </div>
        `
      )
      .join("");
  } else {
    retryWrongBtn.disabled = true;
    retryWrongBtn.textContent = "🎉 全問正解です！";
    wrongSection.classList.add("hidden");
    wrongList.innerHTML = "";
  }

  const resultHideBtn = $("resultHideCategoryBtn");
  if (resultHideBtn) {
    const targetCat = lastQuizOptions?.category && lastQuizOptions.category !== "all"
      ? lastQuizOptions.category
      : "";
    const canHide = Boolean(targetCat) && !isCategoryHidden(targetCat);
    resultHideBtn.classList.toggle("hidden", !canHide);
    resultHideBtn.dataset.targetCategory = targetCat;
    resultHideBtn.textContent = `✓ 「${targetCat}」を学習完了にして非表示`;
  }

  resultCard.classList.remove("hidden");
  resultCard.scrollIntoView({ behavior: "smooth", block: "start" });
}

$("resultHideCategoryBtn")?.addEventListener("click", async () => {
  const cat = $("resultHideCategoryBtn")?.dataset.targetCategory || "";
  if (!cat) return;
  await setCategoryHidden(cat, true);
  $("resultHideCategoryBtn")?.classList.add("hidden");
});

$("startQuizBtn").addEventListener("click", () => start("quiz"));
$("startReviewBtn").addEventListener("click", () => start("review"));
$("startReviewBtnLegacy")?.addEventListener("click", () => start("review"));

$("answerInput").addEventListener("keydown", (event) => {
  if (event.key === "Enter" && !event.isComposing && !event.repeat && !$("checkBtn").disabled) {
    event.preventDefault();
    event.stopPropagation();
    $("checkBtn").click();
  }
});

document.addEventListener("keydown", (event) => {
  if (event.key !== "Enter" || event.isComposing || event.repeat) return;
  const quizSection = $("quiz");
  if (!quizSection || quizSection.classList.contains("hidden")) return;
  if (answered && !$("nextBtn").disabled) {
    event.preventDefault();
    $("nextBtn").click();
  }
});

$("checkBtn").addEventListener("click", async () => {
  if (answered || !currentUser) return;
  const question = currentSet[currentIndex];
  const meta = question._meta || parseQuestionMeta(question);
  const userAnswer = wordOrderState
    ? wordOrderState.selectedIds
      .map((id) => wordOrderState.tokens.find((token) => token.id === id).text)
      .join(" ")
    : $("answerInput").value;
  if (!userAnswer.trim()) {
    msg("globalMessage", "解答を入力してください。");
    return;
  }

  const correct = normalize(userAnswer) === normalize(question.answer);
  answered = true;
  $("answerInput").disabled = true;
  $("checkBtn").disabled = true;
  $("nextBtn").disabled = false;

  const attemptId = push(ref(db, `users/${currentUser.uid}/attempts`)).key;
  let record = sessionResults.find((item) => item.question.id === question.id);
  if (question._immediateRetry && record) {
    record.userAnswer = userAnswer;
    record.correct = correct;
    record.selfCorrected = false;
    record.attemptId = attemptId;
  } else {
    record = {
      question,
      userAnswer,
      correct,
      selfCorrected: false,
      attemptId
    };
    sessionResults.push(record);
  }
  renderQuizFeedback(record);

  const updates = {};
  updates[`users/${currentUser.uid}/attempts/${attemptId}`] = {
    questionId: question.id,
    questionText: question.question,
    categoryDisplay: meta.displayCategory,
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
    msg("qText", "すべての問題が終了しました！お疲れさまでした。");
    $("qCounter").textContent = "完了";
    $("quizProgress").style.width = "100%";
    $("qCategory").textContent = "";
    $("answerInput").value = "";
    $("answerInput").disabled = true;
    $("answerInputLabel").classList.remove("hidden");
    $("wordOrderExercise").classList.add("hidden");
    wordOrderState = null;
    $("checkBtn").disabled = true;
    $("nextBtn").disabled = true;
    showQuizResult();
    return;
  }
  showQuestion();
});

$("retryWrongBtn")?.addEventListener("click", () => {
  const wrongQuestions = sessionResults.filter((item) => !item.correct).map((item) => item.question);
  if (!wrongQuestions.length) return;
  start("review", wrongQuestions);
});

$("retrySameSessionBtn")?.addEventListener("click", () => {
  start(lastQuizOptions.mode);
});

// --- Gemini API Configuration ---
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

// --- Shared Category & Numbering Mode Switcher ("add" and "pdf") ---
function getCategoryDraft(targetKey) {
  const state = categoryStates[targetKey];
  const raw = state.mode === "existing"
    ? $(state.selectId).value.trim()
    : $(state.inputId).value.trim();
  const cleanRaw = raw.replace(/\s*#\d+$/, "").trim();
  const matched = getSortedBaseCategories().find((cat) => normalize(cat) === normalize(cleanRaw));
  return matched || cleanRaw;
}

function getNumberDraft(targetKey) {
  const nState = numberStates[targetKey];
  if (!nState || nState.mode === "none") return null;
  const parsed = Number($(nState.inputId)?.value);
  if (Number.isInteger(parsed) && parsed > 0) {
    return parsed;
  }
  return null;
}

function getFullTargetLabel(targetKey) {
  const cat = getCategoryDraft(targetKey);
  const num = getNumberDraft(targetKey);
  if (!cat && num === null) return "未分類";
  if (!cat && num !== null) return `#${num}`;
  return num !== null ? `${cat} #${num}` : cat;
}

function updateAutoIncrementLabel(targetKey) {
  const nState = numberStates[targetKey];
  if (!nState) return;
  const currentNum = Number($(nState.inputId)?.value);
  const nextVal = Number.isInteger(currentNum) && currentNum > 0 ? currentNum + 1 : 2;
  msg(nState.autoLabelId, `${nState.autoLabelPrefix}（#${nextVal}）に更新する`);

  if (targetKey === "pdf") {
    msg("pdfTargetBadge", `登録先：${getFullTargetLabel("pdf")}`);
  }
}

function syncNumberingUIForTarget(targetKey, { preserveManualValue = false } = {}) {
  const nState = numberStates[targetKey];
  if (!nState) return;

  const category = getCategoryDraft(targetKey);
  const info = getCategoryNumberInfo(category);
  const statusPill = $(nState.statusPillId);
  const nextBtn = $(nState.nextBtnId);
  const existingSelect = $(nState.existingSelectId);
  const numberInput = $(nState.inputId);

  if (statusPill) {
    if (!category) {
      statusPill.textContent = "カテゴリ未指定（初回: #1）";
    } else if (info.numbers.length > 0) {
      const rangeStr = info.numbers.length === 1
        ? `#${info.numbers[0]}`
        : `#${info.numbers[0]}〜#${info.numbers[info.numbers.length - 1]}`;
      statusPill.textContent = `登録済み: ${rangeStr}（次: #${info.nextNumber}）`;
    } else {
      statusPill.textContent = "ナンバー未登録（初回: #1）";
    }
  }

  if (nextBtn) {
    nextBtn.textContent = `次のナンバー (#${info.nextNumber})`;
    nextBtn.dataset.nextVal = String(info.nextNumber);
  }

  if (existingSelect) {
    existingSelect.replaceChildren();
    const defaultOpt = document.createElement("option");
    defaultOpt.value = "";
    defaultOpt.textContent = "既存ナンバーから選ぶ...";
    existingSelect.appendChild(defaultOpt);

    info.numbers.forEach((n) => {
      const opt = document.createElement("option");
      opt.value = String(n);
      opt.textContent = `#${n}（${info.numberCounts[n]}問登録済み）`;
      existingSelect.appendChild(opt);
    });

    existingSelect.classList.toggle("hidden", info.numbers.length === 0);
  }

  if (numberInput && !preserveManualValue) {
    numberInput.value = String(info.nextNumber);
  }

  updateAutoIncrementLabel(targetKey);
}

function setNumberInputMode(targetKey, mode) {
  const nState = numberStates[targetKey];
  if (!nState) return;
  nState.mode = mode;

  document.querySelectorAll(`[data-number-target="${targetKey}"][data-number-mode]`).forEach((button) => {
    const isActive = button.dataset.numberMode === mode;
    button.classList.toggle("active", isActive);
    button.setAttribute("aria-selected", String(isActive));
  });

  $(nState.panelId)?.classList.toggle("hidden", mode !== "numbered");
  if (targetKey === "pdf") {
    msg("pdfTargetBadge", `登録先：${getFullTargetLabel("pdf")}`);
  }
}

document.querySelectorAll("[data-number-mode]").forEach((button) => {
  button.addEventListener("click", () => {
    const targetKey = button.dataset.numberTarget || "add";
    setNumberInputMode(targetKey, button.dataset.numberMode);
  });
});

Object.keys(numberStates).forEach((targetKey) => {
  const nState = numberStates[targetKey];
  $(nState.inputId)?.addEventListener("input", () => {
    updateAutoIncrementLabel(targetKey);
  });

  $(nState.nextBtnId)?.addEventListener("click", () => {
    const nextVal = $(nState.nextBtnId).dataset.nextVal || "1";
    $(nState.inputId).value = nextVal;
    const existingSel = $(nState.existingSelectId);
    if (existingSel) existingSel.value = "";
    updateAutoIncrementLabel(targetKey);
  });

  $(nState.existingSelectId)?.addEventListener("change", () => {
    const chosen = $(nState.existingSelectId).value;
    if (!chosen) return;
    $(nState.inputId).value = chosen;
    const autoCheck = $(nState.autoCheckId);
    if (autoCheck) autoCheck.checked = false;
    updateAutoIncrementLabel(targetKey);
  });
});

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
  syncNumberingUIForTarget(targetKey);
}

function updateCategoryDuplicateHint(targetKey) {
  const state = categoryStates[targetKey];
  if (!state) return;
  const hint = $(state.hintId);
  const input = $(state.inputId);
  if (!hint || !input) return;

  const rawValue = input.value.trim();
  if (!rawValue) {
    hint.classList.add("hidden");
    hint.textContent = "";
    return;
  }

  const hashMatch = rawValue.match(/^(.*?)\s*#(\d+)$/);
  if (hashMatch && hashMatch[1].trim()) {
    const cleanName = hashMatch[1].trim();
    const numVal = Number(hashMatch[2]);
    input.value = cleanName;
    if (numVal > 0) {
      setNumberInputMode(targetKey, "numbered");
      const numInput = $(numberStates[targetKey].inputId);
      if (numInput) numInput.value = String(numVal);
    }
    hint.textContent = `※ ナンバリング「#${numVal}」を下のナンバリング欄に自動セットしました。`;
    hint.classList.remove("hidden");
    syncNumberingUIForTarget(targetKey, { preserveManualValue: true });
    return;
  }

  const matched = getSortedBaseCategories().find((cat) => normalize(cat) === normalize(rawValue));
  if (matched) {
    hint.textContent = `※ 既存のカテゴリ「${matched}」と同名のため、このカテゴリに追加されます。`;
    hint.classList.remove("hidden");
  } else {
    hint.classList.add("hidden");
    hint.textContent = "";
  }
  syncNumberingUIForTarget(targetKey);
}

function renderCategorySelectorForTarget(targetKey, statsMap, categories) {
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
    const info = statsMap[category];
    const numKeys = Object.keys(info.numberCounts).map(Number).sort((a, b) => a - b);
    const rangeTag = numKeys.length
      ? `・#${numKeys[0]}${numKeys.length > 1 ? `〜#${numKeys[numKeys.length - 1]}` : ""}`
      : "";
    const option = document.createElement("option");
    option.value = category;
    option.textContent = `${category}（${info.total}問${rangeTag}）`;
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
  syncNumberingUIForTarget(targetKey, { preserveManualValue: true });
}

function renderAllCategorySelectors() {
  const statsMap = getCategoryStatsMap();
  const categories = Object.keys(statsMap).sort((a, b) => a.localeCompare(b, "ja"));

  Object.keys(categoryStates).forEach((targetKey) => {
    renderCategorySelectorForTarget(targetKey, statsMap, categories);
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

$("existingCategorySelect")?.addEventListener("change", () => syncNumberingUIForTarget("add"));
$("pdfExistingCategorySelect")?.addEventListener("change", () => syncNumberingUIForTarget("pdf"));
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

async function fetchGeminiWithFastConfig(endpoint, apiKey, payload, signal = undefined) {
  const fastPayload = {
    ...payload,
    generationConfig: {
      ...(payload.generationConfig || {}),
      thinkingConfig: { thinkingBudget: 0 }
    }
  };

  let response = await fetch(endpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-goog-api-key": apiKey
    },
    body: JSON.stringify(fastPayload),
    signal
  });

  if (response.status === 400) {
    const errData = await response.clone().json().catch(() => ({}));
    const errText = String(errData?.error?.message || "").toLowerCase();
    if (errText.includes("thinking") || errText.includes("unknown name")) {
      response = await fetch(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": apiKey
        },
        body: JSON.stringify(payload),
        signal
      });
    }
  }

  return response;
}

async function requestGeminiCompletion({ apiKey, model, category, question, answer, explanation }) {
  const missingFields = [];
  if (!question) missingFields.push("question（問題文）");
  if (!answer) missingFields.push("answer（簡潔な正解）");
  if (!explanation) missingFields.push("explanation（わかりやすい解説）");

  const prompt = [
    "一問一答学習アプリ「StudyQ」の問題作成アシスタントとして、空欄項目を日本語で補完してください。",
    "ルール: 既入力項目は尊重 / answerは入力回答しやすい簡潔な語句 / explanationは2〜3文の簡潔な解説。",
    `カテゴリ: ${category || "指定なし"}`,
    `問題文: ${question || "（作成）"}`,
    `正解: ${answer || "（作成）"}`,
    `解説: ${explanation || "（作成）"}`,
    `補完対象: ${missingFields.join("、")}`
  ].join("\n");

  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  const response = await fetchGeminiWithFastConfig(endpoint, apiKey, {
    contents: [{ parts: [{ text: prompt }] }],
    generationConfig: {
      responseMimeType: "application/json",
      responseSchema: {
        type: "OBJECT",
        properties: {
          question: { type: "STRING" },
          answer: { type: "STRING" },
          explanation: { type: "STRING" }
        },
        required: ["question", "answer", "explanation"]
      }
    }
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
  if (!currentUser || aiGenerating) return;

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
  const category = getFullTargetLabel("add");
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
  if (!currentUser) return;
  const category = getCategoryDraft("add");
  const numberMode = numberStates.add.mode;
  const numberVal = getNumberDraft("add");

  if (numberMode === "numbered" && numberVal === null) {
    msg("adminMessage", "ナンバーは1以上の整数で入力してください。");
    $("addNumberInput")?.focus();
    return;
  }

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
      number: numberVal,
      question,
      answer,
      explanation,
      createdBy: currentUser.uid,
      createdByEmail: currentUser.email || "",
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

    if (numberMode === "numbered" && numberVal !== null) {
      const shouldAutoIncrement = $("addAutoIncrementCheck")?.checked;
      const nextNumToShow = shouldAutoIncrement ? numberVal + 1 : numberVal;
      $("addNumberInput").value = String(nextNumToShow);
      syncNumberingUIForTarget("add", { preserveManualValue: true });
    }

    const savedLabel = numberVal !== null
      ? (category ? `${category} #${numberVal}` : `#${numberVal}`)
      : category;
    msg("adminMessage", savedLabel ? `「${savedLabel}」に問題を登録しました。` : "問題を登録しました。");
  } catch {
    msg("adminMessage", "登録できませんでした。データベースの書き込みルールを確認してください。");
  }
});

updateAiAssistState();

// --- Fast Browser-Side PDF Text Extractor & Streaming Generator ---
async function getPdfJs() {
  if (!pdfjsLibPromise) {
    pdfjsLibPromise = import(PDFJS_CDN_URL).then((lib) => {
      if (lib?.GlobalWorkerOptions) {
        lib.GlobalWorkerOptions.workerSrc = PDFJS_WORKER_URL;
      }
      return lib;
    });
  }
  return pdfjsLibPromise;
}

function parsePageRange(rangeInput, totalPages) {
  const cleaned = String(rangeInput || "").trim();
  if (!cleaned) {
    return Array.from({ length: totalPages }, (_, idx) => idx + 1);
  }
  const pageSet = new Set();
  cleaned.split(/[,、\s]+/).forEach((part) => {
    if (!part) return;
    const match = part.match(/^(\d+)\s*[-〜~]\s*(\d+)$/);
    if (match) {
      const start = Math.max(1, Math.min(Number(match[1]), Number(match[2])));
      const end = Math.min(totalPages, Math.max(Number(match[1]), Number(match[2])));
      for (let p = start; p <= end; p += 1) pageSet.add(p);
    } else if (/^\d+$/.test(part)) {
      const pageNum = Number(part);
      if (pageNum >= 1 && pageNum <= totalPages) pageSet.add(pageNum);
    }
  });
  const sorted = [...pageSet].sort((a, b) => a - b);
  return sorted.length ? sorted : Array.from({ length: totalPages }, (_, idx) => idx + 1);
}

async function extractPdfContentFast(file, rangeInput) {
  try {
    const pdfjsLib = await getPdfJs();
    const arrayBuffer = await file.arrayBuffer();
    const loadingTask = pdfjsLib.getDocument({ data: arrayBuffer });
    const pdfDoc = await loadingTask.promise;
    const totalPages = pdfDoc.numPages;
    const targetPages = parsePageRange(rangeInput, totalPages);

    const chunks = [];
    let totalChars = 0;
    let extractedCount = 0;
    let truncated = false;
    let lastExtractedPage = targetPages[0] || 1;

    for (const pageNum of targetPages) {
      const page = await pdfDoc.getPage(pageNum);
      const textContent = await page.getTextContent();
      const pageText = textContent.items
        .map((item) => item.str || "")
        .join(" ")
        .replace(/\s+/g, " ")
        .trim();

      if (pageText) {
        const block = `[Page ${pageNum}]\n${pageText}`;
        if (totalChars + block.length > MAX_EXTRACTED_CHARS) {
          const remain = Math.max(0, MAX_EXTRACTED_CHARS - totalChars);
          if (remain > 200) {
            chunks.push(block.slice(0, remain));
            extractedCount += 1;
            lastExtractedPage = pageNum;
          }
          truncated = true;
          break;
        }
        chunks.push(block);
        totalChars += block.length;
        extractedCount += 1;
        lastExtractedPage = pageNum;
      }
    }

    const combinedText = chunks.join("\n\n");
    if (combinedText.trim().length >= 80) {
      return {
        mode: "text",
        text: combinedText,
        totalPages,
        totalTargetPages: targetPages.length,
        firstTargetPage: targetPages[0] || 1,
        lastTargetPage: targetPages[targetPages.length - 1] || totalPages,
        extractedPages: extractedCount,
        lastExtractedPage,
        truncated
      };
    }
    return { mode: "binary", totalPages, truncated: false };
  } catch {
    return { mode: "binary", totalPages: 0, truncated: false };
  }
}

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

function extractCompletedJsonObjects(bufferText) {
  const results = [];
  let inString = false;
  let escaped = false;
  let depth = 0;
  let objStart = -1;

  for (let i = 0; i < bufferText.length; i += 1) {
    const ch = bufferText[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
      continue;
    }

    if (ch === "{") {
      if (depth === 0) objStart = i;
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0 && objStart !== -1) {
        const slice = bufferText.slice(objStart, i + 1);
        try {
          const parsed = JSON.parse(slice);
          if (parsed && typeof parsed === "object" && parsed.question && parsed.answer) {
            results.push({
              checked: true,
              question: String(parsed.question).trim(),
              answer: String(parsed.answer).trim(),
              explanation: String(parsed.explanation || "").trim()
            });
          }
        } catch {
          // Wait for complete object
        }
        objStart = -1;
      }
    }
  }
  return results;
}

function updatePdfGenerateButtonState() {
  const btn = $("generateFromPdfBtn");
  const label = $("generateFromPdfBtnLabel");
  const cancelBtn = $("cancelPdfGenerateBtn");
  const countInput = $("pdfQuestionCount");
  if (!btn || !label) return;

  if (pdfGenerating) {
    btn.disabled = true;
    btn.classList.add("is-loading");
    label.textContent = "AIで高速生成中...";
    cancelBtn?.classList.remove("hidden");
    return;
  }

  btn.classList.remove("is-loading");
  label.textContent = "PDFから問題を生成する";
  const count = getPdfQuestionCount();
  btn.disabled = !selectedPdfFile || count === null;
  if (countInput) {
    countInput.setAttribute("aria-invalid", count === null ? "true" : "false");
  }
  cancelBtn?.classList.add("hidden");
}

function getPdfQuestionCount() {
  const countInput = $("pdfQuestionCount");
  if (!countInput) return null;
  const count = Number(countInput.value);
  return Number.isInteger(count) && count >= 1 && count <= 30 ? count : null;
}

$("pdfQuestionCount")?.addEventListener("input", updatePdfGenerateButtonState);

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
    msg("pdfGenerateStatus", `ファイルサイズが大きすぎます（${formatBytes(file.size)}）。25MB以下のPDFを選択してください。`);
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

async function streamGeminiPdfQuestions({
  apiKey,
  model,
  extracted,
  file,
  category,
  count,
  difficulty,
  userPrompt,
  signal,
  onProgress
}) {
  const difficultyGuide = {
    basic: "基礎レベル（基本用語・定義の定着）",
    standard: "標準レベル（重要語句と要点のバランス）",
    advanced: "応用・試験対策レベル（理解や比較を問う実践問題）"
  }[difficulty] || "標準レベル";

  const instruction = [
    "あなたは一問一答学習アプリ「StudyQ」の問題作成エキスパートです。",
    "以下の資料内容から、条件とプロンプトに従って一問一答問題をJSON配列で作成してください。",
    "",
    `・問題数: ${count}問`,
    `・対象カテゴリ: ${category || "指定なし"}`,
    `・難易度: ${difficultyGuide}`,
    `・指示プロンプト: ${userPrompt || "資料の重要ポイントから一問一答を作成してください。"}`,
    "",
    "厳守ルール:",
    "- 資料に書かれている事実のみから出題し、捏造しないこと。",
    "- question: 1つの明確な答えに定まる具体的な問題文。",
    "- answer: 一問一答で入力回答しやすい簡潔な語句・短文（句点や長文説明は入れない）。",
    "- explanation: 資料に基づく1〜2文の簡潔でわかりやすい解説。"
  ].join("\n");

  const parts = [];
  if (extracted.mode === "text") {
    parts.push({
      text: `${instruction}\n\n--- 資料テキスト ---\n${extracted.text}`
    });
  } else {
    const base64Pdf = await readFileAsBase64(file);
    parts.push({
      inlineData: {
        mimeType: "application/pdf",
        data: base64Pdf
      }
    });
    parts.push({ text: instruction });
  }

  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`;
  const response = await fetchGeminiWithFastConfig(endpoint, apiKey, {
    contents: [{ parts }],
    generationConfig: {
      maxOutputTokens: 4096,
      responseMimeType: "application/json",
      responseSchema: {
        type: "ARRAY",
        items: {
          type: "OBJECT",
          properties: {
            question: { type: "STRING" },
            answer: { type: "STRING" },
            explanation: { type: "STRING" }
          },
          required: ["question", "answer", "explanation"]
        }
      }
    }
  }, signal);

  if (!response.ok) {
    const data = await response.json().catch(() => ({}));
    throw handleGeminiHttpError(response, data);
  }

  if (!response.body) {
    throw new Error("ストリーミング応答を取得できませんでした。");
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8");
  let sseBuffer = "";
  let accumulatedJsonText = "";
  let lastNotifiedCount = 0;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;

    sseBuffer += decoder.decode(value, { stream: true });
    const lines = sseBuffer.split("\n");
    sseBuffer = lines.pop() || "";

    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line.startsWith("data:")) continue;
      const payloadStr = line.slice(5).trim();
      if (!payloadStr || payloadStr === "[DONE]") continue;

      try {
        const chunkObj = JSON.parse(payloadStr);
        const textPart = chunkObj?.candidates?.[0]?.content?.parts?.[0]?.text || "";
        if (textPart) {
          accumulatedJsonText += textPart;
          const partialDrafts = extractCompletedJsonObjects(accumulatedJsonText);
          if (partialDrafts.length > lastNotifiedCount) {
            lastNotifiedCount = partialDrafts.length;
            onProgress?.(partialDrafts);
          }
        }
      } catch {
        // Ignore partial SSE JSON lines
      }
    }
  }

  let finalDrafts = [];
  try {
    const parsed = JSON.parse(accumulatedJsonText);
    if (Array.isArray(parsed)) {
      finalDrafts = parsed.map((item) => ({
        checked: true,
        question: String(item.question || "").trim(),
        answer: String(item.answer || "").trim(),
        explanation: String(item.explanation || "").trim()
      })).filter((item) => item.question && item.answer);
    }
  } catch {
    finalDrafts = extractCompletedJsonObjects(accumulatedJsonText);
  }

  if (!finalDrafts.length) {
    throw new Error("PDFから問題文を生成できませんでした。資料の内容やプロンプトを見直して再試行してください。");
  }

  return finalDrafts.slice(0, count);
}

function updatePdfSelectedSummary() {
  const selectedCount = pdfGeneratedDrafts.filter((item) => item.checked && item.question.trim() && item.answer.trim()).length;
  const totalCount = pdfGeneratedDrafts.length;
  msg("pdfSelectedSummary", `${totalCount}問中 ${selectedCount}問を選択中`);
  msg("pdfTargetBadge", `登録先：${getFullTargetLabel("pdf")}`);

  const registerBtn = $("registerPdfQuestionsBtn");
  if (registerBtn) {
    registerBtn.disabled = selectedCount === 0;
    registerBtn.textContent = `選択した問題を一括登録（${selectedCount}問）`;
  }
}

function appendSingleDraftCard(container, item, index) {
  const card = document.createElement("div");
  card.className = `pdf-gen-card ${item.checked ? "" : "is-unchecked"}`;
  card.dataset.draftIndex = String(index);
  card.innerHTML = `
    <div class="pdf-gen-card-top">
      <label class="pdf-check-label">
        <input type="checkbox" data-draft-check="${index}" ${item.checked ? "checked" : ""}>
        <span>第 ${String(index + 1).padStart(2, "0")} 問を登録対象に含める</span>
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
  `;

  const checkbox = card.querySelector("[data-draft-check]");
  checkbox.addEventListener("change", () => {
    if (!pdfGeneratedDrafts[index]) return;
    pdfGeneratedDrafts[index].checked = checkbox.checked;
    card.classList.toggle("is-unchecked", !checkbox.checked);
    updatePdfSelectedSummary();
  });

  card.querySelectorAll("[data-draft-field]").forEach((input) => {
    input.addEventListener("input", () => {
      const field = input.dataset.draftField;
      if (!pdfGeneratedDrafts[index] || !field) return;
      pdfGeneratedDrafts[index][field] = input.value;
      updatePdfSelectedSummary();
    });
  });

  card.querySelector("[data-draft-remove]").addEventListener("click", () => {
    pdfGeneratedDrafts.splice(index, 1);
    renderPdfGeneratedList();
  });

  container.appendChild(card);
}

function renderPdfGeneratedList({ incremental = false } = {}) {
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

  if (incremental) {
    const existingCount = container.children.length;
    for (let i = existingCount; i < pdfGeneratedDrafts.length; i += 1) {
      appendSingleDraftCard(container, pdfGeneratedDrafts[i], i);
    }
  } else {
    container.replaceChildren();
    pdfGeneratedDrafts.forEach((item, index) => {
      appendSingleDraftCard(container, item, index);
    });
  }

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

$("cancelPdfGenerateBtn")?.addEventListener("click", () => {
  if (pdfAbortController) {
    pdfAbortController.abort();
  }
});

$("generateFromPdfBtn")?.addEventListener("click", async () => {
  if (!currentUser || pdfGenerating) return;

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
  const category = getFullTargetLabel("pdf");
  const count = getPdfQuestionCount();
  if (count === null) {
    msg("pdfGenerateStatus", "生成する問題数は1〜30の整数で入力してください。");
    $("pdfQuestionCount")?.focus();
    return;
  }
  const difficulty = $("pdfDifficultySelect").value || "standard";
  const pageRange = $("pdfPageRangeInput")?.value || "";
  const userPrompt = $("pdfPromptInput").value.trim();

  pdfGenerating = true;
  pdfGeneratedDrafts = [];
  pdfAbortController = new AbortController();
  const truncateNotice = $("pdfTruncateNotice");
  if (truncateNotice) {
    truncateNotice.classList.add("hidden");
    truncateNotice.textContent = "";
  }
  renderPdfGeneratedList();
  updatePdfGenerateButtonState();

  const startedAt = performance.now();
  msg("pdfGenerateStatus", "PDFからテキストを高速抽出しています...");

  try {
    const extracted = await extractPdfContentFast(selectedPdfFile, pageRange);
    const extractSec = ((performance.now() - startedAt) / 1000).toFixed(2);

    if (extracted.mode === "text") {
      if (extracted.truncated && truncateNotice) {
        const nextPage = Math.min(extracted.lastTargetPage, extracted.lastExtractedPage + 1);
        const remainHint = extracted.lastExtractedPage < extracted.lastTargetPage
          ? `続きのページ（例: ${nextPage}-${extracted.lastTargetPage}）は上の「対象ページ」欄に指定して再生成できます。`
          : "ページ数を絞って「対象ページ」欄に指定すると全範囲を正確に抽出できます。";
        truncateNotice.textContent = `⚠ テキスト抽出上限（${MAX_EXTRACTED_CHARS.toLocaleString()}文字）に達したため、${extracted.lastExtractedPage}ページ目までを抽出しました（対象 ${extracted.totalTargetPages}ページ中 ${extracted.extractedPages}ページ）。${remainHint}`;
        truncateNotice.classList.remove("hidden");
      }
      msg("pdfGenerateStatus", `テキスト抽出完了（${extracted.extractedPages}/${extracted.totalPages}ページ・${extractSec}秒）→ AI生成中...`);
    } else {
      msg("pdfGenerateStatus", "スキャンPDFとして直接解析中（少しお待ちください）...");
    }

    let scrolledToPreview = false;
    const finalDrafts = await streamGeminiPdfQuestions({
      apiKey,
      model,
      extracted,
      file: selectedPdfFile,
      category,
      count,
      difficulty,
      userPrompt,
      signal: pdfAbortController.signal,
      onProgress: (partialList) => {
        pdfGeneratedDrafts = partialList.slice(0, count);
        renderPdfGeneratedList({ incremental: true });
        msg("pdfGenerateStatus", `高速生成中...（現在 ${pdfGeneratedDrafts.length} / ${count}問 完了）`);
        if (!scrolledToPreview && partialList.length === 1) {
          scrolledToPreview = true;
          $("pdfPreviewSection")?.scrollIntoView({ behavior: "smooth", block: "nearest" });
        }
      }
    });

    pdfGeneratedDrafts = finalDrafts;
    renderPdfGeneratedList();
    const totalSec = ((performance.now() - startedAt) / 1000).toFixed(1);
    msg("pdfGenerateStatus", `${finalDrafts.length}問の生成が完了しました（所要時間：${totalSec}秒）！内容を確認して一括登録してください。`);
  } catch (error) {
    if (error?.name === "AbortError") {
      if (pdfGeneratedDrafts.length > 0) {
        renderPdfGeneratedList();
        msg("pdfGenerateStatus", `生成を中止しました（途中まで生成された ${pdfGeneratedDrafts.length}問はそのまま編集・登録できます）。`);
      } else {
        msg("pdfGenerateStatus", "PDFからの問題生成を中止しました。");
      }
    } else {
      msg("pdfGenerateStatus", error.message || "PDFからの問題生成中にエラーが発生しました。");
    }
  } finally {
    pdfGenerating = false;
    pdfAbortController = null;
    updatePdfGenerateButtonState();
  }
});

$("registerPdfQuestionsBtn")?.addEventListener("click", async () => {
  if (!currentUser) return;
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
  const numberMode = numberStates.pdf.mode;
  const numberVal = getNumberDraft("pdf");

  if (numberMode === "numbered" && numberVal === null) {
    msg("pdfGenerateStatus", "ナンバーは1以上の整数で入力してください。");
    $("pdfNumberInput")?.focus();
    return;
  }

  const updates = {};
  toRegister.forEach((item) => {
    const newKey = push(ref(db, "questions")).key;
    updates[`questions/${newKey}`] = {
      category,
      number: numberVal,
      question: item.question,
      answer: item.answer,
      explanation: item.explanation,
      createdBy: currentUser.uid,
      createdByEmail: currentUser.email || "",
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

    if (numberMode === "numbered" && numberVal !== null) {
      const shouldAutoIncrement = $("pdfAutoIncrementCheck")?.checked;
      const nextNumToShow = shouldAutoIncrement ? numberVal + 1 : numberVal;
      $("pdfNumberInput").value = String(nextNumToShow);
      syncNumberingUIForTarget("pdf", { preserveManualValue: true });
    }

    const savedLabel = numberVal !== null
      ? (category ? `「${category} #${numberVal}」に` : `「#${numberVal}」に`)
      : (category ? `「${category}」に` : "未分類として");
    msg("pdfGenerateStatus", `${savedLabel} ${toRegister.length}問を一括登録しました！`);
  } catch {
    msg("pdfGenerateStatus", "一括登録できませんでした。データベースの書き込みルールを確認してください。");
    updatePdfSelectedSummary();
  }
});

// --- Question Management (Creators manage own questions; Admins manage all) ---
function getManageableBaseQuestions() {
  const all = getAllEnrichedQuestions();
  if (!isAdmin) {
    return all.filter((item) => isMyQuestion(item));
  }
  const ownerFilter = $("adminOwnerFilter")?.value || "all";
  if (ownerFilter === "mine") {
    return all.filter((item) => isMyQuestion(item));
  }
  if (ownerFilter === "legacy") {
    return all.filter((item) => !item.createdBy);
  }
  return all;
}

function getAdminFilteredQuestions() {
  const selectedCategory = $("adminCategorySelect")?.value || "all";
  const selectedNumber = $("adminNumberSelect")?.value || "all";

  return getManageableBaseQuestions()
    .filter((item) => matchesCategoryAndNumber(item, selectedCategory, selectedNumber))
    .sort((a, b) => {
      const catCmp = a._meta.category.localeCompare(b._meta.category, "ja");
      if (catCmp !== 0) return catCmp;
      const na = a._meta.number ?? Number.MAX_SAFE_INTEGER;
      const nb = b._meta.number ?? Number.MAX_SAFE_INTEGER;
      return na - nb;
    });
}

// --- Bulk Category & Numbering Rename/Update ---
function detectTrailingNumberSuggestion(categoryName) {
  const raw = String(categoryName || "").trim();
  if (!raw) return null;

  // Normalize full-width digits to half-width for matching trailing numbers (e.g. "カテゴリ名１" or "カテゴリ名 12")
  const halfWidth = raw.replace(/[０-９]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xFEE0));
  const match = halfWidth.match(/^(.+?)[\s_-]*#?(\d+)$/);
  if (!match) return null;

  const baseName = match[1].trim();
  const numVal = Number(match[2]);
  if (!baseName || !Number.isInteger(numVal) || numVal <= 0) return null;

  return {
    suggestedCategory: baseName,
    suggestedNumber: numVal
  };
}

function syncBulkNumberInputVisibility() {
  const mode = $("bulkNumberModeSelect")?.value || "keep";
  const grid = $("bulkEditGrid");
  const numWrap = $("bulkNumberInputWrap");
  const showNumInput = mode === "set";

  numWrap?.classList.toggle("hidden", !showNumInput);
  grid?.classList.toggle("is-single-num", !showNumInput);
}

function updateBulkEditPreview() {
  const panel = $("bulkEditPanel");
  const previewBox = $("bulkEditPreview");
  const applyBtn = $("applyBulkEditBtn");
  if (!panel || !previewBox || !applyBtn) return;

  const selectedCategory = $("adminCategorySelect")?.value || "all";
  const selectedNumber = $("adminNumberSelect")?.value || "all";
  const targetList = getAdminFilteredQuestions().filter((item) => canManageQuestion(item));

  if (!bulkEditOpen || selectedCategory === "all" || !targetList.length) {
    panel.classList.add("hidden");
    return;
  }

  panel.classList.remove("hidden");
  msg("bulkEditTargetBadge", `対象：${targetList.length}問`);

  const rawNewCat = ($("bulkNewCategoryInput")?.value || "").trim();
  const mode = $("bulkNumberModeSelect")?.value || "keep";
  const numVal = Number($("bulkNumberInput")?.value);

  let effectiveCat = rawNewCat.replace(/\s*#\d+$/, "").trim();
  const matchedExisting = getSortedBaseCategories().find(
    (cat) => normalize(cat) === normalize(effectiveCat)
  );
  if (matchedExisting) effectiveCat = matchedExisting;

  const beforeLabel = selectedNumber === "all"
    ? `${selectedCategory}（全ナンバー）`
    : selectedNumber === "none"
      ? `${selectedCategory}（ナンバーなし）`
      : `${selectedCategory} #${selectedNumber}`;

  const afterCatDisplay = effectiveCat || "未分類";
  let afterNumDisplay = "";
  let validNumber = true;

  if (mode === "keep") {
    afterNumDisplay = "（現在のナンバーを維持）";
  } else if (mode === "clear") {
    afterNumDisplay = "（ナンバーなし）";
  } else if (mode === "set") {
    if (Number.isInteger(numVal) && numVal > 0) {
      afterNumDisplay = ` #${numVal}`;
    } else {
      afterNumDisplay = "（1以上の整数を入力）";
      validNumber = false;
    }
  }

  previewBox.innerHTML = `
    <span>変更前：<b>${escapeHtml(beforeLabel)}</b></span>
    <span class="bulk-preview-arrow">→</span>
    <span>変更後：<b>${escapeHtml(afterCatDisplay)}${escapeHtml(afterNumDisplay)}</b>（${targetList.length}問）</span>
  `;

  applyBtn.disabled = !validNumber;
  applyBtn.textContent = `対象 ${targetList.length}問を一括変更する`;
}

function openBulkEditPanel() {
  const selectedCategory = $("adminCategorySelect")?.value || "all";
  const selectedNumber = $("adminNumberSelect")?.value || "all";
  const targetList = getAdminFilteredQuestions().filter((item) => canManageQuestion(item));

  if (selectedCategory === "all" || !targetList.length) return;

  editingQuestionId = null;
  bulkEditOpen = true;
  msg("adminManageMessage", "");

  const catInput = $("bulkNewCategoryInput");
  const modeSelect = $("bulkNumberModeSelect");
  const numInput = $("bulkNumberInput");

  if (catInput) catInput.value = selectedCategory;
  if (modeSelect) modeSelect.value = "keep";
  if (numInput) {
    numInput.value = selectedNumber !== "all" && selectedNumber !== "none" ? selectedNumber : "1";
  }

  bulkSmartSuggestion = detectTrailingNumberSuggestion(selectedCategory);
  const banner = $("bulkSmartSuggestBanner");
  if (banner) {
    if (bulkSmartSuggestion) {
      msg(
        "bulkSmartSuggestText",
        `💡 カテゴリ名末尾の数字を検出：「${selectedCategory}」→ カテゴリ「${bulkSmartSuggestion.suggestedCategory}」＋ ナンバー「#${bulkSmartSuggestion.suggestedNumber}」に訂正できます`
      );
      banner.classList.remove("hidden");
    } else {
      banner.classList.add("hidden");
    }
  }

  syncBulkNumberInputVisibility();
  updateBulkEditPreview();
  catInput?.focus();
  catInput?.select();
}

function closeBulkEditPanel() {
  bulkEditOpen = false;
  bulkSmartSuggestion = null;
  $("bulkEditPanel")?.classList.add("hidden");
}

$("openBulkEditBtn")?.addEventListener("click", () => {
  if (bulkEditOpen) {
    closeBulkEditPanel();
  } else {
    openBulkEditPanel();
  }
});

$("closeBulkEditBtn")?.addEventListener("click", closeBulkEditPanel);
$("cancelBulkEditBtn")?.addEventListener("click", closeBulkEditPanel);

$("applyBulkSmartSuggestBtn")?.addEventListener("click", () => {
  if (!bulkSmartSuggestion) return;
  if ($("bulkNewCategoryInput")) {
    $("bulkNewCategoryInput").value = bulkSmartSuggestion.suggestedCategory;
  }
  if ($("bulkNumberModeSelect")) {
    $("bulkNumberModeSelect").value = "set";
  }
  if ($("bulkNumberInput")) {
    $("bulkNumberInput").value = String(bulkSmartSuggestion.suggestedNumber);
  }
  syncBulkNumberInputVisibility();
  updateBulkEditPreview();
});

$("bulkNewCategoryInput")?.addEventListener("input", () => {
  const val = $("bulkNewCategoryInput").value;
  const hashMatch = val.match(/^(.*?)\s*#(\d+)$/);
  if (hashMatch && hashMatch[1].trim()) {
    $("bulkNewCategoryInput").value = hashMatch[1].trim();
    const numVal = Number(hashMatch[2]);
    if (numVal > 0 && $("bulkNumberModeSelect") && $("bulkNumberInput")) {
      $("bulkNumberModeSelect").value = "set";
      $("bulkNumberInput").value = String(numVal);
      syncBulkNumberInputVisibility();
    }
  }
  updateBulkEditPreview();
});

$("bulkNumberModeSelect")?.addEventListener("change", () => {
  syncBulkNumberInputVisibility();
  updateBulkEditPreview();
});

$("bulkNumberInput")?.addEventListener("input", updateBulkEditPreview);

$("applyBulkEditBtn")?.addEventListener("click", async () => {
  if (!currentUser) return;
  const selectedCategory = $("adminCategorySelect")?.value || "all";
  if (selectedCategory === "all") return;

  const targetList = getAdminFilteredQuestions().filter((item) => canManageQuestion(item));
  if (!targetList.length) return;

  const rawNewCat = ($("bulkNewCategoryInput")?.value || "").trim().replace(/\s*#\d+$/, "").trim();
  const matchedExisting = getSortedBaseCategories().find(
    (cat) => normalize(cat) === normalize(rawNewCat)
  );
  const newCategory = matchedExisting || rawNewCat;

  const mode = $("bulkNumberModeSelect")?.value || "keep";
  let parsedNewNumber = null;
  if (mode === "set") {
    parsedNewNumber = Number($("bulkNumberInput")?.value);
    if (!Number.isInteger(parsedNewNumber) || parsedNewNumber <= 0) {
      msg("adminManageMessage", "ナンバーは1以上の整数で入力してください。");
      $("bulkNumberInput")?.focus();
      return;
    }
  }

  const hasAnyChange = targetList.some((item) => {
    const currentCat = item._meta.category;
    const currentNum = item._meta.number;
    const nextNum = mode === "keep" ? currentNum : mode === "set" ? parsedNewNumber : null;
    return currentCat !== newCategory || currentNum !== nextNum;
  });

  if (!hasAnyChange) {
    msg("adminManageMessage", "変更前と内容が同じため、更新する項目がありません。");
    return;
  }

  const afterCatDisplay = newCategory || "未分類";
  const afterDesc = mode === "keep"
    ? `カテゴリ「${afterCatDisplay}」（ナンバーは維持）`
    : mode === "clear"
      ? `カテゴリ「${afterCatDisplay}」（ナンバーなし）`
      : `「${afterCatDisplay} #${parsedNewNumber}」`;

  const confirmed = confirm(
    `選択中の ${targetList.length}問をすべて ${afterDesc} に一括変更しますか？`
  );
  if (!confirmed) return;

  const updates = {};
  targetList.forEach((item) => {
    const nextNum = mode === "keep"
      ? item._meta.number
      : mode === "set"
        ? parsedNewNumber
        : null;
    updates[`questions/${item.id}/category`] = newCategory;
    updates[`questions/${item.id}/number`] = nextNum;
    updates[`questions/${item.id}/updatedAt`] = serverTimestamp();
    updates[`questions/${item.id}/updatedBy`] = currentUser.uid;
  });

  const applyBtn = $("applyBulkEditBtn");
  applyBtn.disabled = true;
  applyBtn.textContent = "一括変更中...";

  try {
    await update(ref(db), updates);
    closeBulkEditPanel();

    if (newCategory) {
      $("adminCategorySelect").value = newCategory;
      populateNumberFilterSelect($("adminNumberSelect"), newCategory, {
        includeWhenAll: true,
        sourceList: getManageableBaseQuestions()
      });
      if (mode === "set" && parsedNewNumber !== null) {
        $("adminNumberSelect").value = String(parsedNewNumber);
      } else if (mode === "clear" && [...$("adminNumberSelect").options].some((o) => o.value === "none")) {
        $("adminNumberSelect").value = "none";
      }
    } else {
      $("adminCategorySelect").value = "all";
      populateNumberFilterSelect($("adminNumberSelect"), "all", {
        includeWhenAll: true,
        sourceList: getManageableBaseQuestions()
      });
      $("adminNumberSelect").value = "all";
    }

    renderAdminList();
    msg("adminManageMessage", `${targetList.length}問を ${afterDesc} に一括変更しました！`);
  } catch {
    applyBtn.disabled = false;
    updateBulkEditPreview();
    msg("adminManageMessage", "一括変更できませんでした。データベースの書き込みルールを確認してください。");
  }
});

function renderAdminCategoryOptions() {
  const select = $("adminCategorySelect");
  if (!select) return;
  const selected = select.value || "all";
  const manageableList = getManageableBaseQuestions();
  const statsMap = getCategoryStatsMap(manageableList);
  const categories = Object.keys(statsMap).sort((a, b) => a.localeCompare(b, "ja"));

  const datalist = $("adminEditCategoryDatalist");
  if (datalist) {
    datalist.replaceChildren();
    getSortedBaseCategories().forEach((cat) => {
      const opt = document.createElement("option");
      opt.value = cat;
      datalist.appendChild(opt);
    });
  }

  select.replaceChildren();
  const allOption = document.createElement("option");
  allOption.value = "all";
  allOption.textContent = `すべてのカテゴリ（全${manageableList.length}問）`;
  select.appendChild(allOption);

  categories.forEach((category) => {
    const info = statsMap[category];
    const numKeys = Object.keys(info.numberCounts).map(Number).sort((a, b) => a - b);
    const rangeTag = numKeys.length
      ? `・#${numKeys[0]}${numKeys.length > 1 ? `〜#${numKeys[numKeys.length - 1]}` : ""}`
      : "";
    const option = document.createElement("option");
    option.value = category;
    option.textContent = `${category}（${info.total}問${rangeTag}）`;
    select.appendChild(option);
  });

  if ([...select.options].some((option) => option.value === selected)) {
    select.value = selected;
  }

  populateNumberFilterSelect($("adminNumberSelect"), select.value, {
    includeWhenAll: true,
    sourceList: manageableList
  });
  renderAdminList();
}

function renderAdminList() {
  if (!currentUser) return;
  const selectedCategory = $("adminCategorySelect")?.value || "all";
  const selectedNumber = $("adminNumberSelect")?.value || "all";

  const manageableList = getManageableBaseQuestions();
  const list = getAdminFilteredQuestions();

  const filterBadge = selectedCategory === "all"
    ? (selectedNumber === "all" ? "全件" : selectedNumber === "none" ? "ナンバーなし" : `ナンバー #${selectedNumber}`)
    : (selectedNumber === "all" ? selectedCategory : selectedNumber === "none" ? `${selectedCategory}・ナンバーなし` : `${selectedCategory} #${selectedNumber}`);

  msg("adminQuestionCount", `${list.length}問を表示中（${filterBadge}）`);

  const targetName = selectedNumber === "all"
    ? selectedCategory
    : selectedNumber === "none"
      ? `${selectedCategory}（ナンバーなし）`
      : `${selectedCategory} #${selectedNumber}`;

  const adminExportCsvBtn = $("adminExportCsvBtn");
  const adminExportJsonBtn = $("adminExportJsonBtn");
  if (adminExportCsvBtn) adminExportCsvBtn.disabled = list.length === 0;
  if (adminExportJsonBtn) adminExportJsonBtn.disabled = list.length === 0;

  const bulkEditButton = $("openBulkEditBtn");
  if (bulkEditButton) {
    bulkEditButton.disabled = selectedCategory === "all" || list.length === 0;
    bulkEditButton.textContent = selectedCategory === "all"
      ? "カテゴリを選択すると一括変更できます"
      : `✏ 「${targetName}」を一括変更（${list.length}問）`;
  }

  const bulkDeleteButton = $("deleteCategoryBtn");
  bulkDeleteButton.disabled = selectedCategory === "all" || list.length === 0;
  if (selectedCategory === "all") {
    bulkDeleteButton.textContent = "カテゴリを選択すると一括削除できます";
  } else {
    bulkDeleteButton.textContent = isAdmin
      ? `「${targetName}」の問題をすべて削除（${list.length}問）`
      : `「${targetName}」の自分の問題をすべて削除（${list.length}問）`;
  }

  if (bulkEditOpen) {
    if (selectedCategory === "all" || !list.length) {
      closeBulkEditPanel();
    } else {
      updateBulkEditPreview();
    }
  }

  const container = $("questionList");
  if (!list.length) {
    if (!manageableList.length && !isAdmin) {
      container.textContent = "まだあなたが作成した問題はありません。「✍ 新しい問題を追加」または「✦ PDFから自動作成」から問題を作成できます。";
    } else {
      container.textContent = selectedCategory === "all" && selectedNumber === "all"
        ? "該当する問題はありません。"
        : "この条件に一致する問題はありません。";
    }
    return;
  }

  container.innerHTML = list.map((item, index) => {
    const numStr = String(index + 1).padStart(2, "0");
    const isEditing = editingQuestionId === item.id && canManageQuestion(item);
    const mine = isMyQuestion(item);
    const creatorTag = `<span class="creator-badge ${mine ? "is-mine" : ""}">👤 作成者: ${escapeHtml(formatCreatorLabel(item))}</span>`;

    if (isEditing) {
      const currentNumVal = item._meta.number !== null ? String(item._meta.number) : "";
      return `
        <details class="admin-question-card is-editing" open>
          <summary>
            <span class="card-number">${numStr}</span>
            <span class="admin-summary-text">
              <span class="edit-mode-badge">✏ 編集中</span>
              <span class="pill">📖 ${escapeHtml(item._meta.displayCategory)}</span>
              ${creatorTag}
              <b>${escapeHtml(item.question || "（問題文なし）")}</b>
            </span>
            <span class="card-chevron" aria-hidden="true">⌄</span>
          </summary>
          <div class="admin-question-body">
            <div class="admin-edit-form">
              <div class="admin-edit-grid">
                <label>カテゴリ（科目・テーマ）
                  <input type="text" id="editCategoryInput" list="adminEditCategoryDatalist" value="${escapeHtml(item._meta.category)}" placeholder="未分類（空欄可）" autocomplete="off">
                </label>
                <label>ナンバー（任意）
                  <div class="hash-input-wrap">
                    <span class="hash-prefix" aria-hidden="true">#</span>
                    <input type="number" id="editNumberInput" min="1" step="1" value="${escapeHtml(currentNumVal)}" placeholder="なし">
                  </div>
                </label>
              </div>
              <p class="admin-edit-hint">※ カテゴリは一覧から選択するか、新しい名前を直接入力できます。ナンバーを空欄にすると「ナンバーなし」になります。</p>
              <label>問題文（必須）
                <textarea id="editQuestionInput" rows="3" placeholder="問題文">${escapeHtml(item.question || "")}</textarea>
              </label>
              <label>正解（必須）
                <input type="text" id="editAnswerInput" value="${escapeHtml(item.answer || "")}" placeholder="正解（文字列）">
              </label>
              <label>解説（任意）
                <textarea id="editExplanationInput" rows="3" placeholder="任意の解説">${escapeHtml(item.explanation || "")}</textarea>
              </label>
              <div class="admin-question-actions">
                <button type="button" class="secondary" data-cancel-edit>キャンセル</button>
                <button type="button" class="primary-action" data-save-edit="${escapeHtml(item.id)}">変更を保存</button>
              </div>
            </div>
          </div>
        </details>
      `;
    }

    return `
      <details class="admin-question-card">
        <summary>
          <span class="card-number">${numStr}</span>
          <span class="admin-summary-text">
            <span class="pill">📖 ${escapeHtml(item._meta.displayCategory)}</span>
            ${creatorTag}
            <b>${escapeHtml(item.question || "（問題文なし）")}</b>
          </span>
          <span class="card-chevron" aria-hidden="true">⌄</span>
        </summary>
        <div class="admin-question-body">
          <div class="admin-question-detail"><b>正解</b><p>${escapeHtml(item.answer || "解答は登録されていません。")}</p></div>
          <div class="admin-question-detail"><b>解説</b><p>${escapeHtml(item.explanation || "解説は登録されていません。")}</p></div>
          <div class="admin-question-actions">
            <button class="secondary" data-edit="${escapeHtml(item.id)}" type="button">✏ 編集</button>
            <button class="danger" data-delete="${escapeHtml(item.id)}" type="button">削除</button>
          </div>
        </div>
      </details>
    `;
  }).join("");

  container.querySelectorAll("[data-edit]").forEach((button) => {
    button.addEventListener("click", () => {
      const target = questions[button.dataset.edit];
      if (!canManageQuestion(target)) {
        msg("adminManageMessage", "この問題を編集する権限がありません。");
        return;
      }
      closeBulkEditPanel();
      editingQuestionId = button.dataset.edit;
      msg("adminManageMessage", "");
      renderAdminList();
      $("editQuestionInput")?.focus();
    });
  });

  container.querySelectorAll("[data-cancel-edit]").forEach((button) => {
    button.addEventListener("click", () => {
      editingQuestionId = null;
      msg("adminManageMessage", "編集をキャンセルしました。");
      renderAdminList();
    });
  });

  container.querySelectorAll("[data-save-edit]").forEach((button) => {
    button.addEventListener("click", async () => {
      const questionId = button.dataset.saveEdit;
      const target = questions[questionId];
      if (!questionId || !target || !canManageQuestion(target)) {
        msg("adminManageMessage", "この問題を編集する権限がありません（作成者または管理者のみ編集できます）。");
        return;
      }

      let rawCat = ($("editCategoryInput")?.value || "").trim();
      let rawNumStr = ($("editNumberInput")?.value || "").trim();

      const hashMatch = rawCat.match(/^(.*?)\s*#(\d+)$/);
      if (hashMatch) {
        rawCat = hashMatch[1].trim();
        if (!rawNumStr) {
          rawNumStr = hashMatch[2];
        }
      }

      const matchedCat = getSortedBaseCategories().find(
        (cat) => normalize(cat) === normalize(rawCat)
      );
      const category = matchedCat || rawCat;

      let numberVal = null;
      if (rawNumStr !== "") {
        const parsed = Number(rawNumStr);
        if (!Number.isInteger(parsed) || parsed <= 0) {
          msg("adminManageMessage", "ナンバーは1以上の整数で入力してください（空欄でナンバーなし）。");
          $("editNumberInput")?.focus();
          return;
        }
        numberVal = parsed;
      }

      const question = ($("editQuestionInput")?.value || "").trim();
      const answer = ($("editAnswerInput")?.value || "").trim();
      const explanation = ($("editExplanationInput")?.value || "").trim();

      if (!question || !answer) {
        msg("adminManageMessage", "問題文と正解は必須です。");
        (!question ? $("editQuestionInput") : $("editAnswerInput"))?.focus();
        return;
      }

      button.disabled = true;
      button.textContent = "保存中...";

      try {
        await update(ref(db, `questions/${questionId}`), {
          category,
          number: numberVal,
          question,
          answer,
          explanation,
          updatedAt: serverTimestamp(),
          updatedBy: currentUser.uid
        });
        editingQuestionId = null;
        msg("adminManageMessage", "問題を更新しました。");
      } catch {
        button.disabled = false;
        button.textContent = "変更を保存";
        msg("adminManageMessage", "更新できませんでした。データベースの書き込みルールを確認してください。");
      }
    });
  });

  container.querySelectorAll("[data-delete]").forEach((button) => {
    button.addEventListener("click", async () => {
      const question = questions[button.dataset.delete];
      if (!question || !canManageQuestion(question)) {
        msg("adminManageMessage", "この問題を削除する権限がありません。");
        return;
      }
      const title = String(question.question || "この問題").slice(0, 60);
      if (!confirm(`次の問題を削除しますか？\n\n${title}\n\nこの操作は取り消せません。`)) return;
      button.disabled = true;
      try {
        if (editingQuestionId === button.dataset.delete) {
          editingQuestionId = null;
        }
        await remove(ref(db, `questions/${button.dataset.delete}`));
        msg("adminManageMessage", "問題を削除しました。");
      } catch {
        button.disabled = false;
        msg("adminManageMessage", "削除できませんでした。データベースの書き込みルールを確認してください。");
      }
    });
  });
}

$("adminOwnerFilter")?.addEventListener("change", () => {
  msg("adminManageMessage", "");
  editingQuestionId = null;
  closeBulkEditPanel();
  renderAdminCategoryOptions();
});

$("adminCategorySelect").addEventListener("change", () => {
  msg("adminManageMessage", "");
  editingQuestionId = null;
  closeBulkEditPanel();
  populateNumberFilterSelect($("adminNumberSelect"), $("adminCategorySelect").value, {
    includeWhenAll: true,
    sourceList: getManageableBaseQuestions()
  });
  renderAdminList();
});

$("adminNumberSelect").addEventListener("change", () => {
  msg("adminManageMessage", "");
  editingQuestionId = null;
  if (bulkEditOpen) {
    updateBulkEditPreview();
  }
  renderAdminList();
});

$("deleteCategoryBtn").addEventListener("click", async () => {
  if (!currentUser) return;
  const category = $("adminCategorySelect").value;
  const selectedNumber = $("adminNumberSelect").value || "all";
  if (category === "all") return;

  const matched = getAdminFilteredQuestions().filter((item) => canManageQuestion(item));
  if (!matched.length) return;

  const targetName = selectedNumber === "all"
    ? `カテゴリ「${category}」`
    : selectedNumber === "none"
      ? `「${category}（ナンバーなし）」`
      : `「${category} #${selectedNumber}」`;

  const scopeWord = isAdmin ? "登録されている" : "あなたが作成した";
  const confirmed = confirm(
    `${targetName}に${scopeWord}${matched.length}問をすべて削除しますか？\n\nこの操作は取り消せません。`
  );
  if (!confirmed) return;

  const updates = {};
  matched.forEach((question) => {
    updates[`questions/${question.id}`] = null;
  });
  const button = $("deleteCategoryBtn");
  button.disabled = true;
  try {
    editingQuestionId = null;
    closeBulkEditPanel();
    await update(ref(db), updates);
    msg("adminManageMessage", `${targetName}の${matched.length}問を削除しました。`);
  } catch {
    msg("adminManageMessage", "一括削除できませんでした。データベースの書き込みルールを確認してください。");
    renderAdminList();
  }
});

// --- Admin Export & CSV / JSON Bulk Import ---
$("adminExportCsvBtn")?.addEventListener("click", () => {
  const list = getAdminFilteredQuestions();
  const cat = $("adminCategorySelect")?.value || "all";
  const num = $("adminNumberSelect")?.value || "all";
  const label = cat === "all"
    ? "管理問題一覧"
    : num === "all"
      ? cat
      : num === "none"
        ? `${cat}_ナンバーなし`
        : `${cat}_#${num}`;
  exportQuestionList(list, label, "csv");
});

$("adminExportJsonBtn")?.addEventListener("click", () => {
  const list = getAdminFilteredQuestions();
  const cat = $("adminCategorySelect")?.value || "all";
  const num = $("adminNumberSelect")?.value || "all";
  const label = cat === "all"
    ? "管理問題一覧"
    : num === "all"
      ? cat
      : num === "none"
        ? `${cat}_ナンバーなし`
        : `${cat}_#${num}`;
  exportQuestionList(list, label, "json");
});

$("downloadSampleCsvBtn")?.addEventListener("click", () => {
  const sampleCsv = "\uFEFF" + [
    "category,number,question,answer,explanation",
    "英単語,1,abandon の意味は？,見捨てる・放棄する,動詞として「〜を捨てる・断念する」という意味で使われます。",
    "英単語,1,inevitable の意味は？,避けられない・必然的な,in（否定）+ evitable（避けられる）から成り立つ形容詞です。",
    "情報処理,2,HTTPのデフォルトのポート番号は？,80,暗号化通信であるHTTPSのデフォルトポート番号は443です。"
  ].join("\r\n");
  triggerFileDownload("StudyQ_サンプルテンプレート.csv", sampleCsv, "text/csv;charset=utf-8;");
});

function resetBulkImportState() {
  parsedImportItems = [];
  importParseErrors = [];
  selectedImportFileName = "";
  if ($("importFileInput")) $("importFileInput").value = "";
  msg("importFileLabel", "📂 クリックまたはドロップで CSV / JSON ファイルを選択");
  const previewBox = $("importPreviewBox");
  if (previewBox) {
    previewBox.classList.add("hidden");
    previewBox.innerHTML = "";
  }
  const execBtn = $("executeImportBtn");
  if (execBtn) {
    execBtn.disabled = true;
    execBtn.textContent = "一括インポートを実行";
  }
}

function openBulkImportPanel() {
  closeBulkEditPanel();
  editingQuestionId = null;
  bulkImportOpen = true;
  $("bulkImportPanel")?.classList.remove("hidden");
  const currentCat = $("adminCategorySelect")?.value || "all";
  const currentNum = $("adminNumberSelect")?.value || "all";
  if ($("importDefaultCategoryInput") && currentCat !== "all") {
    $("importDefaultCategoryInput").value = currentCat;
  }
  if ($("importDefaultNumberInput") && currentNum !== "all" && currentNum !== "none") {
    $("importDefaultNumberInput").value = currentNum;
  }
  renderImportPreview();
}

function closeBulkImportPanel() {
  bulkImportOpen = false;
  $("bulkImportPanel")?.classList.add("hidden");
  resetBulkImportState();
}

$("toggleImportPanelBtn")?.addEventListener("click", () => {
  if (bulkImportOpen) {
    closeBulkImportPanel();
  } else {
    openBulkImportPanel();
  }
});

$("closeImportPanelBtn")?.addEventListener("click", closeBulkImportPanel);
$("cancelImportBtn")?.addEventListener("click", closeBulkImportPanel);

function resolveImportedRecord(rawItem) {
  const defaultCatRaw = ($("importDefaultCategoryInput")?.value || "").trim().replace(/\s*#\d+$/, "").trim();
  const defaultNumRaw = ($("importDefaultNumberInput")?.value || "").trim();

  let cat = String(rawItem.category || "").trim();
  let num = rawItem.number;

  // Extract trailing "#N" if category includes it
  const hashMatch = cat.match(/^(.*?)\s*#(\d+)$/);
  if (hashMatch) {
    cat = hashMatch[1].trim();
    if (num === null || num === undefined || num === "") {
      num = Number(hashMatch[2]);
    }
  }

  if (!cat && defaultCatRaw) {
    cat = defaultCatRaw;
  }

  // Match existing category casing if present
  if (cat) {
    const matchedExisting = getSortedBaseCategories().find(
      (existing) => normalize(existing) === normalize(cat)
    );
    if (matchedExisting) cat = matchedExisting;
  }

  let resolvedNum = null;
  if (num !== null && num !== undefined && String(num).trim() !== "") {
    const parsed = Number(String(num).trim().replace(/^#/, ""));
    if (Number.isInteger(parsed) && parsed > 0) {
      resolvedNum = parsed;
    }
  } else if (defaultNumRaw !== "") {
    const parsedDefault = Number(defaultNumRaw);
    if (Number.isInteger(parsedDefault) && parsedDefault > 0) {
      resolvedNum = parsedDefault;
    }
  }

  return {
    category: cat,
    number: resolvedNum,
    question: String(rawItem.question || "").trim(),
    answer: String(rawItem.answer || "").trim(),
    explanation: String(rawItem.explanation || "").trim()
  };
}

function renderImportPreview() {
  const previewBox = $("importPreviewBox");
  const execBtn = $("executeImportBtn");
  if (!previewBox || !execBtn) return;

  if (!selectedImportFileName && !parsedImportItems.length && !importParseErrors.length) {
    previewBox.classList.add("hidden");
    execBtn.disabled = true;
    execBtn.textContent = "一括インポートを実行";
    return;
  }

  previewBox.classList.remove("hidden");
  const resolvedList = parsedImportItems.map(resolveImportedRecord);
  const sampleRows = resolvedList.slice(0, 5);

  const errorHtml = importParseErrors.length
    ? `<div class="import-error-note">⚠ スキップされた行（${importParseErrors.length}件）：${escapeHtml(importParseErrors.slice(0, 5).join(" / "))}${importParseErrors.length > 5 ? " ..." : ""}</div>`
    : "";

  const tableHtml = sampleRows.length
    ? `
      <div class="import-table-wrap">
        <table class="import-preview-table">
          <thead>
            <tr>
              <th>カテゴリ</th>
              <th>ナンバー</th>
              <th>問題文</th>
              <th>正解</th>
            </tr>
          </thead>
          <tbody>
            ${sampleRows.map((row) => `
              <tr>
                <td>${escapeHtml(row.category || "未分類")}</td>
                <td>${row.number !== null ? `#${row.number}` : "なし"}</td>
                <td>${escapeHtml(row.question)}</td>
                <td>${escapeHtml(row.answer)}</td>
              </tr>
            `).join("")}
          </tbody>
        </table>
      </div>
      ${resolvedList.length > 5 ? `<p class="muted small">...ほか ${resolvedList.length - 5}問</p>` : ""}
    `
    : "";

  previewBox.innerHTML = `
    <div class="import-preview-summary">
      <strong>📄 ${escapeHtml(selectedImportFileName)}</strong>：
      <span>登録可能 <b>${resolvedList.length}問</b></span>
    </div>
    ${errorHtml}
    ${tableHtml}
  `;

  execBtn.disabled = resolvedList.length === 0;
  execBtn.textContent = resolvedList.length > 0
    ? `選択ファイルの ${resolvedList.length}問を一括インポート`
    : "インポート可能な問題がありません";
}

async function handleImportFileSelection(file) {
  if (!file) return;
  selectedImportFileName = file.name;
  msg("importFileLabel", `📄 選択中：${file.name}（${formatBytes(file.size)}）`);
  parsedImportItems = [];
  importParseErrors = [];

  try {
    const buffer = await file.arrayBuffer();
    let text = new TextDecoder("utf-8").decode(buffer);
    if (text.includes("\uFFFD")) {
      try {
        text = new TextDecoder("shift-jis").decode(buffer);
      } catch {
        // Fallback to UTF-8 decoded text
      }
    }

    const isJson = file.name.toLowerCase().endsWith(".json") || text.trim().startsWith("[");
    if (isJson) {
      const parsed = JSON.parse(text);
      if (!Array.isArray(parsed)) {
        throw new Error("JSONファイルは問題オブジェクトの配列（[ ... ]）である必要があります。");
      }
      parsed.forEach((item, idx) => {
        const q = String(item?.question ?? item?.問題 ?? "").trim();
        const a = String(item?.answer ?? item?.正解 ?? "").trim();
        if (!q || !a) {
          importParseErrors.push(`${idx + 1}件目: 問題文または正解が空です`);
          return;
        }
        parsedImportItems.push({
          category: item?.category ?? item?.カテゴリ ?? "",
          number: item?.number ?? item?.ナンバー ?? "",
          question: q,
          answer: a,
          explanation: item?.explanation ?? item?.解説 ?? ""
        });
      });
    } else {
      const rows = parseCsvRows(text);
      if (!rows.length) {
        throw new Error("CSVファイルに有効なデータ行が見つかりませんでした。");
      }

      const headerAliases = {
        category: ["category", "カテゴリ", "カテゴリー", "科目", "テーマ"],
        number: ["number", "num", "ナンバー", "番号", "no", "回"],
        question: ["question", "q", "問題", "問題文"],
        answer: ["answer", "a", "正解", "答え", "解答"],
        explanation: ["explanation", "exp", "解説", "説明", "備考"]
      };

      const firstRowNorm = rows[0].map((c) => String(c || "").trim().toLowerCase());
      const colMap = { category: -1, number: -1, question: -1, answer: -1, explanation: -1 };
      let hasHeader = false;

      firstRowNorm.forEach((colName, idx) => {
        Object.entries(headerAliases).forEach(([key, aliases]) => {
          if (aliases.includes(colName)) {
            colMap[key] = idx;
            hasHeader = true;
          }
        });
      });

      let startRow = 0;
      if (hasHeader && (colMap.question !== -1 || colMap.answer !== -1)) {
        startRow = 1;
      } else if (rows[0].length >= 4) {
        colMap.category = 0;
        colMap.number = 1;
        colMap.question = 2;
        colMap.answer = 3;
        colMap.explanation = rows[0].length >= 5 ? 4 : -1;
      } else if (rows[0].length >= 2) {
        colMap.question = 0;
        colMap.answer = 1;
        colMap.explanation = rows[0].length >= 3 ? 2 : -1;
      } else {
        throw new Error("CSVの列構成を認識できませんでした。サンプルCSVの形式をご確認ください。");
      }

      for (let r = startRow; r < rows.length; r += 1) {
        const cols = rows[r];
        const q = colMap.question >= 0 ? String(cols[colMap.question] || "").trim() : "";
        const a = colMap.answer >= 0 ? String(cols[colMap.answer] || "").trim() : "";
        if (!q || !a) {
          importParseErrors.push(`${r + 1}行目: 問題文または正解が空です`);
          continue;
        }
        parsedImportItems.push({
          category: colMap.category >= 0 ? cols[colMap.category] : "",
          number: colMap.number >= 0 ? cols[colMap.number] : "",
          question: q,
          answer: a,
          explanation: colMap.explanation >= 0 ? cols[colMap.explanation] : ""
        });
      }
    }
  } catch (error) {
    importParseErrors.push(error.message || "ファイルの解析に失敗しました。");
  }

  renderImportPreview();
}

const importDropZone = $("importDropZone");
const importFileInput = $("importFileInput");

importDropZone?.addEventListener("click", () => importFileInput?.click());
importDropZone?.addEventListener("keydown", (event) => {
  if (event.key === "Enter" || event.key === " ") {
    event.preventDefault();
    importFileInput?.click();
  }
});
importDropZone?.addEventListener("dragover", (event) => {
  event.preventDefault();
  importDropZone.classList.add("is-dragover");
});
importDropZone?.addEventListener("dragleave", () => {
  importDropZone.classList.remove("is-dragover");
});
importDropZone?.addEventListener("drop", (event) => {
  event.preventDefault();
  importDropZone.classList.remove("is-dragover");
  const file = event.dataTransfer?.files?.[0];
  if (file) handleImportFileSelection(file);
});
importFileInput?.addEventListener("change", () => {
  const file = importFileInput.files?.[0];
  if (file) handleImportFileSelection(file);
});

$("importDefaultCategoryInput")?.addEventListener("input", renderImportPreview);
$("importDefaultNumberInput")?.addEventListener("input", renderImportPreview);

$("executeImportBtn")?.addEventListener("click", async () => {
  if (!currentUser || !parsedImportItems.length) return;
  const resolvedList = parsedImportItems.map(resolveImportedRecord).filter((r) => r.question && r.answer);
  if (!resolvedList.length) return;

  const updates = {};
  resolvedList.forEach((item) => {
    const newKey = push(ref(db, "questions")).key;
    updates[`questions/${newKey}`] = {
      category: item.category,
      number: item.number,
      question: item.question,
      answer: item.answer,
      explanation: item.explanation,
      createdBy: currentUser.uid,
      createdByEmail: currentUser.email || "",
      createdAt: serverTimestamp()
    };
  });

  const btn = $("executeImportBtn");
  btn.disabled = true;
  btn.textContent = "インポート中...";

  try {
    await update(ref(db), updates);
    const count = resolvedList.length;
    closeBulkImportPanel();
    msg("adminManageMessage", `CSV / JSON から ${count}問を一括インポートしました！`);
  } catch {
    btn.disabled = false;
    renderImportPreview();
    msg("adminManageMessage", "一括インポートできませんでした。データベースの書き込みルールを確認してください。");
  }
});

// --- テスト持ち込み用（A4両面）PDF分割・圧縮 ＆ NotebookLM 誘導 ---
const PDFLIB_CDN_URL = "https://cdn.jsdelivr.net/npm/pdf-lib@1.17.1/+esm";
let pdfLibPromise = null;
let csSelectedFile = null;
let csTotalPages = 0;
let csGeneratedFiles = [];
let csActivePreset = "balanced";

function getPdfLib() {
  if (!pdfLibPromise) {
    pdfLibPromise = import(PDFLIB_CDN_URL);
  }
  return pdfLibPromise;
}

const CS_PROMPT_TEMPLATES = {
  balanced: ({ subject, focus }) => `${subject ? `【対象科目】${subject}\n` : ""}${focus ? `【重点範囲】${focus}\n` : ""}アップロードした資料の内容をもとに、テスト持ち込み用の「A4両面1枚（表面1ページ・裏面1ページの計2ページ）」に印刷して使う超高密度チートシートを作成してください。

【出力ルール・構成】
1. 情報密度を極限まで高め、冗長な挨拶や前置きは一切省き、すべて箇条書き・比較表・短い定義文で出力してください。
2. 以下の2ページ構成に厳密に分けて出力してください。

■ 【表面（1ページ目）：全体マップ・重要用語・比較表】
- 単元全体の構造・流れ（3〜5行の要点マップ）
- テスト頻出の重要キーワードと一言定義（重要度順）
- 混同しやすい概念・手法・用語の比較表（Markdown表形式）

■ 【裏面（2ページ目）：公式・手順・頻出パターン・ひっかけ対策】
- 暗記必須の公式・法則・基準値・例外条件
- 典型問題の解き方・判断フロー（Step1 → Step2 → Step3）
- 試験で狙われやすい「ひっかけポイント・誤答パターン」一覧

3. A4用紙1枚の裏表に文字サイズ小さめで収まる分量（各ページ約1,200〜1,600字目安）に凝縮し、資料に書かれている事実・数値のみに基づいて正確にまとめてください。`,

  formula: ({ subject, focus }) => `${subject ? `【対象科目】${subject}\n` : ""}${focus ? `【重点範囲】${focus}\n` : ""}アップロードした資料の内容をもとに、計算・理系・技術科目のテスト持ち込み用「A4両面1枚（計2ページ）」の公式＆解法チートシートを作成してください。

【出力ルール・構成】
前置きは不要です。そのままA4裏表に印刷できる形式で出力してください。

■ 【表面（1ページ目）：公式一覧・変数の意味・適用条件】
- 重要公式・定理の一覧（各公式ごとに「式」「各記号の定義と単位」「使える前提条件」をセットで記載）
- 定数・単位換算・近似条件・グラフの読み取りポイント

■ 【裏面（2ページ目）：典型パターンの解法アルゴリズム・検算チェック】
- 問題文のキーワードからどの公式を選ぶかの判断チャート
- 頻出計算問題の解法ステップ（1→2→3）と途中式の注意点
- 符号ミス・単位忘れ・境界条件などの典型的な減点ポイント集

A4両面1枚に収まるよう、簡潔かつ網羅的に凝縮してください。`,

  essay: ({ subject, focus }) => `${subject ? `【対象科目】${subject}\n` : ""}${focus ? `【重点範囲】${focus}\n` : ""}アップロードした資料の内容をもとに、論述・記述式テスト持ち込み用「A4両面1枚（計2ページ）」の論点＆答案構成チートシートを作成してください。

【出力ルール・構成】
前置きは不要です。そのままA4裏表に印刷できる形式で出力してください。

■ 【表面（1ページ目）：核心テーマ・因果関係・重要語句】
- 講義全体のコアメッセージと時代/理論の変遷・背景
- 記述答案で採点基準（加点要素）になりやすい必須専門用語と定義
- 対立する立場・メリット/デメリットの対比表

■ 【裏面（2ページ目）：想定論述テーマ別の模範構成フレームワーク】
- 出題されやすい論述テーマ（4〜6個）ごとの「結論 → 根拠1 → 根拠2 → 限界/課題」の骨子メモ
- 具体例・事例・根拠データの引用リスト
- 説明不足・論点ズレを防ぐための記述チェックリスト

A4両面1枚に収まる高密度な要約として出力してください。`
};

function updateCsPromptPreview() {
  const textarea = $("csPromptTextarea");
  if (!textarea) return;
  const subject = ($("csSubjectInput")?.value || "").trim();
  const focus = ($("csFocusInput")?.value || "").trim();
  const builder = CS_PROMPT_TEMPLATES[csActivePreset] || CS_PROMPT_TEMPLATES.balanced;
  textarea.value = builder({ subject, focus });
}

function revokeCsGeneratedUrls() {
  csGeneratedFiles.forEach((item) => {
    if (item.url) URL.revokeObjectURL(item.url);
  });
  csGeneratedFiles = [];
}

async function handleCsPdfSelection(file) {
  if (!file) return;
  if (file.type !== "application/pdf" && !file.name.toLowerCase().endsWith(".pdf")) {
    msg("csProcessStatus", "PDFファイル（.pdf）を選択してください。");
    return;
  }

  csSelectedFile = file;
  csTotalPages = 0;
  revokeCsGeneratedUrls();
  $("csOutputArea")?.classList.add("hidden");
  $("csPdfDropZone")?.classList.add("hidden");
  $("csPdfFileInfo")?.classList.remove("hidden");
  msg("csPdfFileName", file.name);
  msg("csPdfFileSize", `${formatBytes(file.size)} ・ ページ数を読み込み中...`);
  if ($("csProcessPdfBtn")) $("csProcessPdfBtn").disabled = false;
  msg("csProcessStatus", "");

  try {
    const { PDFDocument } = await getPdfLib();
    const buf = await file.arrayBuffer();
    const doc = await PDFDocument.load(buf, { ignoreEncryption: true });
    csTotalPages = doc.getPageCount();
    msg("csPdfFileSize", `${formatBytes(file.size)} ・ 全 ${csTotalPages} ページ`);
  } catch {
    msg("csPdfFileSize", `${formatBytes(file.size)}`);
  }
}

function clearCsPdfSelection() {
  csSelectedFile = null;
  csTotalPages = 0;
  revokeCsGeneratedUrls();
  if ($("csPdfFileInput")) $("csPdfFileInput").value = "";
  $("csPdfFileInfo")?.classList.add("hidden");
  $("csPdfDropZone")?.classList.remove("hidden");
  $("csOutputArea")?.classList.add("hidden");
  if ($("csProcessPdfBtn")) $("csProcessPdfBtn").disabled = true;
  msg("csProcessStatus", "");
}

function buildPageGroups(totalPages) {
  const mode = $("csSplitModeSelect")?.value || "range";
  if (mode === "all") {
    return [{
      pages: Array.from({ length: totalPages }, (_, i) => i + 1),
      suffix: "compressed"
    }];
  }
  if (mode === "range") {
    const rawRange = $("csPageRangeInput")?.value || "";
    const pages = parsePageRange(rawRange, totalPages);
    const label = rawRange.trim()
      ? `p${pages[0]}-${pages[pages.length - 1]}`
      : `p1-${totalPages}`;
    return [{ pages, suffix: label }];
  }
  const chunkSize = Math.max(1, Math.min(200, Number($("csChunkSizeInput")?.value) || 15));
  const groups = [];
  for (let start = 1; start <= totalPages; start += chunkSize) {
    const end = Math.min(totalPages, start + chunkSize - 1);
    const pages = [];
    for (let p = start; p <= end; p += 1) pages.push(p);
    groups.push({
      pages,
      suffix: `part${groups.length + 1}_p${start}-${end}`
    });
  }
  return groups;
}

async function createLosslessPdfGroup(srcDoc, pageNumbers, PDFDocument) {
  const outDoc = await PDFDocument.create();
  const indices = pageNumbers.map((p) => p - 1);
  const copiedPages = await outDoc.copyPages(srcDoc, indices);
  copiedPages.forEach((page) => outDoc.addPage(page));
  return outDoc.save({ useObjectStreams: true });
}

async function createRasterCompressedPdfGroup(pdfjsDoc, pageNumbers, PDFDocument, { scale, quality, grayscale }) {
  const outDoc = await PDFDocument.create();
  const canvas = document.createElement("canvas");
  const ctx = canvas.getContext("2d", { willReadFrequently: grayscale });

  for (const pageNum of pageNumbers) {
    const page = await pdfjsDoc.getPage(pageNum);
    const viewport = page.getViewport({ scale });
    canvas.width = Math.max(1, Math.floor(viewport.width));
    canvas.height = Math.max(1, Math.floor(viewport.height));

    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    await page.render({ canvasContext: ctx, viewport }).promise;

    if (grayscale) {
      const imgData = ctx.getImageData(0, 0, canvas.width, canvas.height);
      const data = imgData.data;
      for (let i = 0; i < data.length; i += 4) {
        const lum = data[i] * 0.299 + data[i + 1] * 0.587 + data[i + 2] * 0.114;
        data[i] = lum;
        data[i + 1] = lum;
        data[i + 2] = lum;
      }
      ctx.putImageData(imgData, 0, 0);
    }

    const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", quality));
    const jpgBytes = await blob.arrayBuffer();
    const embeddedImg = await outDoc.embedJpg(jpgBytes);

    const origViewport = page.getViewport({ scale: 1 });
    const pdfPage = outDoc.addPage([origViewport.width, origViewport.height]);
    pdfPage.drawImage(embeddedImg, {
      x: 0,
      y: 0,
      width: origViewport.width,
      height: origViewport.height
    });
  }

  canvas.width = 0;
  canvas.height = 0;
  return outDoc.save({ useObjectStreams: true });
}

function renderCsOutputList() {
  const area = $("csOutputArea");
  const listEl = $("csOutputList");
  const downloadAllBtn = $("csDownloadAllBtn");
  if (!area || !listEl) return;

  if (!csGeneratedFiles.length) {
    area.classList.add("hidden");
    return;
  }

  area.classList.remove("hidden");
  downloadAllBtn?.classList.toggle("hidden", csGeneratedFiles.length < 2);

  const totalOutBytes = csGeneratedFiles.reduce((sum, f) => sum + f.size, 0);
  const diffRatio = csSelectedFile?.size
    ? Math.round((1 - totalOutBytes / csSelectedFile.size) * 100)
    : 0;
  const ratioText = diffRatio > 0
    ? `元サイズ ${formatBytes(csSelectedFile.size)} → 合計 ${formatBytes(totalOutBytes)}（${diffRatio}%削減）`
    : `元サイズ ${formatBytes(csSelectedFile.size)} → 合計 ${formatBytes(totalOutBytes)}`;

  msg("csOutputSummary", `出力完了（${csGeneratedFiles.length}ファイル）｜${ratioText}`);

  listEl.innerHTML = csGeneratedFiles.map((item, idx) => `
    <div class="cs-output-item">
      <div class="cs-output-meta">
        <strong>${escapeHtml(item.filename)}</strong>
        <span class="muted small">${item.pageCount}ページ ・ ${formatBytes(item.size)}</span>
      </div>
      <a class="cs-file-dl-btn" href="${item.url}" download="${escapeHtml(item.filename)}" data-cs-dl-idx="${idx}">⬇ 保存</a>
    </div>
  `).join("");
}

const csDropZone = $("csPdfDropZone");
const csFileInput = $("csPdfFileInput");

csDropZone?.addEventListener("click", () => csFileInput?.click());
csDropZone?.addEventListener("keydown", (event) => {
  if (event.key === "Enter" || event.key === " ") {
    event.preventDefault();
    csFileInput?.click();
  }
});
csDropZone?.addEventListener("dragover", (event) => {
  event.preventDefault();
  csDropZone.classList.add("is-dragover");
});
csDropZone?.addEventListener("dragleave", () => csDropZone.classList.remove("is-dragover"));
csDropZone?.addEventListener("drop", (event) => {
  event.preventDefault();
  csDropZone.classList.remove("is-dragover");
  const file = event.dataTransfer?.files?.[0];
  if (file) handleCsPdfSelection(file);
});
csFileInput?.addEventListener("change", () => {
  const file = csFileInput.files?.[0];
  if (file) handleCsPdfSelection(file);
});
$("csClearPdfBtn")?.addEventListener("click", clearCsPdfSelection);

$("csSplitModeSelect")?.addEventListener("change", () => {
  const mode = $("csSplitModeSelect").value;
  $("csPageRangeWrap")?.classList.toggle("hidden", mode !== "range");
  $("csChunkSizeWrap")?.classList.toggle("hidden", mode !== "chunk");
});

$("csCompressModeSelect")?.addEventListener("change", () => {
  const mode = $("csCompressModeSelect").value;
  $("csGrayscaleWrap")?.classList.toggle("hidden", mode === "lossless");
});

$("csProcessPdfBtn")?.addEventListener("click", async () => {
  if (!csSelectedFile) return;
  const btn = $("csProcessPdfBtn");
  const label = $("csProcessPdfBtnLabel");
  btn.disabled = true;
  if (label) label.textContent = "PDFを処理中...";
  revokeCsGeneratedUrls();
  $("csOutputArea")?.classList.add("hidden");

  try {
    const { PDFDocument } = await getPdfLib();
    const arrayBuffer = await csSelectedFile.arrayBuffer();
    const srcDoc = await PDFDocument.load(arrayBuffer, { ignoreEncryption: true });
    const totalPages = srcDoc.getPageCount();
    const groups = buildPageGroups(totalPages);
    const compressMode = $("csCompressModeSelect")?.value || "lossless";
    const grayscale = Boolean($("csGrayscaleCheck")?.checked);
    const baseName = csSelectedFile.name.replace(/\.pdf$/i, "") || "document";

    let pdfjsDoc = null;
    if (compressMode !== "lossless") {
      const pdfjsLib = await getPdfJs();
      pdfjsDoc = await pdfjsLib.getDocument({ data: arrayBuffer.slice(0) }).promise;
    }

    for (let i = 0; i < groups.length; i += 1) {
      const group = groups[i];
      msg("csProcessStatus", `処理中...（${i + 1} / ${groups.length} ファイル目・${group.pages.length}ページ）`);
      let outBytes;
      if (compressMode === "lossless") {
        outBytes = await createLosslessPdfGroup(srcDoc, group.pages, PDFDocument);
      } else {
        const rasterCfg = compressMode === "strong"
          ? { scale: 1.0, quality: 0.58, grayscale }
          : { scale: 1.25, quality: 0.72, grayscale };
        outBytes = await createRasterCompressedPdfGroup(pdfjsDoc, group.pages, PDFDocument, rasterCfg);
      }

      const blob = new Blob([outBytes], { type: "application/pdf" });
      csGeneratedFiles.push({
        filename: `${baseName}_${group.suffix}.pdf`,
        url: URL.createObjectURL(blob),
        size: blob.size,
        pageCount: group.pages.length
      });
    }

    renderCsOutputList();
    msg("csProcessStatus", "完了しました！下の「⬇ 保存」からダウンロードし、NotebookLM へアップロードしてください。");
  } catch (error) {
    msg("csProcessStatus", `PDFの処理中にエラーが発生しました：${error?.message || "暗号化または破損している可能性があります"}`);
  } finally {
    btn.disabled = !csSelectedFile;
    if (label) label.textContent = "PDFを分割・圧縮する";
  }
});

$("csDownloadAllBtn")?.addEventListener("click", () => {
  csGeneratedFiles.forEach((item, idx) => {
    setTimeout(() => {
      const a = document.createElement("a");
      a.href = item.url;
      a.download = item.filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
    }, idx * 250);
  });
});

document.querySelectorAll("[data-cs-preset]").forEach((chip) => {
  chip.addEventListener("click", () => {
    document.querySelectorAll("[data-cs-preset]").forEach((el) => el.classList.remove("active"));
    chip.classList.add("active");
    csActivePreset = chip.dataset.csPreset || "balanced";
    updateCsPromptPreview();
  });
});

$("csSubjectInput")?.addEventListener("input", updateCsPromptPreview);
$("csFocusInput")?.addEventListener("input", updateCsPromptPreview);

async function copyCsPromptToClipboard() {
  const text = $("csPromptTextarea")?.value || "";
  if (!text) return false;
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const area = $("csPromptTextarea");
    area.select();
    return document.execCommand("copy");
  }
}

$("csCopyPromptBtn")?.addEventListener("click", async () => {
  const ok = await copyCsPromptToClipboard();
  if (ok) {
    msg("csCopyPromptBtnLabel", "コピーしました！");
    msg("csCopyStatus", "✓ クリップボードにコピー完了（NotebookLMのチャット欄に貼り付けてください）");
    setTimeout(() => {
      msg("csCopyPromptBtnLabel", "持ち込み用プロンプトをワンクリックコピー");
    }, 2200);
  } else {
    msg("csCopyStatus", "コピーに失敗しました。テキスト欄を選択して手動でコピーしてください。");
  }
});

$("csCopyAndOpenBtn")?.addEventListener("click", async () => {
  await copyCsPromptToClipboard();
  msg("csCopyStatus", "✓ プロンプトをコピーし、NotebookLM を新しいタブで開きました");
  window.open("https://notebooklm.google.com/", "_blank", "noopener,noreferrer");
});

updateCsPromptPreview();
