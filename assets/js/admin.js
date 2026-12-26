// 글 발행 — Supabase Auth 로 얻은 액세스 토큰을 Edge Function 에 넘긴다.
//
// 이 페이지는 공개 저장소에 있으므로 존재 자체를 숨길 수 없다.
// 권한 관문은 전적으로 Edge Function 의 ADMIN_USER_ID 대조(403)다.
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.112.4";
import { renderMarkdownPreview } from "./admin-preview.js";

const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const RESERVED_SLUG_RE = /^(?:tags|page[0-9]+)$/;
const DRAFT_FIELDS = ["title", "slug", "tags", "excerpt", "body"];
const DRAFT_VERSION = 1;
const MAX_DRAFT_BYTES = 2 * 1024 * 1024;
const RECOVERY_KEY = "admin-oauth-draft";

const root = document.getElementById("admin");
if (root && root.dataset.url) init(root);

function init(root) {
  const sb = createClient(root.dataset.url, root.dataset.key);
  const fnUrl = root.dataset.url.replace(/\/+$/, "") + "/functions/v1/publish-post";

  const $ = (id) => document.getElementById(id);
  const signinEl = $("admin-signin");
  const signinMsgEl = $("admin-signin-msg");
  const formEl = $("admin-form");
  const titleEl = $("admin-title");
  const slugEl = $("admin-slug");
  const bodyEl = $("admin-body");
  const previewEl = $("admin-preview");
  const previewContent = $("admin-preview-content");
  const draftFileEl = $("admin-draft-file");
  const msgEl = $("admin-msg");
  const submitEl = $("admin-submit");

  let session = null;
  let editorOwner = null;
  let suspendedDraft = null;
  let editorMessage = null;
  let signinRequest = null;
  let signoutRequest = null;
  let slugTouched = false;
  let draftRequest = 0;
  let previewFrame = null;
  let activeSubmission = null;

  // 제목 → 슬러그 자동 생성. 사용자가 직접 고치면 그 뒤로는 건드리지 않는다.
  titleEl.addEventListener("input", () => {
    if (!slugTouched) {
      slugEl.value = slugify(titleEl.value);
      validateSlug();
    }
  });
  slugEl.addEventListener("input", () => {
    slugTouched = true;
    validateSlug();
  });

  function slugify(s) {
    return s
      .toLowerCase()
      .replace(/[^a-z0-9\s-]/g, "")
      .trim()
      .replace(/\s+/g, "-")
      .replace(/-+/g, "-")
      .replace(/^-|-$/g, "")
      .slice(0, slugEl.maxLength)
      .replace(/-$/, "");
  }

  function validateSlug() {
    const slug = slugEl.value;
    let message = "";
    if (slug && (slug.length > slugEl.maxLength || !SLUG_RE.test(slug))) {
      message = "영문 소문자와 숫자로 최대 120자까지 입력하고, 단어 사이는 하이픈 하나로 구분해 주세요.";
    } else if (RESERVED_SLUG_RE.test(slug)) {
      message = "태그 목록과 페이지 탐색에 예약된 슬러그입니다. 슬러그를 바꿔 주세요.";
    }
    slugEl.setCustomValidity(message);
  }

  function refreshPreview() {
    if (!previewEl.open || previewFrame !== null) return;
    previewFrame = requestAnimationFrame(() => {
      previewFrame = null;
      if (previewEl.open) previewContent.replaceChildren(renderMarkdownPreview(bodyEl.value));
    });
  }

  function resetEditor() {
    draftRequest += 1;
    formEl.reset();
    slugTouched = false;
    validateSlug();
    previewEl.open = false;
    previewContent.replaceChildren();
  }

  function draftFields() {
    return Object.fromEntries(DRAFT_FIELDS.map((name) => [name, formEl.elements.namedItem(name).value]));
  }

  function hasDraft(fields) {
    return fields && DRAFT_FIELDS.some((name) => fields[name] !== "");
  }

  function validDraftFields(fields) {
    return DRAFT_FIELDS.every((name) => typeof fields?.[name] === "string");
  }

  function fillDraft(fields, touched) {
    for (const name of DRAFT_FIELDS) formEl.elements.namedItem(name).value = fields[name];
    slugTouched = touched;
    validateSlug();
    refreshPreview();
  }

  function saveDraft() {
    if (!session || signoutRequest) return;
    const fields = draftFields();
    const file = new Blob([JSON.stringify({ version: DRAFT_VERSION, fields }, null, 2)], { type: "application/json" });
    if (file.size > MAX_DRAFT_BYTES) {
      setMsg("초안이 2MB를 초과합니다. 본문을 줄인 뒤 저장해 주세요.", "err");
      return;
    }

    const url = URL.createObjectURL(file);
    const link = document.createElement("a");
    link.href = url;
    link.download = "blog-draft.json";
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    setMsg("초안 파일 다운로드를 시작했습니다.", "ok");
  }

  async function loadDraft() {
    const file = draftFileEl.files[0];
    draftFileEl.value = "";
    if (!file || !session || signoutRequest) return;
    const request = ++draftRequest;

    try {
      if (file.size > MAX_DRAFT_BYTES) {
        setMsg("2MB 이하의 초안 파일을 선택해 주세요.", "err");
        return;
      }
      const draft = JSON.parse(await file.text());
      if (request !== draftRequest) return;
      if (draft?.version !== DRAFT_VERSION || !validDraftFields(draft.fields)) {
        setMsg("이 글 작성 화면에서 저장한 초안 파일을 선택해 주세요.", "err");
        return;
      }

      const inputs = DRAFT_FIELDS.map((name) => formEl.elements.namedItem(name));
      const wouldReplace = inputs.some((input) => input.value && input.value !== draft.fields[input.name]);
      if (wouldReplace && !window.confirm("편집 중인 내용을 초안 파일의 내용으로 바꿀까요?")) return;

      fillDraft(draft.fields, Boolean(draft.fields.slug));
      setMsg("초안 파일을 불러왔습니다.", "ok");
    } catch {
      if (request === draftRequest) {
        setMsg("초안 파일을 읽을 수 없습니다. 저장한 JSON 파일을 선택해 주세요.", "err");
      }
    }
  }

  function setMsg(text, kind, href) {
    editorMessage = text ? { text, kind, href } : null;
    renderMsg();
  }

  function renderMsg() {
    const message = session && editorMessage;
    msgEl.textContent = message ? message.text : "";
    msgEl.hidden = !message;
    msgEl.className = "admin__msg" + (message?.kind ? ` admin__msg--${message.kind}` : "");
    if (message?.href) {
      const a = document.createElement("a");
      a.href = message.href;
      a.target = "_blank";
      a.rel = "noopener";
      a.textContent = "커밋 보기 ↗";
      msgEl.append(" ", a);
    }
  }

  function setSigninMsg(text = "") {
    signinMsgEl.textContent = text;
    signinMsgEl.hidden = !text;
  }

  function setPublishing(fields) {
    activeSubmission = fields;
    submitEl.disabled = fields !== null;
    submitEl.textContent = fields ? "발행 중…" : "발행";
  }

  async function submit(e) {
    e.preventDefault();
    if (!session || signoutRequest || activeSubmission) return;
    setMsg(null);
    const fields = draftFields();
    setPublishing(fields);

    const payload = {
      title: fields.title.trim(),
      slug: fields.slug.trim(),
      tags: fields.tags.split(",").map((t) => t.trim()).filter(Boolean),
      excerpt: fields.excerpt.trim(),
      body: fields.body,
    };

    try {
      const res = await fetch(fnUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${session.access_token}`,
        },
        body: JSON.stringify(payload),
      });

      const result = await res.json().catch(() => ({}));

      if (activeSubmission !== fields) return;
      if (res.ok) {
        const currentFields = session ? draftFields() : suspendedDraft.fields;
        const edited = DRAFT_FIELDS.some((name) => currentFields[name] !== fields[name]);
        const status = "발행됐습니다. 사이트 반영까지 1~2분 걸립니다.";
        const message = edited ? status + " 발행 중에 수정한 내용은 작성란에 남아 있습니다." : status;
        setMsg(message, "ok", result.commit_url);
        if (!edited) {
          if (session) resetEditor();
          else suspendedDraft = null;
        }
      } else {
        setMsg(result.message || errorFor(res.status), "err");
      }
    } catch {
      if (activeSubmission === fields) setMsg("네트워크 오류로 발행하지 못했습니다.", "err");
    } finally {
      if (activeSubmission === fields) setPublishing(null);
    }
  }

  function errorFor(status) {
    if (status === 401) return "로그인이 만료됐습니다. 다시 로그인해 주세요.";
    if (status === 403) return "이 계정에는 발행 권한이 없습니다.";
    if (status === 409) return "이미 사용 중인 글 주소입니다. 슬러그를 바꿔 주세요.";
    if (status === 422) return "입력값을 확인해 주세요.";
    return "발행하지 못했습니다. 잠시 후 다시 시도해 주세요.";
  }

  function restoreRecovery(owner) {
    try {
      const stored = sessionStorage.getItem(RECOVERY_KEY);
      if (!stored) return;
      sessionStorage.removeItem(RECOVERY_KEY);
      const recovery = JSON.parse(stored);
      if (recovery?.owner !== owner) return;
      if (validDraftFields(recovery.draft?.fields)) {
        fillDraft(recovery.draft.fields, recovery.draft.slugTouched === true);
      }
      if (recovery.pending === true) {
        setMsg("이전에 요청한 발행 결과를 확인하지 못했습니다. 다시 발행하기 전에 GitHub에서 커밋을 확인해 주세요.", "err");
      } else if (typeof recovery.message?.text === "string") {
        setMsg(recovery.message.text, recovery.message.kind === "ok" ? "ok" : "err");
      } else if (validDraftFields(recovery.draft?.fields)) {
        setMsg("이 탭에서 작성하던 초안을 복원했습니다.", "ok");
      }
    } catch {
      // 브라우저에서 세션 저장소를 차단했거나 임시 초안 형식이 잘못됐다.
    }
  }

  function discardEditor() {
    editorOwner = null;
    suspendedDraft = null;
    editorMessage = null;
    resetEditor();
    setPublishing(null);
  }

  function applySession(next) {
    const previousOwner = session?.user.id;
    session = next?.user?.id ? next : null;
    const user = session?.user;
    if (!user && previousOwner) {
      if (signoutRequest) {
        discardEditor();
      } else {
        suspendedDraft = { fields: draftFields(), slugTouched };
        resetEditor();
      }
      if (hasDraft(suspendedDraft?.fields) || activeSubmission || editorMessage) {
        setSigninMsg("로그인 세션이 종료됐습니다. 같은 계정으로 다시 로그인하면 이 탭에서 작성하던 내용과 발행 상태를 확인할 수 있습니다.");
      }
    }
    if (previousOwner !== user?.id) {
      signoutRequest = null;
      formEl.inert = false;
    }
    signinEl.hidden = !!user;
    formEl.hidden = !user;
    if (user) {
      signinRequest = null;
      setSigninMsg();
      if (editorOwner !== user.id) {
        discardEditor();
        editorOwner = user.id;
        restoreRecovery(user.id);
      } else if (suspendedDraft) {
        fillDraft(suspendedDraft.fields, suspendedDraft.slugTouched);
        suspendedDraft = null;
      }
      const meta = user.user_metadata || {};
      $("admin-me-name").textContent = meta.user_name || meta.full_name || meta.name || user.email || "";
    } else {
      $("admin-me-name").textContent = "";
    }
    renderMsg();
  }

  signinEl.addEventListener("click", async (e) => {
    const btn = e.target.closest("[data-provider]");
    if (!btn || session || signinRequest) return;
    const recover = hasDraft(suspendedDraft?.fields) || activeSubmission || editorMessage;
    if (recover && !window.confirm("작성 중인 내용과 발행 상태를 이 탭에 임시로 보관하고 같은 계정으로 로그인한 뒤 이어서 볼까요?")) return;

    const request = {};
    signinRequest = request;
    // 복귀 주소에서 해시를 뗀다. 토큰이 URL 해시로 돌아오므로 해시가 겹치면 세션을 읽지 못한다.
    const back = new URL(location.href);
    back.hash = "";
    try {
      const { data, error } = await sb.auth.signInWithOAuth({
        provider: btn.dataset.provider,
        options: { redirectTo: back.toString(), skipBrowserRedirect: true },
      });
      if (signinRequest !== request) return;
      if (error || !data?.url) throw error || new Error();

      if (recover) {
        const message = editorMessage && { text: editorMessage.text, kind: editorMessage.kind };
        try {
          sessionStorage.setItem(RECOVERY_KEY, JSON.stringify({
            owner: editorOwner,
            draft: suspendedDraft,
            pending: Boolean(activeSubmission),
            message,
          }));
        } catch {
          setSigninMsg("이 탭에 초안을 임시 저장할 수 없습니다. 다른 탭에서 같은 계정으로 로그인한 뒤 이 탭으로 돌아오세요.");
          return;
        }
      }
      location.assign(data.url);
    } catch {
      if (signinRequest === request) setSigninMsg("로그인 페이지를 열지 못했습니다. 다시 시도해 주세요.");
    } finally {
      if (signinRequest === request) signinRequest = null;
    }
  });

  $("admin-signout").addEventListener("click", async () => {
    if (!session || signoutRequest) return;
    if (hasDraft(draftFields()) || activeSubmission) {
      const message = activeSubmission
        ? "로그아웃하면 작성란이 비워지고 진행 중인 발행 결과를 확인할 수 없습니다. 계속할까요?"
        : "로그아웃하면 작성란이 비워집니다. 초안을 파일로 저장하려면 취소하세요. 계속할까요?";
      if (!window.confirm(message)) return;
    }
    const request = {};
    signoutRequest = request;
    formEl.inert = true;
    draftRequest += 1;
    try {
      const { error } = await sb.auth.signOut();
      if (error) throw error;
    } catch {
      if (signoutRequest === request) setMsg("로그아웃하지 못했습니다. 다시 시도해 주세요.", "err");
    } finally {
      if (signoutRequest === request) {
        signoutRequest = null;
        formEl.inert = false;
      }
    }
  });
  $("admin-draft-save").addEventListener("click", saveDraft);
  $("admin-draft-open").addEventListener("click", () => draftFileEl.click());
  draftFileEl.addEventListener("change", loadDraft);
  previewEl.addEventListener("toggle", refreshPreview);
  bodyEl.addEventListener("input", refreshPreview);
  formEl.addEventListener("submit", submit);

  sb.auth.onAuthStateChange((_event, next) => applySession(next));
}
