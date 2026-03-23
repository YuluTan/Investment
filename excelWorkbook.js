import ExcelJS from "exceljs";

/** 与网页一致：股数增加浅红、减少浅绿（ARGB） */
const FILL_UP = {
  type: "pattern",
  pattern: "solid",
  fgColor: { argb: "FFFFCDCD" },
};
const FILL_DOWN = {
  type: "pattern",
  pattern: "solid",
  fgColor: { argb: "FFC8E6C9" },
};

function applyChangeFill(cell, shareChange) {
  if (shareChange === "up") cell.fill = FILL_UP;
  else if (shareChange === "down") cell.fill = FILL_DOWN;
}

function sanitizeSheetName(name) {
  let s = String(name || "sheet").replace(/[\\/*?:\[\]]/g, "-");
  s = s.slice(0, 31);
  return s || "sheet";
}

function uniqueSheetName(base, used) {
  let s = sanitizeSheetName(base);
  let candidate = s;
  let i = 2;
  while (used.has(candidate)) {
    const suffix = `_${i}`;
    candidate = (s.slice(0, Math.max(1, 31 - suffix.length)) + suffix).slice(0, 31);
    i += 1;
  }
  used.add(candidate);
  return candidate;
}

export async function buildHoldingsWorkbook(payload) {
  const { fundName, code, pivot } = payload;
  const wb = new ExcelJS.Workbook();
  wb.creator = "fund-holdings-tracker";
  wb.created = new Date();

  const periods = pivot.periods;
  const usedNames = new Set(["汇总"]);

  const ws0 = wb.addWorksheet("汇总", {
    views: [{ state: "frozen", ySplit: 1, xSplit: 0 }],
  });
  const summaryHeader = [
    "股票代码",
    "股票名称",
    "行业",
    "PE",
    "总市值(亿元)",
    ...periods.map((p) => p.reportDate || p.periodLabel),
  ];
  const h0 = ws0.addRow(summaryHeader);
  h0.font = { bold: true };

  const firstPeriodCol = 6;

  for (const s of pivot.stocks) {
    const peVal = s.pe != null && Number.isFinite(s.pe) ? Number(s.pe) : "";
    const capVal =
      s.totalMktCapYi != null && Number.isFinite(s.totalMktCapYi) ? Number(s.totalMktCapYi) : "";
    const rowVals = [s.stockCode, s.stockName, s.industry || "", peVal, capVal];
    for (let i = 0; i < periods.length; i++) {
      const c = s.cells[i];
      rowVals.push(c != null && c.sharesWan != null ? Number(c.sharesWan) : "");
    }
    const r = ws0.addRow(rowVals);
    for (let i = 0; i < periods.length; i++) {
      const ch = s.cells[i]?.shareChange;
      applyChangeFill(r.getCell(firstPeriodCol + i), ch);
    }
  }
  ws0.columns.forEach((col, i) => {
    col.width = i < 3 ? 14 : 12;
  });

  for (let qi = 0; qi < periods.length; qi++) {
    const p = periods[qi];
    const name = uniqueSheetName(p.reportDate || p.periodLabel, usedNames);
    const ws = wb.addWorksheet(name, {
      views: [{ state: "frozen", ySplit: 1 }],
    });
    const head = ws.addRow([
      "股票代码",
      "股票名称",
      "行业",
      "持股数(万股)",
      "持仓市值(万元)",
      "持股数较上季变动(万股)",
    ]);
    head.font = { bold: true };

    const rows = pivot.stocks
      .map((s) => ({ s, c: s.cells[qi] }))
      .filter(({ c }) => c != null)
      .sort((a, b) => (b.c.mvWan ?? 0) - (a.c.mvWan ?? 0));

    for (const { s, c } of rows) {
      const delta =
        c.shareDeltaWan == null || Number.isNaN(c.shareDeltaWan) ? "" : Number(c.shareDeltaWan);
      const r = ws.addRow([
        s.stockCode,
        s.stockName,
        s.industry || "",
        c.sharesWan != null ? Number(c.sharesWan) : "",
        c.mvWan != null ? Number(c.mvWan) : "",
        delta,
      ]);
      r.eachCell({ includeEmpty: true }, (cell) => {
        applyChangeFill(cell, c.shareChange);
      });
    }
    ws.columns = [
      { width: 10 },
      { width: 12 },
      { width: 14 },
      { width: 14 },
      { width: 16 },
      { width: 20 },
    ];
  }

  const buf = await wb.xlsx.writeBuffer();
  return {
    buffer: Buffer.from(buf),
    filename: `${fundName || "基金"}_${code}_持仓.xlsx`.replace(/[/\\?%*:|"<>]/g, "-"),
  };
}
