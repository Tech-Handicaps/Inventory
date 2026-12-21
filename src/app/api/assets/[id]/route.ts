import { Prisma } from "@prisma/client";
import { NextRequest, NextResponse } from "next/server";
import { createAuditLog } from "@/lib/audit/audit-log";
import { requireApiAuth } from "@/lib/auth/api-auth";
import { optionalIsoDateFromBody } from "@/lib/dates/optional-iso-date";
import {
  parseTagsFromUnknown,
  resolveTagsForSave,
} from "@/lib/inventory/asset-tags";
import {
  createRefurbishedAcknowledgementAndNotify,
  createWrittenOffAcknowledgementAndNotify,
} from "@/lib/finance/acknowledgement-notify";
import {
  createDispatchVoucherAndNotify,
  shouldIssueDispatchVoucher,
} from "@/lib/finance/dispatch-notify";
import {
  deployReservedReplacement,
  releaseReplacementReservation,
} from "@/lib/finance/replacement-reservation";
import {
  detachAssistFromAsset,
  hardwareBoardMoveError,
  isDepotStockStatus,
} from "@/lib/zoho/assist-lifecycle";
import { prisma } from "@/lib/prisma";

// GET /api/assets/:id
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const auth = await requireApiAuth(request);
  if (auth instanceof NextResponse) return auth;
  try {
    const { id } = await params;
    const asset = await prisma.asset.findUnique({
      where: { id },
      include: { status: true, repairs: true, deviceTemplate: true, club: true },
    });
    if (!asset) {
      return NextResponse.json({ error: "Asset not found" }, { status: 404 });
    }
    return NextResponse.json(asset);
  } catch (error) {
    console.error("GET /api/assets/[id]", error);
    return NextResponse.json(
      { error: "Failed to fetch asset" },
      { status: 500 }
    );
  }
}

