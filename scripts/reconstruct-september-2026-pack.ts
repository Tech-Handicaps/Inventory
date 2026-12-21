/**
 * Reconstruct September 2026 finance pack from the stored October pack by
 * reversing October-only register events. September audit has no asset status moves.
 *
 * Clearly labelled as reconstructed. Does NOT email finance.
 *
 * Run: npx tsx scripts/reconstruct-september-2026-pack.ts --apply
 */
import { createAuditLog } from "../src/lib/audit/audit-log";
import { formatDateTime } from "../src/lib/dates/format";
import { loadLogoForPdf } from "../src/lib/pdf/load-logo";
import { renderFinanceFieldListingPdf } from "../src/lib/pdf/render-finance-field-listing";
import { renderFinanceMonthOnMonthPdf } from "../src/lib/pdf/render-finance-month-on-month";
import { renderFinanceYearlyPdf } from "../src/lib/pdf/render-finance-yearly";
import { renderReconcileReportPdf } from "../src/lib/pdf/render-reconcile-report";
import { renderStockBreakdownPdf } from "../src/lib/pdf/render-stock-breakdown-report";
import { prisma } from "../src/lib/prisma";
import {
  notesPrefaceHtml,
  type AuditorNotes,
} from "../src/lib/reports/auditor-notes";
import { AUDITOR_NOTES_KEY, AUDITOR_NOTES_SEED } from "../src/lib/reports/prior-company-seed";
import {
  ALL_REPORT_ASSET_TYPES,
  reportAssetTypeLabel,
  type ReportAssetTypeId,
} from "../src/lib/reports/asset-types";
import {
  buildFinanceMonthOnMonth,
  financePositionFromSnapshot,
  type FinanceMonthPosition,
} from "../src/lib/reports/finance-month-on-month";
import { buildFinanceYearly } from "../src/lib/reports/finance-yearly";
import {
  type FinanceFieldUnit,
  type FinancePackSnapshot,
} from "../src/lib/reports/finance-month-pack";
import {
  loadDecember2025Workbook,
  loadStoredFinancePositions,
} from "../src/lib/reports/load-finance-month-positions";
import { anyNotesFirst, monthLabelOf } from "../src/lib/reports/period-catalog";
import { invalidateReportPeriods } from "../src/lib/reports/period-records";
import {
  type FullStatusReconcileRow,
  type StockBreakdownReport,
  type StockReconcileReport,
} from "../src/lib/reports/stock-reconcile";
import { storeOfficialFinancePack } from "../src/lib/reports/store-finance-month-pack";
import { ensurePeriodDocumentBucket, newStoragePath, sha256Hex } from "../src/lib/reports/period-documents";
import { createSupabaseAdmin } from "../src/lib/supabase/admin";
import { PERIOD_DOCUMENT_BUCKET } from "../src/lib/reports/period-documents";

const APPLY = process.argv.includes("--apply");
const MONTH_KEY = "2026-09";
const THEEWATER_SERIAL = "8KV45M2";
const EAST_LONDON_SERIAL = "5G88G33";

function emptyFull(typeId: ReportAssetTypeId): FullStatusReconcileRow {
  return {
    assetTypeId: typeId,
    assetTypeLabel: reportAssetTypeLabel(typeId),
    newStock: 0,
    refurbished: 0,
    totalStock: 0,
    deployed: 0,
    assessment: 0,
    repair: 0,
    writtenOff: 0,
    grandTotal: 0,
  };
}

