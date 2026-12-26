// 댓글 — Supabase Auth + Postgres.
//
// 렌더링은 전부 textContent 로만 한다. 본문·이름·아바타 어디에도 innerHTML 을 쓰지 않는다.
// 줄바꿈은 CSS 의 white-space: pre-wrap 이 처리한다.
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.112.4";

const PAGE_SIZE = 20;
const root = document.getElementById("comments");
if (root) init(root);

function init(root) {
  const slug = root.dataset.slug;
  const adminId = root.dataset.admin || "";
  const sb = createClient(root.dataset.url, root.dataset.key);

  const $ = (id) => document.getElementById(id);
  const statusEl = $("comments-status");
  const listEl = $("comments-list");
  const retryEl = $("comments-retry");
  const paginationEl = $("comments-pagination");
  const prevEl = $("comments-prev");
  const nextEl = $("comments-next");
  const signinEl = $("comments-signin");
  const formEl = $("comments-form");
  const bodyEl = $("comments-body");
  const countEl = $("comments-count");
  const errorEl = $("comments-error");
  const submitEl = $("comments-submit");
  const meNameEl = $("comments-me-name");
  const meAvatarEl = $("comments-me-avatar");

  let session = null;
  let page = 0;
  let requestedPage = 0;
  let latestRequest = 0;
  let loading = true;
  let hasNext = false;
  const pendingDeletes = new Set();
  const RETURN_KEY = "comments:returning";

  // ── 조회 · 렌더 ──────────────────────────────────────────────
  async function load(targetPage = requestedPage, focusFrom = document.activeElement) {
    const request = ++latestRequest;
    requestedPage = targetPage;
    loading = true;
    statusEl.textContent = "댓글을 불러오는 중…";
    updatePagination();

    try {
      while (true) {
        const offset = requestedPage * PAGE_SIZE;
        const { data, error } = await sb
          .from("comments")
          .select("id, user_id, author_name, author_avatar, body, created_at")
          .eq("post_slug", slug)
          .is("deleted_at", null)
          .order("created_at", { ascending: false })
          .order("id", { ascending: false })
          .range(offset, offset + PAGE_SIZE);

        if (request !== latestRequest) return;
        if (error) throw error;

        // 마지막 페이지의 댓글이 삭제되면 직전 페이지에서 다시 조회한다.
        if (!data.length && requestedPage > 0) {
          requestedPage--;
          continue;
        }

        page = requestedPage;
        hasNext = data.length > PAGE_SIZE;
        const comments = data.slice(0, PAGE_SIZE);
        listEl.replaceChildren(...comments.map(render));
        statusEl.textContent = comments.length
          ? `최신순 · ${page + 1}페이지 · 댓글 ${comments.length}개`
          : "첫 댓글을 남겨 보세요.";
        if ([prevEl, nextEl, retryEl].includes(focusFrom) && document.activeElement === focusFrom) {
          statusEl.focus();
        }
        retryEl.hidden = true;
        break;
      }
    } catch {
      if (request !== latestRequest) return;
      statusEl.textContent = "댓글을 불러오지 못했습니다. 잠시 후 다시 시도해 주세요.";
      retryEl.hidden = false;
      if ([prevEl, nextEl].includes(focusFrom) && document.activeElement === focusFrom) {
        retryEl.focus();
      }
    } finally {
      if (request === latestRequest) {
        loading = false;
        updatePagination();
      }
    }
  }

  function updatePagination() {
    const blocked = loading || !retryEl.hidden;
    listEl.setAttribute("aria-busy", String(loading));
    retryEl.setAttribute("aria-disabled", String(loading));
    paginationEl.hidden = page === 0 && !hasNext;
    prevEl.setAttribute("aria-disabled", String(blocked || page === 0));
    nextEl.setAttribute("aria-disabled", String(blocked || !hasNext));
  }

  function render(c) {
    const li = document.createElement("li");
    li.className = "comments__item";
    li.dataset.commentId = c.id;

    const head = document.createElement("div");
    head.className = "comments__head";

    const avatar = safeAvatar(c.author_avatar);
    if (avatar) {
      const img = document.createElement("img");
      img.className = "comments__avatar";
      img.src = avatar;
      img.alt = "";
      img.width = 28;
      img.height = 28;
      img.loading = "lazy";
      head.append(img);
    }

    const name = document.createElement("span");
    name.className = "comments__name";
    name.textContent = c.author_name;
    head.append(name);

    const time = document.createElement("time");
    time.className = "comments__time mono-label";
    time.dateTime = c.created_at;
    time.textContent = formatDate(c.created_at);
    head.append(time);

    const uid = session?.user?.id;
    if (uid && (uid === c.user_id || (adminId && uid === adminId))) {
      const del = document.createElement("button");
      del.type = "button";
      del.className = "comments__delete";
      del.textContent = "삭제";
      del.disabled = pendingDeletes.has(c.id);
      del.addEventListener("click", () => remove(c.id, del));
      head.append(del);
    }

    const body = document.createElement("p");
    body.className = "comments__body";
    body.textContent = c.body;

    li.append(head, body);
    return li;
  }

  // 아바타는 https 스킴만 허용한다. javascript:·data: 로 들어오는 값을 막는다.
  function safeAvatar(url) {
    if (!url) return null;
    try {
      return new URL(url).protocol === "https:" ? url : null;
    } catch {
      return null;
    }
  }

  function formatDate(iso) {
    const d = new Date(iso);
    const p = (n) => String(n).padStart(2, "0");
    return `${d.getFullYear()}.${p(d.getMonth() + 1)}.${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
  }

  // ── 작성 · 삭제 ──────────────────────────────────────────────
  async function submit(e) {
    e.preventDefault();
    const body = bodyEl.value.trim();
    if (!body) return;

    setError(null);
    submitEl.disabled = true;
    submitEl.textContent = "등록 중…";

    const user = session.user;
    const meta = user.user_metadata || {};
    const { error } = await sb.from("comments").insert({
      post_slug: slug,
      user_id: user.id,
      author_name: meta.user_name || meta.full_name || meta.name || "익명",
      author_avatar: meta.avatar_url || null,
      body,
    });

    submitEl.disabled = false;
    submitEl.textContent = "등록";

    if (error) {
      setError(messageFor(error));
      return;
    }

    bodyEl.value = "";
    updateCount();
    // 낙관적 추가 대신 재조회한다 — 트리거가 거부한 경우를 사용자에게 정확히 알리기 위해.
    await load(0);
  }

  async function remove(id, btn) {
    if (pendingDeletes.has(id) || !window.confirm("이 댓글을 삭제할까요?")) return;
    btn.disabled = true;
    pendingDeletes.add(id);
    // RLS 에 걸리면 오류 없이 0건만 갱신되므로, 갱신된 행을 돌려받아 실제로 지워졌는지 확인한다.
    const { data, error } = await sb
      .from("comments")
      .update({ deleted_at: new Date().toISOString() })
      .eq("id", id)
      .select("id");
    pendingDeletes.delete(id);
    const item = listEl.querySelector(`[data-comment-id="${CSS.escape(id)}"]`);
    if (error || !data?.length) {
      const currentButton = item?.querySelector(".comments__delete");
      if (currentButton) currentButton.disabled = false;
      setError("삭제하지 못했습니다. 잠시 후 다시 시도해 주세요.");
      return;
    }
    item?.remove();
    await load();
  }

  function messageFor(error) {
    if (error.code === "P0001") return "너무 빠르게 여러 개를 작성했습니다. 1분 뒤에 다시 시도해 주세요.";
    if (error.code === "23514") return "댓글은 1자 이상 2000자 이하여야 합니다.";
    if (error.code === "42501") return "권한이 없습니다. 다시 로그인해 주세요.";
    return "댓글을 등록하지 못했습니다. 잠시 후 다시 시도해 주세요.";
  }

  function setError(msg) {
    errorEl.textContent = msg || "";
    errorEl.hidden = !msg;
  }

  function updateCount() {
    countEl.textContent = `${bodyEl.value.length} / 2000`;
  }

  // ── 인증 ────────────────────────────────────────────────────
  function applySession(next) {
    session = next;
    const user = session?.user;
    signinEl.hidden = !!user;
    formEl.hidden = !user;

    if (user) {
      const meta = user.user_metadata || {};
      meNameEl.textContent = meta.user_name || meta.full_name || meta.name || "익명";
      const avatar = safeAvatar(meta.avatar_url);
      meAvatarEl.hidden = !avatar;
      if (avatar) meAvatarEl.src = avatar;
    }
  }

  signinEl.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-provider]");
    if (!btn) return;
    // 로그인 후 읽던 글로 되돌아온다.
    // 해시는 반드시 뗀다. 토큰이 URL 해시(#access_token=…)로 돌아오기 때문에, 원래 주소에
    // #comments 같은 해시가 있으면 해시가 두 번 겹쳐 세션을 읽지 못하고 로그인이 조용히 사라진다.
    const back = new URL(location.href);
    back.hash = "";
    sessionStorage.setItem(RETURN_KEY, "1");
    sb.auth.signInWithOAuth({
      provider: btn.dataset.provider,
      options: { redirectTo: back.toString() },
    });
  });

  $("comments-signout").addEventListener("click", async () => {
    await sb.auth.signOut();
  });

  formEl.addEventListener("submit", submit);
  bodyEl.addEventListener("input", updateCount);
  retryEl.addEventListener("click", () => {
    if (!loading) load();
  });
  prevEl.addEventListener("click", () => {
    if (prevEl.getAttribute("aria-disabled") === "false") load(page - 1);
  });
  nextEl.addEventListener("click", () => {
    if (nextEl.getAttribute("aria-disabled") === "false") load(page + 1);
  });

  sb.auth.onAuthStateChange((event, next) => {
    // 최초 세션은 아래 초기화 블록이 이미 처리한다. 여기서 또 부르면 조회가 두 번 나간다.
    if (event === "INITIAL_SESSION") return;
    applySession(next);
    load();
  });

  (async () => {
    const { data } = await sb.auth.getSession();
    applySession(data.session);
    // 방금 로그인하고 돌아온 경우 해시를 뗐으므로 댓글 위치로 직접 이동시킨다.
    if (sessionStorage.getItem(RETURN_KEY)) {
      sessionStorage.removeItem(RETURN_KEY);
      if (data.session) root.scrollIntoView();
    }
    updateCount();
    await load();
  })();
}
