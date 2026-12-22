/* CodeTrail Single-Page Application (§7 & §9.1, zero build tools, zero CDN) */
(function () {
  "use strict";

  const savedCourse = (function () {
    try { return localStorage.getItem("codetrail_course_id") || "data_structures"; } catch (_) { return "data_structures"; }
  })();

  const savedIncludeComments = (function () {
    try { return localStorage.getItem("codetrail_tpl_comments") !== "0"; } catch (_) { return true; }
  })();

  const STATE = {
    courseId: savedCourse,
    status: null,
    charts: [],
    currentPage: "practice",
    // P2 practice state
    practice: {
      questions: [],
      selectedQid: null,
      phase: "idle", // idle | editing | compiling | compile_failed | tests_failed | passed | finished
      startTs: null,
      elapsedS: 0,
      timerId: null,
      lastSubmitMs: null,
      versions: [],
      viewingVersionSeq: null,
      lastResult: null,
      consulted: false,
      includeComments: savedIncludeComments,
      codeBackupWithComments: null,
      code: "",
    },
    // P3 records state
    records: {
      kp: "",
      difficulty: "",
      dateFrom: "",
      dateTo: "",
      onlySample: false,
      sortBy: "start_ts",
      sortOrder: "desc",
      page: 1,
    },
    // P4 IO state
    io: {
      selectedKps: null,
      showInflection: true,
      showQuadrants: true,
    },
    // P5 trajectory state
    traj: {
      tab: "pass", // pass | duration | radar
      range: "6w",
      compareSnapId: "",
    },
    // P7 questions state
    qbank: {
      kp: "",
      difficulty: "",
    },
    // P8 teacher aggregation state (stateless client-held)
    teacher: {
      data: null,
    },
    // P6 report view mode: student | teacher
    reportMode: "student",
  };

  const PAGE_TITLES = {
    dashboard: "仪表盘",
    practice: "作答",
    records: "记录",
    io: "投入产出",
    trajectory: "成长轨迹",
    teacher: "教师汇总",
    report: "导出报告",
    questions: "题库与课程",
  };

  const PAGE_SUBTITLES = {
    dashboard: "基于作答过程构建六维能力雷达、错因热力与先修依赖诊断",
    practice: "计时编码 · gcc 实时编译评测 · 自动记录每次提交的演化轨迹",
    records: "管理作答历史、代码修改对比回放、手动补录与 JSON 导入导出",
    io: "时间投入与学习产出同坐标系诊断，点击任意散点或时间黑洞可回放代码演化",
    trajectory: "按周追踪通过率、耗时与六维能力走势，对比不可变历史快照",
    teacher: "多份学生导出 JSON 匿名聚合，定位班级共性卡点与高频错因（不污染个人数据）",
    report: "支持学生自查版与提交教师版双视角切换，一键 A4 灰度打印导出 PDF",
    questions: "管理多课程知识点图谱、课程包 JSON 导入导出与 C11 题库",
  };

  function cq() {
    return "course_id=" + encodeURIComponent(STATE.courseId || "data_structures");
  }

  function activeCourseName() {
    return (STATE.status && STATE.status.active_course && STATE.status.active_course.name) || "数据结构";
  }

  // ---------- Utilities ----------

  function esc(str) {
    return String(str == null ? "" : str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  const API_CACHE = new Map();
  const CACHE_TTL_MS = 60000;

  function invalidateApiCache() {
    API_CACHE.clear();
  }

  async function api(url, opts) {
    const method = ((opts && opts.method) || "GET").toUpperCase();
    const isGet = method === "GET";
    if (isGet) {
      const hit = API_CACHE.get(url);
      if (hit && Date.now() - hit.ts < CACHE_TTL_MS) {
        return hit.data;
      }
    } else {
      invalidateApiCache();
    }

    const res = await fetch(url, {
      headers: { "Content-Type": "application/json" },
      ...opts,
    });
    const text = await res.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch (_) {
      data = { detail: text };
    }
    if (!res.ok) {
      const msg = (data && data.detail) || `请求失败（状态码 ${res.status}）`;
      throw new Error(msg);
    }
    if (isGet) {
      API_CACHE.set(url, { ts: Date.now(), data });
    }
    return data;
  }

  function toast(msg, type) {
    const root = document.getElementById("toast-root");
    const el = document.createElement("div");
    el.className = "toast" + (type ? " " + type : "");
    el.textContent = msg;
    root.appendChild(el);
    setTimeout(() => {
      el.remove();
    }, 3200);
  }

  function formatDuration(sec) {
    const s = Math.max(0, parseInt(sec || 0, 10));
    const mm = Math.floor(s / 60);
    const ss = s % 60;
    return String(mm).padStart(2, "0") + ":" + String(ss).padStart(2, "0");
  }

  function formatPct(rate) {
    if (rate == null || Number.isNaN(Number(rate))) return "—";
    return (Number(rate) * 100).toFixed(1) + "%";
  }

  function formatNum(v, suffix) {
    if (v == null || Number.isNaN(Number(v))) return "—";
    return String(v) + (suffix || "");
  }

  function starsText(diff) {
    const d = Math.max(1, Math.min(5, parseInt(diff || 1, 10)));
    return "★".repeat(d) + "☆".repeat(5 - d);
  }

  function disposeCharts() {
    while (STATE.charts.length) {
      const c = STATE.charts.pop();
      try {
        c.dispose();
      } catch (_) {}
    }
  }

  function hideAllTooltips() {
    STATE.charts.forEach((c) => {
      try {
        if (c && (!c.isDisposed || !c.isDisposed())) {
          c.dispatchAction({ type: "hideTip" });
        }
      } catch (_) {}
    });
  }

  function hideTooltipsReliably() {
    hideAllTooltips();
    requestAnimationFrame(hideAllTooltips);
    setTimeout(hideAllTooltips, 80);
  }

  function initChart(dom) {
    if (!dom) return null;
    if (typeof window.echarts === "undefined") {
      dom.innerHTML =
        '<div class="empty-state">图表组件未加载，请检查本地 static/echarts.min.js 文件</div>';
      return null;
    }
    try {
      const dpr = Math.max(window.devicePixelRatio || 1, 2);
      const inst = window.echarts.init(dom, null, { devicePixelRatio: dpr });
      // Auto-confine tooltips inside chart bounds & disable pointer capture so mobile overlays are never blocked
      const origSetOption = inst.setOption.bind(inst);
      inst.setOption = function (option, ...rest) {
        if (option && option.tooltip && typeof option.tooltip === "object" && !Array.isArray(option.tooltip)) {
          if (option.tooltip.confine === undefined) option.tooltip.confine = true;
          const prevCss = option.tooltip.extraCssText || "";
          if (!prevCss.includes("pointer-events")) {
            option.tooltip.extraCssText = (prevCss ? prevCss + ";" : "") + "pointer-events:none;max-width:86vw;white-space:normal;";
          }
        }
        return origSetOption(option, ...rest);
      };
      // Tapping empty space inside a chart canvas dismisses sticky touch tooltips
      try {
        inst.getZr().on("click", (ev) => {
          if (!ev.target) {
            inst.dispatchAction({ type: "hideTip" });
          }
        });
      } catch (_) {}
      STATE.charts.push(inst);
      return inst;
    } catch (e) {
      dom.innerHTML = '<div class="empty-state">图表渲染异常，请刷新重试</div>';
      return null;
    }
  }

  // Dismiss sticky ECharts tooltips on mobile when tapping outside charts or scrolling
  document.addEventListener(
    "touchstart",
    (e) => {
      if (!e.target || !e.target.closest || !e.target.closest("canvas")) {
        hideAllTooltips();
      }
    },
    { passive: true }
  );
  window.addEventListener("scroll", hideAllTooltips, { passive: true });

  window.addEventListener("resize", () => {
    STATE.charts.forEach((c) => {
      try {
        c.resize();
      } catch (_) {}
    });
  });

  // ---------- Mobile Sidebar Drawer Toggle ----------

  function closeMobileSidebar() {
    const sb = document.getElementById("app-sidebar");
    const bd = document.getElementById("sidebar-backdrop");
    if (sb) sb.classList.remove("open");
    if (bd) bd.classList.add("hidden");
  }

  const mobileMenuBtn = document.getElementById("btn-mobile-menu");
  const sidebarBackdrop = document.getElementById("sidebar-backdrop");
  if (mobileMenuBtn) {
    mobileMenuBtn.addEventListener("click", () => {
      hideTooltipsReliably();
      const sb = document.getElementById("app-sidebar");
      const open = sb && sb.classList.toggle("open");
      if (sidebarBackdrop) sidebarBackdrop.classList.toggle("hidden", !open);
    });
  }
  if (sidebarBackdrop) {
    sidebarBackdrop.addEventListener("click", closeMobileSidebar);
  }
  document.querySelectorAll("#main-nav .nav-item").forEach((el) => {
    el.addEventListener("click", closeMobileSidebar);
  });

  // ---------- Modal Helpers ----------

  function openModal(title, bodyHtml, footerHtml) {
    hideTooltipsReliably();
    document.getElementById("modal-title").textContent = title;
    document.getElementById("modal-body").innerHTML = bodyHtml;
    document.getElementById("modal-footer").innerHTML = footerHtml || "";
    document.getElementById("modal-root").classList.remove("hidden");
  }

  function closeModal() {
    document.getElementById("modal-root").classList.add("hidden");
  }

  document.getElementById("modal-close").addEventListener("click", closeModal);
  document.getElementById("modal-root").addEventListener("click", (e) => {
    if (e.target.id === "modal-root") closeModal();
  });

  // ---------- Process Replay & Pure-JS Line Diff Drawer (v1.1) ----------

  function closeDrawer() {
    document.getElementById("drawer-backdrop").classList.add("hidden");
    hideTooltipsReliably();
  }

  document.getElementById("drawer-close").addEventListener("click", closeDrawer);
  document.getElementById("drawer-backdrop").addEventListener("click", (e) => {
    if (e.target.id === "drawer-backdrop") closeDrawer();
  });

  function computeLineDiff(oldText, newText) {
    const a = (oldText || "").replace(/\r\n/g, "\n").split("\n");
    const b = (newText || "").replace(/\r\n/g, "\n").split("\n");
    const m = a.length;
    const n = b.length;
    // DP LCS table (fast for typical <=400 line student C code)
    const dp = Array.from({ length: m + 1 }, () => new Int32Array(n + 1));
    for (let i = m - 1; i >= 0; i--) {
      for (let j = n - 1; j >= 0; j--) {
        if (a[i] === b[j]) dp[i][j] = dp[i + 1][j + 1] + 1;
        else dp[i][j] = dp[i + 1][j] >= dp[i][j + 1] ? dp[i + 1][j] : dp[i][j + 1];
      }
    }
    const out = [];
    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (a[i] === b[j]) {
        out.push({ type: "ctx", lineNo: j + 1, text: b[j] });
        i++;
        j++;
      } else if (dp[i + 1][j] >= dp[i][j + 1]) {
        out.push({ type: "del", lineNo: i + 1, text: a[i] });
        i++;
      } else {
        out.push({ type: "add", lineNo: j + 1, text: b[j] });
        j++;
      }
    }
    while (i < m) {
      out.push({ type: "del", lineNo: i + 1, text: a[i] });
      i++;
    }
    while (j < n) {
      out.push({ type: "add", lineNo: j + 1, text: b[j] });
      j++;
    }
    return out;
  }

  async function openSessionReplayDrawer(sessionId) {
    hideTooltipsReliably();
    const backdrop = document.getElementById("drawer-backdrop");
    const body = document.getElementById("drawer-body");
    document.getElementById("drawer-title").textContent = "作答过程演化回放";
    document.getElementById("drawer-sub").textContent = "正在加载历次提交版本...";
    body.innerHTML = `<div class="empty-state">加载中...</div>`;
    backdrop.classList.remove("hidden");

    try {
      const data = await api(`/api/sessions/${sessionId}/versions`);
      const s = data.session;
      const versions = data.versions || [];

      document.getElementById("drawer-title").textContent = `过程回放 · ${s.question_title}`;
      document.getElementById("drawer-sub").textContent =
        `${s.knowledge_point} · 难度 ${s.difficulty} · 总耗时 ${formatDuration(s.duration_s)} · 最高通过率 ${formatPct(s.best_pass_rate)} · 共 ${versions.length} 次提交`;

      if (!versions.length) {
        body.innerHTML = `<div class="empty-state">该记录由手动补录或精简 JSON 导入，未包含逐次代码提交明细。</div>`;
        return;
      }

      let selectedIdx = versions.length - 1;
      let diffMode = versions.length > 1 ? "diff" : "full";

      const renderDrawerContent = () => {
        const cur = versions[selectedIdx];
        const prev = selectedIdx > 0 ? versions[selectedIdx - 1] : null;
        const timelineHtml = versions
          .map((v, idx) => {
            const active = idx === selectedIdx ? " active" : "";
            const statusText = !v.compile_ok
              ? `编译失败（${v.error_count}错）`
              : v.total_cases > 0 && v.pass_cases === v.total_cases
              ? `全部通过 ${v.pass_cases}/${v.total_cases}`
              : `用例 ${v.pass_cases}/${v.total_cases}`;
            const errsStr = (v.error_types || []).slice(0, 2).join(" / ") || "无报错";
            const arrow =
              idx > 0 ? `<span class="timeline-arrow">→ +${formatDuration(v.gap_s)}</span>` : "";
            return `${arrow}<button class="timeline-step${active}" data-vidx="${idx}">
              <div><strong>#${v.seq}</strong> ${esc(statusText)}</div>
              <div class="muted-text" style="margin-top:2px;">${esc(errsStr)}</div>
            </button>`;
          })
          .join("");

        let codeHtml = "";
        if (!cur.content || !cur.content.trim()) {
          codeHtml = `<div class="empty-state" style="padding:26px;">该版本未保存源码文本（错误标签：${esc((cur.error_types || []).join("、") || "无")}）</div>`;
        } else if (diffMode === "diff" && prev && prev.content && prev.content.trim()) {
          const diffs = computeLineDiff(prev.content, cur.content);
          codeHtml = `<div class="diff-box">${diffs
            .map((d) => {
              const sign = d.type === "add" ? "+" : d.type === "del" ? "-" : " ";
              return `<div class="diff-line ${d.type}"><span class="diff-ln">${d.lineNo}</span><span class="diff-sign">${sign}</span><span>${esc(d.text)}</span></div>`;
            })
            .join("")}</div>`;
        } else {
          const lines = cur.content.replace(/\r\n/g, "\n").split("\n");
          codeHtml = `<div class="diff-box">${lines
            .map(
              (ln, i) =>
                `<div class="diff-line ctx"><span class="diff-ln">${i + 1}</span><span class="diff-sign"> </span><span>${esc(ln)}</span></div>`
            )
            .join("")}</div>`;
        }

        const errTagsHtml = (cur.error_types || []).length
          ? cur.error_types.map((lb) => `<span class="tag tag-danger" style="margin-right:4px;">${esc(lb)}</span>`).join("")
          : `<span class="tag tag-success">本次无报错</span>`;

        body.innerHTML = `
          <div class="kpi-label">提交演化时间轴（点击任意节点还原当时的代码与报错）</div>
          <div class="timeline-strip">${timelineHtml}</div>

          <div class="card" style="margin-bottom:12px;padding:12px 14px;">
            <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;">
              <div>
                <strong>第 ${cur.seq} 次提交</strong>
                <span class="muted-text" style="margin-left:8px;">${esc((cur.ts || "").slice(0, 19).replace("T", " "))}</span>
                <span class="muted-text" style="margin-left:8px;">有效行 ${cur.lines} · 注释行 ${cur.comment_lines}</span>
              </div>
              <div>${errTagsHtml}</div>
            </div>
          </div>

          <div class="toolbar" style="margin-bottom:8px;">
            <div class="tabs">
              <button class="tab-btn ${diffMode === "diff" ? "active" : ""}" id="dr-mode-diff" ${prev ? "" : "disabled"}>与上一版本逐行对比</button>
              <button class="tab-btn ${diffMode === "full" ? "active" : ""}" id="dr-mode-full">完整源码</button>
            </div>
            <span class="muted-text">${prev && diffMode === "diff" ? `对比：第 ${prev.seq} 版 → 第 ${cur.seq} 版` : `第 ${cur.seq} 版完整代码`}</span>
          </div>

          ${codeHtml}
        `;

        body.querySelectorAll(".timeline-step").forEach((btn) => {
          btn.addEventListener("click", () => {
            selectedIdx = parseInt(btn.dataset.vidx, 10);
            if (selectedIdx === 0 && diffMode === "diff") diffMode = "full";
            renderDrawerContent();
          });
        });
        const btnDiff = document.getElementById("dr-mode-diff");
        const btnFull = document.getElementById("dr-mode-full");
        if (btnDiff) {
          btnDiff.onclick = () => {
            diffMode = "diff";
            renderDrawerContent();
          };
        }
        if (btnFull) {
          btnFull.onclick = () => {
            diffMode = "full";
            renderDrawerContent();
          };
        }
      };

      renderDrawerContent();
    } catch (e) {
      body.innerHTML = `<div class="empty-state" style="color:var(--danger);">加载过程失败：${esc(e.message)}</div>`;
    }
  }

  // ---------- Global Status & Topbar ----------

  async function refreshStatus() {
    try {
      const st = await api("/api/status?" + cq());
      STATE.status = st;
      if (st.active_course && st.active_course.id) {
        STATE.courseId = st.active_course.id;
      }
      if (!STATE.io.selectedKps) {
        STATE.io.selectedKps = st.knowledge_points.length ? [st.knowledge_points[0]] : [];
      }

      // Sync left sidebar course switcher
      const cSel = document.getElementById("global-course-select");
      if (cSel && st.courses) {
        const opts = st.courses
          .map(
            (c) =>
              `<option value="${esc(c.id)}" ${STATE.courseId === c.id ? "selected" : ""}>《${esc(c.name)}》(${c.question_count}题)</option>`
          )
          .join("");
        cSel.innerHTML =
          opts +
          `<option value="all" ${STATE.courseId === "all" ? "selected" : ""}>全部课程综合</option>`;
        cSel.value = STATE.courseId;
      }

      const badge = document.getElementById("sample-badge");
      if (st.show_sample_badge) {
        badge.classList.remove("hidden");
      } else {
        badge.classList.add("hidden");
      }

      const gccEl = document.getElementById("sidebar-gcc-status");
      if (st.public_demo) {
        gccEl.textContent = "公网安全演示模式";
        gccEl.classList.add("warn");
      } else if (st.cloud_mode && st.gcc && st.gcc.available) {
        gccEl.textContent = "云端 gcc 沙盒就绪";
        gccEl.classList.remove("warn");
      } else if (st.gcc && st.gcc.available) {
        gccEl.textContent = "gcc 就绪";
        gccEl.classList.remove("warn");
      } else {
        gccEl.textContent = "未检测到 gcc（可手动补录）";
        gccEl.classList.add("warn");
      }
    } catch (e) {
      toast("状态加载失败：" + e.message, "error");
    }
  }

  function applyOptimisticCourseSwitch(nextCid) {
    if (!STATE.status || !STATE.status.courses) return;
    if (nextCid === "all") {
      const allKps = [];
      const allColors = {};
      STATE.status.courses.forEach((c) => {
        (c.knowledge_points || []).forEach((kp) => {
          if (!allKps.includes(kp)) allKps.push(kp);
        });
        Object.assign(allColors, c.kp_colors || {});
      });
      STATE.status.active_course = {
        id: "all",
        name: "全部课程综合",
        description: "跨课程综合编程能力与投入产出画像",
        knowledge_points: allKps,
        kp_colors: allColors,
        is_builtin: true,
        is_all: true,
      };
      STATE.status.knowledge_points = allKps;
      STATE.status.palette.kp_colors = allColors;
      return;
    }
    const found = STATE.status.courses.find((c) => c.id === nextCid);
    if (found) {
      STATE.status.active_course = { ...found, is_all: false };
      STATE.status.knowledge_points = (found.knowledge_points || []).slice();
      STATE.status.palette.kp_colors = { ...(found.kp_colors || {}) };
    }
  }

  document.getElementById("global-course-select").addEventListener("change", (e) => {
    const nextCid = e.target.value;
    if (nextCid === STATE.courseId) return;
    STATE.courseId = nextCid;
    try { localStorage.setItem("codetrail_course_id", nextCid); } catch (_) {}
    // Reset course-scoped filter/selection caches
    STATE.io.selectedKps = null;
    STATE.records.kp = "";
    STATE.records.page = 1;
    STATE.qbank.kp = "";
    STATE.practice.selectedQid = null;
    STATE.teacher.data = null;
    STATE.traj.compareSnapId = "";
    // Optimistically apply cached course metadata so page renders without waiting for /api/status RTT
    applyOptimisticCourseSwitch(nextCid);
    closeMobileSidebar();
    toast(`已切换课程：${activeCourseName()}`);
    // Run status sync and active route render in parallel
    refreshStatus();
    renderCurrentRoute();
  });

  const loadSampleBtn = document.getElementById("btn-load-sample");
  loadSampleBtn.addEventListener("click", async () => {
    if (loadSampleBtn.disabled) return;
    loadSampleBtn.disabled = true;
    const origText = loadSampleBtn.textContent;
    loadSampleBtn.textContent = "载入中...";
    try {
      const info = await api("/api/sample/load?" + cq(), { method: "POST" });
      await refreshStatus();
      STATE.io.selectedKps = null;
      toast(`已为《${info.course_name || activeCourseName()}》载入 ${info.inserted} 条示例数据`, "success");
      renderCurrentRoute();
    } catch (e) {
      toast("载入示例数据失败：" + e.message, "error");
    } finally {
      loadSampleBtn.disabled = false;
      loadSampleBtn.textContent = origText;
    }
  });

  function triggerGlobalImport() {
    const inp = document.getElementById("global-import-file");
    inp.value = "";
    inp.click();
  }

  document.getElementById("btn-top-import").addEventListener("click", triggerGlobalImport);
  document.getElementById("global-import-file").addEventListener("change", async (e) => {
    const file = e.target.files && e.target.files[0];
    if (!file) return;
    try {
      const raw = await file.text();
      let parsed;
      try {
        parsed = JSON.parse(raw);
      } catch (_) {
        throw new Error("文件内容不是有效的 JSON 格式");
      }
      const res = await api("/api/sessions/import?" + cq(), {
        method: "POST",
        body: JSON.stringify(parsed),
      });
      await refreshStatus();
      toast(`成功导入 ${res.imported} 条真实作答记录`, "success");
      renderCurrentRoute();
    } catch (err) {
      openModal(
        "JSON 导入失败（已整批拒绝）",
        `<p style="color:var(--danger);margin:0;">${esc(err.message)}</p>
         <p class="muted-text" style="margin-top:8px;">为保证数据一致性，未执行部分导入。请修正对应记录后重试。</p>`,
        `<button class="btn btn-primary" id="imp-err-ok">知道了</button>`
      );
      document.getElementById("imp-err-ok").onclick = closeModal;
    }
  });

  document.getElementById("btn-settings").addEventListener("click", async () => {
    await refreshStatus();
    const st = STATE.status;
    openModal(
      "环境状态与数据维护",
      `
      <div class="form-field">
        <label>C 编译器（gcc）检测</label>
        <div class="card" style="padding:10px 12px;">
          <div>状态：<strong>${st.gcc.available ? "可用" : "未检测到（降级为手动补录模式）"}</strong></div>
          <div class="muted-text" style="margin-top:4px;">路径：${esc(st.gcc.path || "未找到")}</div>
          <div class="muted-text">版本：${esc(st.gcc.version || "—")}</div>
        </div>
      </div>
      <div class="form-field">
        <label>本地数据库统计</label>
        <div class="card" style="padding:10px 12px;">
          <div>数据库文件：<code>${esc(st.db_path)}</code></div>
          <div style="margin-top:4px;">题库数量：${st.total_questions} 道 · 真实作答：${st.real_count} 条 · 示例记录：${st.sample_count} 条</div>
          <div class="muted-text" style="margin-top:4px;">算法阈值已按规格书锁定在服务端 config.py，界面不开放调节。</div>
        </div>
      </div>
      <div class="form-field" style="display:flex;gap:8px;flex-wrap:wrap;margin-top:14px;">
        <button class="btn btn-outline" id="set-make-snap">立即生成本周快照</button>
        <button class="btn btn-outline" id="set-clear-sample">清空示例数据</button>
        <button class="btn btn-danger-outline" id="set-clear-all">清空全部作答记录</button>
      </div>
      `,
      `<button class="btn btn-primary" id="set-close">关闭</button>`
    );

    document.getElementById("set-close").onclick = closeModal;
    document.getElementById("set-make-snap").onclick = async () => {
      try {
        await api("/api/snapshots?" + cq(), { method: "POST" });
        toast("已生成不可变能力快照", "success");
        closeModal();
        renderCurrentRoute();
      } catch (e) {
        toast(e.message, "error");
      }
    };
    document.getElementById("set-clear-sample").onclick = async () => {
      if (!confirm(`确认清空《${activeCourseName()}》的示例数据记录吗？真实作答记录将保留。`)) return;
      await api("/api/sample/clear?" + cq(), { method: "POST" });
      await refreshStatus();
      toast("已清空当前课程示例数据", "success");
      closeModal();
      renderCurrentRoute();
    };
    document.getElementById("set-clear-all").onclick = async () => {
      if (!confirm("确认清空全部作答记录与快照吗？此操作不可撤销。")) return;
      await api("/api/data/clear-all", { method: "POST" });
      await refreshStatus();
      toast("已清空全部作答记录", "success");
      closeModal();
      renderCurrentRoute();
    };
  });

  // ---------- Reusable Rule List Renderer ----------

  function renderRulesHtml(rules, prefix) {
    if (!rules || !rules.length) {
      return `<div class="muted-text">当前作答数据未触发诊断警示规则。</div>`;
    }
    return rules
      .map((r, i) => {
        const boxId = `${prefix}-ev-${i}`;
        const recHtml =
          r.evidence_records && r.evidence_records.length
            ? `<table class="data-table" style="margin-top:6px;">
                <thead><tr><th>时间</th><th>题目</th><th>知识点</th><th>耗时</th><th>通过率</th></tr></thead>
                <tbody>
                  ${r.evidence_records
                    .map(
                      (rec) => `<tr>
                        <td>${esc(rec.start_ts)}</td>
                        <td>${esc(rec.question_title)}</td>
                        <td>${esc(rec.knowledge_point)}</td>
                        <td>${rec.duration_min} 分钟</td>
                        <td>${formatPct(rec.pass_rate)}</td>
                      </tr>`
                    )
                    .join("")}
                </tbody>
              </table>`
            : "";
        const notesHtml =
          r.extra_notes && r.extra_notes.length
            ? `<div style="margin-top:4px;">${r.extra_notes.map((n) => `<div>· ${esc(n)}</div>`).join("")}</div>`
            : "";
        return `
          <div class="rule-item">
            <div class="rule-head">
              <div>
                <span class="rule-id-badge">${esc(r.rule_id)}</span>
                <strong>${esc(r.conclusion)}</strong>
                <div class="rule-advice">建议：${esc(r.advice)}</div>
              </div>
              <button class="btn btn-outline btn-sm btn-toggle-ev" data-target="${boxId}">看证据</button>
            </div>
            <div id="${boxId}" class="evidence-box hidden">
              <div><strong>触发依据：</strong>${esc(r.metric_summary)}</div>
              ${notesHtml}
              ${recHtml}
            </div>
          </div>
        `;
      })
      .join("");
  }

  function bindEvidenceToggles(container) {
    container.querySelectorAll(".btn-toggle-ev").forEach((btn) => {
      btn.addEventListener("click", () => {
        const box = document.getElementById(btn.dataset.target);
        if (!box) return;
        const hidden = box.classList.toggle("hidden");
        btn.textContent = hidden ? "看证据" : "收起证据";
      });
    });
  }

  // ---------- P1: Dashboard (§7.2) ----------

  function showAxisDetailModal(axisName, radar) {
    const det = radar.details && radar.details[axisName];
    if (!det) {
      openModal(
        axisName,
        `<p class="muted-text">当前暂无足够有效样本计算「${esc(axisName)}」。</p>`,
        `<button class="btn btn-primary" id="ax-ok">关闭</button>`
      );
      document.getElementById("ax-ok").onclick = closeModal;
      return;
    }
    openModal(
      `能力维度说明 · ${axisName}`,
      `
      <div style="margin-bottom:10px;">
        <span class="kpi-label">当前分值（规则近似，0–100）</span>
        <div class="kpi-num">${det.score == null ? "—" : det.score}</div>
      </div>
      <div class="form-field">
        <label>原始指标数值</label>
        <div class="card" style="padding:8px 10px;">${esc(det.raw)}</div>
      </div>
      <div class="form-field">
        <label>计算口径</label>
        <div class="card" style="padding:8px 10px;">${esc(det.formula)}</div>
      </div>
      <div class="muted-text">数据来源：${esc(det.source)}</div>
      `,
      `<button class="btn btn-primary" id="ax-ok">关闭</button>`
    );
    document.getElementById("ax-ok").onclick = closeModal;
  }

  function renderErrorHeatmapChart(dom, em, isCompact, kpGraph) {
    if (!dom) return;
    if (!em || !em.total_errors) {
      dom.innerHTML = `<div class="empty-state" style="padding:70px 0;">暂无编译或运行错误记录</div>`;
      return;
    }
    const chart = initChart(dom);
    if (!chart) return;
    const maxV = Math.max(1, em.max_count || 1);
    chart.setOption({
      animation: !isCompact,
      tooltip: {
        trigger: "item",
        enterable: false,
        confine: true,
        extraCssText: "pointer-events:none; border-radius:8px; box-shadow:0 6px 18px rgba(15,23,42,0.12);",
        position: (point, _params, _dom, _rect, size) => {
          const [px, py] = point;
          const [boxW, boxH] = size.contentSize;
          const [viewW, viewH] = size.viewSize;
          const gap = 20;
          const x = px + gap + boxW <= viewW ? px + gap : Math.max(8, px - boxW - gap);
          const y = Math.max(6, Math.min(viewH - boxH - 6, py - boxH / 2));
          return [x, y];
        },
        formatter: (p) => {
          const [ei, ki, val] = p.value;
          const kpName = em.knowledge_points[ki];
          let html = `<strong>${esc(kpName)} × ${esc(em.error_labels[ei])}</strong><br/>累计出现：${val} 次`;
          if (!isCompact) {
            html += `<br/><span style="color:#6B7B8C;">点击该格子可直接前往练习「${esc(kpName)}」</span>`;
          }
          return html;
        },
      },
      grid: {
        left: 12,
        right: 16,
        top: 12,
        bottom: 10,
        containLabel: true,
      },
      xAxis: {
        type: "category",
        data: em.error_labels,
        axisLabel: {
          interval: 0,
          rotate: 28,
          fontSize: isCompact ? 10 : 11,
          color: "#2F3B4A",
        },
        splitArea: { show: true },
      },
      yAxis: {
        type: "category",
        data: em.knowledge_points,
        axisLabel: { fontSize: isCompact ? 10.5 : 11.5, color: "#2F3B4A" },
        splitArea: { show: true },
      },
      visualMap: {
        min: 0,
        max: maxV,
        show: false,
        inRange: {
          color: ["#F7F9FB", "#D8E1EB", "#8FA2B8", "#4E6178", "#2F3B4A"],
        },
      },
      series: [
        {
          name: "错因频次",
          type: "heatmap",
          cursor: isCompact ? "default" : "pointer",
          data: em.cells,
          label: {
            show: true,
            fontSize: isCompact ? 10 : 11,
            formatter: (p) => (p.value[2] > 0 ? p.value[2] : ""),
            color: "#1F2731",
          },
          itemStyle: {
            borderColor: "#FFFFFF",
            borderWidth: 2,
          },
        },
      ],
    });

    if (!isCompact) {
      chart.on("click", async (params) => {
        if (!params || !Array.isArray(params.value) || params.value.length < 2) return;
        const ki = params.value[1];
        const kpName = em.knowledge_points && em.knowledge_points[ki];
        if (!kpName) return;

        let targetQid = null;
        if (kpGraph && Array.isArray(kpGraph.nodes)) {
          const matchedNode = kpGraph.nodes.find((n) => n.name === kpName);
          if (matchedNode && matchedNode.recommended_question && matchedNode.recommended_question.id) {
            targetQid = matchedNode.recommended_question.id;
          }
        }
        if (!targetQid) {
          try {
            const qRes = await api("/api/questions?" + cq());
            const qList = (qRes && qRes.items) || [];
            const matchedQ = qList.find((q) => q.knowledge_point === kpName) || qList[0];
            if (matchedQ && matchedQ.id) targetQid = matchedQ.id;
          } catch (_e) {
            // fallback to plain practice route below
          }
        }
        if (targetQid) {
          window.location.hash = `#practice?qid=${targetQid}`;
          toast(`已定位「${kpName}」对应练习题`, "success");
        } else {
          window.location.hash = "#practice";
        }
      });
    }
  }

  function renderKpGraphChart(dom, graph) {
    if (!dom) return;
    if (!graph || !graph.nodes || !graph.nodes.length) {
      dom.innerHTML = `<div class="empty-state">暂无图谱数据</div>`;
      return;
    }
    const chart = initChart(dom);
    if (!chart) return;

    const nodes = graph.nodes.map((n) => {
      let col = "#2E7D4F";
      if (n.attempt_count === 0) col = "#8E9CAB";
      else if (n.mastery < 0.45) col = "#B4232A";
      else if (n.mastery < 0.65) col = "#C77700";
      return {
        name: n.name,
        x: n.x,
        y: n.y,
        symbol: "roundRect",
        symbolSize: window.innerWidth <= 640
          ? [Math.max(54, Math.min(82, n.name.length * 10 + 14)), 32]
          : [Math.max(66, Math.min(104, n.name.length * 13 + 20)), 38],
        meta: n,
        itemStyle: {
          color: col,
          borderColor: "#FFFFFF",
          borderWidth: 2,
          borderRadius: 6,
        },
        label: {
          show: true,
          formatter: `${n.name}\n${(n.mastery * 100).toFixed(0)}%`,
          color: "#FFFFFF",
          fontSize: window.innerWidth <= 640 ? 9.5 : 11,
          lineHeight: window.innerWidth <= 640 ? 12 : 14,
          fontWeight: 600,
        },
      };
    });

    chart.setOption({
      tooltip: {
        trigger: "item",
        formatter: (p) => {
          if (p.dataType === "edge") {
            return `先修关系：${esc(p.data.source)} → ${esc(p.data.target)}`;
          }
          const m = p.data && p.data.meta;
          if (!m) return "";
          let html = `<strong>${esc(m.name)}</strong><br/>规则近似掌握度：${m.mastery}（共 ${m.attempt_count} 次作答）<br/>平均通过率：${formatPct(m.avg_pass_rate)}`;
          if (m.prereq_advice) html += `<br/><span style="color:#B4232A;">${esc(m.prereq_advice)}</span>`;
          html += `<br/><span style="color:#6B7B8C;">点击节点可直接前往练习该知识点</span>`;
          return html;
        },
      },
      series: [
        {
          type: "graph",
          layout: "none",
          roam: false,
          edgeSymbol: ["none", "arrow"],
          edgeSymbolSize: [4, 9],
          data: nodes,
          links: graph.edges,
          lineStyle: {
            color: "#A8B4C0",
            width: 1.6,
            curveness: 0.12,
          },
          emphasis: {
            focus: "adjacency",
            lineStyle: { width: 2.6, color: "#2F3B4A" },
          },
        },
      ],
    });

    chart.on("click", (params) => {
      if (params.dataType === "node" && params.data && params.data.meta) {
        const rec = params.data.meta.recommended_question;
        if (rec && rec.id) {
          window.location.hash = `#practice?qid=${rec.id}`;
        }
      }
    });
  }

  function formatDeltaBadge(val, unit, invertGood) {
    if (val == null || Number.isNaN(Number(val))) return "";
    const n = Number(val);
    if (Math.abs(n) < 0.05) return `<span class="kpi-delta neutral">较上周持平</span>`;
    const isUp = n > 0;
    const isGood = invertGood ? !isUp : isUp;
    const cls = isGood ? "good" : "bad";
    const arrow = isUp ? "↑" : "↓";
    const sign = isUp ? "+" : "";
    return `<span class="kpi-delta ${cls}">较上周 ${arrow} ${sign}${n}${unit || ""}</span>`;
  }

  async function renderDashboard() {
    const container = document.getElementById("page-container");
    const dashUrl = "/api/dashboard?" + cq();
    if (!API_CACHE.has(dashUrl)) {
      container.innerHTML = `<div class="empty-state">正在加载仪表盘数据...</div>`;
    }

    const dash = await api(dashUrl);
    const diag = { rules: dash.rules || [], weak_kps: dash.weak_kps || [] };
    const radar = dash.radar;
    const isEmpty = dash.total_sessions === 0;
    const notEnough = !radar.ready;

    let emptyRadarText = "";
    if (isEmpty) emptyRadarText = "完成你的第一次作答，雷达就会点亮";
    else if (notEnough) emptyRadarText = `数据不足，完成 ${radar.min_required} 次作答后点亮（当前 ${radar.session_count} 次）`;

    const adviceHtml = dash.today_advice
      ? `
        <div>
          <span class="rule-id-badge">${esc(dash.today_advice.rule_id)}</span>
          <strong>${esc(dash.today_advice.conclusion)}</strong>
        </div>
        <div class="rule-advice" style="margin-top:6px;">行动建议：${esc(dash.today_advice.advice)}</div>
        <div style="margin-top:8px;">
          <button class="btn btn-outline btn-sm btn-toggle-ev" data-target="today-ev-box">看证据</button>
        </div>
        <div id="today-ev-box" class="evidence-box hidden">
          <div>${esc(dash.today_advice.metric_summary)}</div>
        </div>
      `
      : `<div class="muted-text">${isEmpty ? "暂无建议，先做一道题" : "当前各项指标均在正常区间内，可继续按计划推进"}</div>`;

    const sampleNoteHtml = dash.show_sample_badge
      ? `<div class="muted-text" style="margin-top:8px;padding-top:6px;border-top:1px solid var(--border);">当前数据为示例数据，仅供演示</div>`
      : "";

    const axisPillsHtml = radar.axes
      .map((ax) => {
        const val = radar.ready ? radar.scores[ax] : null;
        const disabled = val == null ? " disabled" : "";
        return `<button class="axis-pill${disabled}" data-axis="${esc(ax)}">${esc(ax)}：${val == null ? "—" : val}</button>`;
      })
      .join("");

    const hotspotSub =
      dash.error_matrix && dash.error_matrix.top_hotspot && dash.error_matrix.top_hotspot.count > 0
        ? `高频热点：${dash.error_matrix.top_hotspot.knowledge_point} × ${dash.error_matrix.top_hotspot.error_label}（${dash.error_matrix.top_hotspot.count} 次 · 点击格子去练习）`
        : "按 8 知识点 × 8 类编译/运行错误统计（点击格子去练习）";

    container.innerHTML = `
      <div class="grid-dashboard-top">
        <div class="card">
          <div class="card-title">
            <span>六维编程能力雷达</span>
            <span class="card-sub">点击下方维度标签查看计算公式与原始指标</span>
          </div>
          <div class="radar-wrap">
            <div id="dash-radar-chart" style="width:100%;height:100%;"></div>
            ${
              emptyRadarText
                ? `<div class="radar-empty-overlay"><div class="radar-empty-pill">${esc(emptyRadarText)}</div></div>`
                : ""
            }
          </div>
          <div class="axis-pills" id="dash-axis-pills">${axisPillsHtml}</div>
        </div>

        <div class="kpi-stack">
          <div class="card kpi-card">
            <div class="kpi-head">
              <span class="kpi-label">本周作答数</span>
              ${formatDeltaBadge(dash.kpis.delta_count, " 次", false)}
            </div>
            <div class="kpi-num">${dash.kpis.week_count == null ? "—" : dash.kpis.week_count}</div>
          </div>
          <div class="card kpi-card">
            <div class="kpi-head">
              <span class="kpi-label">本周平均耗时</span>
              ${formatDeltaBadge(dash.kpis.delta_avg_min, " 分", true)}
            </div>
            <div class="kpi-num">${dash.kpis.week_avg_min == null ? "—" : dash.kpis.week_avg_min + " 分钟"}</div>
          </div>
          <div class="card kpi-card">
            <div class="kpi-head">
              <span class="kpi-label">本周平均通过率</span>
              ${formatDeltaBadge(dash.kpis.delta_avg_pass, "%", false)}
            </div>
            <div class="kpi-num">${dash.kpis.week_avg_pass == null ? "—" : formatPct(dash.kpis.week_avg_pass)}</div>
          </div>
          <div class="card" style="flex:1;">
            <div class="card-title" style="margin-bottom:8px;">
              <span>今日建议</span>
              <span class="card-sub">按严重度取第 1 条</span>
            </div>
            ${adviceHtml}
            ${sampleNoteHtml}
          </div>
        </div>
      </div>

      <div class="grid-2col-equal">
        <div class="card">
          <div class="card-title">
            <span>8×8 知识点 × 错因热力图</span>
            <span class="card-sub">${esc(hotspotSub)}</span>
          </div>
          <div id="dash-error-heatmap" style="height:290px;width:100%;"></div>
        </div>
        <div class="card">
          <div class="card-title">
            <span>先修依赖与掌握度图谱</span>
            <span class="card-sub">绿≥65% · 橙45–65% · 红&lt;45%（点击节点去练习）</span>
          </div>
          <div id="dash-kp-graph" style="height:290px;width:100%;"></div>
        </div>
      </div>

      <div class="card" style="margin-bottom:16px;">
        <div class="card-title">
          <span>近 6 周通过率趋势</span>
          <a href="#trajectory" class="btn btn-text btn-sm">查看完整轨迹</a>
        </div>
        <div id="dash-mini-trend" style="height:120px;width:100%;"></div>
      </div>

      <div class="grid-dashboard-bottom">
        <div class="card">
          <div class="card-title">
            <span>规则诊断清单（R1–R10）</span>
            <span class="card-sub">共命中 ${diag.rules.length} 条 · 可展开溯源</span>
          </div>
          <div id="dash-rules-list">${renderRulesHtml(diag.rules, "dash")}</div>
        </div>
        <div class="card">
          <div class="card-title">
            <span>薄弱知识点排序（Top 3）</span>
            <span class="card-sub">规则近似掌握度 + 先修链归因</span>
          </div>
          ${
            diag.weak_kps && diag.weak_kps.length
              ? diag.weak_kps
                  .map(
                    (w, idx) => `
                  <div class="rule-item">
                    <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;">
                      <div>
                        <span class="rule-id-badge">#${idx + 1}</span>
                        <strong>${esc(w.knowledge_point)}</strong>
                        <span class="muted-text" style="margin-left:6px;">近似掌握度 ${w.mastery}</span>
                      </div>
                      ${
                        w.weak_prereqs && w.weak_prereqs[0] && w.weak_prereqs[0].question_id
                          ? `<a href="#practice?qid=${w.weak_prereqs[0].question_id}" class="btn btn-outline btn-sm">回补前置题</a>`
                          : w.recommended_question
                          ? `<a href="#practice?qid=${w.recommended_question.id}" class="btn btn-outline btn-sm">去练习</a>`
                          : ""
                      }
                    </div>
                    <div class="rule-advice">${esc(w.evidence)}</div>
                    ${
                      w.prereq_advice
                        ? `<div class="rule-advice" style="color:var(--danger);margin-top:3px;">${esc(w.prereq_advice)}</div>`
                        : ""
                    }
                  </div>
                `
                  )
                  .join("")
              : `<div class="muted-text">暂无数据</div>`
          }
        </div>
      </div>
    `;

    bindEvidenceToggles(container);
    renderErrorHeatmapChart(document.getElementById("dash-error-heatmap"), dash.error_matrix, false, dash.kp_graph);
    renderKpGraphChart(document.getElementById("dash-kp-graph"), dash.kp_graph);

    // Axis pill click -> detail popover
    container.querySelectorAll("#dash-axis-pills .axis-pill").forEach((btn) => {
      btn.addEventListener("click", () => showAxisDetailModal(btn.dataset.axis, radar));
    });

    // Render Radar Chart (§4.3.2)
    const radarChart = initChart(document.getElementById("dash-radar-chart"));
    if (radarChart) {
      const indicators = radar.axes.map((ax) => ({ name: ax, max: 100 }));
      const seriesData = [];
      if (radar.ready) {
        const curVals = radar.axes.map((ax) => (radar.scores[ax] == null ? 0 : radar.scores[ax]));
        seriesData.push({
          name: "当前水平",
          value: curVals,
          lineStyle: { color: "#2F3B4A", width: 2 },
          itemStyle: { color: "#2F3B4A" },
          areaStyle: { color: "rgba(47, 59, 74, 0.35)" },
        });
        if (dash.baseline_snapshot && dash.baseline_snapshot.radar) {
          const baseVals = radar.axes.map((ax) =>
            dash.baseline_snapshot.radar[ax] == null ? 0 : dash.baseline_snapshot.radar[ax]
          );
          seriesData.push({
            name: `对比基准（${dash.baseline_snapshot.period_start} 快照）`,
            value: baseVals,
            lineStyle: { color: "#6B7B8C", width: 1.5, type: "dashed" },
            itemStyle: { color: "#6B7B8C" },
            areaStyle: { opacity: 0 },
          });
        }
      }
      radarChart.setOption({
        tooltip: { trigger: "item" },
        legend: { bottom: 0, textStyle: { color: "#6B7B8C", fontSize: 12 } },
        radar: {
          radius: "66%",
          center: ["50%", "47%"],
          indicator: indicators,
          axisName: { color: "#2F3B4A", fontSize: 12 },
          splitLine: { lineStyle: { color: "#D6DCE3" } },
          splitArea: { areaStyle: { color: ["#FFFFFF", "#F8FAFC"] } },
          axisLine: { lineStyle: { color: "#D6DCE3" } },
        },
        series: [{ type: "radar", data: seriesData }],
      });
      radarChart.on("click", (params) => {
        if (params && typeof params.dimensionIndex === "number") {
          const ax = radar.axes[params.dimensionIndex];
          if (ax) showAxisDetailModal(ax, radar);
        }
      });
    }

    // Mini 6-week pass-rate trend (§7.2, 120px, no axis text)
    const miniDom = document.getElementById("dash-mini-trend");
    if (dash.mini_trend && dash.mini_trend.length) {
      const miniChart = initChart(miniDom);
      if (miniChart) {
        miniChart.setOption({
          grid: { left: 10, right: 10, top: 14, bottom: 10 },
          tooltip: {
            trigger: "axis",
            formatter: (ps) => {
              const p = ps[0];
              const wk = dash.mini_trend[p.dataIndex];
              return `${wk.label}（${wk.date_span}）<br/>平均通过率：${formatPct(wk.avg_pass_rate)}<br/>作答次数：${wk.count}`;
            },
          },
          xAxis: { type: "category", show: false, data: dash.mini_trend.map((w) => w.label) },
          yAxis: { type: "value", show: false, min: 0, max: 1 },
          series: [
            {
              type: "line",
              smooth: false,
              symbol: "circle",
              symbolSize: 6,
              lineStyle: { color: "#2F3B4A", width: 2 },
              itemStyle: { color: "#2F3B4A" },
              areaStyle: { color: "rgba(47, 59, 74, 0.08)" },
              data: dash.mini_trend.map((w) => w.avg_pass_rate),
            },
          ],
        });
      }
    } else {
      miniDom.innerHTML = `<div class="empty-state" style="padding:32px 0;">暂无周度趋势记录</div>`;
    }
  }

  // ---------- P2: Practice Page (§4.1.2 & §7.3) ----------

  function stopPracticeTimer() {
    if (STATE.practice.timerId) {
      clearInterval(STATE.practice.timerId);
      STATE.practice.timerId = null;
    }
  }

  function stripCCommentsKeepLayout(code) {
    // Remove block comments /* ... */ and line comments // ... while cleaning extra blank lines
    const noBlock = (code || "").replace(/\/\*[\s\S]*?\*\//g, "");
    const lines = noBlock.split("\n").map((ln) => {
      // Avoid stripping // inside string literals naively by only stripping outside quotes
      let inStr = false;
      for (let i = 0; i < ln.length - 1; i++) {
        if (ln[i] === '"' && (i === 0 || ln[i - 1] !== "\\")) inStr = !inStr;
        if (!inStr && ln[i] === "/" && ln[i + 1] === "/") {
          return ln.slice(0, i).replace(/\s+$/, "");
        }
      }
      return ln.replace(/\s+$/, "");
    });
    const cleaned = [];
    let blankStreak = 0;
    for (const ln of lines) {
      if (ln.trim() === "") {
        blankStreak++;
        if (blankStreak <= 1) cleaned.push("");
      } else {
        blankStreak = 0;
        cleaned.push(ln);
      }
    }
    return cleaned.join("\n").replace(/^\n+/, "");
  }

  function buildStarterTemplate(q, includeComments) {
    const withCmt = includeComments === undefined ? STATE.practice.includeComments : !!includeComments;
    const title = (q && q.title) || "编程练习";
    const kp = (q && q.knowledge_point) || "";

    let tpl;
    if (kp === "链表") {
      tpl =
        `#include <stdio.h>\n#include <stdlib.h>\n\n` +
        `/* ${title}（${kp}）\n * 思路注释：1. 读入建表  2. 指针调整步骤  3. 释放内存与边界\n */\n` +
        `typedef struct Node {\n    int data;\n    struct Node *next;\n} Node;\n\n` +
        `int main(void) {\n    /* TODO: 建表并实现核心链表操作 */\n    \n    return 0;\n}\n`;
    } else if (kp === "树") {
      tpl =
        `#include <stdio.h>\n#include <stdlib.h>\n\n` +
        `/* ${title}（${kp}）\n * 思路注释：1. 建树/输入解析  2. 递归或队列遍历  3. 输出结果\n */\n` +
        `typedef struct TreeNode {\n    char val;\n    struct TreeNode *left;\n    struct TreeNode *right;\n} TreeNode;\n\n` +
        `int main(void) {\n    /* TODO: 实现二叉树构建与核心遍历逻辑 */\n    \n    return 0;\n}\n`;
    } else if (kp === "串" || kp === "字符串") {
      tpl =
        `#include <stdio.h>\n#include <string.h>\n\n` +
        `/* ${title}（${kp}）\n * 思路注释：1. 读入字符串  2. 字符遍历/匹配逻辑  3. 输出结果\n */\n` +
        `int main(void) {\n    char s[256];\n    /* TODO: 读入并处理字符串 */\n    \n    return 0;\n}\n`;
    } else if (kp === "动态内存") {
      tpl =
        `#include <stdio.h>\n#include <stdlib.h>\n\n` +
        `/* ${title}（${kp}）\n * 思路注释：1. malloc/realloc 分配  2. 数据处理  3. 结束前 free 释放\n */\n` +
        `int main(void) {\n    /* TODO: 动态分配内存并完成题目要求 */\n    \n    return 0;\n}\n`;
    } else if (kp === "结构体") {
      tpl =
        `#include <stdio.h>\n#include <string.h>\n\n` +
        `/* ${title}（${kp}）\n * 思路注释：1. 定义结构体字段  2. 读入数据  3. 排序或运算输出\n */\n` +
        `typedef struct {\n    /* TODO: 补充结构体字段 */\n    int value;\n} Item;\n\n` +
        `int main(void) {\n    /* TODO: 实现结构体读写与核心处理 */\n    \n    return 0;\n}\n`;
    } else if (kp === "图" || kp === "图论搜索") {
      tpl =
        `#include <stdio.h>\n\n` +
        `/* ${title}（${kp}）\n * 思路注释：1. 邻接矩阵/网格建图  2. DFS/BFS 或最短路  3. 输出结果\n */\n` +
        `int main(void) {\n    /* TODO: 读入顶点数/边数并实现图算法 */\n    \n    return 0;\n}\n`;
    } else if (kp === "栈与队列") {
      tpl =
        `#include <stdio.h>\n#include <string.h>\n\n` +
        `/* ${title}（${kp}）\n * 思路注释：1. 数组模拟栈/队列指针  2. 进出操作与判空判满  3. 输出结果\n */\n` +
        `int main(void) {\n    /* TODO: 实现栈或队列核心逻辑 */\n    \n    return 0;\n}\n`;
    } else if (kp === "线性DP" || kp === "背包与区间DP") {
      tpl =
        `#include <stdio.h>\n\n` +
        `/* ${title}（${kp}）\n * 思路注释：1. 状态定义 dp[...]  2. 状态转移方程  3. 初始条件与遍历顺序\n */\n` +
        `int main(void) {\n    /* TODO: 初始化 DP 状态并递推求解 */\n    \n    return 0;\n}\n`;
    } else {
      tpl =
        `#include <stdio.h>\n\n` +
        `/* ${title}${kp ? "（" + kp + "）" : ""}\n * 思路注释：1. 输入格式  2. 核心处理步骤  3. 边界情况\n */\n` +
        `int main(void) {\n    /* TODO: 在此编写核心逻辑 */\n    \n    return 0;\n}\n`;
    }

    return withCmt ? tpl : stripCCommentsKeepLayout(tpl);
  }

  function resetPracticeSession(keepCode) {
    stopPracticeTimer();
    STATE.practice.phase = "idle";
    STATE.practice.startTs = null;
    STATE.practice.elapsedS = 0;
    STATE.practice.lastSubmitMs = null;
    STATE.practice.versions = [];
    STATE.practice.viewingVersionSeq = null;
    STATE.practice.lastResult = null;
    STATE.practice.consulted = false;
    STATE.practice.codeBackupWithComments = null;
    if (!keepCode) {
      const q = STATE.practice.questions.find((x) => x.id === STATE.practice.selectedQid);
      STATE.practice.code = buildStarterTemplate(q, STATE.practice.includeComments);
    }
  }

  function computeLiveCodeStats(text) {
    const lines = (text || "").replace(/\r\n/g, "\n").split("\n");
    let eff = 0;
    let cmt = 0;
    let inBlock = false;
    for (const raw of lines) {
      const s = raw.trim();
      if (!s) continue;
      let hasCmt = false;
      let hasCode = false;
      let i = 0;
      while (i < s.length) {
        if (inBlock) {
          hasCmt = true;
          const end = s.indexOf("*/", i);
          if (end === -1) i = s.length;
          else { inBlock = false; i = end + 2; }
        } else if (s.startsWith("//", i)) {
          hasCmt = true;
          i = s.length;
        } else if (s.startsWith("/*", i)) {
          hasCmt = true;
          inBlock = true;
          i += 2;
        } else {
          if (!/\s/.test(s[i])) hasCode = true;
          i++;
        }
      }
      if (hasCmt) cmt++;
      if (hasCode) eff++;
    }
    return { lines: eff, commentLines: cmt, ratio: eff > 0 ? cmt / eff : 0 };
  }

  function updateEditorStatusBar(textarea, statusEl) {
    if (!textarea || !statusEl) return;
    const pos = textarea.selectionStart || 0;
    const before = (textarea.value || "").slice(0, pos);
    const parts = before.split("\n");
    const lineNo = parts.length;
    const colNo = parts[parts.length - 1].length + 1;
    const st = computeLiveCodeStats(textarea.value || "");
    const pct = (st.ratio * 100).toFixed(1) + "%";
    let crBadge = `<span style="color:var(--success);">注释率 ${pct}</span>`;
    if (st.lines >= 8 && st.ratio < 0.05) {
      crBadge = `<span style="color:var(--sample);font-weight:600;">注释率 ${pct}（低于 5%，建议补充注释）</span>`;
    }
    statusEl.innerHTML =
      `<span>行 ${lineNo}，列 ${colNo}</span>` +
      `<span>有效代码 ${st.lines} 行 · 注释 ${st.commentLines} 行 · ${crBadge}</span>`;
  }

  function updateEditorGutter(textarea, gutter) {
    const lineCount = Math.max(1, (textarea.value || "").split("\n").length);
    let out = "";
    for (let i = 1; i <= lineCount; i++) out += i + "\n";
    gutter.textContent = out;
    gutter.scrollTop = textarea.scrollTop;
  }

  function jumpEditorToLine(textarea, lineNo) {
    const lines = (textarea.value || "").split("\n");
    const target = Math.max(1, Math.min(lineNo, lines.length));
    let offset = 0;
    for (let i = 0; i < target - 1; i++) offset += lines[i].length + 1;
    textarea.focus();
    textarea.setSelectionRange(offset, offset + (lines[target - 1] || "").length);
    const lineHeight = 20.15;
    textarea.scrollTop = Math.max(0, (target - 4) * lineHeight);
  }

  async function renderPractice(queryParams) {
    const container = document.getElementById("page-container");
    container.innerHTML = `<div class="empty-state">正在加载题库...</div>`;

    const qRes = await api("/api/questions?" + cq());
    STATE.practice.questions = qRes.items || [];
    if (!STATE.practice.questions.length) {
      container.innerHTML = `<div class="card empty-state">题库暂无题目，请先前往题库管理新增题目。</div>`;
      return;
    }

    const reqQid = queryParams && queryParams.get("qid") ? parseInt(queryParams.get("qid"), 10) : null;
    if (reqQid && STATE.practice.questions.some((q) => q.id === reqQid)) {
      if (STATE.practice.selectedQid !== reqQid) {
        STATE.practice.selectedQid = reqQid;
        resetPracticeSession(false);
      }
    } else if (!STATE.practice.selectedQid || !STATE.practice.questions.some((q) => q.id === STATE.practice.selectedQid)) {
      // Default to 单链表就地逆置 if present (handy for demo), else first question
      const preferred = STATE.practice.questions.find((q) => q.title.includes("单链表就地逆置"));
      STATE.practice.selectedQid = preferred ? preferred.id : STATE.practice.questions[0].id;
      resetPracticeSession(false);
    }

    drawPracticeUI();
  }

  function drawPracticeUI() {
    const container = document.getElementById("page-container");
    const pr = STATE.practice;
    const q = pr.questions.find((x) => x.id === pr.selectedQid) || pr.questions[0];
    const gccOk = STATE.status && STATE.status.gcc && STATE.status.gcc.available;
    const overtime = pr.elapsedS > (q.time_limit_min || 30) * 60;

    const qOptions = pr.questions
      .map(
        (item) =>
          `<option value="${item.id}" ${item.id === q.id ? "selected" : ""}>[${esc(item.knowledge_point)}] ${esc(item.title)}（难度 ${item.difficulty}）</option>`
      )
      .join("");

    const tcRows = (q.testcases || [])
      .map(
        (tc, i) => `
        <tr>
          <td>${i + 1}</td>
          <td><pre class="mono-pre">${esc(tc.input)}</pre></td>
          <td><pre class="mono-pre">${esc(tc.expected)}</pre></td>
        </tr>`
      )
      .join("");

    const res = pr.lastResult;
    let compileStatusHtml = `<div class="muted-text">尚未提交编译。点击「开始作答」并编写 C11 代码后提交。</div>`;
    let errorListHtml = "";
    let testcaseStripHtml = "";

    if (pr.phase === "compiling") {
      compileStatusHtml = `<div class="tag">正在调用 gcc 编译并运行测试用例...</div>`;
    } else if (res) {
      if (!res.compile_ok) {
        compileStatusHtml = `<div class="tag tag-danger">编译失败 · 共 ${res.error_count} 个错误</div>`;
        errorListHtml = `<div class="error-list" id="p2-error-list">
          ${res.errors
            .map(
              (err) => `
              <div class="error-item" data-line="${err.line}">
                <strong>第 ${err.line} 行</strong> · <span class="tag tag-danger">${esc(err.label)}</span>
                <div style="margin-top:3px;word-break:break-word;">${esc(err.message)}</div>
              </div>`
            )
            .join("")}
        </div>`;
      } else {
        const allPass = res.total_cases > 0 && res.pass_cases === res.total_cases;
        compileStatusHtml = `<div class="tag tag-success">编译通过（警告 ${res.warnings.length} 条）</div>`;
        if (allPass) {
          testcaseStripHtml = `
            <div class="card testcase-strip" style="border-color:#B9DEC7;background:var(--success-bg);">
              <strong style="color:var(--success);">通过 ${res.pass_cases}/${res.total_cases}</strong>
              <span class="muted-text" style="margin-left:10px;">全部测试用例通过，可点击「完成并保存」写入记录。</span>
            </div>`;
        } else {
          const failedCases = (res.case_results || []).filter((c) => !c.passed);
          testcaseStripHtml = `
            <div class="card testcase-strip">
              <div style="display:flex;align-items:center;justify-content:space-between;">
                <strong style="color:var(--danger);">测试通过 ${res.pass_cases}/${res.total_cases}</strong>
                <span class="muted-text">以下为未通过测试用例详情</span>
              </div>
              <div class="case-grid">
                ${failedCases
                  .map(
                    (c) => `
                  <div class="case-card failed">
                    <div><strong>用例 #${c.seq}</strong> · ${esc(c.label || "逻辑错误")}</div>
                    <div style="margin-top:4px;">输入：<pre class="mono-pre">${esc(c.input)}</pre></div>
                    <div style="margin-top:4px;">期望：<pre class="mono-pre">${esc(c.expected)}</pre></div>
                    <div style="margin-top:4px;">实际：<pre class="mono-pre">${esc(c.actual)}</pre></div>
                  </div>`
                  )
                  .join("")}
              </div>
            </div>`;
        }
      }
    }

    const isPublicDemo = STATE.status && STATE.status.public_demo;
    const gccWarnHtml = gccOk
      ? ""
      : `<div class="warn-banner">
           <span>${
             isPublicDemo
               ? "当前为公网安全演示模式，为保障主机安全已禁用在线 gcc 代码执行。你可点击右侧「打开手动补录」录入作答，或浏览仪表盘、投入产出、成长轨迹与报告导出。"
               : "当前机器未检测到 gcc 编译器，在线编译不可用。可使用「手动补录」记录练习数据，不会影响其他分析模块。"
           }</span>
           <button class="btn btn-primary btn-sm" id="p2-open-manual">打开手动补录</button>
         </div>`;

    container.innerHTML = `
      ${gccWarnHtml}
      <div class="card" style="margin-bottom:12px;padding:12px 16px;">
        <div class="practice-header" style="margin-bottom:0;">
          <div class="practice-meta">
            <select id="p2-q-select" style="max-width:340px;">${qOptions}</select>
            <span class="practice-q-title">${esc(q.title)}</span>
            <span class="tag">${esc(q.knowledge_point)}</span>
            <span class="muted-text">${starsText(q.difficulty)}</span>
          </div>
          <div class="timer-box">
            <span class="muted-text">本次已用时 / 建议时限 ${q.time_limit_min || 30} 分钟</span>
            <span id="p2-timer" class="timer-value${overtime ? " overtime" : ""}">${formatDuration(pr.elapsedS)}</span>
          </div>
        </div>
      </div>

      <div class="practice-grid">
        <!-- Left 30%: Statement & Testcases -->
        <div class="card practice-pane">
          <div class="card-title">
            <span>题目描述</span>
            <span class="card-sub">${esc(q.source_note || "教材习题改编")}</span>
          </div>
          <div style="white-space:pre-wrap;margin-bottom:14px;">${esc(q.statement || "（导入题，题干待补充）")}</div>
          <div class="card-title" style="margin-top:auto;margin-bottom:8px;">测试用例（${(q.testcases || []).length} 组）</div>
          <div style="max-height:220px;overflow-y:auto;">
            <table class="data-table">
              <thead><tr><th>序号</th><th>输入</th><th>期望</th></tr></thead>
              <tbody>${tcRows || '<tr><td colspan="3" class="muted-text">暂无用例</td></tr>'}</tbody>
            </table>
          </div>
        </div>

        <!-- Center 45%: Editor -->
        <div class="card practice-pane" style="padding:12px;">
          <div class="card-title" style="margin-bottom:8px;flex-wrap:wrap;gap:6px;">
            <span>C11 代码编辑区</span>
            <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
              <label style="font-size:12px;font-weight:400;color:var(--secondary);display:inline-flex;align-items:center;gap:4px;cursor:pointer;">
                <input type="checkbox" id="p2-toggle-comments" ${pr.includeComments ? "checked" : ""} />
                <span>显示注释</span>
              </label>
              <button type="button" id="p2-btn-reset-tpl" class="btn btn-text btn-sm" title="恢复当前题目的初始代码骨架">重置骨架</button>
              <button type="button" id="p2-btn-ref-code" class="btn btn-outline btn-sm" title="查看参考代码将自动勾选「查阅资料」">查看参考代码</button>
            </div>
          </div>
          ${
            pr.versions.length
              ? `<div class="version-strip" id="p2-ver-strip">
                  <button class="version-pill ${pr.viewingVersionSeq == null ? "active" : ""}" data-vseq="live">当前编辑</button>
                  ${pr.versions
                    .map((v) => {
                      const ok = v.compile_ok && v.total_cases > 0 && v.pass_cases === v.total_cases;
                      const label = !v.compile_ok
                        ? `#${v.seq} 编译失败`
                        : ok
                        ? `#${v.seq} 通过 ${v.pass_cases}/${v.total_cases}`
                        : `#${v.seq} 用例 ${v.pass_cases}/${v.total_cases}`;
                      const active = pr.viewingVersionSeq === v.seq ? " active" : "";
                      return `<button class="version-pill ${ok ? "ok" : "fail"}${active}" data-vseq="${v.seq}">${esc(label)}</button>`;
                    })
                    .join("")}
                </div>`
              : ""
          }
          <div class="editor-shell has-status">
            <div id="p2-gutter" class="editor-gutter">1</div>
            <textarea id="p2-editor" class="editor-textarea" spellcheck="false" ${
              pr.viewingVersionSeq != null ? "readonly" : ""
            }>${esc(
              pr.viewingVersionSeq != null
                ? (pr.versions.find((x) => x.seq === pr.viewingVersionSeq) || {}).content || ""
                : pr.code
            )}</textarea>
          </div>
          <div id="p2-editor-status" class="editor-statusbar"></div>
        </div>

        <!-- Right 25%: Actions & Compile Status -->
        <div class="card practice-pane">
          <div class="card-title">
            <span>作答控制与诊断</span>
            <span class="card-sub">已提交 ${pr.versions.length} 次</span>
          </div>

          <div style="display:flex;flex-direction:column;gap:8px;margin-bottom:12px;">
            ${
              pr.phase === "idle"
                ? `<button id="p2-btn-start" class="btn btn-primary">开始作答并计时</button>`
                : `<button id="p2-btn-submit" class="btn btn-primary" ${pr.phase === "compiling" ? "disabled" : ""}>${
                    pr.phase === "compiling" ? "编译评测中..." : "提交编译与评测"
                  }</button>`
            }
            <button id="p2-btn-finish" class="btn btn-outline" ${
              pr.versions.length === 0 || pr.phase === "compiling" ? "disabled" : ""
            }>完成并保存记录</button>
            <button id="p2-btn-abandon" class="btn btn-text" ${
              pr.phase === "idle" ? "disabled" : ""
            }>放弃本次作答</button>
          </div>

          <label style="display:flex;align-items:center;gap:6px;font-size:12px;margin-bottom:12px;cursor:pointer;">
            <input type="checkbox" id="p2-consulted" ${pr.consulted ? "checked" : ""} />
            <span>本次查阅了资料（主观自报）</span>
          </label>

          <div style="border-top:1px solid var(--border);padding-top:10px;flex:1;">
            <div class="kpi-label" style="margin-bottom:6px;">最近一次编译状态</div>
            ${compileStatusHtml}
            ${errorListHtml}
          </div>
        </div>
      </div>

      ${testcaseStripHtml}
    `;

    // Bind events
    const qSelect = document.getElementById("p2-q-select");
    qSelect.addEventListener("change", () => {
      if (pr.phase !== "idle" && pr.versions.length > 0) {
        if (!confirm("切换题目将放弃当前未保存的作答进度，是否继续？")) {
          qSelect.value = String(pr.selectedQid);
          return;
        }
      }
      pr.selectedQid = parseInt(qSelect.value, 10);
      resetPracticeSession(false);
      drawPracticeUI();
    });

    const manualBtn = document.getElementById("p2-open-manual");
    if (manualBtn) {
      manualBtn.addEventListener("click", () => openManualEntryModal(q.id));
    }

    const editor = document.getElementById("p2-editor");
    const gutter = document.getElementById("p2-gutter");
    const statusEl = document.getElementById("p2-editor-status");
    updateEditorGutter(editor, gutter);
    updateEditorStatusBar(editor, statusEl);

    editor.addEventListener("input", () => {
      const selStart = editor.selectionStart;
      const selEnd = editor.selectionEnd;
      pr.code = editor.value;
      updateEditorGutter(editor, gutter);
      updateEditorStatusBar(editor, statusEl);
      if (pr.phase === "idle") {
        startPracticeTimer();
        drawPracticeUI();
        // Preserve exact cursor position instead of jumping to end
        const ed2 = document.getElementById("p2-editor");
        if (ed2) {
          ed2.focus();
          ed2.setSelectionRange(selStart, selEnd);
          updateEditorStatusBar(ed2, document.getElementById("p2-editor-status"));
        }
      }
    });
    editor.addEventListener("keyup", () => updateEditorStatusBar(editor, statusEl));
    editor.addEventListener("click", () => updateEditorStatusBar(editor, statusEl));
    editor.addEventListener("scroll", () => {
      gutter.scrollTop = editor.scrollTop;
    });
    editor.addEventListener("keydown", (e) => {
      if (pr.viewingVersionSeq != null) return;
      if (e.key === "Tab") {
        e.preventDefault();
        const start = editor.selectionStart;
        const end = editor.selectionEnd;
        editor.value = editor.value.substring(0, start) + "    " + editor.value.substring(end);
        editor.selectionStart = editor.selectionEnd = start + 4;
        pr.code = editor.value;
        updateEditorGutter(editor, gutter);
        updateEditorStatusBar(editor, statusEl);
      } else if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        if (pr.phase === "idle") startPracticeTimer();
        if (pr.phase !== "compiling") handlePracticeSubmit();
      } else if (e.key === "Enter" && !e.shiftKey && !e.altKey) {
        // Smart auto-indent preserving leading spaces (+4 after '{')
        e.preventDefault();
        const start = editor.selectionStart;
        const end = editor.selectionEnd;
        const before = editor.value.slice(0, start);
        const lineStart = before.lastIndexOf("\n") + 1;
        const currLine = before.slice(lineStart);
        const indentMatch = currLine.match(/^(\s*)/);
        let indent = indentMatch ? indentMatch[1] : "";
        if (currLine.trimEnd().endsWith("{")) indent += "    ";
        const insert = "\n" + indent;
        editor.value = before + insert + editor.value.slice(end);
        editor.selectionStart = editor.selectionEnd = start + insert.length;
        pr.code = editor.value;
        updateEditorGutter(editor, gutter);
        updateEditorStatusBar(editor, statusEl);
      }
    });

    document.getElementById("p2-toggle-comments").addEventListener("change", (e) => {
      const showCmt = e.target.checked;
      pr.includeComments = showCmt;
      try { localStorage.setItem("codetrail_tpl_comments", showCmt ? "1" : "0"); } catch (_) {}

      const tplWith = buildStarterTemplate(q, true);
      const tplWithout = buildStarterTemplate(q, false);

      if (showCmt) {
        if (pr.code.trim() === tplWithout.trim()) {
          pr.code = tplWith;
        } else if (pr.codeBackupWithComments != null) {
          pr.code = pr.codeBackupWithComments;
        }
        pr.codeBackupWithComments = null;
      } else {
        if (pr.code.trim() === tplWith.trim()) {
          pr.code = tplWithout;
        } else {
          pr.codeBackupWithComments = pr.code;
          pr.code = stripCCommentsKeepLayout(pr.code);
        }
      }

      if (pr.viewingVersionSeq == null) {
        editor.value = pr.code;
        updateEditorGutter(editor, gutter);
        updateEditorStatusBar(editor, statusEl);
      }
    });

    document.getElementById("p2-btn-reset-tpl").addEventListener("click", () => {
      if (!confirm("确认将编辑区恢复为本题的初始 C11 代码骨架？")) return;
      pr.viewingVersionSeq = null;
      pr.codeBackupWithComments = null;
      pr.code = buildStarterTemplate(q, pr.includeComments);
      drawPracticeUI();
      toast("已恢复本题初始代码骨架");
    });

    document.getElementById("p2-btn-ref-code").addEventListener("click", () => {
      const refCode = (q.reference_code || "").trim();
      if (!refCode) {
        toast("该题目暂未录入参考代码");
        return;
      }
      // Viewing reference code automatically marks 'consulted = true' for honest process tracking
      if (!pr.consulted) {
        pr.consulted = true;
        const consEl = document.getElementById("p2-consulted");
        if (consEl) consEl.checked = true;
        toast("已自动勾选「本次查阅了资料」");
      }
      const lines = refCode.replace(/\r\n/g, "\n").split("\n");
      const codeHtml = `<div class="diff-box" style="max-height:420px;">${lines
        .map(
          (ln, i) =>
            `<div class="diff-line ctx"><span class="diff-ln">${i + 1}</span><span class="diff-sign"> </span><span>${esc(ln)}</span></div>`
        )
        .join("")}</div>`;
      openModal(
        `参考实现对照 · ${q.title}`,
        `<div class="muted-text" style="margin-bottom:10px;">仅用于卡壳对照学习；本次作答已自动标记为「查阅了资料（主观自报/参考对照）」。</div>${codeHtml}`,
        `<button class="btn btn-primary" id="ref-close">关闭对照</button>`
      );
      document.getElementById("ref-close").onclick = closeModal;
    });

    const startBtn = document.getElementById("p2-btn-start");
    if (startBtn) {
      startBtn.addEventListener("click", () => {
        startPracticeTimer();
        drawPracticeUI();
      });
    }

    const submitBtn = document.getElementById("p2-btn-submit");
    if (submitBtn) {
      submitBtn.addEventListener("click", handlePracticeSubmit);
    }

    const finishBtn = document.getElementById("p2-btn-finish");
    if (finishBtn) {
      finishBtn.addEventListener("click", handlePracticeFinish);
    }

    const abandonBtn = document.getElementById("p2-btn-abandon");
    if (abandonBtn) {
      abandonBtn.addEventListener("click", () => {
        if (!confirm("确认放弃本次作答？本次记录将不会写入历史。")) return;
        resetPracticeSession(false);
        drawPracticeUI();
        toast("已放弃本次作答");
      });
    }

    document.getElementById("p2-consulted").addEventListener("change", (e) => {
      pr.consulted = e.target.checked;
    });

    container.querySelectorAll("#p2-ver-strip .version-pill").forEach((btn) => {
      btn.addEventListener("click", () => {
        const vseq = btn.dataset.vseq;
        pr.viewingVersionSeq = vseq === "live" ? null : parseInt(vseq, 10);
        drawPracticeUI();
      });
    });

    container.querySelectorAll("#p2-error-list .error-item").forEach((el) => {
      el.addEventListener("click", () => {
        const line = parseInt(el.dataset.line || "1", 10);
        if (pr.viewingVersionSeq != null) {
          pr.viewingVersionSeq = null;
          drawPracticeUI();
        }
        const ed = document.getElementById("p2-editor");
        if (ed) jumpEditorToLine(ed, line);
      });
    });
  }

  function startPracticeTimer() {
    const pr = STATE.practice;
    if (pr.phase !== "idle") return;
    pr.phase = "editing";
    pr.startTs = new Date().toISOString();
    pr.elapsedS = 0;
    pr.lastSubmitMs = Date.now();
    stopPracticeTimer();
    pr.timerId = setInterval(() => {
      pr.elapsedS += 1;
      const el = document.getElementById("p2-timer");
      if (el) {
        el.textContent = formatDuration(pr.elapsedS);
        const q = pr.questions.find((x) => x.id === pr.selectedQid);
        if (q && pr.elapsedS > (q.time_limit_min || 30) * 60) {
          el.classList.add("overtime");
        }
      }
    }, 1000);
  }

  async function handlePracticeSubmit() {
    const pr = STATE.practice;
    if (pr.phase === "compiling") return;
    pr.viewingVersionSeq = null;
    if (pr.phase === "idle") startPracticeTimer();

    pr.phase = "compiling";
    drawPracticeUI();

    const nowMs = Date.now();
    const gapS = pr.lastSubmitMs ? Math.max(1, Math.round((nowMs - pr.lastSubmitMs) / 1000)) : 1;
    pr.lastSubmitMs = nowMs;

    try {
      const res = await api("/api/practice/compile", {
        method: "POST",
        body: JSON.stringify({ question_id: pr.selectedQid, code: pr.code }),
      });
      pr.lastResult = res;
      pr.versions.push({
        seq: pr.versions.length + 1,
        ts: res.ts,
        content: pr.code,
        lines: res.static_stats ? res.static_stats.lines : 0,
        comment_lines: res.static_stats ? res.static_stats.comment_lines : 0,
        compile_ok: res.compile_ok ? 1 : 0,
        error_count: res.error_count || 0,
        error_types: res.error_types || [],
        pass_cases: res.pass_cases || 0,
        total_cases: res.total_cases || 0,
        gap_s: gapS,
      });

      if (!res.compile_ok) {
        pr.phase = "compile_failed";
      } else if (res.total_cases > 0 && res.pass_cases === res.total_cases) {
        pr.phase = "passed";
      } else {
        pr.phase = "tests_failed";
      }
      drawPracticeUI();
    } catch (e) {
      pr.phase = "editing";
      drawPracticeUI();
      toast("提交失败：" + e.message, "error");
    }
  }

  async function handlePracticeFinish() {
    const pr = STATE.practice;
    if (pr.versions.length === 0) return;
    stopPracticeTimer();
    const durS = Math.max(1, pr.elapsedS);
    try {
      const res = await api("/api/sessions/finish", {
        method: "POST",
        body: JSON.stringify({
          question_id: pr.selectedQid,
          start_ts: pr.startTs || new Date().toISOString(),
          end_ts: new Date().toISOString(),
          duration_s: durS,
          consulted: pr.consulted ? 1 : 0,
          abandoned: 0,
          versions: pr.versions,
        }),
      });
      pr.phase = "finished";
      await refreshStatus();
      toast(`作答已落库（最高通过率 ${formatPct(res.best_pass_rate)}），统计已更新`, "success");
      resetPracticeSession(false);
      drawPracticeUI();
    } catch (e) {
      toast("保存失败：" + e.message, "error");
    }
  }

  // ---------- S3 Manual Entry Modal (§3.1 & TC01) ----------

  async function openManualEntryModal(preselectQid) {
    const qRes = await api("/api/questions?" + cq());
    const questions = qRes.items || [];
    const errLabels = (STATE.status && STATE.status.error_labels) || [];

    openModal(
      "手动补录作答记录（S3）",
      `
      <div class="form-field">
        <label>题目</label>
        <select id="man-qid">
          ${questions
            .map(
              (q) =>
                `<option value="${q.id}" ${q.id === preselectQid ? "selected" : ""}>[${esc(q.knowledge_point)}] ${esc(q.title)}（难度 ${q.difficulty}）</option>`
            )
            .join("")}
        </select>
      </div>
      <div class="form-row-2">
        <div class="form-field">
          <label>作答耗时（分钟）</label>
          <input type="number" id="man-min" min="0" step="0.5" value="20" />
        </div>
        <div class="form-field">
          <label>通过率（0 到 1）</label>
          <input type="number" id="man-pass" min="0" max="1" step="0.1" value="1" />
        </div>
      </div>
      <div class="form-row-2">
        <div class="form-field">
          <label>提交次数</label>
          <input type="number" id="man-sub" min="1" step="1" value="2" />
        </div>
        <div class="form-field">
          <label>是否查阅资料（主观自报）</label>
          <select id="man-cons">
            <option value="0">否</option>
            <option value="1">是（主观自报）</option>
          </select>
        </div>
      </div>
      <div class="form-field">
        <label>主要错误标签（可多选，可选）</label>
        <div style="display:flex;flex-wrap:wrap;gap:6px;">
          ${errLabels
            .map(
              (lb) =>
                `<label class="kp-chip"><input type="checkbox" class="man-err" value="${esc(lb)}" />${esc(lb)}</label>`
            )
            .join("")}
        </div>
      </div>
      `,
      `
      <button class="btn btn-outline" id="man-cancel">取消</button>
      <button class="btn btn-primary" id="man-save">保存记录</button>
      `
    );

    document.getElementById("man-cancel").onclick = closeModal;
    document.getElementById("man-save").onclick = async () => {
      const qid = parseInt(document.getElementById("man-qid").value, 10);
      const durMin = parseFloat(document.getElementById("man-min").value || "0");
      const passRate = parseFloat(document.getElementById("man-pass").value || "0");
      const subCnt = parseInt(document.getElementById("man-sub").value || "1", 10);
      const consulted = parseInt(document.getElementById("man-cons").value, 10);
      const errorTypes = Array.from(document.querySelectorAll(".man-err:checked")).map((el) => el.value);
      try {
        await api("/api/sessions/manual", {
          method: "POST",
          body: JSON.stringify({
            question_id: qid,
            duration_min: durMin,
            pass_rate: passRate,
            submit_count: subCnt,
            consulted,
            error_types: errorTypes,
          }),
        });
        await refreshStatus();
        closeModal();
        toast("手动补录已保存", "success");
        renderCurrentRoute();
      } catch (e) {
        toast("补录失败：" + e.message, "error");
      }
    };
  }

  // ---------- P3: Records List (§4.1.4 & §7.4) ----------

  let _recordsReqSeq = 0;

  async function renderRecords() {
    const reqId = ++_recordsReqSeq;
    const container = document.getElementById("page-container");
    const r = STATE.records;
    const qs = new URLSearchParams({
      course_id: STATE.courseId || "data_structures",
      sort_by: r.sortBy,
      sort_order: r.sortOrder,
      page: String(r.page),
      page_size: "20",
    });
    if (r.kp) qs.set("knowledge_point", r.kp);
    if (r.difficulty) qs.set("difficulty", r.difficulty);
    if (r.dateFrom) qs.set("date_from", r.dateFrom);
    if (r.dateTo) qs.set("date_to", r.dateTo);
    if (r.onlySample) qs.set("only_sample", "true");

    const data = await api("/api/sessions?" + qs.toString());
    if (reqId !== _recordsReqSeq || STATE.currentPage !== "records") return;
    const kps = (STATE.status && STATE.status.knowledge_points) || [];

    const sortArrow = (col) =>
      r.sortBy === col ? (r.sortOrder === "asc" ? " ↑" : " ↓") : "";

    const rowsHtml = data.items.length
      ? data.items
          .map(
            (item) => `
            <tr class="${item.zero_duration_anomaly ? "row-anomaly" : ""}">
              <td>${esc((item.start_ts || "").slice(0, 16).replace("T", " "))}</td>
              <td>
                ${esc(item.question_title)}
                ${item.is_sample ? '<span class="tag tag-sample" style="margin-left:4px;">示例</span>' : ""}
              </td>
              <td><span class="tag">${esc(item.knowledge_point)}</span></td>
              <td>${starsText(item.difficulty)}</td>
              <td>${item.zero_duration_anomaly ? "00:00（异常）" : formatDuration(item.duration_s)}</td>
              <td>${formatPct(item.best_pass_rate)}</td>
              <td>${item.submit_count}</td>
              <td>${item.consulted ? "是（主观自报）" : "否"}</td>
              <td style="white-space:nowrap;">
                <button class="btn btn-text btn-sm rec-replay" data-id="${item.id}">过程回放</button>
                <button class="btn btn-text btn-sm rec-edit" data-id="${item.id}">编辑</button>
                <button class="btn btn-text btn-sm rec-del" style="color:var(--danger);" data-id="${item.id}">删除</button>
              </td>
            </tr>`
          )
          .join("")
      : `<tr><td colspan="9"><div class="empty-state">还没有作答记录，去作答页做一道题，或载入示例数据</div></td></tr>`;

    container.innerHTML = `
      <div class="card">
        <div class="toolbar">
          <div class="toolbar-group">
            <select id="rec-kp">
              <option value="">全部知识点</option>
              ${kps.map((k) => `<option value="${esc(k)}" ${r.kp === k ? "selected" : ""}>${esc(k)}</option>`).join("")}
            </select>
            <select id="rec-diff">
              <option value="">全部难度</option>
              ${[1, 2, 3, 4, 5].map((d) => `<option value="${d}" ${String(r.difficulty) === String(d) ? "selected" : ""}>难度 ${d}</option>`).join("")}
            </select>
            <input type="date" id="rec-from" value="${esc(r.dateFrom)}" title="开始日期" />
            <span class="muted-text">至</span>
            <input type="date" id="rec-to" value="${esc(r.dateTo)}" title="结束日期" />
            <label style="display:inline-flex;align-items:center;gap:4px;font-size:12px;cursor:pointer;">
              <input type="checkbox" id="rec-only-sample" ${r.onlySample ? "checked" : ""} />
              <span>只看示例数据</span>
            </label>
          </div>
          <div class="toolbar-group">
            <button id="rec-manual" class="btn btn-primary btn-sm">手动补录</button>
            <button id="rec-import" class="btn btn-outline btn-sm">导入 JSON</button>
            <button id="rec-export" class="btn btn-outline btn-sm">导出 JSON</button>
          </div>
        </div>

        <div class="table-wrap">
          <table class="data-table">
            <thead>
              <tr>
                <th class="sortable" data-sort="start_ts">时间${sortArrow("start_ts")}</th>
                <th>题目</th>
                <th>知识点</th>
                <th>难度</th>
                <th class="sortable" data-sort="duration_s">耗时${sortArrow("duration_s")}</th>
                <th class="sortable" data-sort="best_pass_rate">通过率${sortArrow("best_pass_rate")}</th>
                <th>提交次数</th>
                <th>是否查阅</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody>${rowsHtml}</tbody>
          </table>
        </div>

        <div class="pagination">
          <span>共 ${data.total} 条记录 · 第 ${data.page} / ${data.total_pages} 页</span>
          <div style="display:flex;gap:6px;">
            <button id="rec-prev" class="btn btn-outline btn-sm" ${data.page <= 1 ? "disabled" : ""}>上一页</button>
            <button id="rec-next" class="btn btn-outline btn-sm" ${data.page >= data.total_pages ? "disabled" : ""}>下一页</button>
          </div>
        </div>
      </div>
    `;

    // Bind filters
    const applyFilter = () => {
      r.kp = document.getElementById("rec-kp").value;
      r.difficulty = document.getElementById("rec-diff").value;
      r.dateFrom = document.getElementById("rec-from").value;
      r.dateTo = document.getElementById("rec-to").value;
      r.onlySample = document.getElementById("rec-only-sample").checked;
      r.page = 1;
      renderRecords();
    };
    ["rec-kp", "rec-diff", "rec-from", "rec-to", "rec-only-sample"].forEach((id) => {
      document.getElementById(id).addEventListener("change", applyFilter);
    });

    container.querySelectorAll("th.sortable").forEach((th) => {
      th.addEventListener("click", () => {
        const col = th.dataset.sort;
        if (r.sortBy === col) {
          r.sortOrder = r.sortOrder === "asc" ? "desc" : "asc";
        } else {
          r.sortBy = col;
          r.sortOrder = "desc";
        }
        renderRecords();
      });
    });

    document.getElementById("rec-prev").onclick = () => {
      if (r.page > 1) {
        r.page--;
        renderRecords();
      }
    };
    document.getElementById("rec-next").onclick = () => {
      if (r.page < data.total_pages) {
        r.page++;
        renderRecords();
      }
    };
    document.getElementById("rec-manual").onclick = () => openManualEntryModal(null);
    document.getElementById("rec-import").onclick = triggerGlobalImport;
    document.getElementById("rec-export").onclick = async () => {
      try {
        const exp = await api("/api/sessions/export?" + cq());
        const blob = new Blob([JSON.stringify(exp, null, 2)], { type: "application/json" });
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = "codetrail-sessions.json";
        a.click();
        URL.revokeObjectURL(url);
        toast("已导出 JSON 文件", "success");
      } catch (e) {
        toast("导出失败：" + e.message, "error");
      }
    };

    // Replay, Edit & Delete
    container.querySelectorAll(".rec-replay").forEach((btn) => {
      btn.addEventListener("click", () => {
        openSessionReplayDrawer(parseInt(btn.dataset.id, 10));
      });
    });

    container.querySelectorAll(".rec-edit").forEach((btn) => {
      btn.addEventListener("click", () => {
        const item = data.items.find((x) => x.id === parseInt(btn.dataset.id, 10));
        if (!item) return;
        openModal(
          `编辑记录 · ${item.question_title}`,
          `
          <div class="form-row-2">
            <div class="form-field">
              <label>耗时（秒）</label>
              <input type="number" id="ed-dur" min="0" value="${item.duration_s}" />
            </div>
            <div class="form-field">
              <label>通过率（0–1）</label>
              <input type="number" id="ed-pass" min="0" max="1" step="0.05" value="${item.best_pass_rate}" />
            </div>
          </div>
          <div class="form-row-2">
            <div class="form-field">
              <label>提交次数</label>
              <input type="number" id="ed-sub" min="0" value="${item.submit_count}" />
            </div>
            <div class="form-field">
              <label>是否查阅资料（主观自报）</label>
              <select id="ed-cons">
                <option value="0" ${item.consulted ? "" : "selected"}>否</option>
                <option value="1" ${item.consulted ? "selected" : ""}>是</option>
              </select>
            </div>
          </div>
          `,
          `
          <button class="btn btn-outline" id="ed-cancel">取消</button>
          <button class="btn btn-primary" id="ed-save">保存修改</button>
          `
        );
        document.getElementById("ed-cancel").onclick = closeModal;
        document.getElementById("ed-save").onclick = async () => {
          try {
            await api(`/api/sessions/${item.id}`, {
              method: "PUT",
              body: JSON.stringify({
                duration_s: parseInt(document.getElementById("ed-dur").value, 10),
                best_pass_rate: parseFloat(document.getElementById("ed-pass").value),
                submit_count: parseInt(document.getElementById("ed-sub").value, 10),
                consulted: parseInt(document.getElementById("ed-cons").value, 10),
              }),
            });
            closeModal();
            toast("记录已更新", "success");
            renderRecords();
          } catch (e) {
            toast("更新失败：" + e.message, "error");
          }
        };
      });
    });

    container.querySelectorAll(".rec-del").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const sid = parseInt(btn.dataset.id, 10);
        if (!confirm("确认删除该作答记录？其关联的所有代码提交版本将一并删除。")) return;
        try {
          await api(`/api/sessions/${sid}`, { method: "DELETE" });
          await refreshStatus();
          toast("记录已删除", "success");
          renderRecords();
        } catch (e) {
          toast("删除失败：" + e.message, "error");
        }
      });
    });
  }

  // ---------- P4: Input-Output Quadrants & Marginal Benefit (§4.4 & §7.5) ----------

  function buildIoOption(ioData, palette, showInflection, showQuadrants, isCompactReport) {
    const isPhone = !isCompactReport && window.innerWidth <= 640;
    const isNarrow = isCompactReport || isPhone;
    const kpColors = palette.kp_colors;
    const byKp = {};
    (ioData.points || []).forEach((pt) => {
      if (!byKp[pt.knowledge_point]) byKp[pt.knowledge_point] = [];
      byKp[pt.knowledge_point].push(pt);
    });

    const series = Object.keys(byKp).map((kp) => ({
      name: kp,
      type: "scatter",
      symbolSize: isNarrow ? 9 : 13,
      itemStyle: {
        color: kpColors[kp] || "#2F3B4A",
        opacity: 0.92,
        borderColor: "#FFFFFF",
        borderWidth: 1.5,
      },
      emphasis: {
        scale: 1.35,
        itemStyle: { borderColor: "#1F2731", borderWidth: 2 },
      },
      data: byKp[kp].map((pt) => ({
        value: [pt.time_min, pt.pass_rate],
        meta: pt,
      })),
    }));

    const medT = ioData.median_time_min;
    const medP = ioData.median_pass_rate;
    const maxT = Math.max(10, ioData.max_time_min || 10);

    const markLineData = [
      {
        xAxis: medT,
        lineStyle: { color: "#8E9CAB", type: "dashed", width: 1.4 },
        label: {
          show: true,
          position: "end",
          distance: isPhone ? 6 : 8,
          formatter: isPhone ? `中位 ${medT}分` : `耗时中位数 ${medT} 分钟`,
          color: "#2F3B4A",
          fontSize: isPhone ? 10 : isCompactReport ? 10.5 : 12,
          fontWeight: 600,
          backgroundColor: "#F1F4F8",
          borderColor: "#CBD4DF",
          borderWidth: 1,
          borderRadius: 4,
          padding: isPhone ? [2, 5] : [3, 8],
        },
      },
      {
        yAxis: medP,
        lineStyle: { color: "#8E9CAB", type: "dashed", width: 1.4 },
        label: {
          show: true,
          position: "insideEndTop",
          distance: [0, 6],
          formatter: `通过率中位数 ${(medP * 100).toFixed(0)}%`,
          color: "#2F3B4A",
          fontSize: isCompactReport ? 10.5 : 12,
          fontWeight: 600,
          backgroundColor: "rgba(255, 255, 255, 0.94)",
          borderColor: "#CBD4DF",
          borderWidth: 1,
          borderRadius: 4,
          padding: [3, 8],
        },
      },
    ];

    if (showInflection && ioData.marginal_curves && ioData.marginal_curves.length) {
      const sortedCurves = ioData.marginal_curves
        .slice()
        .sort((a, b) => a.inflection_min - b.inflection_min);

      const inflectionMarkers = [];

      sortedCurves.forEach((mc) => {
        const col = kpColors[mc.knowledge_point] || "#6B7B8C";
        series.push({
          name: `${mc.knowledge_point} 边际拟合`,
          type: "line",
          showSymbol: false,
          smooth: true,
          lineStyle: { color: col, width: 1.6, type: "dotted", opacity: 0.78 },
          data: mc.curve_points,
          tooltip: { show: false },
          silent: true,
        });

        // Draw clean dashed vertical guide line WITHOUT overlapping rotated text
        markLineData.push({
          xAxis: mc.inflection_min,
          lineStyle: { color: col, type: "dashed", width: 1.1, opacity: 0.45 },
          label: { show: false },
        });

        // Compute y on fitted curve at t = inflection_min
        const pAtInflect = Math.max(
          0.08,
          Math.min(0.95, mc.a * Math.log(Math.max(0.5, mc.inflection_min)) + mc.b)
        );
        inflectionMarkers.push({
          name: mc.knowledge_point,
          value: [mc.inflection_min, Number(pAtInflect.toFixed(4))],
          mc,
          col,
        });
      });

      // Deterministic pixel-space collision solver so inflection labels NEVER overlap
      const estPlotW = isCompactReport ? 620 : isNarrow ? 300 : 1050;
      const estPlotH = isCompactReport ? 220 : isNarrow ? 260 : 500;
      const boxW = isCompactReport ? 118 : isNarrow ? 96 : 138;
      const minGapY = isCompactReport ? 24 : isNarrow ? 24 : 34;

      const placed = inflectionMarkers
        .map((item, origIdx) => {
          const px = (item.value[0] / Math.ceil(maxT)) * estPlotW;
          const py = (1.0 - item.value[1] / 1.06) * estPlotH;
          return { item, origIdx, px, py, labelX: px + 16, labelY: py };
        })
        .sort((a, b) => a.py - b.py); // top to bottom in pixels

      // Iteratively push overlapping boxes apart vertically
      for (let pass = 0; pass < 8; pass++) {
        for (let i = 0; i < placed.length; i++) {
          for (let j = i + 1; j < placed.length; j++) {
            const a = placed[i];
            const b = placed[j];
            const horizOverlap = Math.abs(a.labelX - b.labelX) < boxW;
            const vertDist = b.labelY - a.labelY;
            if (horizOverlap && vertDist < minGapY) {
              const push = (minGapY - vertDist) / 2 + 1;
              a.labelY -= push;
              b.labelY += push;
            }
          }
        }
        // Keep inside vertical plot bounds
        placed.forEach((p) => {
          p.labelY = Math.max(16, Math.min(estPlotH - 18, p.labelY));
        });
      }

      const finalMarkers = placed.map((p) => {
        const dy = Math.round(p.labelY - p.py);
        const dx = Math.abs(dy) > 6 ? 26 : 12;
        return {
          name: p.item.name,
          value: p.item.value,
          mc: p.item.mc,
          itemStyle: {
            color: p.item.col,
            borderColor: "#FFFFFF",
            borderWidth: 2,
          },
          label: {
            color: p.item.col,
            borderColor: p.item.col,
            offset: [dx, dy],
          },
        };
      });

      series.push({
        name: "边际收益拐点",
        type: "scatter",
        symbol: "diamond",
        symbolSize: isCompactReport ? 9 : 12,
        z: 10,
        data: finalMarkers,
        label: {
          show: true,
          position: "right",
          formatter: (p) => {
            const m = p.data && p.data.mc;
            return m ? `${m.knowledge_point} 拐点 ${m.inflection_min}分` : "";
          },
          fontSize: isCompactReport ? 10 : 12,
          fontWeight: 600,
          backgroundColor: "rgba(255, 255, 255, 0.96)",
          borderWidth: 1,
          borderRadius: 4,
          padding: [3, 7],
        },
        labelLine: {
          show: true,
          lineStyle: { color: "#8E9CAB", width: 1 },
        },
        tooltip: {
          trigger: "item",
          formatter: (p) => {
            const m = p.data && p.data.mc;
            if (!m) return "";
            return `<strong>${esc(m.knowledge_point)} · 边际收益拐点</strong><br/>${esc(m.label)}<br/>拟合斜率 a = ${m.a}（仅供参考）`;
          },
        },
      });
    }

    series.push({
      name: "基准分割",
      type: "scatter",
      silent: true,
      data: [],
      markLine: {
        silent: true,
        animation: false,
        symbol: "none",
        data: markLineData,
      },
    });

    const qc = ioData.quadrant_counts || { 高效区: 0, 深耕区: 0, 卡点区: 0, 敷衍区: 0 };
    const qFont = isNarrow ? 10 : 12.5;
    const qLineH = isNarrow ? 14 : 18;
    const graphics = showQuadrants
      ? [
          {
            type: "text",
            left: isPhone ? 46 : isCompactReport ? 58 : 78,
            top: isPhone ? 46 : isCompactReport ? 46 : 62,
            z: 2,
            style: {
              text: isPhone ? `高效区（${qc["高效区"]}）` : `高效区（${qc["高效区"]}）\n已掌握，可提速或跳过`,
              fill: "#2E7D4F",
              fontWeight: 600,
              fontSize: qFont,
              lineHeight: qLineH,
              backgroundColor: "rgba(255,255,255,0.88)",
              borderColor: "#D6E8DD",
              borderWidth: 1,
              borderRadius: 4,
              padding: isPhone ? [3, 6] : [5, 9],
            },
          },
          {
            type: "text",
            right: isPhone ? 16 : isCompactReport ? 28 : 44,
            top: isPhone ? 46 : isCompactReport ? 46 : 62,
            z: 2,
            style: {
              text: isPhone ? `深耕区（${qc["深耕区"]}）` : `深耕区（${qc["深耕区"]}）\n难题做对了，投入值得`,
              fill: "#2F3B4A",
              fontWeight: 600,
              fontSize: qFont,
              lineHeight: qLineH,
              textAlign: "right",
              backgroundColor: "rgba(255,255,255,0.88)",
              borderColor: "#DCE3EB",
              borderWidth: 1,
              borderRadius: 4,
              padding: isPhone ? [3, 6] : [5, 9],
            },
          },
          {
            type: "text",
            left: isPhone ? 46 : isCompactReport ? 58 : 78,
            bottom: isPhone ? 46 : isCompactReport ? 52 : 68,
            z: 2,
            style: {
              text: isPhone ? `敷衍区（${qc["敷衍区"]}）` : `敷衍区（${qc["敷衍区"]}）\n动手过快且未通过`,
              fill: "#5E6E7F",
              fontWeight: 600,
              fontSize: qFont,
              lineHeight: qLineH,
              backgroundColor: "rgba(255,255,255,0.88)",
              borderColor: "#E3E7EC",
              borderWidth: 1,
              borderRadius: 4,
              padding: isPhone ? [3, 6] : [5, 9],
            },
          },
          {
            type: "text",
            right: isPhone ? 16 : isCompactReport ? 28 : 44,
            bottom: isPhone ? 46 : isCompactReport ? 52 : 68,
            z: 2,
            style: {
              text: isPhone ? `卡点区（${qc["卡点区"]}）` : `卡点区（${qc["卡点区"]}）\n投入大收效小，需换方法`,
              fill: "#B4232A",
              fontWeight: 600,
              fontSize: qFont,
              lineHeight: qLineH,
              textAlign: "right",
              backgroundColor: "rgba(255,255,255,0.92)",
              borderColor: "#EBC5C8",
              borderWidth: 1,
              borderRadius: 4,
              padding: isPhone ? [3, 6] : [5, 9],
            },
          },
        ]
      : [];

    return {
      tooltip: {
        trigger: "item",
        backgroundColor: "rgba(255,255,255,0.96)",
        borderColor: "#CBD4DF",
        textStyle: { color: "#1F2731", fontSize: 12.5 },
        formatter: (params) => {
          if (params.data && params.data.mc) {
            const m = params.data.mc;
            return `<strong>${esc(m.knowledge_point)} · 边际收益拐点</strong><br/>${esc(m.label)}<br/>拟合斜率 a = ${m.a}（仅供参考）`;
          }
          const m = params.data && params.data.meta;
          if (!m) return "";
          return (
            `<strong>${esc(m.question_title)}</strong><br/>` +
            `知识点：${esc(m.knowledge_point)} · 难度 ${m.difficulty}<br/>` +
            `耗时：${m.time_min} 分钟 · 提交 ${m.submit_count} 次<br/>` +
            `通过率：${formatPct(m.pass_rate)} · 象限：${esc(m.quadrant)}`
          );
        },
      },
      legend: isCompactReport
        ? {
            top: 0,
            right: 8,
            data: Object.keys(byKp),
            textStyle: { fontSize: 11, color: "#2F3B4A" },
          }
        : { show: false },
      grid: {
        left: isPhone ? 40 : isCompactReport ? 52 : 66,
        right: isPhone ? 14 : isCompactReport ? 24 : 36,
        top: isPhone ? 42 : isCompactReport ? 42 : 52,
        bottom: isPhone ? 44 : isCompactReport ? 44 : 56,
      },
      xAxis: {
        name: "单次作答耗时（分钟）",
        nameLocation: "middle",
        nameGap: 34,
        nameTextStyle: { color: "#2F3B4A", fontSize: isCompactReport ? 11.5 : 13, fontWeight: 600 },
        type: "value",
        min: 0,
        max: Math.ceil(maxT),
        axisLabel: { color: "#4A5969", fontSize: isCompactReport ? 11 : 12 },
        splitLine: { lineStyle: { color: "#EEF2F6" } },
      },
      yAxis: {
        name: isPhone ? "通过率" : "通过率（0–1）",
        nameGap: isPhone ? 12 : 14,
        nameTextStyle: { color: "#2F3B4A", fontSize: isPhone ? 10.5 : isCompactReport ? 11.5 : 13, fontWeight: 600 },
        type: "value",
        min: 0,
        max: 1.06,
        interval: 0.2,
        axisLabel: {
          color: "#4A5969",
          fontSize: isCompactReport ? 11 : 12,
          formatter: (v) => (v <= 1.0 ? v.toFixed(1) : ""),
        },
        splitLine: { lineStyle: { color: "#EEF2F6" } },
      },
      graphic: graphics,
      series,
    };
  }

  function calcMedian(nums) {
    if (!nums.length) return 0;
    const sorted = nums.slice().sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  }

  function filterIoDataLocally(fullData, selectedKps) {
    const allowed = new Set(selectedKps || []);
    const pts = (fullData.points || []).filter((p) => allowed.has(p.knowledge_point));
    if (!pts.length) {
      return {
        points: [],
        median_time_min: 0,
        median_pass_rate: 0,
        max_time_min: 10,
        quadrant_counts: { 高效区: 0, 深耕区: 0, 卡点区: 0, 敷衍区: 0 },
        marginal_curves: [],
        marginal_empty_reason: "样本不足，暂不计算拐点",
        blackholes: [],
      };
    }

    const times = pts.map((p) => p.time_min);
    const passes = pts.map((p) => p.pass_rate);
    const medT = Number(calcMedian(times).toFixed(2));
    const medP = Number(calcMedian(passes).toFixed(4));
    const maxT = Number((Math.max.apply(null, times) * 1.1).toFixed(2));

    const qc = { 高效区: 0, 深耕区: 0, 卡点区: 0, 敷衍区: 0 };
    const scopedPts = pts.map((p) => {
      let q = "敷衍区";
      if (p.time_min <= medT && p.pass_rate >= medP) q = "高效区";
      else if (p.time_min > medT && p.pass_rate >= medP) q = "深耕区";
      else if (p.time_min > medT && p.pass_rate < medP) q = "卡点区";
      qc[q] += 1;
      return { ...p, quadrant: q };
    });

    const curves = (fullData.marginal_curves || []).filter((c) => allowed.has(c.knowledge_point));
    const bhs = (fullData.blackholes || []).filter((b) => allowed.has(b.knowledge_point));

    return {
      points: scopedPts,
      median_time_min: medT,
      median_pass_rate: medP,
      max_time_min: maxT,
      quadrant_counts: qc,
      marginal_curves: curves,
      marginal_empty_reason: curves.length ? null : "样本不足，暂不计算拐点",
      blackholes: bhs,
    };
  }

  async function renderIO() {
    const container = document.getElementById("page-container");
    const st = STATE.status;
    const allKps = st.knowledge_points;
    if (!STATE.io.selectedKps) {
      STATE.io.selectedKps = allKps.length ? [allKps[0]] : [];
    }

    container.innerHTML = `<div class="empty-state">正在加载投入产出分析...</div>`;
    // Fetch full dataset ONCE on page entry; subsequent filter/toggle clicks run locally in <1ms
    const fullIoData = await api("/api/io-analysis?" + cq());

    const kpChips = allKps
      .map((kp) => {
        const checked = STATE.io.selectedKps.includes(kp) ? "checked" : "";
        const col = st.palette.kp_colors[kp] || "#2F3B4A";
        return `
          <label class="kp-chip">
            <input type="checkbox" class="io-kp-cb" value="${esc(kp)}" ${checked} />
            <span class="kp-dot" style="background:${col};"></span>
            <span>${esc(kp)}</span>
          </label>`;
      })
      .join("");

    container.innerHTML = `
      <div class="card" style="margin-bottom:16px;">
        <div class="toolbar">
          <div class="kp-filter-bar">
            ${kpChips}
            <button type="button" id="io-select-all" class="btn btn-text btn-sm">全选</button>
            <button type="button" id="io-clear-all" class="btn btn-text btn-sm">清空</button>
          </div>
          <div class="toolbar-group">
            <label style="font-size:12px;display:inline-flex;align-items:center;gap:4px;cursor:pointer;">
              <input type="checkbox" id="io-toggle-inflect" ${STATE.io.showInflection ? "checked" : ""} />
              <span>显示拐点线</span>
            </label>
            <label style="font-size:12px;display:inline-flex;align-items:center;gap:4px;cursor:pointer;">
              <input type="checkbox" id="io-toggle-quad" ${STATE.io.showQuadrants ? "checked" : ""} />
              <span>显示象限标注</span>
            </label>
          </div>
        </div>

        <div style="position:relative;">
          <div id="io-scatter-chart" class="io-chart-container"></div>
          <div id="io-scatter-empty" class="radar-empty-overlay hidden">
            <div class="radar-empty-pill">当前筛选条件下暂无有效耗时作答数据</div>
          </div>
        </div>

        <div style="margin-top:10px;padding-top:10px;border-top:1px solid var(--border);">
          <div class="kpi-label">边际效益拐点分析（对数模型 p = a·ln(t) + b，阈值 dp/dt &lt; 0.02）</div>
          <div id="io-marginal-box"></div>
        </div>
      </div>

      <div class="card">
        <div class="card-title">
          <span>时间黑洞清单（Top 5）</span>
          <span class="card-sub">筛选条件：耗时 &gt; 同知识点中位数 × 2 且 通过率 &lt; 50%</span>
        </div>
        <div class="table-wrap">
          <table class="data-table">
            <thead>
              <tr><th>题目</th><th>知识点</th><th>耗时</th><th>通过率</th><th>归因（含前置依赖链）</th><th>溯源</th></tr>
            </thead>
            <tbody id="io-bh-tbody"></tbody>
          </table>
        </div>
      </div>
    `;

    // Initialize ONE persistent ECharts instance for this page (zero recreate / zero leak)
    const chartDom = document.getElementById("io-scatter-chart");
    const emptyOverlay = document.getElementById("io-scatter-empty");
    const marginalBox = document.getElementById("io-marginal-box");
    const bhTbody = document.getElementById("io-bh-tbody");
    const ioChart = initChart(chartDom);

    if (ioChart) {
      ioChart.on("click", (params) => {
        const m = params && params.data && params.data.meta;
        if (m && m.session_id) {
          hideTooltipsReliably();
          openSessionReplayDrawer(m.session_id);
        }
      });
    }

    function updateIoView() {
      const ioData = filterIoDataLocally(fullIoData, STATE.io.selectedKps);

      if (ioData.points && ioData.points.length) {
        emptyOverlay.classList.add("hidden");
        if (ioChart) {
          const opt = buildIoOption(ioData, st.palette, STATE.io.showInflection, STATE.io.showQuadrants);
          opt.animation = false;
          ioChart.setOption(opt, true);
        }
      } else {
        emptyOverlay.classList.remove("hidden");
        if (ioChart) ioChart.clear();
      }

      marginalBox.innerHTML =
        ioData.marginal_curves && ioData.marginal_curves.length
          ? `<div class="marginal-grid">${ioData.marginal_curves
              .map((m) => {
                const col = st.palette.kp_colors[m.knowledge_point] || "#2F3B4A";
                return `<div class="marginal-pill"><span class="kp-dot" style="background:${col};flex-shrink:0;"></span><span>${esc(m.label)}（a=${m.a}，仅供参考）</span></div>`;
              })
              .join("")}</div>`
          : `<div class="muted-text" id="io-marginal-empty">${esc(ioData.marginal_empty_reason || "样本不足，暂不计算拐点")}</div>`;

      bhTbody.innerHTML =
        ioData.blackholes && ioData.blackholes.length
          ? ioData.blackholes
              .map(
                (bh) => `
                <tr>
                  <td>${esc(bh.question_title)}</td>
                  <td><span class="tag">${esc(bh.knowledge_point)}</span></td>
                  <td style="color:var(--danger);font-weight:600;">${bh.time_min} 分钟（中位数 ${bh.kp_median_min} 分）</td>
                  <td>${formatPct(bh.pass_rate)}</td>
                  <td>${esc(bh.attribution)}</td>
                  <td style="white-space:nowrap;">
                    <button class="btn btn-outline btn-sm bh-replay" data-sid="${bh.session_id}">过程回放</button>
                    ${
                      bh.prereq_question_id
                        ? `<a href="#practice?qid=${bh.prereq_question_id}" class="btn btn-text btn-sm">练前置题</a>`
                        : ""
                    }
                  </td>
                </tr>`
              )
              .join("")
          : `<tr><td colspan="6" class="muted-text" style="text-align:center;padding:18px;">当前未检出耗时超该知识点中位数 2 倍且通过率低于 50% 的时间黑洞</td></tr>`;

      bhTbody.querySelectorAll(".bh-replay").forEach((btn) => {
        btn.addEventListener("click", () => {
          openSessionReplayDrawer(parseInt(btn.dataset.sid, 10));
        });
      });
    }

    // Initial render
    updateIoView();

    // Instant event bindings — checkboxes stay in DOM and never lose focus or clicks
    const cbs = Array.from(container.querySelectorAll(".io-kp-cb"));
    cbs.forEach((cb) => {
      cb.addEventListener("change", () => {
        STATE.io.selectedKps = cbs.filter((x) => x.checked).map((x) => x.value);
        updateIoView();
      });
    });

    document.getElementById("io-select-all").addEventListener("click", () => {
      if (STATE.io.selectedKps.length === allKps.length) return;
      cbs.forEach((x) => { x.checked = true; });
      STATE.io.selectedKps = allKps.slice();
      updateIoView();
    });

    document.getElementById("io-clear-all").addEventListener("click", () => {
      if (STATE.io.selectedKps.length === 0) return;
      cbs.forEach((x) => { x.checked = false; });
      STATE.io.selectedKps = [];
      updateIoView();
    });

    document.getElementById("io-toggle-inflect").addEventListener("change", (e) => {
      STATE.io.showInflection = e.target.checked;
      updateIoView();
    });

    document.getElementById("io-toggle-quad").addEventListener("change", (e) => {
      STATE.io.showQuadrants = e.target.checked;
      updateIoView();
    });
  }

  // ---------- P5: Growth Trajectory (§4.5 & §7.6) ----------

  let _trajReqSeq = 0;

  async function renderTrajectory() {
    const reqId = ++_trajReqSeq;
    const container = document.getElementById("page-container");
    const tr = STATE.traj;
    const data = await api(`/api/trajectory?${cq()}&range_filter=${encodeURIComponent(tr.range)}`);
    if (reqId !== _trajReqSeq || STATE.currentPage !== "trajectory") return;

    disposeCharts();
    const weeks = (data.trajectory && data.trajectory.weeks) || [];
    const milestones = (data.trajectory && data.trajectory.milestones) || [];
    const snaps = data.snapshots || [];
    const curRadar = data.current_radar;

    const snapOpts = snaps
      .map(
        (sn) =>
          `<option value="${sn.id}" ${String(tr.compareSnapId) === String(sn.id) ? "selected" : ""}>${esc(sn.period_start)} 至 ${esc(sn.period_end)}（快照 #${sn.id}）</option>`
      )
      .join("");

    container.innerHTML = `
      <div class="card">
        <div class="toolbar">
          <div class="tabs" id="traj-tabs">
            <button class="tab-btn ${tr.tab === "pass" ? "active" : ""}" data-tab="pass">通过率趋势</button>
            <button class="tab-btn ${tr.tab === "duration" ? "active" : ""}" data-tab="duration">耗时趋势</button>
            <button class="tab-btn ${tr.tab === "radar" ? "active" : ""}" data-tab="radar">能力趋势</button>
          </div>
          <div class="toolbar-group">
            <select id="traj-range">
              <option value="2w" ${tr.range === "2w" ? "selected" : ""}>近 2 周</option>
              <option value="6w" ${tr.range === "6w" ? "selected" : ""}>近 6 周</option>
              <option value="all" ${tr.range === "all" ? "selected" : ""}>全部</option>
            </select>
            <select id="traj-snap">
              <option value="">不对比历史快照</option>
              ${snapOpts}
            </select>
            <button id="traj-make-snap" class="btn btn-outline btn-sm">手动打快照</button>
          </div>
        </div>

        <div id="traj-chart" style="height:360px;width:100%;"></div>

        ${
          milestones.length
            ? `<div style="margin-top:12px;padding-top:10px;border-top:1px solid var(--border);">
                <div class="kpi-label">自动识别里程碑</div>
                ${milestones
                  .map((m) => `<div style="font-size:12px;">· <strong>${esc(m.week_label)}</strong>：${esc(m.reason)}</div>`)
                  .join("")}
              </div>`
            : ""
        }
      </div>
      <div id="traj-compare-wrap"></div>
    `;

    const chartDom = document.getElementById("traj-chart");
    const compareWrap = document.getElementById("traj-compare-wrap");
    const trajChart = weeks.length ? initChart(chartDom) : null;
    if (!weeks.length) {
      chartDom.innerHTML = `<div class="empty-state" style="padding-top:130px;">暂无足够周度数据生成成长轨迹</div>`;
    }

    function updateTrajChart(animate) {
      if (!trajChart || !weeks.length) return;
      const xLabels = weeks.map((w) => `${w.label}\n(${w.date_span})`);
      let option;
      if (tr.tab === "pass") {
        const msData = milestones.map((m) => ({
          name: m.reason,
          coord: [m.week_index, m.value_dwr],
          value: m.week_label,
          itemStyle: { color: "#2F3B4A" },
        }));
        option = {
          animation: animate,
          tooltip: {
            trigger: "axis",
            formatter: (ps) => {
              const idx = ps[0].dataIndex;
              const w = weeks[idx];
              const ms = milestones.filter((m) => m.week_index === idx);
              let s = `<strong>${w.label}（${w.date_span}）</strong><br/>难度加权通过率 DWR：${w.avg_dwr}<br/>原始平均通过率：${formatPct(w.avg_pass_rate)}<br/>当周记录数：${w.count} 次`;
              if (ms.length) s += `<br/>里程碑：${ms.map((x) => esc(x.reason)).join("；")}`;
              return s;
            },
          },
          legend: { top: 0, textStyle: { fontSize: 12 } },
          grid: { left: 52, right: 24, top: 38, bottom: 44 },
          xAxis: { type: "category", data: xLabels },
          yAxis: { type: "value", min: 0, max: 1 },
          series: [
            {
              name: "周均难度加权通过率（DWR）",
              type: "line",
              symbol: "circle",
              symbolSize: 7,
              lineStyle: { color: "#2F3B4A", width: 2 },
              itemStyle: { color: "#2F3B4A" },
              data: weeks.map((w) => w.avg_dwr),
              markPoint: {
                animation: false,
                symbol: "circle",
                symbolSize: 13,
                label: { show: false },
                data: msData,
              },
            },
            {
              name: "周均原始通过率",
              type: "line",
              symbol: "circle",
              symbolSize: 5,
              lineStyle: { color: "#6B7B8C", width: 1.5, type: "dashed" },
              itemStyle: { color: "#6B7B8C" },
              data: weeks.map((w) => w.avg_pass_rate),
            },
          ],
        };
      } else if (tr.tab === "duration") {
        option = {
          animation: animate,
          tooltip: {
            trigger: "axis",
            formatter: (ps) => {
              const w = weeks[ps[0].dataIndex];
              return `<strong>${w.label}（${w.date_span}）</strong><br/>中位耗时：${w.median_duration_min == null ? "—" : w.median_duration_min + " 分钟"}<br/>当周记录数：${w.count} 次`;
            },
          },
          grid: { left: 52, right: 24, top: 30, bottom: 44 },
          xAxis: { type: "category", data: xLabels },
          yAxis: { type: "value", name: "分钟" },
          series: [
            {
              name: "周中位耗时（分钟）",
              type: "line",
              symbol: "circle",
              symbolSize: 7,
              lineStyle: { color: "#2F3B4A", width: 2 },
              itemStyle: { color: "#2F3B4A" },
              data: weeks.map((w) => w.median_duration_min),
            },
          ],
        };
      } else {
        const axes = STATE.status.radar_axes;
        const colors = ["#2F3B4A", "#5A6E85", "#6F8B7A", "#8C9E6F", "#A5766B", "#8A7A96"];
        option = {
          animation: animate,
          tooltip: { trigger: "axis" },
          legend: { top: 0, textStyle: { fontSize: 12 } },
          grid: { left: 52, right: 24, top: 38, bottom: 44 },
          xAxis: { type: "category", data: xLabels },
          yAxis: { type: "value", min: 0, max: 100 },
          series: axes.map((ax, i) => ({
            name: ax,
            type: "line",
            symbol: "circle",
            symbolSize: 5,
            lineStyle: { color: colors[i % colors.length], width: 1.8 },
            itemStyle: { color: colors[i % colors.length] },
            data: weeks.map((w) => (w.radar_scores ? w.radar_scores[ax] : null)),
          })),
        };
      }
      trajChart.setOption(option, true);
    }

    function updateSnapCompare() {
      const selectedSnap = snaps.find((s) => String(s.id) === String(tr.compareSnapId));
      if (!selectedSnap || !curRadar) {
        compareWrap.innerHTML = "";
        return;
      }
      const axes = curRadar.axes || [];
      compareWrap.innerHTML = `
        <div class="card" style="margin-top:16px;">
          <div class="card-title">
            <span>快照对比（不可变历史快照 vs 当前水平）</span>
            <span class="card-sub">快照时间：${esc(selectedSnap.created_ts)}</span>
          </div>
          <table class="data-table">
            <thead><tr><th>能力维度</th><th>快照分值（${esc(selectedSnap.period_start)}）</th><th>当前分值</th><th>变化</th></tr></thead>
            <tbody>
              ${axes
                .map((ax) => {
                  const oldV = selectedSnap.radar ? selectedSnap.radar[ax] : null;
                  const newV = curRadar.ready && curRadar.scores ? curRadar.scores[ax] : null;
                  const diff = oldV != null && newV != null ? (newV - oldV).toFixed(1) : "—";
                  const diffStr = diff !== "—" && Number(diff) > 0 ? `+${diff}` : diff;
                  return `<tr><td>${esc(ax)}</td><td>${formatNum(oldV)}</td><td>${formatNum(newV)}</td><td>${diffStr}</td></tr>`;
                })
                .join("")}
            </tbody>
          </table>
        </div>`;
    }

    updateTrajChart(true);
    updateSnapCompare();

    // Instant local tab & snapshot switches (zero network request, zero DOM rebuild)
    const tabBtns = Array.from(container.querySelectorAll("#traj-tabs .tab-btn"));
    tabBtns.forEach((btn) => {
      btn.addEventListener("click", () => {
        if (tr.tab === btn.dataset.tab) return;
        tr.tab = btn.dataset.tab;
        tabBtns.forEach((b) => b.classList.toggle("active", b.dataset.tab === tr.tab));
        updateTrajChart(false);
      });
    });
    document.getElementById("traj-range").addEventListener("change", (e) => {
      tr.range = e.target.value;
      renderTrajectory();
    });
    document.getElementById("traj-snap").addEventListener("change", (e) => {
      tr.compareSnapId = e.target.value;
      updateSnapCompare();
    });
    const makeSnapBtn = document.getElementById("traj-make-snap");
    makeSnapBtn.addEventListener("click", async () => {
      if (makeSnapBtn.disabled) return;
      makeSnapBtn.disabled = true;
      try {
        await api("/api/snapshots?" + cq(), { method: "POST" });
        toast("已生成当前时刻的能力快照", "success");
        renderTrajectory();
      } catch (e) {
        toast("快照生成失败：" + e.message, "error");
        makeSnapBtn.disabled = false;
      }
    });
  }

  // ---------- P8: Teacher / TA Class Aggregation (v1.1, stateless) ----------

  async function renderTeacher() {
    const container = document.getElementById("page-container");
    const st = STATE.status;

    if (!STATE.teacher.data) {
      container.innerHTML = `<div class="empty-state">正在加载示例班级聚合视图...</div>`;
      try {
        STATE.teacher.data = await api("/api/teacher/sample-class?" + cq());
      } catch (e) {
        container.innerHTML = `<div class="card empty-state" style="color:var(--danger);">加载失败：${esc(e.message)}</div>`;
        return;
      }
    }

    const cls = STATE.teacher.data;
    const sum = cls.summary;

    const topErrHtml = (cls.top_errors || [])
      .map(
        (e, i) => `
        <div class="rule-item">
          <div style="display:flex;justify-content:space-between;align-items:center;">
            <div>
              <span class="rule-id-badge">Top ${i + 1}</span>
              <strong>${esc(e.label)}</strong>
              <span class="muted-text" style="margin-left:6px;">${e.count} 次（占 ${(e.share * 100).toFixed(1)}%）</span>
            </div>
          </div>
          <div class="rule-advice">课前 10 分钟建议：${esc(e.teaching_tip)}</div>
        </div>`
      )
      .join("");

    const stuRows = (cls.students || [])
      .map((s) => {
        const badgeCls =
          s.risk_level === "重点关注"
            ? "tag-danger"
            : s.risk_level === "建议跟进"
            ? "tag-sample"
            : "tag-success";
        return `
          <tr>
            <td><strong>${esc(s.student_label)}</strong></td>
            <td>${s.session_count} 次</td>
            <td>${s.avg_time_min} 分钟</td>
            <td>${formatPct(s.avg_pass_rate)}</td>
            <td style="${s.stuck_ratio >= 0.4 ? "color:var(--danger);font-weight:600;" : ""}">${(s.stuck_ratio * 100).toFixed(0)}%（${s.stuck_count} 次）</td>
            <td><span class="tag">${esc(s.top_error)}</span></td>
            <td><span class="tag ${badgeCls}">${esc(s.risk_level)}</span></td>
          </tr>`;
      })
      .join("");

    container.innerHTML = `
      <div class="card" style="margin-bottom:16px;padding:12px 16px;">
        <div class="toolbar" style="margin-bottom:0;">
          <div class="toolbar-group">
            ${
              cls.is_sample_class
                ? `<span class="tag tag-sample">示例班级数据（12 位匿名学生）· 仅供演示</span>`
                : `<span class="tag tag-success">已汇总真实上传的 ${sum.student_count} 份学生 JSON</span>`
            }
            <span class="muted-text">纯本地内存聚合，不写入、不覆盖当前个人数据库</span>
          </div>
          <div class="toolbar-group">
            <button id="t-upload-btn" class="btn btn-primary btn-sm">批量导入学生 JSON（可多选）</button>
            <input type="file" id="t-upload-input" accept=".json,application/json" multiple class="hidden" />
            <button id="t-load-sample" class="btn btn-outline btn-sm">载入 12 人示例班级</button>
          </div>
        </div>
      </div>

      <div class="teacher-kpi-grid">
        <div class="card kpi-card">
          <div class="kpi-label">汇总匿名学生数</div>
          <div class="kpi-num">${sum.student_count} 人</div>
        </div>
        <div class="card kpi-card">
          <div class="kpi-label">累计有效作答人次</div>
          <div class="kpi-num">${sum.total_sessions} 次</div>
        </div>
        <div class="card kpi-card">
          <div class="kpi-label">班级平均通过率</div>
          <div class="kpi-num">${formatPct(sum.avg_pass_rate)}</div>
        </div>
        <div class="card kpi-card" style="border-top-color:var(--danger);">
          <div class="kpi-label">重点关注学生数</div>
          <div class="kpi-num" style="color:var(--danger);">${sum.alert_students} 人</div>
        </div>
      </div>

      <div class="grid-2col-equal">
        <div class="card">
          <div class="card-title">
            <span>班级共性卡点知识点排行</span>
            <span class="card-sub">按卡点区作答占比降序 · 定位教学重难点</span>
          </div>
          <div id="t-kp-bar" style="height:310px;width:100%;"></div>
        </div>
        <div class="card">
          <div class="card-title">
            <span>班级高频错因 Top 5 与讲授建议</span>
            <span class="card-sub">基于全班 gcc 编译与评测错误聚合</span>
          </div>
          ${topErrHtml || `<div class="muted-text">暂无错误记录</div>`}
        </div>
      </div>

      <div class="card" style="margin-bottom:16px;">
        <div class="card-title">
          <span>全班匿名投入产出叠加分布</span>
          <span class="card-sub">中位耗时 ${sum.median_time_min} 分钟 · 中位通过率 ${(sum.median_pass_rate * 100).toFixed(0)}% · 一眼观察班级分层</span>
        </div>
        <div id="t-scatter" style="height:clamp(420px, 52vh, 620px);width:100%;"></div>
      </div>

      <div class="card">
        <div class="card-title">
          <span>匿名学生学情预警清单</span>
          <span class="card-sub">按卡点占比降序排列，便于助教定向辅导</span>
        </div>
        <div class="table-wrap">
          <table class="data-table">
            <thead>
              <tr><th>匿名编号</th><th>有效作答</th><th>平均耗时</th><th>平均通过率</th><th>卡点区占比</th><th>最高频错因</th><th>建议状态</th></tr>
            </thead>
            <tbody>${stuRows}</tbody>
          </table>
        </div>
      </div>
    `;

    // Bind upload & sample actions
    const fileInp = document.getElementById("t-upload-input");
    document.getElementById("t-upload-btn").onclick = () => {
      fileInp.value = "";
      fileInp.click();
    };
    fileInp.addEventListener("change", async (e) => {
      const files = Array.from(e.target.files || []);
      if (!files.length) return;
      try {
        const bundles = [];
        for (let i = 0; i < files.length; i++) {
          const f = files[i];
          const parsed = JSON.parse(await f.text());
          const baseName = f.name.replace(/\.json$/i, "");
          bundles.push({
            student_label: parsed.student_label || `匿名学生 ${baseName}`,
            sessions: parsed.sessions || [],
          });
        }
        const res = await api("/api/teacher/aggregate?" + cq(), {
          method: "POST",
          body: JSON.stringify({ bundles }),
        });
        STATE.teacher.data = res;
        toast(`已聚合 ${res.summary.student_count} 份学生作答记录`, "success");
        renderTeacher();
      } catch (err) {
        toast("班级聚合失败：" + err.message, "error");
      }
    });

    const tSampleBtn = document.getElementById("t-load-sample");
    tSampleBtn.onclick = async () => {
      if (tSampleBtn.disabled) return;
      tSampleBtn.disabled = true;
      try {
        STATE.teacher.data = await api("/api/teacher/sample-class?" + cq());
        toast(`已载入《${activeCourseName()}》12 位匿名学生示例班级`, "success");
        disposeCharts();
        renderTeacher();
      } finally {
        tSampleBtn.disabled = false;
      }
    };

    // 1. KP Bottleneck Horizontal Bar Chart
    const barChart = initChart(document.getElementById("t-kp-bar"));
    if (barChart && cls.kp_ranking && cls.kp_ranking.length) {
      const ordered = cls.kp_ranking.slice().reverse();
      barChart.setOption({
        tooltip: {
          trigger: "axis",
          axisPointer: { type: "shadow" },
          formatter: (ps) => {
            const r = ordered[ps[0].dataIndex];
            return (
              `<strong>${esc(r.knowledge_point)}</strong><br/>` +
              `卡点占比：${(r.stuck_ratio * 100).toFixed(1)}%（${r.stuck_count}/${r.total_attempts} 次）<br/>` +
              `平均耗时：${r.avg_time_min} 分钟 · 平均通过率：${formatPct(r.avg_pass_rate)}<br/>` +
              `首要错因：${esc(r.top_error)}`
            );
          },
        },
        grid: { left: 72, right: 48, top: 14, bottom: 28 },
        xAxis: {
          type: "value",
          max: 100,
          axisLabel: { formatter: "{value}%", fontSize: 11 },
          splitLine: { lineStyle: { color: "#EEF2F6" } },
        },
        yAxis: {
          type: "category",
          data: ordered.map((r) => r.knowledge_point),
          axisLabel: { color: "#2F3B4A", fontSize: 12 },
        },
        series: [
          {
            type: "bar",
            barWidth: 18,
            data: ordered.map((r) => ({
              value: Number((r.stuck_ratio * 100).toFixed(1)),
              itemStyle: {
                color: r.stuck_ratio >= 0.35 ? "#B4232A" : r.stuck_ratio >= 0.22 ? "#C77700" : "#5A6E85",
                borderRadius: [0, 3, 3, 0],
              },
            })),
            label: {
              show: true,
              position: "right",
              formatter: "{c}%",
              fontSize: 11,
              color: "#2F3B4A",
            },
          },
        ],
      });
    }

    // 2. Class Anonymous IO Scatter
    const scChart = initChart(document.getElementById("t-scatter"));
    if (scChart && cls.points && cls.points.length) {
      const kpColors = st.palette.kp_colors;
      const byKp = {};
      cls.points.forEach((pt) => {
        if (!byKp[pt.knowledge_point]) byKp[pt.knowledge_point] = [];
        byKp[pt.knowledge_point].push(pt);
      });
      const series = Object.keys(byKp).map((kp) => ({
        name: kp,
        type: "scatter",
        symbolSize: 10,
        itemStyle: { color: kpColors[kp] || "#2F3B4A", opacity: 0.78, borderColor: "#FFFFFF", borderWidth: 1 },
        data: byKp[kp].map((pt) => ({ value: [pt.time_min, pt.pass_rate], meta: pt })),
      }));
      series.push({
        name: "班级中位数",
        type: "scatter",
        silent: true,
        data: [],
        markLine: {
          silent: true,
          symbol: "none",
          data: [
            {
              xAxis: sum.median_time_min,
              lineStyle: { color: "#8E9CAB", type: "dashed", width: 1.4 },
              label: {
                position: "end",
                formatter: `班级中位耗时 ${sum.median_time_min} 分`,
                backgroundColor: "#F1F4F8",
                padding: [3, 7],
                borderRadius: 4,
                color: "#2F3B4A",
                fontSize: 11.5,
              },
            },
            {
              yAxis: sum.median_pass_rate,
              lineStyle: { color: "#8E9CAB", type: "dashed", width: 1.4 },
              label: {
                position: "insideEndTop",
                formatter: `班级中位通过率 ${(sum.median_pass_rate * 100).toFixed(0)}%`,
                backgroundColor: "rgba(255,255,255,0.92)",
                padding: [3, 7],
                borderRadius: 4,
                color: "#2F3B4A",
                fontSize: 11.5,
              },
            },
          ],
        },
      });
      const qc = cls.quadrant_counts;
      scChart.setOption({
        tooltip: {
          trigger: "item",
          formatter: (p) => {
            const m = p.data && p.data.meta;
            if (!m) return "";
            return (
              `<strong>${esc(m.student_label)} · ${esc(m.knowledge_point)}</strong><br/>` +
              `耗时：${m.time_min} 分钟 · 通过率：${formatPct(m.pass_rate)}<br/>` +
              `提交：${m.submit_count} 次 · 象限：${esc(m.quadrant)}`
            );
          },
        },
        legend: { top: 0, right: 12, data: Object.keys(byKp), textStyle: { fontSize: 11.5 } },
        grid: { left: 60, right: 30, top: 48, bottom: 48 },
        xAxis: {
          name: "单次作答耗时（分钟）",
          nameLocation: "middle",
          nameGap: 30,
          type: "value",
          min: 0,
          max: Math.ceil(sum.max_time_min),
        },
        yAxis: {
          name: "通过率（0–1）",
          type: "value",
          min: 0,
          max: 1.06,
          interval: 0.2,
          axisLabel: { formatter: (v) => (v <= 1.0 ? v.toFixed(1) : "") },
        },
        graphic: [
          { type: "text", left: 72, top: 56, style: { text: `高效群（${qc["高效区"]}）`, fill: "#2E7D4F", fontWeight: 600, fontSize: 12 } },
          { type: "text", right: 40, top: 56, style: { text: `深耕群（${qc["深耕区"]}）`, fill: "#2F3B4A", fontWeight: 600, fontSize: 12 } },
          { type: "text", left: 72, bottom: 60, style: { text: `敷衍风险（${qc["敷衍区"]}）`, fill: "#6B7B8C", fontWeight: 600, fontSize: 12 } },
          { type: "text", right: 40, bottom: 60, style: { text: `卡点预警（${qc["卡点区"]}）`, fill: "#B4232A", fontWeight: 600, fontSize: 12 } },
        ],
        series,
      });
    }
  }

  // ---------- P6: Printable Report (§4.6.3 & §7.7 + v1.1 Dual View) ----------

  async function renderReport(cachedRep) {
    const container = document.getElementById("page-container");
    let rep = cachedRep;
    if (!rep) {
      container.innerHTML = `<div class="empty-state">正在装配报告数据...</div>`;
      rep = await api("/api/report?" + cq());
    }
    disposeCharts();
    const st = STATE.status;
    const isTeacherView = STATE.reportMode === "teacher";

    const bhRows =
      rep.io_analysis.blackholes && rep.io_analysis.blackholes.length
        ? rep.io_analysis.blackholes
            .map(
              (bh) => `
              <tr>
                <td>${esc(bh.question_title)}</td>
                <td>${esc(bh.knowledge_point)}</td>
                <td>${bh.time_min} 分钟</td>
                <td>${formatPct(bh.pass_rate)}</td>
                <td>${esc(bh.attribution)}</td>
              </tr>`
            )
            .join("")
        : `<tr><td colspan="5" class="muted-text">当前无符合条件的时间黑洞记录</td></tr>`;

    const diagRows =
      rep.rules && rep.rules.length
        ? rep.rules
            .map(
              (r) => `
              <tr>
                <td><strong>${esc(r.rule_id)}</strong></td>
                <td>${esc(r.conclusion)}</td>
                <td>${esc(r.metric_summary)}</td>
              </tr>`
            )
            .join("")
        : `<tr><td colspan="3" class="muted-text">当前未触发诊断规则</td></tr>`;

    const adviceItems =
      rep.rules && rep.rules.length
        ? rep.rules.map((r) => `<li><strong>[${esc(r.rule_id)}]</strong> ${esc(r.advice)}</li>`).join("")
        : `<li class="muted-text">保持当前练习节奏即可</li>`;

    const weakItems = (rep.weak_kps || [])
      .map(
        (w, i) =>
          `<li><strong>薄弱知识点 #${i + 1} · ${esc(w.knowledge_point)}</strong>：${esc(w.evidence)}${
            w.prereq_advice ? `；${esc(w.prereq_advice)}` : ""
          }</li>`
      )
      .join("");

    const kpMasteryRows = (rep.all_kp_mastery || [])
      .map(
        (k) => `
        <tr>
          <td><strong>${esc(k.knowledge_point)}</strong></td>
          <td>${k.total_attempts} 次</td>
          <td>${formatPct(k.avg_pass_rate)}</td>
          <td>${k.mastery}</td>
          <td>${esc(k.prereq_advice || "前置依赖良好")}</td>
        </tr>`
      )
      .join("");

    const reportHeading = isTeacherView
      ? "码迹 CodeTrail · 学生编程过程学情汇报（提交教师版）"
      : rep.title + "（学生自查版）";

    const teacherExtraSection = isTeacherView
      ? `
          <section class="report-section" id="rep-sec-em">
            <h2 class="report-h2">过程错因分布（8×8 知识点 × 编译/运行错误矩阵）</h2>
            <div id="rep-em-chart" class="report-chart-box" style="height:260px;width:100%;"></div>
          </section>
          <section class="report-section" id="rep-sec-kp">
            <h2 class="report-h2">全课程知识点近似掌握度与前置依赖缺口</h2>
            <table class="data-table">
              <thead><tr><th>知识点</th><th>作答数</th><th>平均通过率</th><th>近似掌握度</th><th>前置依赖评估</th></tr></thead>
              <tbody>${kpMasteryRows}</tbody>
            </table>
          </section>
        `
      : "";

    container.innerHTML = `
      <div class="toolbar report-actions no-print">
        <div class="report-mode-bar">
          <div class="tabs">
            <button class="tab-btn ${!isTeacherView ? "active" : ""}" id="rep-mode-student">学生自查版</button>
            <button class="tab-btn ${isTeacherView ? "active" : ""}" id="rep-mode-teacher">提交教师版</button>
          </div>
          <span class="muted-text">采用浏览器原生 A4 打印导出 PDF，零外部依赖，中文无乱码。</span>
        </div>
        <div class="toolbar-group">
          <button id="rep-print" class="btn btn-primary">打印 / 导出 PDF</button>
          <button id="rep-preview" class="btn btn-outline">打印预览</button>
          <a href="#dashboard" class="btn btn-outline">返回仪表盘</a>
        </div>
      </div>

      <div class="report-layout">
        <div class="card report-toc no-print">
          <div class="kpi-label" style="margin-bottom:8px;">报告目录</div>
          <a href="javascript:void(0)" data-sec="rep-sec-1">1. 基本信息</a>
          <a href="javascript:void(0)" data-sec="rep-sec-2">2. 六维能力雷达</a>
          <a href="javascript:void(0)" data-sec="rep-sec-3">3. 成长曲线</a>
          <a href="javascript:void(0)" data-sec="rep-sec-4">4. 投入产出散点</a>
          ${
            isTeacherView
              ? `<a href="javascript:void(0)" data-sec="rep-sec-em">· 8×8 错因矩阵</a>
                 <a href="javascript:void(0)" data-sec="rep-sec-kp">· 知识点先修缺口</a>`
              : ""
          }
          <a href="javascript:void(0)" data-sec="rep-sec-5">5. 时间黑洞表</a>
          <a href="javascript:void(0)" data-sec="rep-sec-6">6. 诊断结论</a>
          <a href="javascript:void(0)" data-sec="rep-sec-7">7. 行动建议清单</a>
        </div>

        <article class="a4-paper">
          <header style="border-bottom:2px solid var(--primary);padding-bottom:14px;margin-bottom:20px;">
            <h1 style="margin:0;font-size:20px;color:var(--primary);">${esc(reportHeading)}</h1>
            <div class="muted-text" style="margin-top:6px;">
              生成时间：${esc(rep.generated_at)} · 数据来源：${esc(rep.data_source)}
            </div>
          </header>

          <section class="report-section" id="rep-sec-1">
            <h2 class="report-h2">1. 基本信息</h2>
            <table class="data-table">
              <tbody>
                <tr>
                  <th style="width:18%;">作答总数</th>
                  <td style="width:32%;">${rep.summary.total_sessions} 次</td>
                  <th style="width:18%;">有效总时长</th>
                  <td style="width:32%;">${rep.summary.total_duration_min} 分钟</td>
                </tr>
                <tr>
                  <th>时间跨度</th>
                  <td>${esc(rep.summary.time_span)}</td>
                  <th>平均通过率</th>
                  <td>${formatPct(rep.summary.avg_pass_rate)}</td>
                </tr>
                <tr>
                  <th>查阅资料次数</th>
                  <td colspan="3">${rep.summary.consulted_count} 次（${esc(rep.summary.consulted_note)}）</td>
                </tr>
              </tbody>
            </table>
          </section>

          <section class="report-section" id="rep-sec-2">
            <h2 class="report-h2">2. 六维能力雷达（规则近似，仅供参考）</h2>
            <div id="rep-radar-chart" class="report-chart-box" style="height:290px;width:100%;"></div>
          </section>

          <section class="report-section" id="rep-sec-3">
            <h2 class="report-h2">3. 成长曲线</h2>
            <div id="rep-traj-chart" class="report-chart-box" style="height:240px;width:100%;"></div>
          </section>

          <section class="report-section" id="rep-sec-4">
            <h2 class="report-h2">4. 投入产出散点与边际效益</h2>
            <div id="rep-io-chart" class="report-chart-box" style="height:310px;width:100%;"></div>
          </section>

          ${teacherExtraSection}

          <section class="report-section" id="rep-sec-5">
            <h2 class="report-h2">5. 时间黑洞表</h2>
            <table class="data-table">
              <thead><tr><th>题目</th><th>知识点</th><th>耗时</th><th>通过率</th><th>归因</th></tr></thead>
              <tbody>${bhRows}</tbody>
            </table>
          </section>

          <section class="report-section" id="rep-sec-6">
            <h2 class="report-h2">6. 诊断结论</h2>
            <table class="data-table">
              <thead><tr><th style="width:64px;">规则</th><th>结论</th><th>证据数值</th></tr></thead>
              <tbody>${diagRows}</tbody>
            </table>
          </section>

          <section class="report-section" id="rep-sec-7">
            <h2 class="report-h2">7. 行动建议与薄弱知识点</h2>
            <ol style="margin:0 0 12px 18px;padding:0;line-height:1.8;">${adviceItems}</ol>
            <ul style="margin:0 0 0 18px;padding:0;line-height:1.8;">${weakItems}</ul>
          </section>

          <footer class="report-footer">
            <span>数据来源：${esc(rep.data_source)}</span>
            <span>生成时间：${esc(rep.generated_at)}</span>
            <span>是否为示例数据：${rep.is_sample_only ? "是（全示例数据）" : rep.has_sample ? "包含部分示例数据" : "否（真实记录）"}</span>
          </footer>
        </article>
      </div>
    `;

    document.getElementById("rep-mode-student").onclick = () => {
      if (STATE.reportMode === "student") return;
      STATE.reportMode = "student";
      renderReport(rep);
    };
    document.getElementById("rep-mode-teacher").onclick = () => {
      if (STATE.reportMode === "teacher") return;
      STATE.reportMode = "teacher";
      renderReport(rep);
    };
    document.getElementById("rep-print").onclick = () => window.print();
    document.getElementById("rep-preview").onclick = () => window.print();
    container.querySelectorAll(".report-toc a").forEach((a) => {
      a.addEventListener("click", () => {
        const el = document.getElementById(a.dataset.sec);
        if (el) el.scrollIntoView({ behavior: "smooth", block: "start" });
      });
    });

    if (isTeacherView) {
      renderErrorHeatmapChart(document.getElementById("rep-em-chart"), rep.error_matrix, true);
    }

    // Render embedded report charts
    const rChart = initChart(document.getElementById("rep-radar-chart"));
    if (rChart) {
      const radar = rep.radar;
      const seriesData = [];
      if (radar.ready) {
        seriesData.push({
          name: "当前水平",
          value: radar.axes.map((ax) => (radar.scores[ax] == null ? 0 : radar.scores[ax])),
          lineStyle: { color: "#2F3B4A", width: 2 },
          itemStyle: { color: "#2F3B4A" },
          areaStyle: { color: "rgba(47, 59, 74, 0.25)" },
        });
        if (rep.baseline_snapshot && rep.baseline_snapshot.radar) {
          seriesData.push({
            name: `对比快照（${rep.baseline_snapshot.period_start}）`,
            value: radar.axes.map((ax) => (rep.baseline_snapshot.radar[ax] == null ? 0 : rep.baseline_snapshot.radar[ax])),
            lineStyle: { color: "#6B7B8C", width: 1.5, type: "dashed" },
            itemStyle: { color: "#6B7B8C" },
            areaStyle: { opacity: 0 },
          });
        }
      }
      rChart.setOption({
        animation: false,
        legend: { bottom: 0, textStyle: { fontSize: 11 } },
        radar: {
          radius: "65%",
          center: ["50%", "46%"],
          indicator: radar.axes.map((ax) => ({ name: ax, max: 100 })),
          axisName: { color: "#2F3B4A", fontSize: 11 },
        },
        series: [{ type: "radar", data: seriesData }],
      });
    }

    const tDom = document.getElementById("rep-traj-chart");
    const weeks = (rep.trajectory && rep.trajectory.weeks) || [];
    if (weeks.length) {
      const tChart = initChart(tDom);
      if (tChart) {
        tChart.setOption({
          animation: false,
          legend: { top: 0, textStyle: { fontSize: 11 } },
          grid: { left: 46, right: 20, top: 32, bottom: 32 },
          xAxis: { type: "category", data: weeks.map((w) => `${w.label}(${w.date_span})`) },
          yAxis: { type: "value", min: 0, max: 1 },
          series: [
            {
              name: "难度加权通过率",
              type: "line",
              lineStyle: { color: "#2F3B4A", width: 2 },
              itemStyle: { color: "#2F3B4A" },
              data: weeks.map((w) => w.avg_dwr),
            },
            {
              name: "原始平均通过率",
              type: "line",
              lineStyle: { color: "#6B7B8C", width: 1.5, type: "dashed" },
              itemStyle: { color: "#6B7B8C" },
              data: weeks.map((w) => w.avg_pass_rate),
            },
          ],
        });
      }
    } else {
      tDom.innerHTML = `<div class="empty-state">暂无成长轨迹数据</div>`;
    }

    const ioDom = document.getElementById("rep-io-chart");
    if (rep.io_analysis.points && rep.io_analysis.points.length) {
      const ioChart = initChart(ioDom);
      if (ioChart) {
        const opt = buildIoOption(rep.io_analysis, st.palette, true, true, true);
        opt.animation = false;
        ioChart.setOption(opt);
      }
    } else {
      ioDom.innerHTML = `<div class="empty-state">暂无投入产出散点数据</div>`;
    }
  }

  // ---------- P7: Question Bank & Course Pack Management (§4.1.1 & §7.8 + v1.2) ----------

  function openCreateCourseModal() {
    openModal(
      "新建自定义课程包",
      `
      <div class="form-field">
        <label>课程名称</label>
        <input type="text" id="cm-name" placeholder="例如：操作系统实验 / 计算机网络编程" />
      </div>
      <div class="form-field">
        <label>课程简介（可选）</label>
        <input type="text" id="cm-desc" placeholder="例如：面向大三的进程调度、内存分配与文件系统 C 语言实验" />
      </div>
      <div class="form-field">
        <label>知识点列表（逗号或顿号分隔，2–16 项）</label>
        <input type="text" id="cm-kps" placeholder="进程调度, 信号量与同步, 死锁检测, 虚拟内存, 文件系统" />
      </div>
      <div class="form-field">
        <label>先修依赖关系（可选，每行一条，格式：前置知识点->后续知识点）</label>
        <textarea id="cm-prereqs" rows="4" placeholder="进程调度->信号量与同步&#10;信号量与同步->死锁检测&#10;进程调度->虚拟内存"></textarea>
      </div>
      <div class="form-field">
        <label>指针/高难核心知识点（可选，逗号分隔，用于 R2 与黑洞归因）</label>
        <input type="text" id="cm-ptrs" placeholder="信号量与同步, 虚拟内存" />
      </div>
      `,
      `
      <button class="btn btn-outline" id="cm-cancel">取消</button>
      <button class="btn btn-primary" id="cm-save">创建并切换课程</button>
      `
    );

    document.getElementById("cm-cancel").onclick = closeModal;
    document.getElementById("cm-save").onclick = async () => {
      const name = document.getElementById("cm-name").value.trim();
      const desc = document.getElementById("cm-desc").value.trim();
      const kps = document
        .getElementById("cm-kps")
        .value.split(/[,，、\n]+/)
        .map((s) => s.trim())
        .filter(Boolean);
      const ptrs = document
        .getElementById("cm-ptrs")
        .value.split(/[,，、\n]+/)
        .map((s) => s.trim())
        .filter(Boolean);

      const prereqs = {};
      kps.forEach((k) => { prereqs[k] = []; });
      document
        .getElementById("cm-prereqs")
        .value.split("\n")
        .forEach((ln) => {
          const parts = ln.split(/->|→/).map((s) => s.trim());
          if (parts.length === 2 && parts[0] && parts[1] && prereqs[parts[1]]) {
            if (!prereqs[parts[1]].includes(parts[0])) prereqs[parts[1]].push(parts[0]);
          }
        });

      try {
        const res = await api("/api/courses", {
          method: "POST",
          body: JSON.stringify({
            name,
            description: desc,
            knowledge_points: kps,
            prerequisites: prereqs,
            pointer_kps: ptrs,
          }),
        });
        STATE.courseId = res.course.id;
        try { localStorage.setItem("codetrail_course_id", STATE.courseId); } catch (_) {}
        STATE.io.selectedKps = null;
        STATE.qbank.kp = "";
        await refreshStatus();
        closeModal();
        toast(`已创建课程《${res.course.name}》，现在可以为其添加题目或导入题库`, "success");
        renderQuestions();
      } catch (e) {
        toast("创建课程失败：" + e.message, "error");
      }
    };
  }

  function openQuestionModal(existing) {
    const courses = (STATE.status && STATE.status.courses) || [];
    const targetCourseId = existing
      ? existing.course_id || "data_structures"
      : STATE.courseId === "all"
      ? "data_structures"
      : STATE.courseId;
    const courseObj = courses.find((c) => c.id === targetCourseId) || (STATE.status && STATE.status.active_course);
    const kps = (courseObj && courseObj.knowledge_points) || (STATE.status && STATE.status.knowledge_points) || [];

    const tcLines = existing && existing.testcases
      ? existing.testcases
          .map((t) => `${(t.input || "").replace(/\n/g, "\\n")}|${(t.expected || "").replace(/\n/g, "\\n")}`)
          .join("\n")
      : "5\\n1 2 3 4 5\\n|5 4 3 2 1";

    openModal(
      existing ? `编辑题目 · ${existing.title}` : `新增题目（归属《${courseObj ? courseObj.name : activeCourseName()}》）`,
      `
      <div class="form-field">
        <label>题目名称</label>
        <input type="text" id="qm-title" value="${esc(existing ? existing.title : "")}" placeholder="例如：单链表去重" />
      </div>
      <div class="form-row-2">
        <div class="form-field">
          <label>知识点</label>
          <select id="qm-kp">
            ${kps
              .map(
                (k) =>
                  `<option value="${esc(k)}" ${existing && existing.knowledge_point === k ? "selected" : ""}>${esc(k)}</option>`
              )
              .join("")}
          </select>
        </div>
        <div class="form-field">
          <label>难度（1–5）</label>
          <select id="qm-diff">
            ${[1, 2, 3, 4, 5]
              .map(
                (d) =>
                  `<option value="${d}" ${existing && existing.difficulty === d ? "selected" : d === 2 && !existing ? "selected" : ""}>难度 ${d}</option>`
              )
              .join("")}
          </select>
        </div>
      </div>
      <div class="form-row-2">
        <div class="form-field">
          <label>建议时限（分钟）</label>
          <input type="number" id="qm-limit" min="5" max="180" value="${existing ? existing.time_limit_min : 30}" />
        </div>
        <div class="form-field">
          <label>题目来源标注</label>
          <input type="text" id="qm-src" value="${esc(existing ? existing.source_note : "教材习题改编")}" />
        </div>
      </div>
      <div class="form-field">
        <label>题干描述</label>
        <textarea id="qm-stmt" rows="3">${esc(existing ? existing.statement : "")}</textarea>
      </div>
      <div class="form-field">
        <label>参考代码（C11，可选）</label>
        <textarea id="qm-ref" rows="4" style="font-family:Consolas,monospace;">${esc(existing ? existing.reference_code : "")}</textarea>
      </div>
      <div class="form-field">
        <label>测试用例批量录入（每行一条，格式：输入|期望，多行内容可用 \\n 表示换行）</label>
        <textarea id="qm-tcs" rows="4" style="font-family:Consolas,monospace;">${esc(tcLines)}</textarea>
      </div>
      `,
      `
      <button class="btn btn-outline" id="qm-cancel">取消</button>
      <button class="btn btn-primary" id="qm-save">保存题目</button>
      `
    );

    document.getElementById("qm-cancel").onclick = closeModal;
    document.getElementById("qm-save").onclick = async () => {
      const title = document.getElementById("qm-title").value.trim();
      if (!title) {
        toast("请填写题目名称", "error");
        return;
      }
      const rawTcs = document.getElementById("qm-tcs").value.split("\n");
      const testcases = [];
      for (const ln of rawTcs) {
        const trimmed = ln.trim();
        if (!trimmed) continue;
        const idx = trimmed.indexOf("|");
        if (idx === -1) continue;
        const inp = trimmed.slice(0, idx).replace(/\\n/g, "\n");
        const exp = trimmed.slice(idx + 1).replace(/\\n/g, "\n");
        testcases.push({ input: inp, expected: exp });
      }

      const payload = {
        title,
        course_id: targetCourseId,
        knowledge_point: document.getElementById("qm-kp").value,
        difficulty: parseInt(document.getElementById("qm-diff").value, 10),
        time_limit_min: parseInt(document.getElementById("qm-limit").value || "30", 10),
        source_note: document.getElementById("qm-src").value.trim() || "教材习题改编",
        statement: document.getElementById("qm-stmt").value,
        reference_code: document.getElementById("qm-ref").value,
        testcases,
      };

      try {
        if (existing) {
          await api(`/api/questions/${existing.id}`, {
            method: "PUT",
            body: JSON.stringify(payload),
          });
          toast("题目已更新", "success");
        } else {
          await api("/api/questions", {
            method: "POST",
            body: JSON.stringify(payload),
          });
          toast("新题目已添加至题库", "success");
        }
        await refreshStatus();
        closeModal();
        renderQuestions();
      } catch (e) {
        toast("保存题目失败：" + e.message, "error");
      }
    };
  }

  let _qbankReqSeq = 0;

  async function renderQuestions() {
    const reqId = ++_qbankReqSeq;
    const container = document.getElementById("page-container");
    const qb = STATE.qbank;
    const qs = new URLSearchParams({ course_id: STATE.courseId || "data_structures" });
    if (qb.kp) qs.set("knowledge_point", qb.kp);
    if (qb.difficulty) qs.set("difficulty", qb.difficulty);

    const data = await api("/api/questions?" + qs.toString());
    if (reqId !== _qbankReqSeq || STATE.currentPage !== "questions") return;
    const st = STATE.status;
    const activeCourse = st.active_course;
    const kps = st.knowledge_points || [];
    const kpColors = (st.palette && st.palette.kp_colors) || {};

    const kpTagsHtml = kps
      .map(
        (kp) =>
          `<span class="kp-chip" style="cursor:default;"><span class="kp-dot" style="background:${kpColors[kp] || "#2F3B4A"};"></span><span>${esc(kp)}</span></span>`
      )
      .join("");

    const canDeleteCourse = activeCourse && !activeCourse.is_builtin && !activeCourse.is_all;
    const canExportCourse = activeCourse && !activeCourse.is_all;

    const rowsHtml = data.items.length
      ? data.items
          .map(
            (q) => `
            <tr>
              <td>#${q.id}</td>
              <td><strong>${esc(q.title)}</strong></td>
              <td><span class="tag">${esc(q.knowledge_point)}</span></td>
              <td>${starsText(q.difficulty)}</td>
              <td>${q.time_limit_min} 分钟</td>
              <td>${(q.testcases || []).length} 组</td>
              <td class="muted-text">${esc(q.source_note || "教材习题改编")}</td>
              <td style="white-space:nowrap;">
                <a href="#practice?qid=${q.id}" class="btn btn-text btn-sm">去作答</a>
                <button class="btn btn-text btn-sm q-edit" data-id="${q.id}">编辑</button>
                <button class="btn btn-text btn-sm q-del" style="color:var(--danger);" data-id="${q.id}">删除</button>
              </td>
            </tr>`
          )
          .join("")
      : `<tr><td colspan="8" class="empty-state">当前课程暂无匹配题目，可点击「新增题目」或导入课程包</td></tr>`;

    container.innerHTML = `
      <div class="card" style="margin-bottom:16px;">
        <div class="toolbar" style="margin-bottom:8px;">
          <div>
            <strong style="font-size:15px;color:var(--primary);">当前课程：《${esc(activeCourse.name)}》</strong>
            <span class="tag" style="margin-left:6px;">${activeCourse.is_all ? "跨课程聚合" : activeCourse.is_builtin ? "内置课程" : "自定义课程"}</span>
            <div class="muted-text" style="margin-top:4px;">${esc(activeCourse.description || "可配置知识点集合与先修依赖图谱")}</div>
          </div>
          <div class="toolbar-group">
            <button id="cp-create" class="btn btn-primary btn-sm">新建自定义课程</button>
            <button id="cp-import" class="btn btn-outline btn-sm">导入课程包 JSON</button>
            <input type="file" id="cp-import-file" accept=".json,application/json" class="hidden" />
            ${canExportCourse ? `<button id="cp-export" class="btn btn-outline btn-sm">导出当前课程包</button>` : ""}
            ${canDeleteCourse ? `<button id="cp-delete" class="btn btn-danger-outline btn-sm">删除自定义课程</button>` : ""}
          </div>
        </div>
        <div class="kp-filter-bar">${kpTagsHtml}</div>
      </div>

      <div class="card">
        <div class="toolbar">
          <div class="toolbar-group">
            <select id="qb-kp">
              <option value="">全部知识点</option>
              ${kps.map((k) => `<option value="${esc(k)}" ${qb.kp === k ? "selected" : ""}>${esc(k)}</option>`).join("")}
            </select>
            <select id="qb-diff">
              <option value="">全部难度</option>
              ${[1, 2, 3, 4, 5].map((d) => `<option value="${d}" ${String(qb.difficulty) === String(d) ? "selected" : ""}>难度 ${d}</option>`).join("")}
            </select>
            <span class="muted-text">共 ${data.total} 道题</span>
          </div>
          <button id="qb-add" class="btn btn-primary btn-sm">新增题目</button>
        </div>

        <div class="table-wrap">
          <table class="data-table">
            <thead>
              <tr><th>ID</th><th>题目名称</th><th>知识点</th><th>难度</th><th>时限</th><th>用例数</th><th>来源</th><th>操作</th></tr>
            </thead>
            <tbody>${rowsHtml}</tbody>
          </table>
        </div>
      </div>
    `;

    // Course pack actions
    document.getElementById("cp-create").onclick = openCreateCourseModal;
    const cpFileInp = document.getElementById("cp-import-file");
    document.getElementById("cp-import").onclick = () => {
      cpFileInp.value = "";
      cpFileInp.click();
    };
    cpFileInp.addEventListener("change", async (e) => {
      const f = e.target.files && e.target.files[0];
      if (!f) return;
      try {
        const parsed = JSON.parse(await f.text());
        const res = await api("/api/courses/import", {
          method: "POST",
          body: JSON.stringify(parsed),
        });
        STATE.courseId = res.course.id;
        try { localStorage.setItem("codetrail_course_id", STATE.courseId); } catch (_) {}
        STATE.io.selectedKps = null;
        STATE.qbank.kp = "";
        await refreshStatus();
        toast(`已导入课程《${res.course.name}》（含 ${res.imported_questions} 道题）`, "success");
        renderQuestions();
      } catch (err) {
        toast("课程包导入失败：" + err.message, "error");
      }
    });

    const cpExpBtn = document.getElementById("cp-export");
    if (cpExpBtn) {
      cpExpBtn.onclick = async () => {
        try {
          const pack = await api(`/api/courses/${encodeURIComponent(activeCourse.id)}/export`);
          const blob = new Blob([JSON.stringify(pack, null, 2)], { type: "application/json" });
          const url = URL.createObjectURL(blob);
          const a = document.createElement("a");
          a.href = url;
          a.download = `codetrail-course-${activeCourse.id}.json`;
          a.click();
          URL.revokeObjectURL(url);
          toast(`已导出《${activeCourse.name}》课程包 JSON`, "success");
        } catch (err) {
          toast("导出失败：" + err.message, "error");
        }
      };
    }

    const cpDelBtn = document.getElementById("cp-delete");
    if (cpDelBtn) {
      cpDelBtn.onclick = async () => {
        if (!confirm(`确认删除自定义课程《${activeCourse.name}》及其全部题目吗？`)) return;
        try {
          await api(`/api/courses/${encodeURIComponent(activeCourse.id)}`, { method: "DELETE" });
          STATE.courseId = "data_structures";
          try { localStorage.setItem("codetrail_course_id", "data_structures"); } catch (_) {}
          STATE.io.selectedKps = null;
          STATE.qbank.kp = "";
          await refreshStatus();
          toast("自定义课程已删除", "success");
          renderQuestions();
        } catch (err) {
          toast("删除失败：" + err.message, "error");
        }
      };
    }

    document.getElementById("qb-kp").addEventListener("change", (e) => {
      qb.kp = e.target.value;
      renderQuestions();
    });
    document.getElementById("qb-diff").addEventListener("change", (e) => {
      qb.difficulty = e.target.value;
      renderQuestions();
    });
    document.getElementById("qb-add").onclick = () => openQuestionModal(null);

    container.querySelectorAll(".q-edit").forEach((btn) => {
      btn.addEventListener("click", () => {
        const q = data.items.find((x) => x.id === parseInt(btn.dataset.id, 10));
        if (q) openQuestionModal(q);
      });
    });
    container.querySelectorAll(".q-del").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const qid = parseInt(btn.dataset.id, 10);
        if (!confirm("确认删除该题目及其测试用例？")) return;
        try {
          await api(`/api/questions/${qid}`, { method: "DELETE" });
          await refreshStatus();
          toast("题目已删除", "success");
          renderQuestions();
        } catch (e) {
          toast("删除失败：" + e.message, "error");
        }
      });
    });
  }

  // ---------- Interactive Spotlight Onboarding Tour (Zero-dependency) ----------

  const TOUR_STORAGE_PREFIX = "codetrail_tour_seen_v1_";

  const PAGE_TOURS = {
    practice: [
      {
        icon: "01",
        title: "选择课程与切换页面",
        selectors: ["#global-course-select", "#main-nav"],
        desc: "在左上角切换要练习的课程，在左侧导航栏切换不同功能：先在这里「作答」，再去「仪表盘」「投入产出」等页面查看分析结果。",
        tip: "想先看完整图表效果，可以直接点右上角「载入示例数据」。",
      },
      {
        icon: "02",
        title: "选题与查看测试用例",
        selectors: ["#p2-q-select", ".practice-left"],
        desc: "在顶部下拉框选择题目，左侧会显示题目要求和 3 组标准输入输出样例，方便你核对思路和边界条件。",
        tip: "可以根据当前章节挑题练，也可以从仪表盘点击薄弱知识点跳过来。",
      },
      {
        icon: "03",
        title: "编写代码与参考辅助",
        selectors: ["#p2-toggle-comments", "#p2-btn-ref-code", "#p2-editor"],
        desc: "中间是 C 语言代码编辑区，默认载入题目基础框架；顶部可勾选是否显示提示注释，或点击「重置骨架」恢复初始代码。",
        tip: "卡住时可点「查看参考代码」，系统会自动记录查阅状态。",
      },
      {
        icon: "04",
        title: "计时提交与查看报错",
        selectors: ["#p2-btn-start", "#p2-timer", "#p2-error-list"],
        desc: "点击「开始作答并计时」后即可编写并提交评测，右侧会显示用时、测试用例通过情况和详细编译报错。",
        tip: "点击任意一条报错信息，编辑器光标会自动跳到对应代码行。",
      },
    ],
    dashboard: [
      {
        icon: "01",
        title: "六维编程能力雷达",
        selectors: ["#dash-radar-chart", "#dash-axis-pills"],
        desc: "这里综合展示你在编译、调试、算法实现、代码规范、稳定性和学习速度六个维度上的当前得分。",
        tip: "点击雷达下方的任意维度标签，可以查看对应的计算公式和原始统计数据。",
      },
      {
        icon: "02",
        title: "知识点 × 错因热力图",
        selectors: ["#dash-error-heatmap"],
        desc: "纵轴是知识点，横轴是常见报错类型；格子颜色越深，说明你在该知识点下这类错误出现得越多。",
        tip: "鼠标移到任意格子可查看出错次数，点击任意格子即可直接跳转对应知识点练题。",
      },
      {
        icon: "03",
        title: "先修依赖与掌握度图谱",
        selectors: ["#dash-kp-graph"],
        desc: "按知识点的先后依赖顺序展示掌握度（绿色较好、橙色一般、红色偏弱），帮你判断难题卡住是不是因为前置基础没打牢。",
        tip: "直接点击任意红色或橙色节点，即可跳去练习对应知识点的题目。",
      },
    ],
    records: [
      {
        icon: "01",
        title: "筛选记录与导入导出",
        selectors: ["#rec-kp", "#rec-export", "#rec-manual"],
        desc: "可按知识点、难度和日期筛选历史作答；点击「导出」可保存记录交给老师汇总，也可以点「手工补录」添加线下练习。",
        tip: "导出的是轻量 JSON 文件，可以直接在「教师汇总」页导入分析。",
      },
      {
        icon: "02",
        title: "作答明细与过程回放",
        selectors: [".table-wrap"],
        desc: "这里按时间列出每次作答的耗时、提交次数、通过率和主要错因。",
        tip: "点击每行右侧的「回放」按钮，可以查看当时每次提交的代码修改对比。",
      },
    ],
    io: [
      {
        icon: "01",
        title: "筛选知识点与显示选项",
        selectors: [".toolbar"],
        desc: "勾选或取消左侧的知识点标签，可以只看你关心的章节；右侧复选框用来控制是否显示「拐点线」和「象限标注」。",
        tip: "默认先展示第 1 个知识点以免画面过杂，勾选其它标签或点「全选」可叠加对比多个章节。",
      },
      {
        icon: "02",
        title: "投入产出四象限图",
        selectors: ["#io-scatter-chart"],
        desc: "横轴是单题耗时，纵轴是通过率，虚线按你的中位数把练习分为「高效、深耕、敷衍、卡点」四个区域；菱形标记提示建议止损的耗时拐点。",
        tip: "点击图上的任意一个圆点，可以直接打开该次作答的代码修改回放。",
      },
      {
        icon: "03",
        title: "拐点提示与时间黑洞",
        selectors: ["#io-marginal-box", "#io-bh-tbody"],
        desc: "这里汇总了各知识点的建议止损时间，以及“耗时很长但通过率偏低”的重点卡点题目。",
        tip: "点击列表右侧的「过程回放」，可以复盘当时卡在哪一步。",
      },
    ],
    trajectory: [
      {
        icon: "01",
        title: "查看周度变化趋势",
        selectors: ["#traj-range", "#traj-chart"],
        desc: "在顶部切换最近 4 周、6 周、12 周或全部时间，查看每周平均通过率、耗时与各维度能力的变化曲线。",
        tip: "可以用它观察一段时间内自己的进步速度或状态波动。",
      },
      {
        icon: "02",
        title: "保存并对比历史快照",
        selectors: ["#traj-make-snap", "#traj-compare-wrap"],
        desc: "点击「生成能力快照」可把当前状态存档，之后可以在雷达图上叠加对比不同时间点的能力变化。",
        tip: "建议每周或考前各存一次快照，方便对照复盘。",
      },
    ],
    teacher: [
      {
        icon: "01",
        title: "导入学生数据或载入示例",
        selectors: ["#t-upload-btn", "#t-load-sample"],
        desc: "支持一次选择多名学生导出的 JSON 文件进行班级汇总分析，不会改动你本机已有的个人练习数据。",
        tip: "手头没有学生文件时，点击「载入 12 人示例班级」就能立刻查看汇总效果。",
      },
      {
        icon: "02",
        title: "查看班级共性薄弱点",
        selectors: ["#t-kp-bar", "#t-scatter"],
        desc: "左侧展示全班卡点比例最高的知识点排行，右侧列出高频报错与课前讲授建议，下方展示全班整体投入产出分布。",
        tip: "上机实验课前扫一眼排行，就能确定最需要集中讲解的内容。",
      },
    ],
    report: [
      {
        icon: "01",
        title: "切换报告视角并导出",
        selectors: ["#rep-mode-student", "#rep-mode-teacher", "#rep-print"],
        desc: "可在「学生自查版」和「提交教师版」之间切换报告侧重点，点击「打印 / 导出 PDF」即可生成排版好的 A4 报告。",
        tip: "在打印窗口选择「另存为 PDF」即可直接保存成文件上交。",
      },
      {
        icon: "02",
        title: "自定义报告内容与预览",
        selectors: ["#rep-preview"],
        desc: "下方为实时打印预览，你可以根据需要在上方勾选要保留或隐藏的图表与分析模块。",
        tip: "报告内容会随左上角选中的课程自动更新。",
      },
    ],
    questions: [
      {
        icon: "01",
        title: "新建与导入导出课程包",
        selectors: ["#cp-create", "#cp-import", "#cp-export"],
        desc: "点击「新建课程」可以自定义新学科及知识点依赖关系，也可以把整门课程导出成 JSON 文件分享或导入。",
        tip: "适合课程组或竞赛集训队整理专属练习题单。",
      },
      {
        icon: "02",
        title: "管理题目与测试用例",
        selectors: ["#qb-kp", "#qb-diff", "#qb-add"],
        desc: "可按知识点和难度筛选当前课程的全部题目，点「新增题目」添加新题，或在列表右侧编辑、删除已有题目。",
        tip: "新增题目时记得填写标准输入输出用例，方便提交后自动判题。",
      },
    ],
  };

  const TOUR_STATE = {
    active: false,
    page: null,
    steps: [],
    idx: 0,
    root: null,
  };

  function ensureTourRoot() {
    if (TOUR_STATE.root) return TOUR_STATE.root;
    const root = document.createElement("div");
    root.id = "ct-tour-root";
    root.className = "ct-tour-root hidden no-print";
    root.innerHTML = `
      <svg class="ct-tour-svg" id="ct-tour-svg" aria-hidden="true">
        <defs>
          <mask id="ct-tour-mask">
            <rect x="0" y="0" width="100%" height="100%" fill="#ffffff"></rect>
            <g id="ct-tour-cutouts"></g>
          </mask>
        </defs>
        <rect x="0" y="0" width="100%" height="100%" fill="rgba(15, 23, 42, 0.58)" mask="url(#ct-tour-mask)"></rect>
      </svg>
      <div class="ct-tour-rings" id="ct-tour-rings"></div>
      <div class="ct-tour-card" id="ct-tour-card" role="dialog" aria-modal="true">
        <div class="ct-tour-head">
          <div class="ct-tour-title-wrap">
            <span class="ct-tour-icon" id="ct-tour-icon">01</span>
            <span class="ct-tour-title" id="ct-tour-title"></span>
          </div>
          <div class="ct-tour-meta">
            <span id="ct-tour-count">1 / 1</span>
            <button type="button" class="ct-tour-skip" id="ct-tour-skip">跳过</button>
          </div>
        </div>
        <p class="ct-tour-desc" id="ct-tour-desc"></p>
        <div class="ct-tour-tip" id="ct-tour-tip"></div>
        <div class="ct-tour-foot">
          <div class="ct-tour-dots" id="ct-tour-dots"></div>
          <div class="ct-tour-actions">
            <button type="button" class="ct-tour-btn" id="ct-tour-prev">上一步</button>
            <button type="button" class="ct-tour-btn ct-tour-btn-primary" id="ct-tour-next">下一步</button>
          </div>
        </div>
      </div>
    `;
    document.body.appendChild(root);

    root.querySelector("#ct-tour-skip").addEventListener("click", () => closeTour(true));
    root.querySelector("#ct-tour-prev").addEventListener("click", () => {
      if (TOUR_STATE.idx > 0) {
        TOUR_STATE.idx -= 1;
        renderTourStep();
      }
    });
    root.querySelector("#ct-tour-next").addEventListener("click", () => {
      if (TOUR_STATE.idx < TOUR_STATE.steps.length - 1) {
        TOUR_STATE.idx += 1;
        renderTourStep();
      } else {
        closeTour(true);
      }
    });
    root.querySelector("#ct-tour-svg").addEventListener("click", () => closeTour(true));

    window.addEventListener("resize", () => {
      if (TOUR_STATE.active) positionTourStep();
    });
    window.addEventListener("scroll", () => {
      if (TOUR_STATE.active) positionTourStep();
    }, true);
    document.addEventListener("keydown", (e) => {
      if (!TOUR_STATE.active) return;
      if (e.key === "Escape") closeTour(true);
      else if (e.key === "ArrowRight" || e.key === "Enter") {
        e.preventDefault();
        if (TOUR_STATE.idx < TOUR_STATE.steps.length - 1) {
          TOUR_STATE.idx += 1;
          renderTourStep();
        } else {
          closeTour(true);
        }
      } else if (e.key === "ArrowLeft" && TOUR_STATE.idx > 0) {
        e.preventDefault();
        TOUR_STATE.idx -= 1;
        renderTourStep();
      }
    });

    TOUR_STATE.root = root;
    return root;
  }

  function resolveVisibleTargets(selectors) {
    const els = [];
    for (const sel of selectors || []) {
      const el = document.querySelector(sel);
      if (!el) continue;
      const r = el.getBoundingClientRect();
      const style = window.getComputedStyle(el);
      if (style.display === "none" || style.visibility === "hidden" || r.width < 4 || r.height < 4) continue;
      els.push(el);
    }
    return els;
  }

  function positionTourStep() {
    if (!TOUR_STATE.active) return;
    const step = TOUR_STATE.steps[TOUR_STATE.idx];
    const root = TOUR_STATE.root;
    const cutouts = root.querySelector("#ct-tour-cutouts");
    const rings = root.querySelector("#ct-tour-rings");
    const card = root.querySelector("#ct-tour-card");

    const els = resolveVisibleTargets(step.selectors);
    const pad = 6;
    const vw = window.innerWidth;
    const vh = window.innerHeight;

    cutouts.innerHTML = "";
    rings.innerHTML = "";

    let union = null;
    els.forEach((el) => {
      const r = el.getBoundingClientRect();
      // Properly clip against viewport edges so off-screen elements never stay pinned
      const left = Math.max(4, r.left - pad);
      const top = Math.max(4, r.top - pad);
      const right = Math.min(vw - 4, r.right + pad);
      const bottom = Math.min(vh - 4, r.bottom + pad);
      const w = right - left;
      const h = bottom - top;
      if (w < 6 || h < 6) return;

      const rectSvg = document.createElementNS("http://www.w3.org/2000/svg", "rect");
      rectSvg.setAttribute("x", String(left));
      rectSvg.setAttribute("y", String(top));
      rectSvg.setAttribute("width", String(w));
      rectSvg.setAttribute("height", String(h));
      rectSvg.setAttribute("rx", "10");
      rectSvg.setAttribute("ry", "10");
      rectSvg.setAttribute("fill", "#000000");
      cutouts.appendChild(rectSvg);

      const ring = document.createElement("div");
      ring.className = "ct-tour-ring";
      ring.style.left = `${left}px`;
      ring.style.top = `${top}px`;
      ring.style.width = `${w}px`;
      ring.style.height = `${h}px`;
      rings.appendChild(ring);

      if (!union) {
        union = { left, top, right, bottom };
      } else {
        union.left = Math.min(union.left, left);
        union.top = Math.min(union.top, top);
        union.right = Math.max(union.right, right);
        union.bottom = Math.max(union.bottom, bottom);
      }
    });

    // Position floating popover card smartly without clipping viewport
    const cw = card.offsetWidth || 368;
    const ch = card.offsetHeight || 220;
    const margin = 14;
    let cx = Math.round((vw - cw) / 2);
    let cy = Math.round((vh - ch) / 2);

    if (union) {
      const spaceBelow = vh - union.bottom - margin;
      const spaceAbove = union.top - margin;
      const spaceRight = vw - union.right - margin;
      const spaceLeft = union.left - margin;

      if (spaceRight >= cw && union.right < vw * 0.72) {
        cx = union.right + margin;
        cy = Math.min(Math.max(margin, union.top + 20), vh - ch - margin);
      } else if (spaceBelow >= ch) {
        cy = union.bottom + margin;
        cx = Math.min(Math.max(margin, union.left), vw - cw - margin);
      } else if (spaceLeft >= cw) {
        cx = union.left - cw - margin;
        cy = Math.min(Math.max(margin, union.top + 20), vh - ch - margin);
      } else if (spaceAbove >= ch) {
        cy = union.top - ch - margin;
        cx = Math.min(Math.max(margin, union.left), vw - cw - margin);
      } else {
        cx = Math.max(margin, vw - cw - margin);
        cy = Math.max(margin, vh - ch - margin);
      }
    }

    card.style.left = `${Math.round(Math.min(Math.max(12, cx), vw - cw - 12))}px`;
    card.style.top = `${Math.round(Math.min(Math.max(12, cy), vh - ch - 12))}px`;
  }

  function renderTourStep() {
    if (!TOUR_STATE.active) return;
    const step = TOUR_STATE.steps[TOUR_STATE.idx];
    const root = TOUR_STATE.root;

    root.querySelector("#ct-tour-icon").textContent = step.icon || String(TOUR_STATE.idx + 1).padStart(2, "0");
    root.querySelector("#ct-tour-title").textContent = step.title;
    root.querySelector("#ct-tour-count").textContent = `${TOUR_STATE.idx + 1} / ${TOUR_STATE.steps.length}`;
    root.querySelector("#ct-tour-desc").textContent = step.desc;
    const tipEl = root.querySelector("#ct-tour-tip");
    if (step.tip) {
      tipEl.textContent = step.tip;
      tipEl.style.display = "block";
    } else {
      tipEl.style.display = "none";
    }

    const dots = root.querySelector("#ct-tour-dots");
    dots.innerHTML = TOUR_STATE.steps
      .map((_, i) => `<span class="ct-tour-dot${i === TOUR_STATE.idx ? " active" : ""}"></span>`)
      .join("");

    const prevBtn = root.querySelector("#ct-tour-prev");
    const nextBtn = root.querySelector("#ct-tour-next");
    prevBtn.disabled = TOUR_STATE.idx === 0;
    nextBtn.textContent = TOUR_STATE.idx === TOUR_STATE.steps.length - 1 ? "我知道了" : "下一步";

    const targets = resolveVisibleTargets(step.selectors);
    if (targets.length > 0) {
      const r = targets[0].getBoundingClientRect();
      if (r.top < 12 || r.bottom > window.innerHeight - 12) {
        setTourScrollLock(false);
        targets[0].scrollIntoView({ behavior: "auto", block: "center" });
        setTourScrollLock(true);
      }
    }
    positionTourStep();
  }

  function setTourScrollLock(locked) {
    document.documentElement.classList.toggle("ct-tour-open", locked);
    document.body.classList.toggle("ct-tour-open", locked);
  }

  function closeTour(markSeen) {
    if (markSeen && TOUR_STATE.page) {
      try {
        localStorage.setItem(TOUR_STORAGE_PREFIX + TOUR_STATE.page, "1");
      } catch (_) {}
    }
    TOUR_STATE.active = false;
    setTourScrollLock(false);
    if (TOUR_STATE.root) TOUR_STATE.root.classList.add("hidden");
  }

  function startPageTour(page, force) {
    const rawSteps = PAGE_TOURS[page];
    if (!rawSteps || !rawSteps.length) return;
    if (!force) {
      try {
        if (localStorage.getItem(TOUR_STORAGE_PREFIX + page) === "1") return;
      } catch (_) {}
    }
    // Keep only steps that have at least one visible target (fallback to all if none)
    const visibleSteps = rawSteps.filter((s) => resolveVisibleTargets(s.selectors).length > 0);
    const steps = visibleSteps.length ? visibleSteps : [rawSteps[0]];

    const root = ensureTourRoot();
    TOUR_STATE.active = true;
    TOUR_STATE.page = page;
    TOUR_STATE.steps = steps;
    TOUR_STATE.idx = 0;
    setTourScrollLock(true);
    root.classList.remove("hidden");
    renderTourStep();
  }

  function maybeStartPageTour(page, seq) {
    setTimeout(() => {
      if (seq !== _routeSeq || STATE.currentPage !== page) return;
      startPageTour(page, false);
    }, 260);
  }

  const guideBtn = document.getElementById("btn-page-guide");
  if (guideBtn) {
    guideBtn.addEventListener("click", () => startPageTour(STATE.currentPage, true));
  }

  // ---------- Hash Router ----------

  function parseRoute() {
    const raw = (window.location.hash || "#practice").slice(1);
    const [path, queryStr] = raw.split("?");
    const page = PAGE_TITLES[path] ? path : "practice";
    const params = new URLSearchParams(queryStr || "");
    return { page, params };
  }

  let _routeSeq = 0;

  async function renderCurrentRoute() {
    const mySeq = ++_routeSeq;
    closeTour(false);
    disposeCharts();
    const { page, params } = parseRoute();
    STATE.currentPage = page;

    document.getElementById("page-title").textContent = PAGE_TITLES[page] || "作答";
    const subEl = document.getElementById("page-subtitle");
    if (subEl) subEl.textContent = PAGE_SUBTITLES[page] || "";
    document.querySelectorAll("#main-nav .nav-item").forEach((el) => {
      el.classList.toggle("active", el.dataset.page === page);
    });

    try {
      if (!STATE.status) await refreshStatus();
      if (mySeq !== _routeSeq) return;
      if (page === "dashboard") await renderDashboard();
      else if (page === "practice") await renderPractice(params);
      else if (page === "records") await renderRecords();
      else if (page === "io") await renderIO();
      else if (page === "trajectory") await renderTrajectory();
      else if (page === "teacher") await renderTeacher();
      else if (page === "report") await renderReport();
      else if (page === "questions") await renderQuestions();
      if (mySeq === _routeSeq) maybeStartPageTour(page, mySeq);
    } catch (e) {
      if (mySeq !== _routeSeq) return;
      document.getElementById("page-container").innerHTML =
        `<div class="card empty-state" style="color:var(--danger);">页面加载出错：${esc(e.message)}</div>`;
    }
  }

  window.addEventListener("hashchange", renderCurrentRoute);

  // Boot: parallel pre-warm status + initial practice questions to cut first-load RTT
  (async function boot() {
    const hash = window.location.hash || "#practice";
    const statusPromise = refreshStatus();
    if (hash === "#practice" || hash === "#" || hash === "") {
      api("/api/questions?" + cq()).catch(() => {});
    } else if (hash === "#dashboard") {
      api("/api/dashboard?" + cq()).catch(() => {});
    }
    await statusPromise;
    if (!window.location.hash) {
      window.location.hash = "#practice";
    } else {
      await renderCurrentRoute();
    }
  })();
})();