function rebuildReconcile(typeTotals: FinancePackSnapshot["typeTotals"]): StockReconcileReport {
  const typeRows = ALL_REPORT_ASSET_TYPES.map((type) => {
    const row = typeTotals.find((t) => t.assetType === type.id);
    if (!row) return emptyFull(type.id);
    return {
      assetTypeId: type.id as ReportAssetTypeId,
      assetTypeLabel: row.label,
      newStock: row.newStock,
      refurbished: row.refurbished,
      totalStock: row.usable,
      deployed: row.deployed,
      assessment: row.assessment,
      repair: row.inRepair,
      writtenOff: row.writtenOff,
      grandTotal: row.register,
    };
  });
  const main = typeRows.filter((r) => r.assetTypeId !== "other");
  const other = typeRows.find((r) => r.assetTypeId === "other")!;
  const sum = (pick: (r: FullStatusReconcileRow) => number) =>
    main.reduce((a, r) => a + pick(r), 0);

  return {
    generatedNote:
      "RECONSTRUCTED — September 2026 pack rebuilt from the stored October 2026 pack by reversing October-only register events (Theewaterskloof add; East London write-off). September itself had no asset status moves in the audit log. Not the original emailed pack.",
    stockRows: main.map((r) => ({
      assetTypeId: r.assetTypeId,
      assetTypeLabel: r.assetTypeLabel,
      newStock: r.newStock,
      refurbished: r.refurbished,
      totalStock: r.totalStock,
    })),
    stockGrandTotal: {
      newStock: sum((r) => r.newStock),
      refurbished: sum((r) => r.refurbished),
      totalStock: sum((r) => r.totalStock),
    },
    fullStatusRows: main,
    fullStatusGrandTotal: {
      newStock: sum((r) => r.newStock),
      refurbished: sum((r) => r.refurbished),
      totalStock: sum((r) => r.totalStock),
      deployed: sum((r) => r.deployed),
      assessment: sum((r) => r.assessment),
      repair: sum((r) => r.repair),
      writtenOff: sum((r) => r.writtenOff),
      grandTotal: sum((r) => r.grandTotal),
    },
    typeRows,
    uncategorizedCount: other.grandTotal,
  };
}

function rebuildBreakdown(
  lines: { statusCode: string; makeModel: string; count: number }[]
): StockBreakdownReport {
  const statuses = [
    { code: "new_stock", label: "New Stock" },
    { code: "refurbished", label: "Refurbished" },
    { code: "written_off", label: "Written Off" },
  ];
  return {
    sections: statuses.map(({ code, label }) => {
      const models = lines
        .filter((l) => l.statusCode === code)
        .map((l) => ({
          makeModel: l.makeModel,
          count: l.count,
          assets: Array.from({ length: l.count }, (_, i) => ({
            assetName: `${l.makeModel} (reconstructed #${i + 1})`,
            serialNumber: null as string | null,
          })),
        }));
      return {
        statusLabel: label,
        statusCode: code,
        totalCount: models.reduce((a, m) => a + m.count, 0),
        models,
      };
    }),
  };
}