// PUT /api/assets/:id - Update asset status
export async function PUT(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const auth = await requireApiAuth(request);
  if (auth instanceof NextResponse) return auth;
  const { user } = auth;
  try {
    const { id } = await params;
    const before = await prisma.asset.findUnique({
      where: { id },
      include: { status: true, club: { select: { id: true, name: true } } },
    });
    if (!before) {
      return NextResponse.json({ error: "Asset not found" }, { status: 404 });
    }

    const body = await request.json();
    const {
      assetName,
      category,
      tags: tagsInput,
      statusId,
      reason,
      serialNumber,
      manufacturer,
      model,
      deviceTemplateId,
      clubId,
      dataSource,
      zohoAssistDeviceId,
      zohoAssistOrgId,
      zohoAssistDepartmentId,
      deviceLocation,
      processorName,
      systemRam,
      systemGpu,
      lastSyncedFromAssistAt,
      purchaseDate,
      warrantyEndDate,
    } = body;

    // Scalar FK fields (statusId, deviceTemplateId, …) — use unchecked input; Prisma’s default
    // AssetUpdateInput only exposes nested `status` / `deviceTemplate`, not direct FK columns.
    const updateData: Prisma.AssetUncheckedUpdateInput = {};
    if (assetName != null) updateData.assetName = assetName;
    if (category != null || tagsInput !== undefined) {
      const resolved = resolveTagsForSave({
        tags:
          tagsInput !== undefined
            ? parseTagsFromUnknown(tagsInput)
            : undefined,
        category: typeof category === "string" ? category : before.category,
      });
      if (resolved.category) {
        updateData.category = resolved.category;
        updateData.tags = resolved.tags;
      }
    }
    if (statusId != null) updateData.statusId = statusId;
    if (reason !== undefined) updateData.reason = reason;
    if (serialNumber !== undefined) updateData.serialNumber = serialNumber;
    if (manufacturer !== undefined) updateData.manufacturer = manufacturer;
    if (model !== undefined) updateData.model = model;
    if (dataSource !== undefined) {
      if (dataSource === "manual" || dataSource === "zoho_assist") {
        updateData.dataSource = dataSource;
      }
    }
    if (zohoAssistDeviceId !== undefined) {
      updateData.zohoAssistDeviceId =
        zohoAssistDeviceId === null || zohoAssistDeviceId === ""
          ? null
          : typeof zohoAssistDeviceId === "string"
            ? zohoAssistDeviceId.trim() || null
            : undefined;
    }
    if (zohoAssistOrgId !== undefined) {
      updateData.zohoAssistOrgId =
        zohoAssistOrgId === null || zohoAssistOrgId === ""
          ? null
          : typeof zohoAssistOrgId === "string"
            ? zohoAssistOrgId.trim() || null
            : undefined;
    }
    if (zohoAssistDepartmentId !== undefined) {
      updateData.zohoAssistDepartmentId =
        zohoAssistDepartmentId === null || zohoAssistDepartmentId === ""
          ? null
          : typeof zohoAssistDepartmentId === "string"
            ? zohoAssistDepartmentId.trim() || null
            : undefined;
    }
    if (deviceLocation !== undefined) {
      updateData.deviceLocation =
        deviceLocation === null || deviceLocation === ""
          ? null
          : typeof deviceLocation === "string"
            ? deviceLocation.trim() || null
            : undefined;
    }
    if (processorName !== undefined) {
      updateData.processorName =
        processorName === null || processorName === ""
          ? null
          : typeof processorName === "string"
            ? processorName.trim() || null
            : undefined;
    }
    if (systemRam !== undefined) {
      updateData.systemRam =
        systemRam === null || systemRam === ""
          ? null
          : typeof systemRam === "string"
            ? systemRam.trim() || null
            : undefined;
    }
    if (systemGpu !== undefined) {
      updateData.systemGpu =
        systemGpu === null || systemGpu === ""
          ? null
          : typeof systemGpu === "string"
            ? systemGpu.trim() || null
            : undefined;
    }
    if (lastSyncedFromAssistAt !== undefined) {
      if (lastSyncedFromAssistAt === null) {
        updateData.lastSyncedFromAssistAt = null;
      } else if (typeof lastSyncedFromAssistAt === "string" && lastSyncedFromAssistAt.trim()) {
        updateData.lastSyncedFromAssistAt = new Date(lastSyncedFromAssistAt.trim());
      }
    }
    if (purchaseDate !== undefined) {
      const d = optionalIsoDateFromBody(purchaseDate);
      if (d !== undefined) updateData.purchaseDate = d;
    }
    if (warrantyEndDate !== undefined) {
      const d = optionalIsoDateFromBody(warrantyEndDate);
      if (d !== undefined) updateData.warrantyEndDate = d;
    }
    if (deviceTemplateId !== undefined) {
      if (deviceTemplateId === null) {
        updateData.deviceTemplateId = null;
      } else if (typeof deviceTemplateId === "string" && deviceTemplateId) {
        const tpl = await prisma.deviceTemplate.findUnique({
          where: { id: deviceTemplateId },
        });
        if (!tpl) {
          return NextResponse.json(
            { error: "deviceTemplateId not found" },
            { status: 400 }
          );
        }
        updateData.deviceTemplateId = deviceTemplateId;
      }
    }

    if (clubId !== undefined) {
      if (clubId === null || clubId === "") {
        updateData.clubId = null;
      } else if (typeof clubId === "string" && clubId.trim()) {
        const clubRow = await prisma.club.findUnique({
          where: { id: clubId.trim() },
        });
        if (!clubRow) {
          return NextResponse.json({ error: "clubId not found" }, { status: 400 });
        }
        updateData.clubId = clubId.trim();
      }
    }

    if (Object.keys(updateData).length === 0) {
      const unchanged = await prisma.asset.findUnique({
        where: { id },
        include: { status: true, deviceTemplate: true, club: true },
      });
      return NextResponse.json(unchanged);
    }

    /** Origin club for Assessment → Refurbished notify (captured before club is cleared). */
    let fromClubNameForRefurb: string | null = null;
    let completedAssessmentReference: string | null = null;
    let assessmentOutcome: string | null = null;
    const notifyWarnings: string[] = [];
    let assistDeleteWarning: string | null = null;

    if (typeof updateData.statusId === "string") {
      const nextStatus = await prisma.assetStatus.findUnique({
        where: { id: updateData.statusId },
      });
      if (!nextStatus) {
        return NextResponse.json({ error: "statusId not found" }, { status: 400 });
      }

      const moveError = hardwareBoardMoveError(before.status.code, nextStatus.code);
      if (moveError) {
        return NextResponse.json({ error: moveError }, { status: 400 });
      }

      if (before.status.code === "deployed" && nextStatus.code === "assessment") {
        return NextResponse.json(
          {
            error:
              "Use Start Assessment on the hardware card (or board drop onto Assessment/Maintenance) — that opens the intake and emails finance. Editing status alone skips both.",
          },
          { status: 400 }
        );
      }
      if (before.status.code === "deployed" && nextStatus.code === "repair") {
        return NextResponse.json(
          {
            error:
              "Move Deployed hardware to Assessment/Maintenance first (then Log repair only if a formal repair is required).",
          },
          { status: 400 }
        );
      }
      if (before.status.code === "assessment" && nextStatus.code === "repair") {
        return NextResponse.json(
          {
            error:
              "Use Log repair on the Assessment/Maintenance card — it completes this intake and opens the repair record when needed.",
          },
          { status: 400 }
        );
      }
      if (
        (before.status.code === "assessment" ||
          before.status.code === "repair") &&
        nextStatus.code === "written_off"
      ) {
        return NextResponse.json(
          {
            error:
              "Use Write off (cannot repair) on the hardware card — a write-off report is required from Assessment/Maintenance or In Repairs.",
          },
          { status: 400 }
        );
      }

      // Refurbished pool is unassigned stock — drop club ownership on the asset.
      // Assist delete + HNA-ST rename run after the status update (see below).
      if (
        (before.status.code === "assessment" ||
          before.status.code === "repair") &&
        nextStatus.code === "refurbished"
      ) {
        if (before.status.code === "assessment") {
          fromClubNameForRefurb = before.club?.name?.trim() || null;
        }
        updateData.clubId = null;
      }

      // Returned to club after triage — complete open assessment intake.
      if (before.status.code === "assessment" && nextStatus.code === "deployed") {
        assessmentOutcome = "returned_to_club";
      }
    }

    let asset = await prisma.asset.update({
      where: { id },
      data: updateData,
      include: { status: true, deviceTemplate: true, club: true },
    });

    // After status is refurbished: delete in Zoho Assist, unlink, rename to HNA-ST….
    // Status must already be refurbished so stock naming always allocates HNA-ST….
    if (
      (before.status.code === "assessment" || before.status.code === "repair") &&
      asset.status.code === "refurbished" &&
      before.zohoAssistDeviceId
    ) {
      const detached = await detachAssistFromAsset(id, {
        userId: user.id,
        reason: "triage_to_refurbished_clears_assist",
        resetAssistDisplayName: true,
        deleteInAssist: true,
      });
      if (detached?.assistDeleteError) {
        assistDeleteWarning = detached.assistDeleteError;
        notifyWarnings.push("assist_delete_failed");
      }
      asset = await prisma.asset.findUniqueOrThrow({
        where: { id },
        include: { status: true, deviceTemplate: true, club: true },
      });
    }

    const changes: Record<string, { from: unknown; to: unknown }> = {};
    if (before.assetName !== asset.assetName) {
      changes.assetName = { from: before.assetName, to: asset.assetName };
    }
    if (before.category !== asset.category) {
      changes.category = { from: before.category, to: asset.category };
    }
    if (before.statusId !== asset.statusId) {
      changes.statusCode = {
        from: before.status.code,
        to: asset.status.code,
      };
    }
    if (before.reason !== asset.reason) {
      changes.reason = { from: before.reason, to: asset.reason };
    }
    if (before.serialNumber !== asset.serialNumber) {
      changes.serialNumber = {
        from: before.serialNumber,
        to: asset.serialNumber,
      };
    }
    if (before.manufacturer !== asset.manufacturer) {
      changes.manufacturer = {
        from: before.manufacturer,
        to: asset.manufacturer,
      };
    }
    if (before.model !== asset.model) {
      changes.model = { from: before.model, to: asset.model };
    }
    if (before.deviceTemplateId !== asset.deviceTemplateId) {
      changes.deviceTemplateId = {
        from: before.deviceTemplateId,
        to: asset.deviceTemplateId,
      };
    }
    if (before.clubId !== asset.clubId) {
      changes.clubId = {
        from: before.clubId,
        to: asset.clubId,
      };
    }
    if (before.dataSource !== asset.dataSource) {
      changes.dataSource = { from: before.dataSource, to: asset.dataSource };
    }
    if (before.zohoAssistDeviceId !== asset.zohoAssistDeviceId) {
      changes.zohoAssistDeviceId = {
        from: before.zohoAssistDeviceId,
        to: asset.zohoAssistDeviceId,
      };
    }
    if (before.deviceLocation !== asset.deviceLocation) {
      changes.deviceLocation = {
        from: before.deviceLocation,
        to: asset.deviceLocation,
      };
    }
    if (before.processorName !== asset.processorName) {
      changes.processorName = {
        from: before.processorName,
        to: asset.processorName,
      };
    }
    if (before.systemRam !== asset.systemRam) {
      changes.systemRam = { from: before.systemRam, to: asset.systemRam };
    }
    if (before.systemGpu !== asset.systemGpu) {
      changes.systemGpu = { from: before.systemGpu, to: asset.systemGpu };
    }
    if (before.purchaseDate?.getTime() !== asset.purchaseDate?.getTime()) {
      changes.purchaseDate = {
        from: before.purchaseDate?.toISOString() ?? null,
        to: asset.purchaseDate?.toISOString() ?? null,
      };
    }
    if (before.warrantyEndDate?.getTime() !== asset.warrantyEndDate?.getTime()) {
      changes.warrantyEndDate = {
        from: before.warrantyEndDate?.toISOString() ?? null,
        to: asset.warrantyEndDate?.toISOString() ?? null,
      };
    }

    const transitionToWrittenOff =
      before.status.code !== "written_off" && asset.status.code === "written_off";

    const transitionToDeployed = shouldIssueDispatchVoucher(
      before.status.code,
      asset.status.code
    );

    const transitionAssessmentToRefurbished =
      (before.status.code === "assessment" ||
        before.status.code === "repair") &&
      asset.status.code === "refurbished";

    const transitionAssessmentToDeployed =
      before.status.code === "assessment" &&
      asset.status.code === "deployed";

    if (transitionAssessmentToRefurbished || transitionAssessmentToDeployed) {
      const openAssessment = await prisma.assessment.findFirst({
        where: { assetId: id, workflowStatus: "open" },
        orderBy: { createdAt: "desc" },
      });
      if (openAssessment) {
        await prisma.assessment.update({
          where: { id: openAssessment.id },
          data: {
            workflowStatus: "completed",
            completedAt: new Date(),
          },
        });
        completedAssessmentReference = openAssessment.referenceNumber;
        assessmentOutcome =
          assessmentOutcome ??
          (transitionAssessmentToRefurbished ? "refurbished" : "returned_to_club");
        await createAuditLog({
          userId: user.id,
          actionType: "assessment.completed",
          notes: `Assessment/Maintenance intake ${openAssessment.referenceNumber} completed — ${assessmentOutcome}: ${asset.assetName}`,
          metadata: {
            assessmentId: openAssessment.id,
            referenceNumber: openAssessment.referenceNumber,
            assetId: id,
            outcome: assessmentOutcome,
          },
        });
      }
    }

    if (transitionAssessmentToRefurbished && before.status.code === "repair") {
      fromClubNameForRefurb = before.club?.name?.trim() || null;
    }

    await createAuditLog({
      userId: user.id,
      actionType: transitionToWrittenOff
        ? "asset.write_off"
        : transitionToDeployed
          ? "dispatch.created"
          : transitionAssessmentToRefurbished
            ? "asset.refurbished"
            : "asset.updated",
      notes: transitionToWrittenOff
        ? `Written off: ${asset.assetName}${asset.reason ? ` — ${asset.reason}` : ""}`
        : transitionToDeployed
          ? `Dispatched: ${asset.assetName} (${before.status.code} → deployed)`
          : transitionAssessmentToRefurbished
            ? `Refurbished: ${asset.assetName} (${before.status.code} → refurbished)`
            : transitionAssessmentToDeployed
              ? `Returned to club: ${asset.assetName} (assessment → deployed)`
              : `Updated: ${asset.assetName}`,
      metadata: {
        assetId: id,
        changes,
        ...(transitionToWrittenOff ? { writeOffReason: asset.reason } : {}),
        ...(transitionAssessmentToRefurbished
          ? {
              assessmentReference: completedAssessmentReference,
              fromStatusCode: before.status.code,
              fromClubName: fromClubNameForRefurb,
              clubCleared: true,
            }
          : {}),
      },
    });

    if (transitionToWrittenOff) {
      try {
        await createWrittenOffAcknowledgementAndNotify({
          assetId: id,
          reason: asset.reason,
        });
      } catch (e) {
        console.error("PUT /api/assets/[id] createWrittenOffAcknowledgementAndNotify", e);
        notifyWarnings.push("write_off_notify_failed");
      }
    }

    if (transitionToDeployed) {
      try {
        await createDispatchVoucherAndNotify({
          assetId: id,
          fromStatusCode: before.status.code,
        });
      } catch (e) {
        console.error("PUT /api/assets/[id] createDispatchVoucherAndNotify", e);
        notifyWarnings.push("dispatch_notify_failed");
      }
    }

    if (transitionAssessmentToRefurbished) {
      try {
        await createRefurbishedAcknowledgementAndNotify({
          assetId: id,
          assessmentReference: completedAssessmentReference,
          fromClubName: fromClubNameForRefurb,
        });
      } catch (e) {
        console.error(
          "PUT /api/assets/[id] createRefurbishedAcknowledgementAndNotify",
          e
        );
        notifyWarnings.push("refurbished_notify_failed");
      }
    }

    let responseAsset = asset;
    const leftStock =
      isDepotStockStatus(before.status.code) &&
      !isDepotStockStatus(asset.status.code);
    if (leftStock && asset.status.code === "deployed") {
      try {
        const deployed = await deployReservedReplacement({
          assetId: id,
          fromStatusCode: before.status.code,
          userId: user.id,
          via: "status_change",
        });
        if (deployed) {
          responseAsset = await prisma.asset.findUniqueOrThrow({
            where: { id },
            include: { status: true, deviceTemplate: true, club: true },
          });
        }
      } catch (e) {
        console.error("PUT /api/assets/[id] deployReservedReplacement", e);
        notifyWarnings.push("dispatch_notify_failed");
      }
    } else if (leftStock) {
      await releaseReplacementReservation({
        assetId: id,
        userId: user.id,
        reason: `moved to ${asset.status.label}`,
      });
    }

    if (notifyWarnings.length > 0) {
      const warningParts = [
        notifyWarnings.some((w) => w.endsWith("_notify_failed"))
          ? "Asset saved, but a finance notification failed."
          : null,
        assistDeleteWarning
          ? `Assist was unlinked and renamed for stock, but Zoho Assist delete failed: ${assistDeleteWarning}`
          : null,
      ].filter(Boolean);

      return NextResponse.json({
        ...responseAsset,
        warning: warningParts.join(" ") || "Asset saved with warnings.",
        notifyWarnings,
        ...(assistDeleteWarning ? { assistDeleteWarning } : {}),
      });
    }

    return NextResponse.json(responseAsset);
  } catch (error) {
    const { catchToJsonError } = await import("@/lib/api/error-response");
    return catchToJsonError("PUT /api/assets/[id]", error, "Failed to update asset");
  }
}

// DELETE /api/assets/:id — remove asset (repairs cascade)
export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const auth = await requireApiAuth(request);
  if (auth instanceof NextResponse) return auth;
  const { user } = auth;
  try {
    const { id } = await params;
    const asset = await prisma.asset.findUnique({
      where: { id },
      select: { id: true, assetName: true },
    });
    if (!asset) {
      return NextResponse.json({ error: "Asset not found" }, { status: 404 });
    }

    await prisma.asset.delete({ where: { id } });

    await createAuditLog({
      userId: user.id,
      actionType: "asset.deleted",
      notes: asset.assetName,
      metadata: { assetId: id },
    });

    return NextResponse.json({ ok: true });
  } catch (error) {
    console.error("DELETE /api/assets/[id]", error);
    return NextResponse.json(
      { error: "Failed to delete asset" },
      { status: 500 }
    );
  }
}
