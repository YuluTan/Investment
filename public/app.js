const form = document.getElementById("form");
const codeInput = document.getElementById("code");
const submit = document.getElementById("submit");
const statusEl = document.getElementById("status");
const resultEl = document.getElementById("result");
const fundTitle = document.getElementById("fundTitle");
const thead = document.getElementById("thead");
const tbody = document.getElementById("tbody");
const aiBtn = document.getElementById("aiBtn");
const excelBtn = document.getElementById("excelBtn");
const aiText = document.getElementById("aiText");

function fmt(n) {
  if (n == null || Number.isNaN(n)) return "—";
  return Number(n).toLocaleString("zh-CN", { maximumFractionDigits: 2 });
}

function fmtPct(n) {
  if (n == null || Number.isNaN(n)) return "—";
  return `${Number(n).toFixed(2)}%`;
}

function cellClass(change) {
  if (change === "up") return "cell-up";
  if (change === "down") return "cell-down";
  if (change === "new") return "cell-new";
  return "";
}

function setStatus(msg, isError) {
  statusEl.hidden = !msg;
  statusEl.textContent = msg || "";
  statusEl.style.color = isError ? "#f87171" : "#f0c674";
}

function renderPivot(pivot) {
  const { periods, stocks } = pivot;
  const trHead = document.createElement("tr");
  trHead.innerHTML = `<th class="sticky-col">股票代码</th><th class="sticky-col">股票名称</th><th class="sticky-col">行业</th><th class="sticky-col">PE</th><th class="sticky-col">总市值(亿)</th>`;
  for (const p of periods) {
    const th = document.createElement("th");
    th.className = "pivot-period-th";
    const dateLabel = p.reportDate || p.periodLabel;
    th.innerHTML = `<span class="pivot-ph">${escapeHtml(dateLabel)}</span>`;
    trHead.appendChild(th);
  }
  thead.innerHTML = "";
  thead.appendChild(trHead);

  tbody.innerHTML = "";
  for (const row of stocks) {
    const tr = document.createElement("tr");
    const peStr =
      row.pe != null && Number.isFinite(row.pe) ? String(Number(row.pe).toFixed(2)) : "—";
    const capStr =
      row.totalMktCapYi != null && Number.isFinite(row.totalMktCapYi)
        ? String(Number(row.totalMktCapYi).toLocaleString("zh-CN", { maximumFractionDigits: 2 }))
        : "—";
    tr.innerHTML = `<td class="sticky-col">${escapeHtml(row.stockCode)}</td><td class="sticky-col">${escapeHtml(
      row.stockName
    )}</td><td class="sticky-col industry-cell">${escapeHtml(row.industry || "—")}</td><td class="sticky-col">${escapeHtml(peStr)}</td><td class="sticky-col">${escapeHtml(capStr)}</td>`;
    for (let i = 0; i < periods.length; i++) {
      const td = document.createElement("td");
      const c = row.cells[i];
      if (!c) {
        td.className = "pivot-cell empty-cell";
        td.textContent = "—";
      } else {
        td.className = `pivot-cell ${cellClass(c.shareChange)}`;
        td.innerHTML = `<span class="pv-line">股数 ${fmt(c.sharesWan)} 万</span><span class="pv-line">市值 ${fmt(
          c.mvWan
        )} 万</span><span class="pv-line">净值 ${fmtPct(c.pctNav)}</span>`;
      }
      tr.appendChild(td);
    }
    tbody.appendChild(tr);
  }
}

function escapeHtml(s) {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function isNetworkError(err) {
  const msg = String(err?.message || err || "").toLowerCase();
  return (
    err instanceof TypeError ||
    msg.includes("network") ||
    msg.includes("failed to fetch") ||
    msg.includes("load failed")
  );
}

async function fetchHoldingsStream(code) {
  const res = await fetch(`/api/holdings/${encodeURIComponent(code)}/stream`);
  if (!res.ok) throw new Error(res.statusText);
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let finalData = null;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop() || "";
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const obj = JSON.parse(line);
        if (obj.progress) setStatus(obj.progress, false);
        if (obj.error) throw new Error(obj.error);
        if (obj.result) finalData = obj.result;
      } catch (parseErr) {
        if (parseErr instanceof SyntaxError) continue;
        throw parseErr;
      }
    }
  }
  if (!finalData) throw new Error("未获取到数据");
  return finalData;
}

async function warmInstance() {
  for (let i = 0; i < 15; i++) {
    try {
      const r = await fetch("/api/warm", { cache: "no-store" });
      if (r.ok) return true;
    } catch {
      /* retry */
    }
    await new Promise((r) => setTimeout(r, 4000));
  }
  return false;
}

warmInstance().then((ok) => {
  if (!ok) return;
  setStatus("服务已就绪，可输入基金代码查询", false);
  setTimeout(() => setStatus("", false), 4000);
});

form.addEventListener("submit", async (e) => {
  e.preventDefault();
  const code = codeInput.value.replace(/\D/g, "");
  if (!code) {
    setStatus("请输入基金代码", true);
    return;
  }

  setStatus("正在拉取持仓数据…", false);
  resultEl.hidden = true;
  aiText.hidden = true;
  aiText.textContent = "";
  if (excelBtn) excelBtn.disabled = true;
  submit.disabled = true;

  try {
    await warmInstance();
    let finalData;
    let lastErr;
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        if (attempt > 1) {
          setStatus(`第 ${attempt} 次重试，正在唤醒服务（约 40 秒）…`, false);
          await new Promise((r) => setTimeout(r, 40000));
        }
        finalData = await fetchHoldingsStream(code);
        lastErr = null;
        break;
      } catch (err) {
        lastErr = err;
        if (!isNetworkError(err)) throw err;
      }
    }
    if (!finalData) throw lastErr || new Error("连接失败");

    const nq = finalData.pivot?.periods?.length ?? 0;
    fundTitle.textContent = `${finalData.fundName}（${finalData.code}）· 透视表 ${nq} 个报告期`;
    renderPivot(finalData.pivot);

    resultEl.hidden = false;
    setStatus("", false);
    window.__lastCode = finalData.code;
    if (excelBtn) excelBtn.disabled = false;
  } catch (err) {
    if (isNetworkError(err)) {
      setStatus(
        "连接仍失败：请刷新页面，看到「服务已就绪」后再查询；完整行业/PE 请用本地 npm start。",
        true
      );
    } else {
      setStatus(err.message || "请求失败", true);
    }
  } finally {
    submit.disabled = false;
  }
});

excelBtn?.addEventListener("click", () => {
  const code = window.__lastCode || codeInput.value.replace(/\D/g, "");
  if (!code) return;
  window.location.href = `/api/holdings/${encodeURIComponent(code)}/excel`;
});

aiBtn.addEventListener("click", async () => {
  const code = window.__lastCode || codeInput.value.replace(/\D/g, "");
  if (!code) return;
  aiBtn.disabled = true;
  aiText.hidden = false;
  aiText.textContent = "正在请求 AI…";
  try {
    const res = await fetch("/api/ai/summary", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || res.statusText);
    aiText.textContent = data.text || "（无内容）";
  } catch (e) {
    aiText.textContent = e.message || "AI 调用失败";
  } finally {
    aiBtn.disabled = false;
  }
});