async function main() {
  const existing = await prisma.financeMonthPack.findUnique({
    where: { monthKey: MONTH_KEY },
    select: { id: true },
  });
  if (existing) {
    console.error("September 2026 pack already exists — aborting.");
    process.exit(1);
  }

  const oct = await prisma.financeMonthPack.findUnique({
    where: { monthKey: "2026-10" },
    include: {
      lines: { orderBy: { sortOrder: "asc" } },
      types: { orderBy: { sortOrder: "asc" } },
      fieldUnits: { orderBy: { sortOrder: "asc" } },
    },
  });
  if (!oct) throw new Error("October 2026 pack not found");

  const eastLondon = await prisma.asset.findFirst({
    where: { serialNumber: EAST_LONDON_SERIAL },
    select: {
      manufacturer: true,
      model: true,
      category: true,
      tags: true,
      assetName: true,
    },
  });
  if (!eastLondon) throw new Error("East London serial 5G88G33 not found");

  // Reverse Oct-only events from stored October pack.
  const septLines = oct.lines
    .filter(
      (l) =>
        !(
          l.statusCode === "written_off" &&
          l.makeModel.toLowerCase().includes("5270")
        )
    )
    .map((l, sortOrder) => ({
      statusCode: l.statusCode,
      makeModel: l.makeModel,
      count: l.count,
      sortOrder,
    }));

  const septTypes = oct.types.map((t) => {
    if (t.assetType !== "hardware") {
      return {
        assetType: t.assetType,
        label: t.label,
        sortOrder: t.sortOrder,
        newStock: t.newStock,
        refurbished: t.refurbished,
        usable: t.usable,
        deployed: t.deployed,
        assessment: t.assessment,
        inRepair: t.inRepair,
        writtenOff: t.writtenOff,
        register: t.register,
      };
    }
    // Hardware: −Theewaterskloof (deployed), undo East London write-off (WO→deployed)
    return {
      assetType: t.assetType,
      label: t.label,
      sortOrder: t.sortOrder,
      newStock: t.newStock,
      refurbished: t.refurbished,
      usable: t.usable,
      deployed: t.deployed - 1 + 1,
      assessment: 0,
      inRepair: 0,
      writtenOff: t.writtenOff - 1,
      register: t.register - 1,
    };
  });

  const totals = {
    newStock: oct.newStock,
    refurbished: oct.refurbished,
    usable: oct.usable,
    deployed: oct.deployed - 1 + 1,
    assessment: 0,
    inRepair: 0,
    writtenOff: oct.writtenOff - 1,
    register: oct.register - 1,
  };

  const fieldWithoutTheewater = oct.fieldUnits.filter(
    (u) => u.serialNumber !== THEEWATER_SERIAL
  );
  const eastLondonUnit: FinanceFieldUnit = {
    assetType: "hardware",
    label: "Hardware",
    manufacturer: eastLondon.manufacturer?.trim() || "Dell Inc.",
    model: eastLondon.model?.trim() || "OptiPlex 5270 AIO",
    serialNumber: EAST_LONDON_SERIAL,
    sortOrder: 0,
  };
  const septFieldUnits: FinanceFieldUnit[] = [...fieldWithoutTheewater, eastLondonUnit]
    .map((u) => ({
      assetType: u.assetType as ReportAssetTypeId,
      label: u.label,
      manufacturer: u.manufacturer,
      model: u.model,
      serialNumber: u.serialNumber,
      sortOrder: 0,
    }))
    .sort((a, b) => {
      const typeOrder = ALL_REPORT_ASSET_TYPES.map((t) => t.id);
      const byType =
        typeOrder.indexOf(a.assetType) - typeOrder.indexOf(b.assetType);
      if (byType !== 0) return byType;
      return (
        a.manufacturer.localeCompare(b.manufacturer) ||
        a.model.localeCompare(b.model) ||
        a.serialNumber.localeCompare(b.serialNumber)
      );
    })
    .map((u, sortOrder) => ({ ...u, sortOrder }));

  if (septFieldUnits.length !== totals.deployed) {
    throw new Error(
      `Field listing ${septFieldUnits.length} ≠ deployed ${totals.deployed}`
    );
  }

  const reconcile = rebuildReconcile(septTypes);
  const breakdown = rebuildBreakdown(septLines);
  const monthLabel = monthLabelOf(MONTH_KEY);
  const monthEndingLabel = `For month ending ${monthLabel}`;
  const reconstructionBanner =
    "RECONSTRUCTED from October 2026 stored pack (not the original emailed PDF)";

  console.log(
    JSON.stringify(
      {
        dryRun: !APPLY,
        totals,
        lines: septLines,
        types: septTypes,
        fieldUnits: septFieldUnits.length,
        banner: reconstructionBanner,
      },
      null,
      2
    )
  );

  if (!APPLY) {
    console.log("Dry run only. Pass --apply to store the pack (no email).");
    return;
  }

  const snapshot: FinancePackSnapshot = {
    totals,
    lines: septLines,
    typeTotals: septTypes,
    fieldUnits: septFieldUnits,
  };
  const septPosition: FinanceMonthPosition = financePositionFromSnapshot(
    MONTH_KEY,
    monthEndingLabel,
    snapshot
  );
  const stored = await loadStoredFinancePositions();
  const positions = [
    septPosition,
    ...stored.filter((p) => p.monthKey !== MONTH_KEY),
  ].sort((a, b) => a.monthKey.localeCompare(b.monthKey));

  const generatedAt = formatDateTime(new Date());
  // Load auditor notes directly — unstable_cache does not work outside Next.js.
  const noteRow = await prisma.reportNote.findUnique({
    where: { key: AUDITOR_NOTES_KEY },
  });
  const auditorNotes: AuditorNotes = noteRow
    ? {
        title: noteRow.title,
        markdown: noteRow.markdown,
        version: noteRow.version,
        updatedAt: noteRow.updatedAt.toISOString(),
      }
    : { ...AUDITOR_NOTES_SEED, version: 0, updatedAt: null };
  const yearlyPreface = anyNotesFirst(["2025-12"])
    ? notesPrefaceHtml(auditorNotes)
    : null;
  const monthOnMonthPreface = anyNotesFirst(positions.map((row) => row.monthKey))
    ? notesPrefaceHtml(auditorNotes)
    : null;
  const [logoSource, december2025] = await Promise.all([
    loadLogoForPdf(),
    loadDecember2025Workbook(),
  ]);

  const subtitleBase = `${monthEndingLabel} · ${reconstructionBanner}`;
  // Sequential PDFs — parallel Chromium pages have hung locally.
  console.log("Rendering reconcile PDF…");
  const reconcilePdf = await renderReconcileReportPdf({
    title: "Monthly Stock Reconcile Report",
    subtitle: `Finance reconciliation — ${subtitleBase}`,
    generatedAt,
    logoSource,
    report: reconcile,
  });
  console.log("Rendering breakdown PDF…");
  const breakdownPdf = await renderStockBreakdownPdf({
    title: "Stock Breakdown by Make / Model",
    subtitle: subtitleBase,
    generatedAt,
    logoSource,
    report: breakdown,
  });
  console.log("Rendering month-on-month PDF…");
  const monthOnMonthPdf = await renderFinanceMonthOnMonthPdf({
    prefaceHtml: monthOnMonthPreface,
    report: buildFinanceMonthOnMonth(positions),
    generatedAt,
    logoSource,
  });
  console.log("Rendering yearly PDF…");
  const yearlyPdf = await renderFinanceYearlyPdf({
    prefaceHtml: yearlyPreface,
    report: buildFinanceYearly({ december2025, financePositions: positions }),
    generatedAt,
    logoSource,
  });
  console.log("Rendering field listing PDF…");
  const fieldListingPdf = await renderFinanceFieldListingPdf({
    monthEndingLabel: `${monthEndingLabel} · ${reconstructionBanner}`,
    units: septFieldUnits,
    generatedAt,
    logoSource,
  });
  console.log("PDFs ready — storing…");

  const result = await storeOfficialFinancePack({
    monthKey: MONTH_KEY,
    monthLabel,
    monthEndingLabel,
    generatedBy: "reconstructed-from-2026-10",
    reconcilePdf,
    breakdownPdf,
    monthOnMonthPdf,
    yearlyPdf,
    fieldListingPdf,
    reconcile,
    breakdown,
    fieldUnits: septFieldUnits,
  });

  if (!result.stored) {
    throw new Error("Store returned alreadyKept / not stored");
  }

  // Mark as reconstructed close date (1 Oct 2026 morning SAST), no recipients.
  await prisma.financeMonthPack.update({
    where: { monthKey: MONTH_KEY },
    data: {
      sentAt: new Date("2026-10-01T06:00:00.000Z"),
      recipientCount: 0,
      recipients: [],
      generatedBy: "reconstructed-from-2026-10",
    },
  });

  // File the reconcile PDF under period documents as a re-imported pack marker.
  await ensurePeriodDocumentBucket();
  const noteName = "hna-monthly-stock-reconcile-2026-09-RECONSTRUCTED.pdf";
  const notePath = newStoragePath(MONTH_KEY, noteName);
  const { error: uploadError } = await createSupabaseAdmin()
    .storage.from(PERIOD_DOCUMENT_BUCKET)
    .upload(notePath, reconcilePdf, { contentType: "application/pdf", upsert: false });
  if (uploadError) {
    console.warn("Period document upload failed:", uploadError.message);
  } else {
    await prisma.periodDocument.create({
      data: {
        monthKey: MONTH_KEY,
        kind: "reimported_pack",
        title: "Reconstructed September 2026 reconcile (from October pack)",
        fileName: noteName,
        storagePath: notePath,
        mimeType: "application/pdf",
        sizeBytes: reconcilePdf.length,
        sha256: sha256Hex(reconcilePdf),
        flag: "Reconstructed – not the original emailed pack",
        notes:
          "Built by reversing October-only events from the stored October 2026 pack (removed Theewaterskloof 8KV45M2; restored East London 5G88G33 from write-off). Full pack PDFs/CSV are under Monthly pack.",
        documentDate: new Date("2026-09-30T10:00:00.000Z"),
        uploadedBy: "system-reconstruction",
      },
    });
  }

  await createAuditLog({
    userId: null,
    actionType: "report.pack_reimported",
    notes: `Reconstructed September 2026 finance pack from October 2026 stored pack (register ${totals.register})`,
    metadata: {
      monthKey: MONTH_KEY,
      method: "reverse_october_pack",
      totals,
      reversed: {
        removedSerial: THEEWATER_SERIAL,
        restoredWrittenOffSerial: EAST_LONDON_SERIAL,
      },
      generatedBy: "reconstructed-from-2026-10",
    },
  });

  invalidateReportPeriods();
  console.log(
    JSON.stringify(
      {
        ok: true,
        monthKey: MONTH_KEY,
        storedFiles: result.files.map((f) => f.path),
        totals,
      },
      null,
      2
    )
  );
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
