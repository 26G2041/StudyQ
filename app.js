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
let categoryInputMode = "existing";
let categoryModeTouched = false;
let pendingSelectedCategory = null;

const msg = (id, text) => { $(id).textContent = text; };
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
    button.classList.toggle("active", button.dataset.tab === tab || (tab === "adminAdd" && button.dataset.tab === "adminManage"));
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
        renderAddCategoryOptions();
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

function getSortedCategories() {
  return [...new Set(
    values(questions)
      .map((question) => String(question.category || "").trim())
      .filter(Boolean)
  )].sort((a, b) => a.localeCompare(b, "ja"));
}

function setCategoryInputMode(mode, { focus = false } = {}) {
  categoryInputMode = mode;
  document.querySelectorAll("[data-category-mode]").forEach((button) => {
    const isActive = button.dataset.categoryMode === mode;
    button.classList.toggle("active", isActive);
    button.setAttribute("aria-selected", String(isActive));
  });

  const isExisting = mode === "existing";
  $("existingCategoryPanel").classList.toggle("hidden", !isExisting);
  $("newCategoryPanel").classList.toggle("hidden", isExisting);
  $("categoryFieldLabel").htmlFor = isExisting ? "existingCategorySelect" : "newCategory";

  if (!isExisting && focus) {
    $("newCategory").focus();
  }
}

function renderAddCategoryOptions() {
  const select = $("existingCategorySelect");
  if (!select) return;

  const previousValue = select.value;
  const counts = {};
  values(questions).forEach((question) => {
    const cat = String(question.category || "").trim();
    if (cat) counts[cat] = (counts[cat] || 0) + 1;
  });

  const categories = Object.keys(counts).sort((a, b) => a.localeCompare(b, "ja"));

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

  if (pendingSelectedCategory !== null) {
    select.value = categories.includes(pendingSelectedCategory) ? pendingSelectedCategory : "";
    pendingSelectedCategory = null;
  } else if (categories.includes(previousValue)) {
    select.value = previousValue;
  }

  if (!categoryModeTouched) {
    setCategoryInputMode(categories.length ? "existing" : "new");
  }
  updateCategoryDuplicateHint();
}

function updateCategoryDuplicateHint() {
  const hint = $("categoryDuplicateHint");
  const input = $("newCategory");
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

document.querySelectorAll("[data-category-mode]").forEach((button) => {
  button.addEventListener("click", () => {
    categoryModeTouched = true;
    setCategoryInputMode(button.dataset.categoryMode, { focus: true });
  });
});

$("newCategory").addEventListener("input", updateCategoryDuplicateHint);

$("addQuestionBtn").addEventListener("click", async () => {
  if (!isAdmin) return;
  const rawCategory = categoryInputMode === "existing"
    ? $("existingCategorySelect").value.trim()
    : $("newCategory").value.trim();
  const matchedExisting = getSortedCategories().find((cat) => normalize(cat) === normalize(rawCategory));
  const category = matchedExisting || rawCategory;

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
    updateCategoryDuplicateHint();

    categoryModeTouched = true;
    pendingSelectedCategory = category;
    setCategoryInputMode("existing");
    if ([...$("existingCategorySelect").options].some((opt) => opt.value === category)) {
      $("existingCategorySelect").value = category;
    }

    msg("adminMessage", category ? `「${category}」に問題を登録しました。` : "問題を登録しました。");
  } catch {
    msg("adminMessage", "登録できませんでした。管理者設定とデータベースルールを確認してください。");
  }
});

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
